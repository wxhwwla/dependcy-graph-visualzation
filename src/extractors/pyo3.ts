import type { DepGraphEdge, DepGraphNode } from "../core/types";
import type { PyrightSymbol } from "./pyright";

export interface PyO3Exports {
  functions: Array<{ rustName: string; exportName: string; line: number }>;
  modules: string[];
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

function exportName(attribute: string, fallback: string): string {
  const literal = /\bname\s*=\s*("(?:\\.|[^"\\])*")/.exec(attribute)?.[1];
  if (!literal) return fallback;
  try {
    return JSON.parse(literal) as string;
  } catch {
    return fallback;
  }
}

export function extractPyO3Exports(source: string, symbols: PyrightSymbol[]): PyO3Exports {
  const exports: PyO3Exports = { functions: [], modules: [] };
  for (const symbol of symbols) {
    if (symbol.kind !== 12) continue;
    const module = attributeBefore(source, symbol, "pymodule");
    if (module) exports.modules.push(exportName(module, symbol.name));
    const pyfunction = attributeBefore(source, symbol, "pyfunction");
    if (pyfunction) {
      exports.functions.push({
        rustName: symbol.name,
        exportName: exportName(pyfunction, symbol.name),
        line: symbol.selectionRange.start.line + 1,
      });
    }
  }
  return exports;
}

export function annotatePyO3Exports(
  nodes: DepGraphNode[],
  exports: PyO3Exports,
  defaultModule: string,
): DepGraphNode[] {
  const pythonModule = exports.modules.length <= 1 ? exports.modules[0] ?? defaultModule : null;
  return nodes.map((node) => {
    const exported = exports.functions.find((item) => item.rustName === node.name && item.line === Number(node.id.split(":").at(-1)));
    if (node.lang !== "rs" || node.kind !== "function" || node.owner_type !== null || !exported) return node;
    return {
      ...node,
      boundary: "pyo3",
      ...(pythonModule ? { pythonExport: { module: pythonModule, name: exported.exportName } } : {}),
    };
  });
}

export function resolvePyO3Bridges(pythonNodes: DepGraphNode[], rustNodes: DepGraphNode[]): DepGraphEdge[] {
  const edges: DepGraphEdge[] = [];
  for (const python of pythonNodes) {
    if (python.lang !== "py" || python.kind !== "function" || python.owner_type !== null) continue;
    const attributed = rustNodes.filter((rust) =>
      rust.lang === "rs" && rust.kind === "function" && rust.owner_type === null
      && rust.pythonExport?.module === python.unit && rust.pythonExport.name === python.name
    );
    const candidates = attributed.length > 0 ? attributed : rustNodes.filter((rust) =>
      rust.lang === "rs" && rust.kind === "function" && rust.owner_type === null
      && rust.unit.replaceAll("-", "_") === python.unit && rust.name === python.name
    );
    const confidence = attributed.length === 0 ? "heuristic" : attributed.length === 1 ? "exact" : "possible";
    const note = attributed.length === 0
      ? "仅按 crate 与函数名称匹配，未确认 PyO3 导出"
      : attributed.length === 1
        ? `PyO3 #[pyfunction] 导出 ${python.unit}.${python.name}`
        : "PyO3 导出属性匹配到多个候选";
    for (const rust of candidates) {
      edges.push({
        from: python.id,
        to: rust.id,
        kind: "call",
        confidence,
        site: null,
        note,
        source: "pyo3",
      });
    }
  }
  return edges;
}
