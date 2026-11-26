import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toPosixPath } from "../core/discovery";
import type { DepGraphEdge, DepGraphNode } from "../core/types";
import type { AstReference } from "./python-ast";
import type { OutgoingCall, PyrightSymbol } from "./pyright";

export interface FileOutgoingCalls {
  source: PyrightSymbol;
  calls: OutgoingCall[];
}

function symbolKind(kind: number): "function" | "method" | "type" | null {
  if (kind === 5 || kind === 11) return "type";
  if (kind === 6 || kind === 9) return "method";
  if (kind === 12) return "function";
  return null;
}

function identityLine(node: DepGraphNode): number {
  return Number(node.id.split(":").at(-1));
}

export function buildFunctionNodes(
  module: DepGraphNode,
  symbols: PyrightSymbol[],
  signatures: Record<number, string> = {},
): DepGraphNode[] {
  const nodes: DepGraphNode[] = [];
  const visit = (symbol: PyrightSymbol, parents: string[], ownerType: string | null): void => {
    const kind = symbolKind(symbol.kind);
    const startLine = symbol.selectionRange.start.line + 1;
    if (kind) {
      const path = [...parents, symbol.name];
      nodes.push({
        id: `py:${module.file}:${kind}:${startLine}`,
        lang: "py",
        kind,
        name: symbol.name,
        qualname: `${module.qualname}.${path.join(".")}`,
        signature: signatures[startLine] ?? symbol.detail ?? "",
        unit: module.unit,
        owner_type: kind === "method" ? ownerType : null,
        file: module.file,
        range: [symbol.range.start.line + 1, symbol.range.start.character, symbol.range.end.line + 1, symbol.range.end.character],
        ownership: "first_party",
        parsed: module.parsed,
        exported: !symbol.name.startsWith("_"),
        entry: false,
        boundary: null,
      });
      const nextOwner = kind === "type" ? symbol.name : ownerType;
      for (const child of symbol.children ?? []) visit(child, path, nextOwner);
      return;
    }
    for (const child of symbol.children ?? []) visit(child, [...parents, symbol.name], ownerType);
  };
  for (const symbol of symbols) visit(symbol, [], null);
  return nodes;
}

function targetFile(uri: string, root: string, fallback: string): string {
  const absolute = toPosixPath(fileURLToPath(uri));
  const rootPath = toPosixPath(resolve(root)).replace(/\/$/, "");
  if (absolute === rootPath) return fallback;
  if (absolute.startsWith(`${rootPath}/`)) return absolute.slice(rootPath.length + 1);
  if (absolute.endsWith(`/${fallback}`)) return fallback;
  return toPosixPath(relative(rootPath, absolute));
}

function externalNode(name: string): DepGraphNode {
  return {
    id: `py:@external-function/${name}:extern:0`,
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
}

export function buildFunctionEdges(
  root: string,
  module: DepGraphNode,
  nodes: DepGraphNode[],
  calls: FileOutgoingCalls[],
  references: AstReference[],
  externalNodes: DepGraphNode[] = [],
): DepGraphEdge[] {
  const edges: DepGraphEdge[] = [];
  const keys = new Set<string>();
  const add = (from: string, to: string, kind: "call" | "reference", line: number, confidence: "exact" | "possible", note: string | null): void => {
    const key = `${from}\u0000${to}\u0000${kind}\u0000${line}`;
    if (keys.has(key)) return;
    keys.add(key);
    edges.push({ from, to, kind, confidence, site: { file: module.file, line }, note, source: kind === "call" ? "pyright" : "python-ast" });
  };
  const byLocation = new Map(nodes.map((node) => [`${node.file}:${identityLine(node)}`, node]));
  const sourceNode = (symbol: PyrightSymbol): DepGraphNode | undefined =>
    byLocation.get(`${module.file}:${symbol.selectionRange.start.line + 1}`);

  for (const record of calls) {
    const source = sourceNode(record.source);
    if (!source) continue;
    for (const call of record.calls) {
      const file = targetFile(call.to.uri, root, module.file);
      const direct = byLocation.get(`${file}:${call.to.selectionRange.start.line + 1}`);
      const sameFile = nodes.filter((node) => node.file === file && node.kind !== "type" && node.name === call.to.name);
      const renamed = nodes.filter((node) => node.kind !== "type" && node.name === call.to.name);
      let targets = direct ? [direct] : sameFile.length > 0 ? sameFile : renamed;
      let confidence: "exact" | "possible" = direct || sameFile.length === 1 ? "exact" : "possible";
      if (targets.length > 1) confidence = "possible";
      if (targets.length === 0) {
        let external = externalNodes.find((node) => node.name === call.to.name);
        if (!external) {
          external = externalNode(call.to.name);
          externalNodes.push(external);
        }
        targets = [external];
        confidence = "exact";
      }
      const line = call.fromRanges[0] ? call.fromRanges[0].start.line + 1 : source.range[0];
      for (let target of targets) {
        if (target.kind === "type") {
          target = nodes.find((node) => node.file === target!.file && node.owner_type === target!.name && node.name === "__init__") ?? target;
        }
        add(source.id, target.id, "call", line, confidence, confidence === "possible" ? "按稳定函数身份重新匹配候选" : null);
      }
    }
  }

  for (const reference of references) {
    const scopeName = reference.scope.join(".");
    const source = reference.scope.length === 0 ? module : nodes.find((node) => node.qualname === `${module.qualname}.${scopeName}`);
    if (!source) continue;
    const dotted = reference.name.includes(".") && !reference.name.startsWith("self.");
    const name = reference.name.split(".").at(-1) ?? reference.name;
    let matches = dotted
      ? nodes.filter((node) => node.kind !== "type" && node.qualname.endsWith(reference.name))
      : nodes.filter((node) => node.kind !== "type" && node.name === name);
    if (reference.name.startsWith("self.") && source.owner_type) {
      matches = matches.filter((node) => node.owner_type === source.owner_type);
    }
    if (matches.length === 0) continue;
    const provable = reference.kind === "decorator" || reference.name.startsWith("self.");
    const confidence = provable && matches.length === 1 ? "exact" : "possible";
    const note = confidence === "exact" ? null : `函数引用存在 ${matches.length} 个名称候选，未确认词法绑定`;
    for (const target of matches) add(source.id, target.id, "reference", reference.line, confidence, note);
  }
  return edges;
}
