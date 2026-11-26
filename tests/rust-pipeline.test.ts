import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { analyze } from "../src/core/analyze";
import type { DependencyGraph } from "../src/core/types";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];
after(async () => Promise.all(fixtures.map(removeFixture)));

function logicalGraph(graph: DependencyGraph) {
  return {
    nodes: graph.nodes.map((node) => [node.id, node.lang, node.kind, node.qualname, node.signature, node.owner_type]),
    edges: graph.edges.map((edge) => [edge.from, edge.to, edge.confidence, edge.site]),
  };
}

test("Rust 缓存全命中且目标换行后热冷图逻辑一致", async () => {
  const root = await createFixture("rust-pipeline");
  fixtures.push(root);
  const helperSource = "pub fn helper() -> i32 { 1 }\n";
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "mod helper;\npub fn run() -> i32 { helper::helper() }\n",
    "src/helper.rs": helperSource,
  });
  const storageDir = join(root, "cache");
  const cold = await analyze(root, { storageDir });
  assert.equal(cold.graph.milestone, "M2");
  assert.equal(cold.cache.hits, 0);
  assert.equal(cold.cache.misses, 2);
  assert.equal(cold.graph.stats.files, 2);
  assert.equal(cold.graph.stats.functions, 2);
  assert.deepEqual(cold.graph.failures, []);
  assert.ok(cold.graph.nodes.some((node) => node.id === "rs:src/lib.rs:function:2"));
  assert.ok(cold.graph.edges.some((edge) =>
    edge.from === "rs:src/lib.rs:function:2" && edge.to === "rs:src/helper.rs:function:1" && edge.confidence === "exact"
  ));

  const cachedFiles = await readdir(join(storageDir, "rust-files"));
  assert.equal(cachedFiles.length, 2);
  for (const file of cachedFiles) {
    const cached = JSON.parse(await readFile(join(storageDir, "rust-files", file), "utf8")) as {
      functionCalls?: Array<{ calls: Array<{ to: { uri: string } }> }>;
    };
    for (const record of cached.functionCalls ?? []) {
      for (const call of record.calls) {
        assert.ok(call.to.uri === "external:" || call.to.uri.startsWith("project:"));
      }
    }
  }

  const warm = await analyze(root, { storageDir });
  assert.equal(warm.cache.hits, 2);
  assert.equal(warm.cache.misses, 0);
  assert.deepEqual(logicalGraph(warm.graph), logicalGraph(cold.graph));

  await writeFixtureFiles(root, { "src/helper.rs": `\n${helperSource}` });
  const incremental = await analyze(root, { storageDir });
  assert.equal(incremental.cache.hits, 1);
  assert.equal(incremental.cache.misses, 1);
  assert.ok(incremental.graph.nodes.some((node) => node.id === "rs:src/helper.rs:function:2"));
  const fresh = await analyze(root, { storageDir, useCache: false });
  assert.deepEqual(logicalGraph(incremental.graph), logicalGraph(fresh.graph));
});

test("Rust 分析失败保留 Python 图且不缓存瞬时失败", async () => {
  const root = await createFixture("rust-failure-recovery");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub fn rust_helper() -> i32 { 1 }\n",
    "app.py": "def python_helper():\n    return 1\n",
  });
  const storageDir = join(root, "cache");
  const failed = await analyze(root, {
    storageDir,
    rustAnalyzerExecutable: "depgraph-missing-rust-analyzer",
  });
  assert.ok(failed.graph.nodes.some((node) => node.id === "py:app.py:function:1"));
  assert.ok(failed.graph.failures?.some((failure) => failure.file === "src/lib.rs" && failure.stage === "rust-analyzer"));
  assert.deepEqual(await readdir(join(storageDir, "rust-files")), []);

  const recovered = await analyze(root, { storageDir });
  assert.ok(recovered.graph.nodes.some((node) => node.id === "rs:src/lib.rs:function:1"));
  assert.deepEqual(recovered.graph.failures, []);
});


test("真实 PyO3 项目生成 Python 到 Rust 的确定桥并复用缓存", async () => {
  const root = await createFixture("pyo3-pipeline");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "mymod"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\ncrate-type = ["cdylib", "rlib"]\n\n[dependencies]\npyo3 = { version = "0.23", features = ["extension-module"] }\n',
    "src/lib.rs": "use pyo3::prelude::*;\n\n#[pyfunction]\nfn scale(value: i32) -> i32 { value * 2 }\n\n#[pyfunction(name = \"different\")]\nfn renamed(value: i32) -> i32 { value * 3 }\n\n#[pymodule]\nfn mymod(m: &Bound<'_, PyModule>) -> PyResult<()> {\n    m.add_function(wrap_pyfunction!(scale, m)?)?;\n    m.add_function(wrap_pyfunction!(renamed, m)?)?;\n    Ok(())\n}\n",
    "mymod.py": "import mymod\n\ndef scale(value):\n    return mymod.scale(value)\n\ndef different(value):\n    return mymod.different(value)\n",
  });
  const storageDir = join(root, "cache");
  const first = await analyze(root, { storageDir });
  const bridgeEdges = first.graph.edges.filter((edge) => edge.source === "pyo3");
  const pythonScale = first.graph.nodes.find((node) => node.lang === "py" && node.qualname === "mymod.scale")!;
  const pythonDifferent = first.graph.nodes.find((node) => node.lang === "py" && node.qualname === "mymod.different")!;
  const rustScale = first.graph.nodes.find((node) => node.lang === "rs" && node.name === "scale")!;
  const rustRenamed = first.graph.nodes.find((node) => node.lang === "rs" && node.name === "renamed")!;
  assert.equal(rustScale.boundary, "pyo3");
  assert.equal(rustRenamed.boundary, "pyo3");
  assert.ok(bridgeEdges.some((edge) => edge.from === pythonScale.id && edge.to === rustScale.id && edge.confidence === "exact"));
  assert.ok(bridgeEdges.some((edge) => edge.from === pythonDifferent.id && edge.to === rustRenamed.id && edge.confidence === "exact"));
  assert.equal(first.graph.failures?.filter((failure) => failure.stage === "rust-analyzer").length, 0);

  const second = await analyze(root, { storageDir });
  assert.equal(second.cache.misses, 0);
  assert.deepEqual(second.graph.edges.filter((edge) => edge.source === "pyo3"), bridgeEdges);
});
