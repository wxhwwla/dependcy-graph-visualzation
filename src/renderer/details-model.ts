import type { TreeEdge, TreeNode } from "./tree-model";

export interface SearchGroup {
  category: "unit" | "type" | "function" | "file";
  label: string;
  results: TreeNode[];
}

export interface DetailItem {
  edge: TreeEdge;
  node: TreeNode;
  weight: number;
}

export interface FunctionDetails {
  selected: TreeNode;
  upstream: { exact: DetailItem[]; possible: DetailItem[] };
  downstream: { exact: DetailItem[]; possible: DetailItem[] };
}

function matches(node: TreeNode, query: string): boolean {
  return `${node.name}\n${node.qualname}\n${node.unit}\n${node.file}`.toLowerCase().includes(query);
}

export function searchGraph(nodes: TreeNode[], input: string): SearchGroup[] {
  const trimmed = input.trim();
  if (!trimmed) return [];
  const prefix = /^(unit|type|file):/i.exec(trimmed)?.[1].toLowerCase();
  const query = trimmed.slice(prefix ? prefix.length + 1 : 0).toLowerCase();
  if (!query) return [];
  const candidates = nodes.filter((node) => matches(node, query));
  const definitions = [
    { category: "unit" as const, label: "模块", nodes: candidates.filter((node) => node.kind === "module" || node.kind === "package") },
    { category: "type" as const, label: "类型", nodes: candidates.filter((node) => node.kind === "type") },
    { category: "function" as const, label: "函数", nodes: candidates.filter((node) => node.kind === "function" || node.kind === "method" || node.kind === "lambda") },
    { category: "file" as const, label: "文件", nodes: candidates.filter((node) => node.file.toLowerCase().includes(query)) },
  ];
  return definitions
    .filter((group) => !prefix || group.category === prefix || prefix === "unit" && group.category === "unit")
    .map((group) => ({
      category: group.category,
      label: group.label,
      results: group.category === "file"
        ? [...group.nodes.reduce((files, node) => {
          if (!files.has(node.file) || node.kind === "module") files.set(node.file, node);
          return files;
        }, new Map<string, TreeNode>()).values()]
        : group.nodes,
    }))
    .filter((group) => group.results.length > 0)
    .map((group) => ({ ...group, results: group.results.slice(0, 8) }));
}

function detailGroups(items: DetailItem[]): { exact: DetailItem[]; possible: DetailItem[] } {
  return {
    exact: items.filter((item) => item.edge.confidence === "exact").sort((a, b) => a.node.qualname.localeCompare(b.node.qualname)),
    possible: items.filter((item) => item.edge.confidence !== "exact").sort((a, b) => a.node.qualname.localeCompare(b.node.qualname)),
  };
}

export function buildFunctionDetails(
  nodes: TreeNode[],
  edges: TreeEdge[],
  selectedId: number | null,
  granularity: "function" | "module",
): FunctionDetails | null {
  if (selectedId === null || !nodes[selectedId]) return null;
  const selected = nodes[selectedId];
  if (granularity === "function") {
    const upstream = edges.filter((edge) => edge.to === selectedId).map((edge) => ({ edge, node: nodes[edge.from], weight: 1 }));
    const downstream = edges.filter((edge) => edge.from === selectedId).map((edge) => ({ edge, node: nodes[edge.to], weight: 1 }));
    return { selected, upstream: detailGroups(upstream), downstream: detailGroups(downstream) };
  }

  const representatives = new Map<string, TreeNode>();
  for (const node of nodes) {
    if (!representatives.has(node.unit) || node.kind === "module" || node.kind === "package") {
      representatives.set(node.unit, node);
    }
  }
  const aggregates = new Map<string, { fromUnit: string; toUnit: string; confidence: string; weight: number }>();
  for (const edge of edges) {
    if (edge.kind !== "call" && edge.kind !== "reference") continue;
    const fromUnit = nodes[edge.from]?.unit;
    const toUnit = nodes[edge.to]?.unit;
    if (!fromUnit || !toUnit || fromUnit === toUnit) continue;
    const key = `${fromUnit}\u0000${toUnit}`;
    const aggregate = aggregates.get(key) ?? { fromUnit, toUnit, confidence: "exact", weight: 0 };
    aggregate.weight += 1;
    if (edge.confidence !== "exact") aggregate.confidence = "possible";
    aggregates.set(key, aggregate);
  }

  const reach = (direction: "upstream" | "downstream"): Set<string> => {
    const seen = new Set<string>([selected.unit]);
    const queue = [selected.unit];
    while (queue.length > 0) {
      const unit = queue.shift()!;
      for (const aggregate of aggregates.values()) {
        const matches = direction === "upstream" ? aggregate.toUnit === unit : aggregate.fromUnit === unit;
        const next = direction === "upstream" ? aggregate.fromUnit : aggregate.toUnit;
        if (matches && !seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return seen;
  };

  const items = (direction: "upstream" | "downstream"): DetailItem[] => {
    const reachable = reach(direction);
    return [...aggregates.values()].flatMap((aggregate) => {
      if (!reachable.has(aggregate.fromUnit) || !reachable.has(aggregate.toUnit)) return [];
      const from = representatives.get(aggregate.fromUnit);
      const to = representatives.get(aggregate.toUnit);
      if (!from || !to) return [];
      return [{
        edge: {
          from: from.index,
          to: to.index,
          kind: "call",
          confidence: aggregate.confidence,
          file: "",
          line: 0,
          note: "",
        },
        node: direction === "upstream" ? from : to,
        weight: aggregate.weight,
      }];
    });
  };
  return { selected, upstream: detailGroups(items("upstream")), downstream: detailGroups(items("downstream")) };
}
