import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFunctionTree } from "../src/renderer/function-tree";
import type { TreeEdge, TreeNode } from "../src/renderer/tree-model";

function node(index: number, name: string, options: Partial<TreeNode> = {}): TreeNode {
  return {
    index,
    kind: "function",
    name,
    qualname: name,
    unit: "pkg",
    file: "mod.py",
    line: index + 1,
    external: false,
    exported: true,
    entry: false,
    parsed: "full",
    ...options,
  };
}

function edge(from: number, to: number, options: Partial<TreeEdge> = {}): TreeEdge {
  return {
    from,
    to,
    kind: "call",
    confidence: "exact",
    file: "mod.py",
    line: 1,
    note: "",
    ...options,
  };
}

const outsideCaller = node(1000, "outside", { file: "other.py" });

test("函数树根优先使用被模块外调用的导出函数", () => {
  const nodes = [node(0, "entry"), node(1, "helper"), outsideCaller];
  const result = buildFunctionTree(nodes, [edge(1000, 0, { file: "other.py" }), edge(0, 1)], "mod.py");
  assert.deepEqual(result.roots.map((root) => root.name), ["entry"]);

  const fallback = buildFunctionTree(nodes, [edge(0, 1), edge(0, 1)], "mod.py");
  assert.deepEqual(fallback.roots.map((root) => root.name), ["helper"]);
});

test("递归与菱形路径不会无限展开或全局去重", () => {
  const nodes = [node(0, "root"), node(1, "a"), node(2, "b"), node(3, "c"), outsideCaller];
  const edges = [edge(1000, 0, { file: "other.py" }), edge(0, 1), edge(0, 2), edge(1, 3), edge(2, 3), edge(3, 3)];
  const result = buildFunctionTree(nodes, edges, "mod.py");
  assert.ok(result.rows.some((row) => row.cycle));
  const expanded = new Set<string>();
  for (const step of result.tree.expansionSteps(Number.POSITIVE_INFINITY)) {
    for (const key of step.keys) expanded.add(key);
  }
  const rows = result.tree.buildRows(expanded);
  assert.equal(rows.filter((row) => row.node?.index === 3 && !row.cycle).length, 2);
});

test("高扇入函数默认折叠", () => {
  const nodes = [node(0, "popular"), node(1, "child"), outsideCaller];
  const edges = [edge(0, 1)];
  for (let index = 0; index < 21; index += 1) {
    const caller = node(1001 + index, `caller${index}`, { file: `caller${index}.py` });
    nodes.push(caller);
    edges.push(edge(caller.index, 0, { file: caller.file }));
  }
  const result = buildFunctionTree(nodes, edges, "mod.py");
  assert.ok(result.rows.some((row) => row.node?.index === 0));
  assert.ok(!result.rows.some((row) => row.node?.index === 1));
});

test("超过 12 个子调用按调用点文件分组", () => {
  const nodes = [node(0, "root"), outsideCaller];
  const edges = [edge(1000, 0, { file: "other.py" })];
  for (let index = 0; index < 13; index += 1) {
    nodes.push(node(index + 1, `target${index}`));
    edges.push(edge(0, index + 1, { file: index < 7 ? "a.py" : "b.py" }));
  }
  const result = buildFunctionTree(nodes, edges, "mod.py");
  const groups = result.rows.filter((row) => row.node?.kind === "group");
  assert.deepEqual(groups.map((row) => row.node?.file), ["a.py", "b.py"]);
  assert.equal(result.rows.filter((row) => row.node?.name.startsWith("target")).length, 13);
});

test("成员函数按类型分组，外部调用汇总且 heuristic 默认隐藏", () => {
  const nodes = [
    node(0, "Parser", { kind: "type", exported: true }),
    node(1, "run", { kind: "method", ownerType: "Parser" }),
    node(2, "external", { kind: "extern", external: true, parsed: "none" }),
    node(3, "guess"),
    outsideCaller,
  ];
  const result = buildFunctionTree(nodes, [
    edge(1000, 1, { file: "other.py" }),
    edge(1, 2),
    edge(1, 3, { confidence: "heuristic" }),
  ], "mod.py");
  assert.deepEqual(result.roots.map((root) => root.name), ["Parser"]);
  assert.ok(result.rows.some((row) => row.node?.index === 0 && row.node?.kind === "type"));
  assert.ok(result.rows.some((row) => row.kind === "external-summary"));
  assert.ok(!result.rows.some((row) => row.node?.index === 3));
});
