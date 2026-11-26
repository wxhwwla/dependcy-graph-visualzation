export interface TreeNode {
  index: number;
  kind: string;
  name: string;
  qualname: string;
  unit: string;
  file: string;
  line: number;
  external: boolean;
  exported: boolean;
  entry: boolean;
  parsed: string;
  ownerType?: string;
  signature?: string;
  lang?: string;
  boundary?: string;
}

export interface TreeEdge {
  from: number;
  to: number;
  kind: string;
  confidence: string;
  file: string;
  line: number;
  note: string;
  source?: string;
}

export interface TreeRow {
  key: string;
  kind: "node" | "external-summary";
  node: TreeNode | null;
  depth: number;
  parent: number;
  incomingEdge: TreeEdge | null;
  cycle: boolean;
  externalEdges: TreeEdge[];
}

interface ExpansionItem {
  node: TreeNode;
  key: string;
  depth: number;
  ancestors: Set<number>;
}

export class ModuleTree {
  readonly roots: TreeNode[] = [];
  private readonly outgoing = new Map<number, TreeEdge[]>();

  constructor(private readonly nodes: TreeNode[], edges: TreeEdge[], rootOverride?: TreeNode[]) {
    const incoming = new Map<number, number>();
    for (const edge of edges) {
      const targets = this.outgoing.get(edge.from) ?? [];
      targets.push(edge);
      this.outgoing.set(edge.from, targets);
      if (!nodes[edge.to]?.external) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    }
    for (const targets of this.outgoing.values()) {
      targets.sort((left, right) => nodes[left.to].qualname.localeCompare(nodes[right.to].qualname));
    }
    if (rootOverride) {
      this.roots.push(...rootOverride);
      this.roots.sort((left, right) => left.qualname.localeCompare(right.qualname));
      return;
    }

    const rootIndexes = new Set<number>();
    const addRoot = (node: TreeNode): void => {
      if (node.external || rootIndexes.has(node.index)) return;
      rootIndexes.add(node.index);
      this.roots.push(node);
    };
    nodes.filter((node) => node.entry).forEach(addRoot);
    nodes.filter((node) => !node.external && (incoming.get(node.index) ?? 0) === 0).forEach(addRoot);
    const reachable = new Set<number>();
    const markReachable = (root: TreeNode): void => {
      const stack = [root.index];
      while (stack.length > 0) {
        const index = stack.pop()!;
        if (reachable.has(index)) continue;
        reachable.add(index);
        for (const edge of this.outgoing.get(index) ?? []) stack.push(edge.to);
      }
    };
    this.roots.forEach(markReachable);
    for (const node of nodes) {
      if (!node.external && !reachable.has(node.index)) {
        addRoot(node);
        markReachable(node);
      }
    }
    this.roots.sort((left, right) => Number(right.entry) - Number(left.entry) || left.qualname.localeCompare(right.qualname));
  }

  children(node: TreeNode): TreeEdge[] {
    return node.external ? [] : this.outgoing.get(node.index)?.filter((edge) => !this.nodes[edge.to].external) ?? [];
  }

  externalChildren(node: TreeNode): TreeEdge[] {
    return node.external ? [] : this.outgoing.get(node.index)?.filter((edge) => this.nodes[edge.to].external) ?? [];
  }

  buildRows(expanded: ReadonlySet<string>): TreeRow[] {
    const rows: TreeRow[] = [];
    const visit = (
      node: TreeNode,
      depth: number,
      key: string,
      parent: number,
      incomingEdge: TreeEdge | null,
      ancestors: Set<number>,
    ): void => {
      const rowIndex = rows.length;
      const cycle = ancestors.has(node.index);
      rows.push({ key, kind: "node", node, depth, parent, incomingEdge, cycle, externalEdges: [] });
      if (cycle || !expanded.has(key)) return;
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(node.index);
      for (const edge of this.children(node)) {
        visit(this.nodes[edge.to], depth + 1, `${key}>${edge.to}`, rowIndex, edge, nextAncestors);
      }
      const externalEdges = this.externalChildren(node);
      if (externalEdges.length === 0) return;
      const summaryKey = `${key}>external`;
      const summaryIndex = rows.length;
      rows.push({
        key: summaryKey,
        kind: "external-summary",
        node: null,
        depth: depth + 1,
        parent: rowIndex,
        incomingEdge: null,
        cycle: false,
        externalEdges,
      });
      if (!expanded.has(summaryKey)) return;
      for (const edge of externalEdges) {
        visit(this.nodes[edge.to], depth + 2, `${summaryKey}>${edge.to}`, summaryIndex, edge, nextAncestors);
      }
    };
    for (const root of this.roots) visit(root, 0, String(root.index), -1, null, new Set());
    return rows;
  }

  *expansionSteps(
    targetDepth: number,
    shouldExpand: (node: TreeNode) => boolean = () => true,
  ): Generator<{ keys: string[]; visited: number }> {
    const stack: ExpansionItem[] = this.roots.map((node) => ({
      node,
      key: String(node.index),
      depth: 1,
      ancestors: new Set<number>(),
    })).reverse();
    let visited = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      visited += 1;
      const keys: string[] = [];
      if (!current.ancestors.has(current.node.index) && current.depth < targetDepth && shouldExpand(current.node)) {
        const targets = this.children(current.node);
        const externalEdges = this.externalChildren(current.node);
        if (targets.length > 0 || externalEdges.length > 0) keys.push(current.key);
        if (!Number.isFinite(targetDepth) && externalEdges.length > 0) {
          keys.push(`${current.key}>external`);
        }
        const nextAncestors = new Set(current.ancestors);
        nextAncestors.add(current.node.index);
        for (let index = targets.length - 1; index >= 0; index -= 1) {
          const edge = targets[index];
          stack.push({
            node: this.nodes[edge.to],
            key: `${current.key}>${edge.to}`,
            depth: current.depth + 1,
            ancestors: nextAncestors,
          });
        }
      }
      yield { keys, visited };
    }
  }
}

export function visibleRowRange(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = 10,
): { start: number; end: number } {
  const start = Math.min(rowCount, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan));
  const end = Math.min(
    rowCount,
    Math.max(start, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan),
  );
  return { start, end };
}
