import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFunctionDetails, searchGraph } from "../src/renderer/details-model";
import type { TreeEdge, TreeNode } from "../src/renderer/tree-model";

function node(index: number, name: string, options: Partial<TreeNode> = {}): TreeNode {
  return {
    index,
    kind: "function",
    name,
    qualname: `pkg.${name}`,
    unit: "pkg",
    file: "pkg/mod.py",
    line: index + 1,
    external: false,
    exported: true,
    entry: false,
    parsed: "full",
    signature: "() -> None",
    ...options,
  };
}

function edge(from: number, to: number, confidence = "exact"): TreeEdge {
  return { from, to, kind: "call", confidence, file: "pkg/mod.py", line: 1, note: "" };
}

test("全局搜索不区分大小写并支持前缀和每组 8 条上限", () => {
  const nodes = [
    node(0, "OrderService", { kind: "type", ownerType: undefined }),
    node(1, "ProcessOrder"),
    node(2, "mod", { kind: "module", file: "pkg/order.py" }),
    ...Array.from({ length: 12 }, (_, index) => node(index + 3, `order_${index}`)),
  ];
  assert.equal(searchGraph(nodes, "processorder")[0].results[0].index, 1);
  assert.deepEqual(searchGraph(nodes, "type:order").map((group) => group.category), ["type"]);
  assert.deepEqual(searchGraph(nodes, "file:ORDER.PY").map((group) => group.category), ["file"]);
  const limited = searchGraph(nodes, "order_").find((group) => group.category === "function")!;
  assert.equal(limited.results.length, 8);
});

test("函数详情按上下游和可信度分组", () => {
  const nodes = [node(0, "upstream"), node(1, "selected"), node(2, "exactDown"), node(3, "possibleDown")];
  const edges = [edge(0, 1), edge(1, 2), edge(1, 3, "possible"), edge(2, 0)];
  const details = buildFunctionDetails(nodes, edges, 1, "function")!;
  assert.deepEqual(details.upstream.exact.map((item) => item.node.index), [0]);
  assert.deepEqual(details.downstream.exact.map((item) => item.node.index), [2]);
  assert.deepEqual(details.downstream.possible.map((item) => item.node.index), [3]);
  assert.equal(details.selected.signature, "() -> None");
  assert.equal(buildFunctionDetails(nodes, edges, null, "function"), null);
});

test("模块详情跨跳聚合调用条数", () => {
  const nodes = [
    node(0, "a", { kind: "module", unit: "a", file: "a.py" }),
    node(1, "b", { kind: "module", unit: "b", file: "b.py" }),
    node(2, "c", { kind: "module", unit: "c", file: "c.py" }),
    node(3, "runA", { unit: "a", file: "a.py" }),
    node(4, "runB", { unit: "b", file: "b.py" }),
    node(5, "runC", { unit: "c", file: "c.py" }),
  ];
  const edges = [edge(3, 4), edge(3, 4), edge(4, 5)];
  const details = buildFunctionDetails(nodes, edges, 2, "module")!;
  const incoming = details.upstream.exact.find((item) => item.edge.from === 1)!;
  assert.equal(incoming.weight, 1);
  const aToB = details.upstream.exact.find((item) => item.edge.from === 0)!;
  assert.equal(aToB.weight, 2);
});


test("同包不同模块按文件聚合且 reference 不计入调用宽度", () => {
  const nodes = [
    node(0, "a", { kind: "module", unit: "pkg", file: "pkg/a.py" }),
    node(1, "b", { kind: "module", unit: "pkg", file: "pkg/b.py" }),
    node(2, "runA", { unit: "pkg", file: "pkg/a.py" }),
    node(3, "runB", { unit: "pkg", file: "pkg/b.py" }),
  ];
  const details = buildFunctionDetails(nodes, [
    { ...edge(2, 3), file: "pkg/a.py" },
    { ...edge(2, 3), file: "pkg/a.py", kind: "reference" },
  ], 1, "module")!;
  assert.equal(details.upstream.exact.length, 1);
  assert.equal(details.upstream.exact[0].weight, 1);
  assert.equal(details.upstream.exact[0].node.file, "pkg/a.py");
});
