import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { analyze } from "../src/core/analyze";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];

after(async () => {
  await Promise.all(fixtures.map(removeFixture));
});

test("M0 分析 Python 包、依赖、入口、排除规则、缓存与离线 HTML", async () => {
  const root = await createFixture("python");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": 'from pkg.helper import helper\n\nif __name__ == "__main__":\n    helper()\n',
    "pkg/__init__.py": "from . import helper\n",
    "pkg/helper.py": "import json\nfrom .deep import run\n\ndef helper():\n    return run()\n",
    "pkg/deep.py": "def run():\n    return 1\n",
    "pkg/__main__.py": "from .helper import helper\nhelper()\n",
    "pkg/ignored_pb2.py": "this is not valid python !!!\n",
    "pkg/sample.generated.py": "this is not valid python !!!\n",
    "node_modules/bad.py": "this is not valid python !!!\n",
  });

  const storageDir = join(root, "test-storage");
  const outFile = join(root, "output", "graph.html");
  const result = await analyze(root, { storageDir, outFile });

  assert.equal(result.graph.stats.files, 5);
  assert.equal(result.graph.stats.failed, 0);
  assert.equal(result.graph.stats.entries, 2);
  assert.equal(result.cache.misses, 5);
  assert.ok(result.graph.nodes.every((node) => !node.id.includes("\\")));
  assert.ok(result.graph.nodes.some((node) => node.kind === "package" && node.qualname === "pkg"));
  assert.ok(result.graph.nodes.some((node) => node.entry && node.file === "main.py"));
  assert.ok(result.graph.nodes.some((node) => node.entry && node.file === "pkg/__main__.py"));
  assert.ok(result.graph.nodes.some((node) => node.kind === "extern" && node.qualname === "json"));

  const main = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "main.py")!;
  const helper = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "pkg/helper.py")!;
  const deep = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "pkg/deep.py")!;
  assert.ok(result.graph.edges.some((edge) => edge.from === main.id && edge.to === helper.id && edge.kind === "import"));
  assert.ok(result.graph.edges.some((edge) => edge.from === helper.id && edge.to === deep.id && edge.confidence === "exact"));
  assert.ok(!result.graph.nodes.some((node) => node.file.includes("ignored_pb2")));
  assert.ok(!result.graph.nodes.some((node) => node.file.includes("node_modules")));

  assert.equal(existsSync(join(root, ".depgraph")), false);
  assert.equal(existsSync(join(storageDir, "logs")), true);
  const html = await readFile(outFile, "utf8");
  assert.equal(html, result.html);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=/i);
  assert.match(html, /DecompressionStream/);
  const payload = /<script id="depgraph-data" type="application\/octet-stream">([^<]+)<\/script>/.exec(html)?.[1];
  assert.ok(payload);
  const packed = JSON.parse(gunzipSync(Buffer.from(payload, "base64")).toString("utf8")) as {
    v: number;
    nodes: unknown[];
    edges: unknown[];
  };
  assert.equal(packed.v, 1);
  assert.equal(packed.nodes.length, result.graph.nodes.length);
  assert.equal(packed.edges.length, result.graph.edges.length);

  const second = await analyze(root, {
    storageDir,
    outFile: join(root, "output", "graph-second.html"),
  });
  assert.equal(second.cache.hits, 5);
  assert.equal(second.cache.misses, 0);
  assert.equal(second.graph.edges.length, result.graph.edges.length);
});

test("src 布局可通过包名解析绝对导入", async () => {
  const root = await createFixture("src-layout");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "framework/src/calc_framework/__init__.py": "from . import engine\n",
    "framework/src/calc_framework/engine.py": "def run():\n    return 1\n",
    "main.py": "from calc_framework import engine\n",
  });
  const result = await analyze(root, { storageDir: join(root, "storage") });
  const main = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "main.py")!;
  const engine = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "framework/src/calc_framework/engine.py")!;
  assert.equal(engine.qualname, "calc_framework.engine");
  assert.ok(result.graph.edges.some((edge) => edge.from === main.id && edge.to === engine.id));
});

test("所有 Python 文件解析失败时拒绝生成", async () => {
  const root = await createFixture("failed");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "broken.py": "def broken(:\n",
    "also-broken.py": "if !!!\n",
  });
  await assert.rejects(
    analyze(root, { storageDir: join(root, "storage") }),
    /全部 Python 文件解析失败/,
  );
});


test("包装目录中的项目按 Python 导入名解析", async () => {
  const root = await createFixture("wrapped-layout");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "myproj/pkg/__init__.py": "",
    "myproj/pkg/mod.py": "def run():\n    return 1\n",
    "main.py": "from pkg.mod import run\n",
  });

  const result = await analyze(root, { storageDir: join(root, "storage") });
  const main = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "main.py")!;
  const mod = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "myproj/pkg/mod.py")!;
  assert.ok(result.graph.edges.some((edge) =>
    edge.from === main.id && edge.to === mod.id && edge.confidence === "possible"
  ));
  assert.ok(!result.graph.nodes.some((node) => node.ownership === "external" && node.qualname === "pkg"));
});

test("Lib 包装目录不会成为模块全名的一部分", async () => {
  const root = await createFixture("lib-layout");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Lib/os.py": "import path\n",
    "Lib/path.py": "def join():\n    pass\n",
  });

  const result = await analyze(root, { storageDir: join(root, "storage") });
  const os = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "Lib/os.py")!;
  const path = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "Lib/path.py")!;
  assert.ok(result.graph.edges.some((edge) => edge.from === os.id && edge.to === path.id));
  assert.ok(!result.graph.nodes.some((node) => node.ownership === "external" && node.qualname === "path"));
});

test("外部名称猜测标为 heuristic，边确定率独立于文件解析率", async () => {
  const root = await createFixture("confidence");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": "import pkg.mod\nimport missing_dependency\n",
    "pkg/__init__.py": "",
    "pkg/mod.py": "def run():\n    return 1\n",
  });

  const result = await analyze(root, { storageDir: join(root, "storage") });
  const externalEdge = result.graph.edges.find((edge) =>
    edge.to === "py:@external/missing_dependency:extern:0"
  )!;
  assert.equal(externalEdge.confidence, "heuristic");
  assert.equal(result.graph.stats.parsedCoverage, 100);
  assert.equal(result.graph.stats.edgeCoverage, 50);
});


test("分析目录本身是 Python 包时保留包根并解析多级相对导入", async () => {
  const root = await createFixture("package-root");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "__init__.py": "from .sub import mod\n",
    "helper.py": "value = 1\n",
    "sub/__init__.py": "",
    "sub/mod.py": "from ..helper import value\n",
  });

  const result = await analyze(root, { storageDir: join(root, "storage") });
  const packageRoot = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "__init__.py")!;
  const mod = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "sub/mod.py")!;
  const helper = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "helper.py")!;
  assert.ok(result.graph.edges.some((edge) => edge.from === packageRoot.id && edge.to === mod.id));
  assert.ok(result.graph.edges.some((edge) => edge.from === mod.id && edge.to === helper.id));
});


test(".pyi 包根支持相对导入", async () => {
  const root = await createFixture("pyi-package-root");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "__init__.pyi": "from .helper import value\n",
    "helper.py": "value = 1\n",
  });

  const result = await analyze(root, { storageDir: join(root, "storage") });
  const packageRoot = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "__init__.pyi")!;
  const helper = result.graph.nodes.find((node) => (node.kind === "module" || node.kind === "package") && node.file === "helper.py")!;
  assert.ok(result.graph.edges.some((edge) =>
    edge.from === packageRoot.id && edge.to === helper.id && edge.confidence === "exact"
  ));
});


test("M2 保留 Python 函数调用边并按文件增量缓存", async () => {
  const root = await createFixture("m1-functions");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": "from helper import helper\n\ndef run():\n    return helper()\n",
    "helper.py": "def helper():\n    return 1\n",
  });
  const storageDir = join(root, "storage");
  const first = await analyze(root, { storageDir });
  assert.equal(first.graph.milestone, "M2");
  const run = first.graph.nodes.find((node) => node.name === "run" && node.kind === "function")!;
  const helper = first.graph.nodes.find((node) => node.name === "helper" && node.kind === "function")!;
  assert.ok(first.graph.edges.some((edge) => edge.from === run.id && edge.to === helper.id && edge.kind === "call"));
  assert.equal(first.graph.stats.functions, 2);
  assert.equal(first.graph.stats.edges, first.graph.edges.length);
  assert.equal(run.signature, "()");

  const second = await analyze(root, { storageDir });
  assert.equal(second.cache.hits, 2);
  assert.equal(second.cache.misses, 0);

  await writeFixtureFiles(root, { "helper.py": "def helper():\n    return 2\n" });
  const third = await analyze(root, { storageDir });
  assert.equal(third.cache.hits, 1);
  assert.equal(third.cache.misses, 1);
});


test("被调用函数移动行号后热缓存图与冷构建等价", async () => {
  const root = await createFixture("m1-cache-identity");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": "from helper import helper\n\ndef run():\n    return helper()\n",
    "helper.py": "def helper():\n    return 1\n",
  });
  const storageDir = join(root, "storage");
  await analyze(root, { storageDir });
  await writeFixtureFiles(root, { "helper.py": "# moved\n\ndef helper():\n    return 2\n" });
  const hot = await analyze(root, { storageDir });
  const cold = await analyze(root, { storageDir: join(root, "cold-storage"), useCache: false });
  const logical = (graph: typeof hot.graph) => graph.edges
    .filter((edge) => edge.kind === "call")
    .map((edge) => {
      const from = graph.nodes.find((node) => node.id === edge.from)!;
      const to = graph.nodes.find((node) => node.id === edge.to)!;
      return `${from.qualname}->${to.qualname}`;
    })
    .sort();
  assert.deepEqual(logical(hot.graph), logical(cold.graph));
  assert.ok(hot.graph.edges.some((edge) => edge.kind === "call"));
});


test("全部函数分析失败时退出且不缓存瞬时失败", async () => {
  const { readdir } = await import("node:fs/promises");
  const { fileURLToPath } = await import("node:url");
  const root = await createFixture("m1-all-functions-fail");
  fixtures.push(root);
  await writeFixtureFiles(root, { "main.py": "def run():\n    return 1\n" });
  const storageDir = join(root, "storage");
  const mockServer = fileURLToPath(new URL("./fixtures/mock-lsp-server.mjs", import.meta.url));
  await assert.rejects(analyze(root, {
    storageDir,
    pyrightExecutable: process.execPath,
    pyrightArgs: [mockServer, "--stdio"],
  }), /全部 Python 文件函数分析失败/);
  assert.deepEqual(await readdir(join(storageDir, "files")), []);
});
