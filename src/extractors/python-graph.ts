import { basename } from "node:path";
import { discoverPythonFiles, EXCLUDED_DIRECTORIES, type DiscoveredFile } from "../core/discovery";
import type {
  DependencyGraph,
  DepGraphEdge,
  DepGraphNode,
  Extractor,
  Unit,
} from "../core/types";
import type { FileAstResult } from "./python-ast";
import { PYTHON_EXTRACTOR_VERSION } from "./python-ast";

export interface PythonSourceRecord {
  file: DiscoveredFile;
  ast: FileAstResult;
}

interface ModuleInfo {
  node: DepGraphNode;
  aliases: string[];
  primaryName: string;
  packageParts: string[];
}

interface ModuleMatch {
  module: ModuleInfo;
  canonical: boolean;
}

interface ResolvedTarget {
  matches: ModuleMatch[];
  requestedName: string;
}

function moduleNames(relpath: string, rootName: string, rootIsPackage: boolean): {
  aliases: string[];
  primaryName: string;
  packageParts: string[];
  isPackage: boolean;
} {
  const withoutExtension = relpath.replace(/\.(?:py|pyi)$/, "");
  const parts = withoutExtension.split("/").filter(Boolean);
  const isPackage = parts.at(-1) === "__init__";
  if (isPackage) parts.pop();
  if (parts.length === 0) parts.push(rootName);

  const sourceRootIndexes = parts
    .map((part, index) => (part === "src" || part === "python" ? index : -1))
    .filter((index) => index >= 0 && index < parts.length - 1);
  const primaryParts = rootIsPackage
    ? relpath === "__init__.py" || relpath === "__init__.pyi" ? [rootName] : [rootName, ...parts]
    : sourceRootIndexes.length > 0
      ? parts.slice(sourceRootIndexes.at(-1)! + 1)
      : parts;
  const aliases = new Set<string>([primaryParts.join(".")]);
  for (let index = 0; index < parts.length; index += 1) {
    aliases.add(parts.slice(index).join("."));
  }

  return {
    aliases: [...aliases].filter(Boolean),
    primaryName: primaryParts.join("."),
    packageParts: isPackage ? primaryParts : primaryParts.slice(0, -1),
    isPackage,
  };
}

function createModuleInfo(record: PythonSourceRecord, rootName: string, rootIsPackage: boolean): ModuleInfo {
  const names = moduleNames(record.file.relpath, rootName, rootIsPackage);
  const name = names.primaryName.split(".").at(-1) ?? names.primaryName;
  const node: DepGraphNode = {
    id: `py:${record.file.relpath}:${names.isPackage ? "package" : "module"}:1`,
    lang: "py",
    kind: names.isPackage ? "package" : "module",
    name,
    qualname: names.primaryName,
    signature: "",
    unit: names.primaryName.split(".")[0] ?? names.primaryName,
    owner_type: null,
    file: record.file.relpath,
    range: [1, 0, 1, 0],
    ownership: "first_party",
    parsed: record.ast.error ? "failed" : record.file.relpath.endsWith(".pyi") ? "boundary" : "full",
    exported: !name.startsWith("_"),
    entry: record.ast.entry,
    boundary: null,
  };
  return { node, aliases: names.aliases, primaryName: names.primaryName, packageParts: names.packageParts };
}

function resolveName(index: Map<string, ModuleMatch[]>, name: string): ModuleMatch[] {
  return name ? index.get(name) ?? [] : [];
}

export function buildPythonDependencyGraph(
  root: string,
  records: PythonSourceRecord[],
  pythonVersion: string,
): DependencyGraph {
  const rootName = basename(root) || "project";
  const rootIsPackage = records.some((record) =>
    record.file.relpath === "__init__.py" || record.file.relpath === "__init__.pyi"
  );
  const modules = records.map((record) => createModuleInfo(record, rootName, rootIsPackage));
  const index = new Map<string, ModuleMatch[]>();
  for (const module of modules) {
    for (const alias of module.aliases) {
      const matches = index.get(alias) ?? [];
      matches.push({ module, canonical: alias === module.primaryName });
      index.set(alias, matches);
    }
  }

  const nodes: DepGraphNode[] = modules.map((module) => module.node);
  const edges: DepGraphEdge[] = [];
  const externalNodes = new Map<string, DepGraphNode>();
  const edgeKeys = new Set<string>();

  const getExternal = (qualifiedName: string): DepGraphNode => {
    const name = qualifiedName.replace(/^\.+/, "").split(".")[0] || qualifiedName || "<unresolved>";
    const existing = externalNodes.get(name);
    if (existing) return existing;
    const external: DepGraphNode = {
      id: `py:@external/${name}:extern:0`,
      lang: "py",
      kind: "extern",
      name,
      qualname: name,
      signature: "",
      unit: name,
      owner_type: null,
      file: "",
      range: [0, 0, 0, 0],
      ownership: "external",
      parsed: "none",
      exported: true,
      entry: false,
      boundary: null,
    };
    externalNodes.set(name, external);
    nodes.push(external);
    return external;
  };

  const addEdge = (
    source: ModuleInfo,
    target: DepGraphNode,
    line: number,
    confidence: "exact" | "possible" | "heuristic",
    note: string | null,
  ): void => {
    if (source.node.id === target.id) return;
    const key = `${source.node.id}\u0000${target.id}\u0000${line}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({
      from: source.node.id,
      to: target.id,
      kind: "import",
      confidence,
      site: { file: source.node.file, line },
      note,
      source: "python-ast",
    });
  };

  const addResolved = (
    source: ModuleInfo,
    target: ResolvedTarget,
    line: number,
    allowExternal: boolean,
  ): void => {
    if (target.matches.length > 0) {
      const exact = target.matches.length === 1 && target.matches[0].canonical;
      const confidence = exact ? "exact" : "possible";
      const note = exact
        ? null
        : target.matches.some((match) => match.canonical)
          ? `模块名匹配到 ${target.matches.length} 个候选`
          : `按路径后缀匹配到 ${target.matches.length} 个候选，未确认 Python 源码根`;
      for (const match of target.matches) addEdge(source, match.module.node, line, confidence, note);
      return;
    }
    if (allowExternal) {
      addEdge(
        source,
        getExternal(target.requestedName),
        line,
        "heuristic",
        "项目内未解析到目标，仅按外部包名称推测",
      );
    }
  };

  for (const [recordIndex, source] of modules.entries()) {
    const record = records[recordIndex];
    for (const importRecord of record.ast.imports) {
      if (importRecord.kind === "import") {
        for (const imported of importRecord.names) {
          addResolved(
            source,
            { matches: resolveName(index, imported.name), requestedName: imported.name },
            importRecord.line,
            true,
          );
        }
        continue;
      }

      let baseName = importRecord.module ?? "";
      if (importRecord.level > 0) {
        const parentCount = Math.max(0, source.packageParts.length - (importRecord.level - 1));
        const baseParts = source.packageParts.slice(0, parentCount);
        if (baseName) baseParts.push(...baseName.split("."));
        baseName = baseParts.join(".");
      }

      for (const imported of importRecord.names) {
        const childName = imported.name === "*"
          ? baseName
          : baseName
            ? `${baseName}.${imported.name}`
            : imported.name;
        const childMatches = imported.name === "*" ? [] : resolveName(index, childName);
        if (childMatches.length > 0) {
          addResolved(source, { matches: childMatches, requestedName: childName }, importRecord.line, false);
          continue;
        }
        const baseMatches = resolveName(index, baseName);
        addResolved(
          source,
          { matches: baseMatches, requestedName: baseName || childName },
          importRecord.line,
          importRecord.level === 0,
        );
      }
    }
  }

  nodes.sort((left, right) => left.id.localeCompare(right.id));
  edges.sort((left, right) => {
    const siteOrder = (left.site?.file ?? "").localeCompare(right.site?.file ?? "");
    return siteOrder || (left.site?.line ?? 0) - (right.site?.line ?? 0) || left.to.localeCompare(right.to);
  });

  const files = records.length;
  const failed = records.filter((record) => record.ast.error).length;
  return {
    version: 1,
    milestone: "M0",
    root,
    rootName,
    nodes,
    edges,
    stats: {
      files,
      modules: nodes.filter((node) => node.kind === "module").length,
      packages: nodes.filter((node) => node.kind === "package").length,
      externalPackages: externalNodes.size,
      edges: edges.length,
      entries: nodes.filter((node) => node.entry).length,
      failed,
      parsedCoverage: files === 0 ? 0 : Math.round(((files - failed) / files) * 100),
      edgeCoverage: edges.length === 0
        ? 0
        : Math.round((edges.filter((edge) => edge.confidence === "exact").length / edges.length) * 100),
    },
    parameters: {
      extractorVersion: PYTHON_EXTRACTOR_VERSION,
      pythonVersion,
      platform: process.platform,
      defaultDepth: 6,
      excludedDirectories: [...EXCLUDED_DIRECTORIES],
    },
  };
}

export class PythonExtractor implements Extractor {
  readonly lang = "py" as const;
  private readonly outgoing = new Map<string, DepGraphEdge[]>();

  constructor(readonly graph: DependencyGraph) {
    for (const edge of graph.edges) {
      const targets = this.outgoing.get(edge.from) ?? [];
      targets.push(edge);
      this.outgoing.set(edge.from, targets);
    }
  }

  discover(root: string): Unit[] {
    return discoverPythonFiles(root).map((file) => ({
      id: `py:${file.relpath}`,
      lang: "py" as const,
      name: file.relpath,
      root,
      files: [file.relpath],
    }));
  }

  symbols(unit: Unit): DepGraphNode[] {
    const files = new Set(unit.files);
    return this.graph.nodes.filter((node) => files.has(node.file));
  }

  edges(node: DepGraphNode): DepGraphEdge[] {
    return this.outgoing.get(node.id) ?? [];
  }

  entries(unit: Unit): DepGraphNode[] {
    return this.symbols(unit).filter((node) => node.entry);
  }
}
