import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toPosixPath } from "../core/discovery";
import type { DepGraphEdge, DepGraphNode } from "../core/types";
import type { CallHierarchyItem, OutgoingCall, PyrightSymbol } from "./pyright";

export interface RustOutgoingCalls {
  source: PyrightSymbol;
  calls: OutgoingCall[];
  fromCache?: boolean;
}

export interface RustNodeIndex {
  byLocation: Map<string, DepGraphNode>;
  byModuleName: Map<string, DepGraphNode[]>;
  byName: Map<string, DepGraphNode[]>;
}

function symbolKind(kind: number): "function" | "method" | "type" | null {
  if (kind === 5 || kind === 10 || kind === 11 || kind === 23) return "type";
  if (kind === 6 || kind === 9) return "method";
  if (kind === 12) return "function";
  return null;
}

function identityLine(node: DepGraphNode): number {
  return Number(node.id.split(":").at(-1));
}

function modulePath(file: string): string {
  return file.replace(/\.rs$/, "").replace(/\/mod$/, "");
}

function pushIndex(index: Map<string, DepGraphNode[]>, key: string, node: DepGraphNode): void {
  const nodes = index.get(key) ?? [];
  nodes.push(node);
  index.set(key, nodes);
}

export function createRustNodeIndex(nodes: DepGraphNode[]): RustNodeIndex {
  const byLocation = new Map<string, DepGraphNode>();
  const byModuleName = new Map<string, DepGraphNode[]>();
  const byName = new Map<string, DepGraphNode[]>();
  for (const node of nodes) {
    byLocation.set(`${node.file}:${identityLine(node)}`, node);
    if (node.kind === "type") continue;
    pushIndex(byModuleName, `${modulePath(node.file)}\0${node.name}`, node);
    pushIndex(byName, node.name, node);
  }
  return { byLocation, byModuleName, byName };
}

export function buildRustNodes(module: DepGraphNode, symbols: PyrightSymbol[]): DepGraphNode[] {
  const nodes: DepGraphNode[] = [];
  const visit = (symbol: PyrightSymbol, parents: string[], ownerType: string | null): void => {
    if (symbol.kind === 19 && symbol.name.startsWith("impl ")) {
      const implOwner = symbol.name.slice(5).split(" for ").at(-1)!;
      for (const child of symbol.children ?? []) visit(child, [...parents, implOwner], implOwner);
      return;
    }
    const kind = symbolKind(symbol.kind);
    const startLine = symbol.selectionRange.start.line + 1;
    if (kind) {
      const path = [...parents, symbol.name];
      nodes.push({
        id: `rs:${module.file}:${kind}:${startLine}`,
        lang: "rs",
        kind,
        name: symbol.name,
        qualname: `${module.qualname}::${path.join("::")}`,
        signature: symbol.detail ?? "",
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

function targetFile(uri: string, root: string, fallback: string): string | null {
  if (uri === "external:") return null;
  if (uri.startsWith("project:")) return uri.slice("project:".length);
  const path = relative(resolve(root), fileURLToPath(uri));
  if (path === ".." || path.startsWith("../") || path.startsWith("..\\") || isAbsolute(path)) return null;
  return toPosixPath(path) || fallback;
}

export function normalizeRustOutgoingCalls(root: string, records: RustOutgoingCalls[]): RustOutgoingCalls[] {
  return records.map((record) => ({
    source: record.source,
    calls: record.calls.map((call) => {
      const path = relative(resolve(root), fileURLToPath(call.to.uri));
      const external = path === ".." || path.startsWith("../") || path.startsWith("..\\") || isAbsolute(path);
      return {
        ...call,
        to: { ...call.to, uri: external ? "external:" : `project:${toPosixPath(path)}` },
      };
    }),
  }));
}

function externalNode(name: string): DepGraphNode {
  return {
    id: `rs:@external-function/${name}:extern:0`,
    lang: "rs",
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

function signatureMatches(call: CallHierarchyItem, node: DepGraphNode): boolean {
  if (!call.detail) return true;
  return call.detail.replace(/^(?:pub(?:\([^)]*\))?\s+)?fn\s+[^\s(]+/, "fn") === node.signature;
}

export function buildRustEdges(
  root: string,
  module: DepGraphNode,
  nodes: DepGraphNode[],
  calls: RustOutgoingCalls[],
  externalNodes: DepGraphNode[] = [],
  index: RustNodeIndex = createRustNodeIndex(nodes),
): DepGraphEdge[] {
  const edges: DepGraphEdge[] = [];
  const keys = new Set<string>();
  const sourceNode = (symbol: PyrightSymbol): DepGraphNode | undefined => {
    const node = index.byLocation.get(`${module.file}:${symbol.selectionRange.start.line + 1}`);
    return node?.name === symbol.name ? node : undefined;
  };
  const add = (from: string, to: string, line: number, confidence: "exact" | "possible", note?: string): void => {
    const key = `${from}\0${to}\0${line}`;
    if (keys.has(key)) return;
    keys.add(key);
    edges.push({ from, to, kind: "call", confidence, site: { file: module.file, line }, note: note ?? (confidence === "possible" ? "按稳定函数身份重新匹配候选" : null), source: "rust-analyzer" });
  };

  for (const record of calls) {
    const source = sourceNode(record.source);
    if (!source) continue;
    for (const call of record.calls) {
      const file = targetFile(call.to.uri, root, module.file);
      const located = file === null ? undefined : index.byLocation.get(`${file}:${call.to.selectionRange.start.line + 1}`);
      const direct = located?.name === call.to.name ? located : undefined;
      const sameFile = file === null ? [] : index.byModuleName.get(`${modulePath(file)}\0${call.to.name}`) ?? [];
      const renamed = file === null ? [] : index.byName.get(call.to.name) ?? [];
      let targets = direct ? [direct] : sameFile.length > 0 ? sameFile : renamed;
      let confidence: "exact" | "possible" = direct || (record.fromCache === true && sameFile.length === 1 && signatureMatches(call.to, sameFile[0])) ? "exact" : "possible";
      if (targets.length > 1) confidence = "possible";
      let note: string | undefined;
      if (targets.length === 0 && file !== null) {
        const unresolved: DepGraphNode = {
          id: `rs:${file}:function:${call.to.selectionRange.start.line + 1}`,
          lang: "rs",
          kind: "function",
          name: call.to.name,
          qualname: call.to.name,
          signature: call.to.detail ?? "",
          unit: module.unit,
          owner_type: null,
          file,
          range: [call.to.selectionRange.start.line + 1, 0, call.to.selectionRange.start.line + 1, 0],
          ownership: "first_party",
          parsed: "failed",
          exported: true,
          entry: false,
          boundary: null,
        };
        const existing = externalNodes.find((node) => node.id === unresolved.id);
        if (!existing) externalNodes.push(unresolved);
        targets = [existing ?? unresolved];
        confidence = "possible";
        note = "项目内目标未解析，可能由宏、条件编译或分析失败造成";
      } else if (targets.length === 0) {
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
        add(source.id, target.id, line, confidence, note);
      }
    }
  }
  return edges;
}
