import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import type { DepGraphNode } from "../src/core/types";
import { detectPythonRuntime, extractPythonAst } from "../src/extractors/python-ast";
import { buildFunctionEdges, buildFunctionNodes } from "../src/extractors/python-functions";
import type { PyrightSymbol } from "../src/extractors/pyright";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];
after(async () => Promise.all(fixtures.map(removeFixture)));

const moduleNode: DepGraphNode = {
  id: "py:pkg/mod.py:module:1",
  lang: "py",
  kind: "module",
  name: "mod",
  qualname: "pkg.mod",
  signature: "",
  unit: "pkg",
  owner_type: null,
  file: "pkg/mod.py",
  range: [1, 0, 1, 0],
  ownership: "first_party",
  parsed: "full",
  exported: true,
  entry: false,
  boundary: null,
};

function symbol(name: string, kind: number, line: number, children: PyrightSymbol[] = []): PyrightSymbol {
  return {
    name,
    kind,
    detail: kind === 5 ? "" : "() -> None",
    range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } },
    selectionRange: { start: { line, character: 4 }, end: { line, character: 10 } },
    children,
  };
}

test("documentSymbol 转换为函数、方法与类型节点", () => {
  const nodes = buildFunctionNodes(moduleNode, [
    symbol("Parser", 5, 0, [
      symbol("run", 6, 1),
      symbol("Nested", 5, 3, [symbol("__init__", 9, 4)]),
    ]),
    symbol("process", 12, 6),
  ]);

  const method = nodes.find((node) => node.name === "run")!;
  assert.equal(method.kind, "method");
  assert.equal(method.owner_type, "Parser");
  assert.equal(method.qualname, "pkg.mod.Parser.run");
  assert.equal(method.id, "py:pkg/mod.py:method:2");
  assert.deepEqual(method.range, [2, 0, 3, 0]);
  const nested = nodes.find((node) => node.name === "Nested")!;
  assert.equal(nested.kind, "type");
  assert.equal(nested.qualname, "pkg.mod.Parser.Nested");
  const init = nodes.find((node) => node.name === "__init__")!;
  assert.equal(init.owner_type, "Nested");
  assert.equal(nodes.find((node) => node.name === "process")?.signature, "() -> None");
});

test("LSP 调用和 AST 函数值引用生成不同边", () => {
  const root = resolve("project");
  const moduleUri = pathToFileURL(join(root, "pkg", "mod.py")).href;
  const nodes = buildFunctionNodes(moduleNode, [
    symbol("decorator", 12, 0),
    symbol("helper", 12, 2),
    symbol("run", 12, 4),
    symbol("Parser", 5, 6, [symbol("__init__", 9, 7)]),
    symbol("caller", 12, 9),
  ]);
  const source = (name: string): PyrightSymbol => {
    const line = nodes.find((node) => node.name === name)!.range[0] - 1;
    return symbol(name, name === "__init__" ? 9 : 12, line);
  };
  const edges = buildFunctionEdges(root, moduleNode, nodes, [
    { source: source("caller"), calls: [{ to: { ...source("__init__"), uri: moduleUri }, fromRanges: [] }] },
    { source: source("run"), calls: [{ to: { ...source("run"), uri: moduleUri }, fromRanges: [] }] },
  ], [
    { name: "helper", line: 11, column: 14, scope: ["caller"], kind: "value" },
    { name: "decorator", line: 3, column: 1, scope: [], kind: "decorator" },
  ]);

  const caller = nodes.find((node) => node.name === "caller")!;
  const init = nodes.find((node) => node.name === "__init__")!;
  const helper = nodes.find((node) => node.name === "helper")!;
  assert.ok(edges.some((edge) => edge.from === caller.id && edge.to === init.id && edge.kind === "call" && edge.confidence === "exact"));
  assert.ok(edges.some((edge) => edge.from === caller.id && edge.to === helper.id && edge.kind === "reference"));
  assert.ok(edges.some((edge) => edge.from === moduleNode.id && edge.to === nodes.find((node) => node.name === "decorator")!.id && edge.kind === "reference"));
  assert.ok(edges.some((edge) => edge.from === nodes.find((node) => node.name === "run")!.id && edge.to === nodes.find((node) => node.name === "run")!.id));
});

test("Python AST 提取装饰器与函数值引用", async () => {
  const root = await createFixture("ast-references");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": "def decorator(fn):\n    return fn\n\n@decorator\ndef helper():\n    return 1\n\ndef run():\n    callback = helper\n    return callback\n",
  });
  const runtime = await detectPythonRuntime();
  const file = { absolutePath: join(root, "main.py"), relpath: "main.py" };
  const [result] = await extractPythonAst(runtime, [file]);
  assert.ok(result.references.some((reference) => reference.name === "decorator" && reference.kind === "decorator"));
  assert.ok(result.references.some((reference) => reference.name === "helper" && reference.scope.join(".") === "run"));
  assert.ok(!result.references.some((reference) => reference.name === "callback" && reference.line === 11));
});


test("装饰器函数按 selectionRange 身份行连接调用", () => {
  const decorated = symbol("decorated", 12, 5);
  decorated.range.start.line = 2;
  const nodes = buildFunctionNodes(moduleNode, [decorated]);
  assert.equal(nodes[0].range[0], 3);
  assert.equal(nodes[0].id, "py:pkg/mod.py:function:6");
  const edges = buildFunctionEdges(resolve("project"), moduleNode, nodes, [{
    source: decorated,
    calls: [{ to: { ...decorated, uri: pathToFileURL(join(resolve("project"), "pkg", "mod.py")).href }, fromRanges: [] }],
  }], []);
  assert.equal(edges.length, 1);
  assert.equal(edges[0].from, nodes[0].id);
  assert.equal(edges[0].to, nodes[0].id);
});

test("外部属性引用不会按唯一短名称误标 exact", () => {
  const nodes = buildFunctionNodes(moduleNode, [symbol("get", 12, 0), symbol("caller", 12, 2)]);
  const edges = buildFunctionEdges(resolve("project"), moduleNode, nodes, [], [
    { name: "requests.get", line: 3, column: 4, scope: ["caller"], kind: "value" },
  ]);
  assert.equal(edges.length, 0);
});

test("图外 LSP 调用目标生成外部函数节点与边", () => {
  const root = resolve("project");
  const nodes = buildFunctionNodes(moduleNode, [symbol("run", 12, 0)]);
  const externalNodes: DepGraphNode[] = [];
  const target = { ...symbol("len", 12, 20), uri: pathToFileURL(join(root, "typeshed", "builtins.pyi")).href };
  const edges = buildFunctionEdges(root, moduleNode, nodes, [{ source: symbol("run", 12, 0), calls: [{ to: target, fromRanges: [] }] }], [], externalNodes);
  assert.equal(externalNodes.length, 1);
  assert.equal(externalNodes[0].ownership, "external");
  assert.equal(externalNodes[0].parsed, "none");
  assert.equal(edges[0].to, externalNodes[0].id);
});
