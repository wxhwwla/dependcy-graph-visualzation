import { ModuleTree, type TreeEdge, type TreeNode, type TreeRow } from "./tree-model";
import { formatNodeLanguage } from "./details-model";

export function functionNodeLabel(node: TreeNode): string {
  const language = formatNodeLanguage(node);
  return `${language ? `${language} · ` : ""}${node.name}`;
}

export interface FunctionTreeResult {
  roots: TreeNode[];
  rows: TreeRow[];
  outgoing: Map<number, TreeEdge[]>;
  tree: ModuleTree;
  expanded: Set<string>;
}

function isFunction(node: TreeNode): boolean {
  return node.kind === "function" || node.kind === "method" || node.kind === "lambda";
}

export function buildFunctionTree(
  graphNodes: TreeNode[],
  graphEdges: TreeEdge[],
  moduleFile: string,
  options: { includeHeuristic?: boolean } = {},
): FunctionTreeResult {
  const nodes: TreeNode[] = [];
  for (const node of graphNodes) nodes[node.index] = { ...node };
  const moduleFunctions = nodes.filter((node) => node.file === moduleFile && isFunction(node) && !node.external);
  const edges = graphEdges.filter((edge) =>
    (edge.kind === "call" || edge.kind === "reference")
    && (options.includeHeuristic || edge.confidence !== "heuristic")
    && nodes[edge.from]
    && nodes[edge.to]
  );
  const incoming = new Map<number, number>();
  for (const edge of edges) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);

  let selected = moduleFunctions.filter((node) => node.exported && edges.some((edge) =>
    edge.to === node.index && nodes[edge.from]?.file !== moduleFile
  ));
  if (selected.length === 0 && moduleFunctions.length > 0) {
    const highest = Math.max(...moduleFunctions.map((node) => incoming.get(node.index) ?? 0));
    selected = moduleFunctions
      .filter((node) => (incoming.get(node.index) ?? 0) === highest)
      .sort((left, right) => left.qualname.localeCompare(right.qualname))
      .slice(0, 1);
  }

  const roots = selected.filter((node) => !node.ownerType);
  const ownerNames = new Set(selected.map((node) => node.ownerType).filter((name): name is string => Boolean(name)));
  const workingEdges = [...edges];
  for (const type of nodes.filter((node) => node.file === moduleFile && node.kind === "type" && ownerNames.has(node.name))) {
    roots.push(type);
    for (const method of moduleFunctions.filter((node) => node.ownerType === type.name)) {
      workingEdges.push({
        from: type.index,
        to: method.index,
        kind: "reference",
        confidence: "exact",
        file: moduleFile,
        line: method.line,
        note: "",
      });
    }
  }

  const bySource = new Map<number, TreeEdge[]>();
  for (const edge of workingEdges) {
    const targets = bySource.get(edge.from) ?? [];
    targets.push(edge);
    bySource.set(edge.from, targets);
  }
  const groupedEdges = workingEdges.filter((edge) => {
    const targets = bySource.get(edge.from) ?? [];
    return targets.filter((target) => !nodes[target.to].external).length <= 12 || nodes[edge.to].external;
  });
  for (const [source, targets] of bySource) {
    const internal = targets.filter((edge) => !nodes[edge.to].external);
    if (internal.length <= 12) continue;
    const byFile = new Map<string, TreeEdge[]>();
    for (const edge of internal) {
      const group = byFile.get(edge.file) ?? [];
      group.push(edge);
      byFile.set(edge.file, group);
    }
    for (const [file, fileEdges] of byFile) {
      const index = nodes.length;
      nodes.push({
        index,
        kind: "group",
        name: file,
        qualname: `${nodes[source].qualname}:${file}`,
        unit: nodes[source].unit,
        file,
        line: 0,
        external: false,
        exported: false,
        entry: false,
        parsed: "full",
        lang: nodes[source].lang,
      });
      groupedEdges.push({
        from: source,
        to: index,
        kind: "reference",
        confidence: "exact",
        file,
        line: 0,
        note: `${fileEdges.length} 个调用`,
      });
      groupedEdges.push(...fileEdges.map((edge) => ({ ...edge, from: index })));
    }
  }

  const tree = new ModuleTree(nodes, groupedEdges, roots);
  const expanded = new Set<string>();
  for (const step of tree.expansionSteps(6, (node) => (incoming.get(node.index) ?? 0) <= 20)) {
    for (const key of step.keys) expanded.add(key);
  }
  const outgoing = new Map<number, TreeEdge[]>();
  for (const edge of groupedEdges) {
    const targets = outgoing.get(edge.from) ?? [];
    targets.push(edge);
    outgoing.set(edge.from, targets);
  }
  return { roots: tree.roots, rows: tree.buildRows(expanded), outgoing, tree, expanded };
}
