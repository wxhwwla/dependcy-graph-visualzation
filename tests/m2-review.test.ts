import assert from "node:assert/strict";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { analyze } from "../src/core/analyze";
import type { DependencyGraph } from "../src/core/types";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];
after(async () => Promise.all(fixtures.map(removeFixture)));

function logicalEdges(graph: DependencyGraph) {
  return graph.edges.map((edge) => [edge.from, edge.to, edge.kind, edge.confidence, edge.site]);
}

test("直接 import 调用原生 PyO3 函数不需要 Python 包装器", async () => {
  const root = await createFixture("review-native-pyo3");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "mymod"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\npyo3 = { version = "0.23", features = ["extension-module"] }\n',
    "src/lib.rs": "use pyo3::prelude::*;\n\n#[pyfunction]\nfn scale(value: i32) -> i32 { value * 2 }\n",
    "main.py": "import mymod\n\ndef run(value):\n    return mymod.scale(value)\n",
  });
  const result = await analyze(root, { storageDir: join(root, "cache") });
  assert.ok(result.graph.edges.some((edge) =>
    edge.from === "py:main.py:function:3" && edge.to === "rs:src/lib.rs:function:4" && edge.source === "pyo3" && edge.confidence === "exact"
  ));
});

test("crate target、内联导出、跨文件 pymodule 和依赖边保持一致", async () => {
  const root = await createFixture("review-crate-modules");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[workspace]\nmembers = ["math", "app"]\nresolver = "2"\n',
    "math/Cargo.toml": '[package]\nname = "math"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\nname = "math_core"\n',
    "math/src/lib.rs": "pub fn helper() -> i32 { 1 }\n",
    "app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\nname = "app_core"\n\n[dependencies]\nmath = { path = "../math" }\npyo3 = { version = "0.23", features = ["extension-module"] }\n',
    "app/src/lib.rs": "use pyo3::prelude::*;\n\nmod extra;\nmod functions { #[pyfunction] pub fn scale(value: i32) -> i32 { value * 2 } }\n\n#[pymodule(name = \"python_app\")]\nfn python_app(m: &Bound<'_, PyModule>) -> PyResult<()> { Ok(()) }\n",
    "app/src/extra.rs": "use pyo3::prelude::*;\n\n#[pyfunction]\npub fn extra(value: i32) -> i32 { value + 1 }\n",
    "python_app.py": "def scale(value):\n    return value\n\ndef extra(value):\n    return value\n",
  });
  const result = await analyze(root, { storageDir: join(root, "cache") });
  const scale = result.graph.nodes.find((node) => node.lang === "rs" && node.name === "scale")!;
  const extra = result.graph.nodes.find((node) => node.lang === "rs" && node.name === "extra")!;
  assert.equal(scale.unit, "app_core");
  assert.match(scale.qualname, /functions::scale/);
  assert.equal(scale.pythonExport?.module, "python_app");
  assert.equal(extra.pythonExport?.module, "python_app");
  for (const name of ["scale", "extra"]) {
    assert.ok(result.graph.edges.some((edge) => edge.source === "pyo3" && edge.from === `py:python_app.py:function:${name === "scale" ? 1 : 4}` && edge.to === (name === "scale" ? scale.id : extra.id) && edge.confidence === "exact"));
  }
  const app = result.graph.nodes.find((node) => node.kind === "package" && node.unit === "app_core")!;
  const math = result.graph.nodes.find((node) => node.kind === "package" && node.unit === "math_core")!;
  assert.ok(result.graph.edges.some((edge) => edge.from === app.id && edge.to === math.id && edge.kind === "include" && edge.source === "cargo"));
});

test("目标文件移动保持热冷边一致，Cargo target 变化使缓存失效", async () => {
  const root = await createFixture("review-cache-paths");
  fixtures.push(root);
  const manifest = '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n';
  await writeFixtureFiles(root, {
    "Cargo.toml": manifest,
    "src/lib.rs": "mod helper;\npub fn run() -> i32 { helper::helper() }\n",
    "src/helper.rs": "pub fn helper() -> i32 { 1 }\n",
  });
  const storageDir = join(root, "cache");
  const cold = await analyze(root, { storageDir });
  assert.deepEqual(cold.graph.failures, []);
  await mkdir(dirname(join(root, "src", "helper", "mod.rs")), { recursive: true });
  await rename(join(root, "src", "helper.rs"), join(root, "src", "helper", "mod.rs"));
  const moved = await analyze(root, { storageDir });
  assert.equal(moved.cache.hits, 2);
  assert.equal(moved.cache.misses, 0);
  const fresh = await analyze(root, { storageDir, useCache: false });
  assert.deepEqual(logicalEdges(moved.graph), logicalEdges(fresh.graph));

  await writeFixtureFiles(root, { "Cargo.toml": `${manifest}\n[lib]\nname = "renamed_target"\n` });
  const renamed = await analyze(root, { storageDir });
  assert.equal(renamed.cache.misses, 2);
  assert.ok(renamed.graph.nodes.some((node) => node.lang === "rs" && node.unit === "renamed_target"));
  assert.ok(!renamed.graph.nodes.some((node) => node.lang === "rs" && node.unit === "demo"));
});

test("Python 启动失败不阻断 Rust，Cargo 错误不被覆盖", async () => {
  const root = await createFixture("review-startup-failures");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub fn rust_helper() -> i32 { 1 }\n",
    "app.py": "def python_helper():\n    return 1\n",
  });
  const result = await analyze(root, {
    storageDir: join(root, "cache"),
    pythonExecutable: "depgraph-missing-python",
    pyrightExecutable: "depgraph-missing-pyright",
  });
  assert.ok(result.graph.nodes.some((node) => node.id === "rs:src/lib.rs:function:1"));
  assert.ok(result.graph.failures?.some((failure) => failure.file === "app.py" && failure.stage === "pyright"));

  await writeFixtureFiles(root, { "Cargo.toml": "not valid toml" });
  const mixed = await analyze(root, { storageDir: join(root, "broken-cache") });
  assert.ok(mixed.graph.nodes.some((node) => node.id === "py:app.py:function:1"));
  assert.ok(mixed.graph.failures?.some((failure) => failure.stage === "cargo" && failure.message.includes("Cargo metadata")));
  assert.equal(mixed.graph.stats.parsedCoverage, 100);

  const rustOnly = await createFixture("review-broken-rust-only");
  fixtures.push(rustOnly);
  await writeFixtureFiles(rustOnly, { "Cargo.toml": "not valid toml", "src/lib.rs": "fn helper() {}\n" });
  await assert.rejects(analyze(rustOnly, { storageDir: join(rustOnly, "cache") }), /Cargo metadata/);
});
