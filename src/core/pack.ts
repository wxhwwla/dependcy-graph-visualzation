import { gzipSync } from "node:zlib";
import type { DependencyGraph } from "./types";

interface StringPool {
  values: string[];
  indexes: Map<string, number>;
}

function createPool(initial: string[] = []): StringPool {
  const pool: StringPool = { values: [], indexes: new Map() };
  for (const value of initial) addToPool(pool, value);
  return pool;
}

function addToPool(pool: StringPool, value: string): number {
  const existing = pool.indexes.get(value);
  if (existing !== undefined) return existing;
  const index = pool.values.length;
  pool.values.push(value);
  pool.indexes.set(value, index);
  return index;
}

const PARSED_FLAGS = { full: 0, boundary: 1, failed: 2, none: 3 } as const;

export function packDependencyGraph(graph: DependencyGraph): Record<string, unknown> {
  const files = createPool();
  const units = createPool();
  const qualnames = createPool();
  const signatures = createPool();
  const ownerTypes = createPool();
  const names = createPool();
  const notes = createPool();
  const sources = createPool();
  const boundaries = createPool();
  const languages = createPool(["py", "rs", "cpp"]);
  const kinds = createPool(["function", "method", "lambda", "type", "module", "package", "extern"]);
  const edgeKinds = createPool(["call", "reference", "import", "include"]);
  const confidences = createPool(["exact", "possible", "heuristic"]);

  const nodeIndexes = new Map<string, number>();
  graph.nodes.forEach((node, index) => nodeIndexes.set(node.id, index));

  const packedNodes = graph.nodes.map((node, index) => {
    const parsed = PARSED_FLAGS[node.parsed];
    const flags = (node.ownership === "external" ? 1 : 0)
      | (node.exported ? 2 : 0)
      | (node.entry ? 4 : 0)
      | (parsed << 3)
      | (node.boundary ? 32 : 0);
    return [
      index,
      addToPool(languages, node.lang),
      addToPool(kinds, node.kind),
      addToPool(names, node.name),
      addToPool(qualnames, node.qualname),
      addToPool(signatures, node.signature),
      addToPool(units, node.unit),
      node.file ? addToPool(files, node.file) : -1,
      node.range[0],
      node.range[2],
      flags,
      node.owner_type ? addToPool(ownerTypes, node.owner_type) : -1,
      node.boundary ? addToPool(boundaries, node.boundary) : -1,
    ];
  });

  const packedEdges = graph.edges.map((edge) => {
    const from = nodeIndexes.get(edge.from);
    const to = nodeIndexes.get(edge.to);
    if (from === undefined || to === undefined) {
      throw new Error(`图包含悬空边: ${edge.from} -> ${edge.to}`);
    }
    return [
      from,
      to,
      addToPool(edgeKinds, edge.kind),
      addToPool(confidences, edge.confidence),
      edge.site ? addToPool(files, edge.site.file) : -1,
      edge.site?.line ?? 0,
      edge.note ? addToPool(notes, edge.note) : -1,
      edge.source ? addToPool(sources, edge.source) : -1,
    ];
  });

  const packageIndexes = new Map<string, number>();
  const entryCounts = new Map<string, number>();
  graph.nodes.forEach((node, index) => {
    if (node.kind === "package" && !packageIndexes.has(node.qualname)) {
      packageIndexes.set(node.qualname, index);
    }
    if (node.entry) entryCounts.set(node.unit, (entryCounts.get(node.unit) ?? 0) + 1);
  });
  const packedUnits = units.values.map((unit, index) => [
    index,
    unit,
    packageIndexes.get(unit) ?? -1,
    entryCounts.get(unit) ?? 0,
  ]);

  return {
    v: 1,
    files: files.values,
    units: packedUnits,
    nodes: packedNodes,
    edges: packedEdges,
    pools: {
      languages: languages.values,
      boundaries: boundaries.values,
      kinds: kinds.values,
      edgeKinds: edgeKinds.values,
      confidences: confidences.values,
      names: names.values,
      qualnames: qualnames.values,
      signatures: signatures.values,
      ownerTypes: ownerTypes.values,
      notes: notes.values,
      sources: sources.values,
    },
    meta: {
      milestone: graph.milestone,
      rootName: graph.rootName,
      stats: graph.stats,
      failures: graph.failures ?? [],
      parameters: graph.parameters,
      generatedAt: new Date().toISOString(),
    },
  };
}

export function gzipGraphForHtml(graph: DependencyGraph): string {
  const packed = packDependencyGraph(graph);
  return gzipSync(JSON.stringify(packed), { level: 9 }).toString("base64");
}
