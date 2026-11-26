import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { discoverPythonFiles } from "../src/core/discovery";
import { packDependencyGraph } from "../src/core/pack";
import { BuildLogger, FileAstCache } from "../src/core/storage";
import type { DependencyGraph } from "../src/core/types";
import { detectPythonRuntime } from "../src/extractors/python-ast";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];

after(async () => {
  await Promise.all(fixtures.map(removeFixture));
});

function graphWithOneNode(): DependencyGraph {
  return {
    version: 1,
    milestone: "M0",
    root: "/project",
    rootName: "project",
    nodes: [{
      id: "py:main.py:module:1",
      lang: "py",
      kind: "module",
      name: "main",
      qualname: "main",
      signature: "",
      unit: "main",
      owner_type: null,
      file: "main.py",
      range: [1, 0, 1, 0],
      ownership: "first_party",
      parsed: "full",
      exported: true,
      entry: true,
      boundary: null,
    }],
    edges: [],
    stats: {
      files: 1,
      modules: 1,
      packages: 0,
      externalPackages: 0,
      edges: 0,
      entries: 1,
      failed: 0,
      parsedCoverage: 100,
      edgeCoverage: 0,
    },
    parameters: {
      extractorVersion: "test",
      pythonVersion: "3",
      platform: "test",
      defaultDepth: 6,
      excludedDirectories: [],
    },
  };
}

test("打包拒绝指向不存在节点的悬空边", () => {
  const graph = graphWithOneNode();
  graph.edges.push({
    from: graph.nodes[0].id,
    to: "missing-target",
    kind: "import",
    confidence: "exact",
    site: { file: "main.py", line: 1 },
    note: null,
  });

  assert.throws(() => packDependencyGraph(graph), /missing-target/);
});

test("发现源码时排除依赖目录、工具缓存和版本化虚拟环境", async () => {
  const root = await createFixture("discovery");
  fixtures.push(root);
  const excluded = [
    "site-packages",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    ".eggs",
    ".idea",
    "env",
    "pyenv",
    "venv310",
  ];
  await writeFixtureFiles(root, Object.fromEntries([
    ["keep.py", ""],
    ["environment/keep.py", ""],
    ...excluded.map((directory): [string, string] => [`${directory}/ignored.py`, "this is not valid python !!!"]),
  ]));

  assert.deepEqual(
    discoverPythonFiles(root).map((file) => file.relpath),
    ["environment/keep.py", "keep.py"],
  );
});

test("PYTHON 指向无效路径时回退到 PATH 中的 python", async () => {
  const originalPython = process.env.PYTHON;
  const originalPath = process.env.PATH ?? "";
  const executableName = process.platform === "win32" ? "python.exe" : "python";
  const launcherName = process.platform === "win32" ? "py.exe" : "py";
  const pythonDirectory = originalPath.split(delimiter).find((directory) =>
    existsSync(join(directory, executableName)) && !existsSync(join(directory, launcherName))
  );
  assert.ok(pythonDirectory, "测试需要 PATH 中存在不带 py 启动器的 Python 目录");

  process.env.PYTHON = join(pythonDirectory, "missing-python-executable");
  process.env.PATH = pythonDirectory;
  try {
    const runtime = await detectPythonRuntime();
    assert.equal(runtime.executable, "python");
    assert.match(runtime.version, /^\d+\.\d+\.\d+/);
  } finally {
    if (originalPython === undefined) delete process.env.PYTHON;
    else process.env.PYTHON = originalPython;
    process.env.PATH = originalPath;
  }
});

test("构建日志只保留最近 20 份", async () => {
  const root = await createFixture("logs");
  fixtures.push(root);
  for (let index = 0; index < 25; index += 1) {
    const logger = await BuildLogger.create(root);
    logger.info(`build ${index}`);
    await logger.close();
  }

  const files = await readdir(join(root, "logs"));
  assert.deepEqual(files.sort(), Array.from({ length: 20 }, (_, index) => `${String(index + 6).padStart(4, "0")}.log`));
});


test("同一进程并发写相同缓存记录不会竞争临时文件", async () => {
  const root = await createFixture("cache-race");
  fixtures.push(root);
  const cache = new FileAstCache(root);
  await cache.initialize();
  const record = {
    relpath: "main.py",
    imports: Array.from({ length: 2_000 }, () => ({
      kind: "import" as const,
      module: null,
      level: 0,
      line: 1,
      names: [{ name: "dependency", asname: null }],
    })),
    references: [],
    entry: false,
    mainGuard: false,
    error: null,
    contentHash: "same-content",
    extractorVersion: "test",
    pythonVersion: "3",
    pyrightVersion: "1",
  };

  await Promise.all(Array.from({ length: 16 }, () => cache.write(record)));
  assert.equal((await cache.read("same-content", "test", "3", "1"))?.relpath, "main.py");
  assert.equal(await cache.read("same-content", "test", "3", "2"), null);
});
