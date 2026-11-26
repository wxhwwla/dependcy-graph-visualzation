import type { TreeEdge, TreeNode } from "./tree-model";

export function formatNodeLanguage(node: Pick<TreeNode, "lang" | "boundary">): string {
  const language = node.lang === "py" ? "Python" : node.lang === "rs" ? "Rust" : node.lang === "cpp" ? "C++" : "";
  return node.boundary ? `${language}${language ? " · " : ""}${node.boundary === "pyo3" ? "PyO3" : node.boundary} 边界` : language;
}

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

interface DetailGroups {
  exact: DetailItem[];
  possible: DetailItem[];
  heuristic: DetailItem[];
}

export interface FunctionDetails {
  selected: TreeNode;
  upstream: DetailGroups;
  downstream: DetailGroups;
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
    .filter((group) => !prefix || group.category === prefix)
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

function detailGroups(items: DetailItem[]): DetailGroups {
  const sorted = (confidence: string) => items
    .filter((item) => item.edge.confidence === confidence)
    .sort((a, b) => a.node.qualname.localeCompare(b.node.qualname));
  return { exact: sorted("exact"), possible: sorted("possible"), heuristic: sorted("heuristic") };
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
    if (!representatives.has(node.file) || node.kind === "module" || node.kind === "package") {
      representatives.set(node.file, node);
    }
  }
  const aggregates = new Map<string, { fromFile: string; toFile: string; confidence: string; weight: number }>();
  for (const edge of edges) {
    if (edge.kind !== "call") continue;
    const fromFile = nodes[edge.from]?.file;
    const toFile = nodes[edge.to]?.file;
    if (!fromFile || !toFile || fromFile === toFile) continue;
    const key = `${fromFile}\u0000${toFile}`;
    const aggregate = aggregates.get(key) ?? { fromFile, toFile, confidence: "exact", weight: 0 };
    aggregate.weight += 1;
    if (edge.confidence !== "exact") aggregate.confidence = edge.confidence;
    aggregates.set(key, aggregate);
  }

  const reach = (direction: "upstream" | "downstream"): Set<string> => {
    const seen = new Set<string>([selected.file]);
    const queue = [selected.file];
    while (queue.length > 0) {
      const file = queue.shift()!;
      for (const aggregate of aggregates.values()) {
        const matches = direction === "upstream" ? aggregate.toFile === file : aggregate.fromFile === file;
        const next = direction === "upstream" ? aggregate.fromFile : aggregate.toFile;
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
      if (!reachable.has(aggregate.fromFile) || !reachable.has(aggregate.toFile)) return [];
      const from = representatives.get(aggregate.fromFile);
      const to = representatives.get(aggregate.toFile);
      if (!from || !to) return [];
      return [{
        edge: { from: from.index, to: to.index, kind: "call", confidence: aggregate.confidence, file: "", line: 0, note: "" },
        node: direction === "upstream" ? from : to,
        weight: aggregate.weight,
      }];
    });
  };
  return { selected, upstream: detailGroups(items("upstream")), downstream: detailGroups(items("downstream")) };
}
