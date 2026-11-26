import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeGraph } from "../src/renderer/module-graph";
import {
  ModuleTree,
  visibleRowRange,
  type TreeEdge,
  type TreeNode,
} from "../src/renderer/tree-model";

function node(index: number, name: string, external = false): TreeNode {
  return {
    index,
    kind: external ? "extern" : "module",
    name,
    qualname: name,
    unit: name,
    file: external ? "" : `${name}.py`,
    line: 1,
    external,
    exported: true,
    entry: index === 0,
    parsed: external ? "none" : "full",
  };
}

function edge(from: number, to: number): TreeEdge {
  return {
    from,
    to,
    kind: "import",
    confidence: "exact",
    file: `${from}.py`,
    line: 1,
    note: "",
  };
}

function collectExpanded(tree: ModuleTree, depth: number): Set<string> {
  const expanded = new Set<string>();
  for (const step of tree.expansionSteps(depth)) {
    for (const key of step.keys) expanded.add(key);
  }
  return expanded;
}

test("按层展开与展开全部在多路径图上得到同一棵树", () => {
  const nodes = [node(0, "root"), node(1, "a"), node(2, "b"), node(3, "c"), node(4, "d")];
  const tree = new ModuleTree(nodes, [
    edge(0, 1),
    edge(0, 2),
    edge(1, 3),
    edge(2, 3),
    edge(3, 4),
  ]);

  const depthRows = tree.buildRows(collectExpanded(tree, 4));
  const allRows = tree.buildRows(collectExpanded(tree, Number.POSITIVE_INFINITY));
  assert.deepEqual(depthRows.map((row) => row.key), allRows.map((row) => row.key));
  assert.equal(depthRows.filter((row) => row.node?.index === 3).length, 2);
  assert.equal(depthRows.filter((row) => row.node?.index === 4).length, 2);
});

test("外部依赖聚合为一行并保留逐条展开能力", () => {
  const nodes = [node(0, "root"), node(1, "internal"), node(2, "json", true), node(3, "requests", true)];
  const tree = new ModuleTree(nodes, [edge(0, 1), edge(0, 2), edge(0, 3)]);

  const collapsed = tree.buildRows(new Set(["0"]));
  const summary = collapsed.find((row) => row.kind === "external-summary");
  assert.ok(summary);
  assert.equal(summary.externalEdges.length, 2);
  assert.equal(collapsed.filter((row) => row.node?.external).length, 0);

  const expanded = tree.buildRows(new Set(["0", summary.key]));
  assert.equal(expanded.filter((row) => row.node?.external).length, 2);
});

test("行虚拟化只选择视口与 overscan 范围", () => {
  assert.deepEqual(
    visibleRowRange(100_000, 4_000, 200, 40, 5),
    { start: 95, end: 110 },
  );
});

test("解码跳过悬空边而不是重定向到 0 号节点", () => {
  const packed = {
    v: 1,
    files: ["a.py", "b.py"],
    units: [[0, "a", -1, 0], [1, "b", -1, 0]],
    nodes: [
      [0, 0, 4, 0, 0, 0, 0, 0, 1, 1, 2, -1],
      [1, 0, 4, 1, 1, 0, 1, 1, 1, 1, 2, -1],
    ],
    edges: [
      [null, 1, 2, 0, 0, 1, -1, -1],
      [0, 1, 2, 0, 0, 1, -1, -1],
      [0, 99, 2, 0, 0, 1, -1, -1],
    ],
    pools: {
      languages: ["py"],
      kinds: ["module"],
      edgeKinds: ["import"],
      confidences: ["exact"],
      names: ["a", "b"],
      qualnames: ["a", "b"],
      signatures: [""],
      ownerTypes: [],
      notes: [],
      sources: [],
    },
    meta: {
      rootName: "project",
      stats: {
        files: 2,
        modules: 2,
        packages: 0,
        externalPackages: 0,
        edges: 3,
        entries: 0,
        failed: 0,
        parsedCoverage: 100,
        edgeCoverage: 100,
      },
    },
  } as unknown as Parameters<typeof decodeGraph>[0];

  const decoded = decodeGraph(packed);
  assert.equal(decoded.edges.length, 1);
  assert.equal(decoded.edges[0].from, 0);
  assert.equal(decoded.edges[0].to, 1);
});
