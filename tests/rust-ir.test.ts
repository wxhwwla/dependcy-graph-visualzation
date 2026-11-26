import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import type { DepGraphNode } from "../src/core/types";
import { buildRustEdges, buildRustNodes } from "../src/extractors/rust-ir";
import type { PyrightSymbol } from "../src/extractors/pyright";

const moduleNode: DepGraphNode = {
  id: "rs:src/main.rs:module:1",
  lang: "rs",
  kind: "module",
  name: "demo",
  qualname: "demo",
  signature: "",
  unit: "demo",
  owner_type: null,
  file: "src/main.rs",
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
    detail: "fn",
    range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } },
    selectionRange: { start: { line, character: 3 }, end: { line, character: 9 } },
    children,
  };
}

test("Rust 符号生成类型、自由函数和 impl 方法", () => {
  const nodes = buildRustNodes(moduleNode, [
    symbol("Parser", 23, 0),
    symbol("impl Parser", 19, 2, [symbol("parse", 6, 2)]),
    symbol("Mode", 10, 4),
    symbol("Runnable", 11, 6),
    symbol("run", 12, 8),
  ]);
  assert.equal(nodes.find((node) => node.name === "Parser")?.kind, "type");
  const parse = nodes.find((node) => node.name === "parse")!;
  assert.equal(parse.kind, "method");
  assert.equal(parse.owner_type, "Parser");
  assert.equal(parse.qualname, "demo::Parser::parse");
  assert.equal(parse.id, "rs:src/main.rs:method:3");
  assert.equal(nodes.find((node) => node.name === "Mode")?.kind, "type");
  assert.equal(nodes.find((node) => node.name === "Runnable")?.kind, "type");
});

test("Rust 调用使用稳定身份并生成外部节点", () => {
  const root = resolve("project");
  const nodes = buildRustNodes(moduleNode, [symbol("helper", 12, 0), symbol("run", 12, 2)]);
  const helper = symbol("helper", 12, 0);
  const uri = pathToFileURL(join(root, "src", "main.rs")).href;
  const externalNodes: DepGraphNode[] = [];
  const edges = buildRustEdges(root, moduleNode, nodes, [{
    source: symbol("run", 12, 2),
    calls: [
      { to: { ...helper, uri }, fromRanges: [] },
      { to: { ...symbol("len", 12, 20), uri: pathToFileURL(join(root, "..", "typeshed", "lib.rs")).href }, fromRanges: [] },
    ],
  }], externalNodes);
  const helperNode = nodes.find((node) => node.name === "helper")!;
  const runNode = nodes.find((node) => node.name === "run")!;
  assert.ok(edges.some((edge) => edge.from === runNode.id && edge.to === helperNode.id && edge.confidence === "exact"));
  assert.equal(externalNodes.length, 1);
  assert.equal(externalNodes[0].lang, "rs");
  assert.ok(edges.some((edge) => edge.to === externalNodes[0].id));
});


test("Rust 只有名称匹配时标为可能边", () => {
  const root = resolve("project");
  const nodes = buildRustNodes(moduleNode, [symbol("helper", 12, 0), symbol("run", 12, 2)]);
  const uri = pathToFileURL(join(root, "src", "main.rs")).href;
  const edges = buildRustEdges(root, moduleNode, nodes, [{
    source: symbol("run", 12, 2),
    calls: [{ to: { ...symbol("helper", 12, 20), uri }, fromRanges: [] }],
  }]);
  assert.equal(edges[0].to, "rs:src/main.rs:function:1");
  assert.equal(edges[0].confidence, "possible");
});

test("Rust 项目外同名函数不会误连到本地实现", () => {
  const root = resolve("project");
  const nodes = buildRustNodes(moduleNode, [symbol("helper", 12, 0), symbol("run", 12, 2)]);
  const uri = pathToFileURL(join(root, "..", "outside", "src", "main.rs")).href;
  const externalNodes: DepGraphNode[] = [];
  const edges = buildRustEdges(root, moduleNode, nodes, [{
    source: symbol("run", 12, 2),
    calls: [{ to: { ...symbol("helper", 12, 0), uri }, fromRanges: [] }],
  }], externalNodes);
  assert.equal(externalNodes.length, 1);
  assert.equal(edges[0].to, externalNodes[0].id);
});


test("Rust 项目内目标缺失标为可能的失败节点而非确定外部调用", () => {
  const root = resolve("project");
  const nodes = buildRustNodes(moduleNode, [symbol("run", 12, 2)]);
  const uri = pathToFileURL(join(root, "src", "macro_target.rs")).href;
  const auxiliary: DepGraphNode[] = [];
  const edges = buildRustEdges(root, moduleNode, nodes, [{
    source: symbol("run", 12, 2),
    calls: [{ to: { ...symbol("expanded", 12, 5), uri }, fromRanges: [] }],
  }], auxiliary);
  assert.equal(edges[0].confidence, "possible");
  assert.equal(auxiliary[0].ownership, "first_party");
  assert.equal(auxiliary[0].parsed, "failed");
  assert.equal(auxiliary[0].file, "src/macro_target.rs");
});

test("Rust 位置匹配必须同时校验函数名称", () => {
  const root = resolve("project");
  const nodes = buildRustNodes(moduleNode, [symbol("other", 12, 0), symbol("run", 12, 2)]);
  const uri = pathToFileURL(join(root, "src", "main.rs")).href;
  const edges = buildRustEdges(root, moduleNode, nodes, [{
    source: symbol("run", 12, 2),
    calls: [{ to: { ...symbol("helper", 12, 0), uri }, fromRanges: [] }],
  }]);
  assert.ok(!edges.some((edge) => edge.to === "rs:src/main.rs:function:1" && edge.confidence === "exact"));
});
