import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { discoverRustFiles, type DiscoveredFile } from "../core/discovery";
import { FileRustCache } from "../core/storage";
import type { AnalysisFailure, AnalyzeProgress, DepGraphEdge, DepGraphNode } from "../core/types";
import { buildCargoGraph, cargoFingerprint, type CargoWorkspace } from "./cargo";
import { detectRustAnalyzerRuntime, RustAnalyzerClient } from "./rust-analyzer";
import { buildRustEdges, buildRustNodes, createRustNodeIndex, normalizeRustOutgoingCalls, type RustOutgoingCalls } from "./rust-ir";
import type { PyrightSymbol } from "./pyright";
import { annotatePyO3Exports, extractPyO3Exports, type PyO3Exports } from "./pyo3";

export const RUST_EXTRACTOR_VERSION = "m2-review-3";

export interface RustFileResult {
  relpath: string;
  symbols: PyrightSymbol[];
  functionCalls: RustOutgoingCalls[];
  pyo3Exports: PyO3Exports;
  analysisError: { message: string; line: number } | null;
}

export interface CachedRustFile extends RustFileResult {
  contentHash: string;
  extractorVersion: string;
  rustAnalyzerVersion: string;
  environmentHash: string;
}

export interface RustAnalysisOptions {
  storageDir: string;
  useCache: boolean;
  progressOffset: number;
  progressTotal: number;
  rustAnalyzerExecutable?: string;
  rustAnalyzerArgs?: string[];
  signal?: AbortSignal;
  onProgress?: (event: AnalyzeProgress) => void;
  onLog: (message: string) => void;
}

export interface RustAnalysisResult {
  nodes: DepGraphNode[];
  edges: DepGraphEdge[];
  failures: AnalysisFailure[];
  files: number;
  cacheHits: number;
  cacheMisses: number;
  analyzerVersion?: string;
}

function callableSymbols(symbols: PyrightSymbol[]): PyrightSymbol[] {
  return symbols.flatMap((symbol) => [
    ...symbol.kind === 6 || symbol.kind === 9 || symbol.kind === 12 ? [symbol] : [],
    ...callableSymbols(symbol.children ?? []),
  ]);
}

function rustModule(file: DiscoveredFile, cargo: CargoWorkspace, failed: boolean): DepGraphNode {
  const candidates = cargo.targets.map((target) => {
    const directory = target.rootFile.split("/").slice(0, -1).join("/");
    const matches = file.relpath === target.rootFile || (directory ? file.relpath.startsWith(`${directory}/`) : true);
    return { target, directory, matches };
  }).filter((candidate) => candidate.matches)
    .sort((left, right) => right.directory.length - left.directory.length || Number(right.target.kind === "lib") - Number(left.target.kind === "lib"));
  const { target, directory } = candidates[0] ?? { target: cargo.targets[0], directory: "" };
  if (!target) throw new Error(`Rust 文件不属于 Cargo target: ${file.relpath}`);
  const relative = file.relpath === target.rootFile
    ? ""
    : file.relpath.slice(directory ? directory.length + 1 : 0).replace(/\.rs$/, "");
  const parts = relative.split("/").filter((part) => part && part !== "mod");
  const rootName = target.name.replaceAll("-", "_");
  const qualname = [rootName, ...parts].join("::");
  return {
    id: `rs:${file.relpath}:module:1`,
    lang: "rs",
    kind: "module",
    name: qualname.split("::").at(-1)!,
    qualname,
    signature: "",
    unit: target.name,
    owner_type: null,
    file: file.relpath,
    range: [1, 0, 1, 0],
    ownership: "first_party",
    parsed: failed ? "failed" : "full",
    exported: true,
    entry: target.kind === "bin" && file.relpath === target.rootFile,
    boundary: null,
  };
}

function failedResult(file: DiscoveredFile, error: unknown): RustFileResult {
  return {
    relpath: file.relpath,
    symbols: [],
    functionCalls: [],
    pyo3Exports: { functions: [], modules: [] },
    analysisError: { message: error instanceof Error ? error.message : String(error), line: 1 },
  };
}

export async function analyzeRustWorkspace(
  root: string,
  cargo: CargoWorkspace,
  options: RustAnalysisOptions,
): Promise<RustAnalysisResult> {
  const files = discoverRustFiles(root);
  const cache = new FileRustCache(options.storageDir);
  const environmentHash = cargoFingerprint(cargo, options.rustAnalyzerArgs);
  if (options.useCache) await cache.initialize();
  let client: RustAnalyzerClient | null = null;
  const results = new Map<string, RustFileResult>();
  let cacheHits = 0;
  try {
    try {
      const runtime = await detectRustAnalyzerRuntime(options.rustAnalyzerExecutable, options.rustAnalyzerArgs);
      client = await RustAnalyzerClient.create(root, runtime, { signal: options.signal });
      options.onLog(`rust-analyzer LSP 握手成功 · ${client.version} · ${runtime.executable}`);
    } catch (error) {
      options.onLog(`Rust 工作区分析失败: ${error instanceof Error ? error.message : String(error)}`);
      for (const file of files) results.set(file.relpath, failedResult(file, error));
    }

    const pending: Array<{ file: DiscoveredFile; contentHash: string; index: number }> = [];
    if (client) {
      for (const [index, file] of files.entries()) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("分析已取消");
        const contents = await readFile(file.absolutePath);
        const contentHash = createHash("sha256").update(contents).digest("hex");
        const cached = options.useCache
          ? await cache.read(contentHash, RUST_EXTRACTOR_VERSION, client.version, environmentHash)
          : null;
        if (cached) {
          cacheHits += 1;
          results.set(file.relpath, { ...cached, relpath: file.relpath });
          options.onProgress?.({ type: "file", file: file.relpath, index: options.progressOffset + index + 1, total: options.progressTotal, cached: true });
        } else {
          pending.push({ file, contentHash, index });
        }
      }

      for (const item of pending) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("分析已取消");
        let result: RustFileResult;
        try {
          const contents = await readFile(item.file.absolutePath, "utf8");
          await client.openFile(item.file, contents);
          const symbols = await client.symbols(item.file);
          const functionCalls: RustOutgoingCalls[] = [];
          for (const symbol of callableSymbols(symbols)) {
            functionCalls.push({ source: symbol, calls: await client.outgoingCalls(item.file, symbol) });
          }
          const pyo3Exports = extractPyO3Exports(contents, symbols);
          result = {
            relpath: item.file.relpath,
            symbols,
            functionCalls: normalizeRustOutgoingCalls(root, functionCalls),
            pyo3Exports: {
              ...pyo3Exports,
              functions: pyo3Exports.functions.map((exported) => ({ ...exported, file: item.file.relpath })),
            },
            analysisError: null,
          };
          if (options.useCache) {
            await cache.write({
              ...result,
              contentHash: item.contentHash,
              extractorVersion: RUST_EXTRACTOR_VERSION,
              rustAnalyzerVersion: client.version,
              environmentHash,
            });
          }
        } catch (error) {
          result = failedResult(item.file, error);
          options.onLog(`单文件 Rust 分析失败 ${item.file.relpath}: ${result.analysisError!.message}`);
        }
        results.set(item.file.relpath, result);
        options.onProgress?.({
          type: "file",
          file: item.file.relpath,
          index: options.progressOffset + item.index + 1,
          total: options.progressTotal,
          cached: false,
        });
        options.onLog(`Rust 索引进度 ${item.index + 1}/${files.length} · ${item.file.relpath}`);
      }
    }
  } finally {
    await client?.dispose();
  }

  const records = files.map((file) => ({ file, result: results.get(file.relpath)! }));
  const modules = records.map(({ file, result }) => rustModule(file, cargo, Boolean(result.analysisError)));
  const exportsByCrate = new Map<string, PyO3Exports>();
  for (const { file, result } of records) {
    const unit = rustModule(file, cargo, false).unit;
    const exports = exportsByCrate.get(unit) ?? { functions: [], modules: [] };
    exports.functions.push(...result.pyo3Exports.functions);
    exports.modules = [...new Set([...exports.modules, ...result.pyo3Exports.modules])];
    exportsByCrate.set(unit, exports);
  }
  const functions = records.flatMap(({ file, result }) => {
    const module = rustModule(file, cargo, false);
    return annotatePyO3Exports(buildRustNodes(module, result.symbols), exportsByCrate.get(module.unit) ?? { functions: [], modules: [] }, module.unit.replaceAll("-", "_"));
  });
  const externalNodes: DepGraphNode[] = [];
  const nodeIndex = createRustNodeIndex(functions);
  const edges: DepGraphEdge[] = [];
  for (const { file, result } of records) {
    edges.push(...buildRustEdges(root, rustModule(file, cargo, false), functions, result.functionCalls, externalNodes, nodeIndex));
  }
  const failures = records.flatMap(({ file, result }) => result.analysisError
    ? [{ file: file.relpath, ...result.analysisError, stage: "rust-analyzer" as const }]
    : []);
  const crateGraph = buildCargoGraph(cargo);
  return {
    nodes: [...crateGraph.nodes, ...modules, ...functions, ...externalNodes],
    edges: [...crateGraph.edges, ...edges],
    failures,
    files: files.length,
    cacheHits,
    cacheMisses: files.length - cacheHits,
    analyzerVersion: client?.version,
  };
}
