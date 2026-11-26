import type { DiscoveredFile } from "../core/discovery";
import type { DepGraphEdge, DepGraphNode } from "../core/types";
import type { AstImport } from "./python-ast";
import type { PyrightSymbol } from "./pyright";

export interface PyO3Exports {
  functions: Array<{ rustName: string; exportName: string; line: number; file?: string }>;
  modules: string[];
}

export interface AstNativeCall {
  name: string;
  line: number;
  scope: string[];
}

export interface PythonNativeSource {
  file: DiscoveredFile;
  module: DepGraphNode;
  nodes: DepGraphNode[];
  imports: AstImport[];
  calls: AstNativeCall[];
}

function attributeBefore(source: string, symbol: PyrightSymbol, attribute: "pyfunction" | "pymodule"): string | null {
  let offset = 0;
  for (let line = 0; line < symbol.selectionRange.start.line; line += 1) {
    const newline = source.indexOf("\n", offset);
    if (newline < 0) return null;
    offset = newline + 1;
  }
  const prefix = source.slice(0, offset + symbol.selectionRange.end.character);
  const name = symbol.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declaration = new RegExp(`\\bfn\\s+${name}\\s*$`).exec(prefix);
  if (!declaration) return null;
  const header = prefix.slice(0, declaration.index);
  const pattern = new RegExp(String.raw`#\s*\[\s*(?:pyo3\s*::\s*)?${attribute}\b([^\]]*)\]\s*(?:(?:#\s*\[[^\]]*\]|//[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)\s*)*(?:(?:pub(?:\s*\([^)]*\))?|async|unsafe|extern\s+"[^"]*")\s+)*$`);
  return pattern.exec(header)?.[0] ?? null;
}

function exportName(attribute: string, fallback: string): string | null {
  const literal = /\bname\s*=\s*("(?:\\.|[^"\\])*")/.exec(attribute)?.[1];
  if (!literal) return /\bname\s*=/.test(attribute) ? null : fallback;
  try {
    return JSON.parse(literal) as string;
  } catch {
    return null;
  }
}

export function extractPyO3Exports(source: string, symbols: PyrightSymbol[]): PyO3Exports {
  const exports: PyO3Exports = { functions: [], modules: [] };
  const visit = (symbol: PyrightSymbol): void => {
    if (symbol.kind === 2) {
      for (const child of symbol.children ?? []) visit(child);
      return;
    }
    if (symbol.kind !== 12) return;
    const module = attributeBefore(source, symbol, "pymodule");
    if (module) {
      const name = exportName(module, symbol.name);
      if (name !== null) exports.modules.push(name);
    }
    const pyfunction = attributeBefore(source, symbol, "pyfunction");
    if (pyfunction) {
      const name = exportName(pyfunction, symbol.name);
      if (name !== null) {
        exports.functions.push({ rustName: symbol.name, exportName: name, line: symbol.selectionRange.start.line + 1 });
      }
    }
  };
  for (const symbol of symbols) visit(symbol);
  return exports;
}

export function annotatePyO3Exports(
  nodes: DepGraphNode[],
  exports: PyO3Exports,
  defaultModule: string,
): DepGraphNode[] {
  const pythonModule = exports.modules.length <= 1 ? exports.modules[0] ?? defaultModule : null;
  return nodes.map((node) => {
    const exported = exports.functions.find((item) =>
      item.rustName === node.name && item.line === Number(node.id.split(":").at(-1)) && (!item.file || item.file === node.file)
    );
    if (node.lang !== "rs" || node.kind !== "function" || node.owner_type !== null || !exported) return node;
    return {
      ...node,
      boundary: "pyo3",
      ...(pythonModule ? { pythonExport: { module: pythonModule, name: exported.exportName } } : {}),
    };
  });
}

interface ImportBinding {
  alias: string;
  module: string;
  exportName?: string;
}

function importBindings(imports: AstImport[]): ImportBinding[] {
  return imports.flatMap((record) => {
    if (record.level !== 0) return [];
    if (record.kind === "import") {
      return record.names.map((name) => ({
        alias: name.asname ?? name.name.split(".")[0],
        module: name.name,
      }));
    }
    return record.names.flatMap((name) => name.name === "*" ? [] : [{
      alias: name.asname ?? name.name,
      module: record.module ?? "",
      exportName: name.name,
    }]);
  });
}

export function resolvePyO3Bridges(
  pythonNodes: DepGraphNode[],
  rustNodes: DepGraphNode[],
  nativeSources: PythonNativeSource[] = [],
): DepGraphEdge[] {
  const edges: DepGraphEdge[] = [];
  const exportedRust = rustNodes.filter((rust) => rust.lang === "rs" && rust.kind === "function" && rust.owner_type === null);
  const add = (from: string, rust: DepGraphNode, confidence: "exact" | "possible" | "heuristic", note: string, file: string | null, line: number): void => {
    if (edges.some((edge) => edge.from === from && edge.to === rust.id)) return;
    edges.push({ from, to: rust.id, kind: "call", confidence, site: file === null ? null : { file, line }, note, source: "pyo3" });
  };

  for (const python of pythonNodes) {
    if (python.lang !== "py" || python.kind !== "function" || python.owner_type !== null) continue;
    const attributed = exportedRust.filter((rust) => `${rust.pythonExport?.module}.${rust.pythonExport?.name}` === python.qualname);
    const candidates = attributed.length > 0 ? attributed : exportedRust.filter((rust) =>
      !rust.pythonExport && rust.unit.replaceAll("-", "_") === python.unit && rust.name === python.name
      && python.qualname === `${python.unit}.${python.name}`
    );
    const confidence = attributed.length === 0 ? "heuristic" : attributed.length === 1 ? "exact" : "possible";
    const note = attributed.length === 0
      ? "仅按 crate 与函数名称匹配，未确认 PyO3 导出"
      : attributed.length === 1
        ? `PyO3 #[pyfunction] 导出 ${python.qualname}`
        : "PyO3 导出属性匹配到多个候选";
    for (const rust of candidates) add(python.id, rust, confidence, note, null, 0);
  }

  for (const source of nativeSources) {
    const bindings = importBindings(source.imports);
    for (const call of source.calls) {
      for (const binding of bindings) {
        const exportName = binding.exportName ?? (call.name.startsWith(`${binding.alias}.`) ? call.name.slice(binding.alias.length + 1) : "");
        if (!exportName || (binding.exportName ? call.name !== binding.alias : !call.name.startsWith(`${binding.alias}.`))) continue;
        const targets = exportedRust.filter((rust) => rust.pythonExport?.module === binding.module && rust.pythonExport.name === exportName);
        const from = call.scope.length === 0
          ? source.module
          : source.nodes.find((node) => node.qualname === `${source.module.qualname}.${call.scope.join(".")}`);
        if (!from) continue;
        for (const rust of targets) {
          add(from.id, rust, targets.length === 1 ? "exact" : "possible", `Python import ${binding.module} 连接 PyO3 #[pyfunction] ${binding.module}.${exportName}`, source.file.relpath, call.line);
        }
      }
    }
  }
  return edges;
}
