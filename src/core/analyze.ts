import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { discoverPythonFiles, discoverRustFiles, type DiscoveredFile } from "./discovery";
import { renderOfflineHtml } from "../renderer/html";
import { BuildLogger, FileAstCache } from "./storage";
import type { AnalysisFailure, AnalyzeOptions, AnalyzeResult } from "./types";
import { discoverCargoWorkspace, type CargoWorkspace } from "../extractors/cargo";
import { analyzeRustWorkspace, RUST_EXTRACTOR_VERSION } from "../extractors/rust-analysis";
import {
  detectPythonRuntime,
  extractPythonAst,
  PYTHON_EXTRACTOR_VERSION,
  type FileAstResult,
} from "../extractors/python-ast";
import { buildPythonDependencyGraph } from "../extractors/python-graph";
import { buildFunctionEdges, buildFunctionNodes } from "../extractors/python-functions";
import { detectPyrightRuntime, PyrightClient, type PyrightSymbol } from "../extractors/pyright";
import { resolvePyO3Bridges } from "../extractors/pyo3";

interface PendingFile {
  file: DiscoveredFile;
  contentHash: string;
  index: number;
}

function isMainModule(relpath: string): boolean {
  return relpath === "__main__.py" || relpath.endsWith("/__main__.py");
}

function rehydrateCachedAst(file: DiscoveredFile, cached: FileAstResult): FileAstResult {
  return {
    ...cached,
    relpath: file.relpath,
    entry: Boolean(cached.mainGuard) || isMainModule(file.relpath),
  };
}

function failedPythonResult(file: DiscoveredFile, message: string): FileAstResult {
  return {
    relpath: file.relpath,
    imports: [],
    references: [],
    nativeCalls: [],
    signatures: {},
    functionSymbols: [],
    functionCalls: [],
    analysisError: { message, line: 1 },
    entry: false,
    mainGuard: false,
    error: { message, line: 1 },
  };
}

function callableSymbols(symbols: PyrightSymbol[]): PyrightSymbol[] {
  return symbols.flatMap((symbol) => [
    ...symbol.kind === 6 || symbol.kind === 9 || symbol.kind === 12 ? [symbol] : [],
    ...callableSymbols(symbol.children ?? []),
  ]);
}

export async function analyze(rootInput: string, options: AnalyzeOptions = {}): Promise<AnalyzeResult> {
  const startedAt = Date.now();
  const root = resolve(rootInput);
  const storageDir = resolve(options.storageDir ?? join(root, ".depgraph"));
  const useCache = options.useCache ?? true;
  let logger: BuildLogger | null = null;
  let pyright: PyrightClient | null = null;

  try {
    const files = discoverPythonFiles(root);
    let cargo: CargoWorkspace | null = null;
    const cargoFailures: AnalysisFailure[] = [];
    try {
      cargo = await discoverCargoWorkspace(root);
      if (cargo?.targets.length === 0) {
        cargoFailures.push({ file: "Cargo.toml", line: 1, message: "Cargo workspace 没有 Rust target", stage: "cargo" });
        cargo = null;
      }
    } catch (error) {
      cargoFailures.push({ file: "Cargo.toml", line: 1, message: error instanceof Error ? error.message : String(error), stage: "cargo" });
    }
    const rustFiles = cargo ? discoverRustFiles(root) : [];
    if (files.length === 0 && rustFiles.length === 0) {
      if (cargoFailures.length > 0) throw new Error(cargoFailures.map((failure) => `${failure.file}:${failure.line} ${failure.message}`).join("\n"));
      throw new Error(`未发现 Python 或 Rust 源文件: ${root}`);
    }

    logger = await BuildLogger.create(storageDir, options.verbose, options.onLog);
    logger.info(`开始分析 ${root}`);
    logger.info(`存储目录 ${storageDir}`);
    options.onProgress?.({ type: "start", root, files: files.length + rustFiles.length });

    let runtime: Awaited<ReturnType<typeof detectPythonRuntime>> | null = null;
    let pyrightRuntime: Awaited<ReturnType<typeof detectPyrightRuntime>> | null = null;
    let pythonStartupFailure: string | null = null;
    if (files.length > 0) {
      try {
        runtime = await detectPythonRuntime(options.pythonExecutable, options.signal);
        pyrightRuntime = await detectPyrightRuntime(options.pyrightExecutable, options.pyrightArgs);
        pyright = await PyrightClient.create(root, pyrightRuntime, { signal: options.signal });
        pyrightRuntime.version = pyright.version;
        logger.info(`Python AST 握手成功 · Python ${runtime.version} · ${runtime.executable}`);
        logger.info(`pyright LSP 握手成功 · ${pyright.version} · ${pyrightRuntime.executable}`);
        logger.info(`发现 ${files.length} 个 Python 文件`);
      } catch (error) {
        pythonStartupFailure = error instanceof Error ? error.message : String(error);
        logger.info(`Python / pyright 启动失败: ${pythonStartupFailure}`);
      }
    }

    const cache = new FileAstCache(storageDir);
    if (useCache) await cache.initialize();
    const astByPath = new Map<string, FileAstResult>();
    const pending: PendingFile[] = [];
    let cacheHits = 0;

    if (pythonStartupFailure) {
      for (const [index, file] of files.entries()) {
        astByPath.set(file.relpath, failedPythonResult(file, pythonStartupFailure));
        options.onProgress?.({ type: "file", file: file.relpath, index: index + 1, total: files.length + rustFiles.length, cached: false });
      }
    } else {
      for (const [index, file] of files.entries()) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("分析已取消");
        const contents = await readFile(file.absolutePath);
        const contentHash = createHash("sha256").update(contents).digest("hex");
        const cached = useCache
          ? await cache.read(contentHash, PYTHON_EXTRACTOR_VERSION, runtime!.version, pyrightRuntime!.version)
          : null;
        if (cached) {
          cacheHits += 1;
          astByPath.set(file.relpath, rehydrateCachedAst(file, cached));
          options.onProgress?.({ type: "file", file: file.relpath, index: index + 1, total: files.length + rustFiles.length, cached: true });
        } else {
          pending.push({ file, contentHash, index });
        }
        if ((index + 1) % 100 === 0) logger.info(`已读取并检查缓存 ${index + 1}/${files.length}`);
      }
    }

    const chunkSize = 100;
    for (let offset = 0; offset < pending.length; offset += chunkSize) {
      const chunk = pending.slice(offset, offset + chunkSize);
      const extracted = await extractPythonAst(runtime!, chunk.map((item) => item.file), options.signal);
      for (const [chunkIndex, ast] of extracted.entries()) {
        const item = chunk[chunkIndex];
        astByPath.set(item.file.relpath, ast);
        if (ast.error) logger.info(`单文件解析失败 ${item.file.relpath}:${ast.error.line} ${ast.error.message}`);
      }
      logger.info(`AST 索引进度 ${Math.min(offset + chunkSize, pending.length)}/${pending.length} 个未命中文件`);
    }

    const initialRecords = files.map((file) => ({ file, ast: astByPath.get(file.relpath)! }));
    if (initialRecords.length > 0 && rustFiles.length === 0 && initialRecords.every((record) => record.ast.error)) {
      throw new Error("全部 Python 文件解析失败，已中止生成");
    }

    if (pending.length > 0) {
      const activePyright = pyright!;
      for (const item of pending) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("分析已取消");
        const original = astByPath.get(item.file.relpath)!;
        let ast: FileAstResult = {
          ...original,
          functionSymbols: [],
          functionCalls: [],
          analysisError: null,
        };
        if (!original.error) {
          try {
            await activePyright.openFile(item.file, await readFile(item.file.absolutePath, "utf8"));
            const symbols = await activePyright.symbols(item.file);
            const functionCalls = [];
            for (const symbol of callableSymbols(symbols)) {
              functionCalls.push({ source: symbol, calls: await activePyright.outgoingCalls(item.file, symbol) });
            }
            ast = { ...ast, functionSymbols: symbols, functionCalls };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ast = { ...ast, analysisError: { message, line: 1 } };
            logger.info(`单文件函数分析失败 ${item.file.relpath}: ${message}`);
          }
        }
        astByPath.set(item.file.relpath, ast);
        if (useCache && !ast.analysisError) {
          await cache.write({
            ...ast,
            contentHash: item.contentHash,
            extractorVersion: PYTHON_EXTRACTOR_VERSION,
            pythonVersion: runtime!.version,
            pyrightVersion: activePyright.version,
          });
        }
        options.onProgress?.({
          type: "file",
          file: item.file.relpath,
          index: item.index + 1,
          total: files.length,
          cached: false,
        });
        logger.info(`函数索引进度 ${item.index + 1}/${files.length} · ${item.file.relpath}`);
      }
    }

    const analyzable = files.map((file) => astByPath.get(file.relpath)!).filter((ast) => !ast.error);
    if (analyzable.length > 0 && rustFiles.length === 0 && analyzable.every((ast) => ast.analysisError)) {
      throw new Error("全部 Python 文件函数分析失败，已中止生成");
    }

    const records = files.map((file) => {
      const ast = astByPath.get(file.relpath);
      if (!ast) throw new Error(`缺少 AST 结果: ${file.relpath}`);
      return { file, ast };
    });
    const graph = buildPythonDependencyGraph(root, records, runtime?.version ?? "");
    const moduleByFile = new Map(graph.nodes
      .filter((node) => node.kind === "module" || node.kind === "package")
      .map((node) => [node.file, node]));
    const functionNodes = records.flatMap((record) => {
      const module = moduleByFile.get(record.file.relpath);
      return module ? buildFunctionNodes(module, record.ast.functionSymbols ?? [], record.ast.signatures) : [];
    });
    const externalFunctionNodes: typeof functionNodes = [];
    for (const record of records) {
      const module = moduleByFile.get(record.file.relpath);
      if (!module) continue;
      graph.edges.push(...buildFunctionEdges(
        root,
        module,
        functionNodes,
        record.ast.functionCalls ?? [],
        record.ast.references,
        externalFunctionNodes,
      ));
    }
    graph.nodes.push(...functionNodes, ...externalFunctionNodes);
    const rust = cargo && rustFiles.length > 0
      ? await analyzeRustWorkspace(root, cargo, {
        storageDir,
        useCache,
        progressOffset: files.length,
        progressTotal: files.length + rustFiles.length,
        rustAnalyzerExecutable: options.rustAnalyzerExecutable,
        rustAnalyzerArgs: options.rustAnalyzerArgs,
        signal: options.signal,
        onProgress: options.onProgress,
        onLog: (message) => logger!.info(message),
      })
      : null;
    if (rust) {
      const nativeSources = records.flatMap((record) => {
        const module = moduleByFile.get(record.file.relpath);
        return module ? [{
          file: record.file,
          module,
          nodes: functionNodes.filter((node) => node.file === record.file.relpath),
          imports: record.ast.imports,
          calls: record.ast.nativeCalls ?? [],
        }] : [];
      });
      graph.nodes.push(...rust.nodes);
      graph.edges.push(...rust.edges, ...resolvePyO3Bridges(functionNodes, rust.nodes, nativeSources));
      cacheHits += rust.cacheHits;
      graph.parameters.rustAnalyzerVersion = rust.analyzerVersion;
      graph.parameters.rustExtractorVersion = RUST_EXTRACTOR_VERSION;
    }
    graph.nodes.sort((left, right) => left.id.localeCompare(right.id));
    graph.edges.sort((left, right) => {
      const siteOrder = (left.site?.file ?? "").localeCompare(right.site?.file ?? "");
      return siteOrder || (left.site?.line ?? 0) - (right.site?.line ?? 0) || left.to.localeCompare(right.to);
    });
    graph.milestone = "M2";
    const pythonFailed = records.filter((record) => record.ast.error || record.ast.analysisError).length;
    const analyzedFiles = files.length + (rust?.files ?? 0);
    if (rust && pythonFailed === files.length && rust.failures.length === rust.files) {
      throw new Error("全部文件分析失败，已中止生成");
    }
    graph.stats.functions = functionNodes.filter((node) => node.kind === "function" || node.kind === "method" || node.kind === "lambda").length
      + (rust?.nodes.filter((node) => node.kind === "function" || node.kind === "method").length ?? 0);
    graph.stats.edges = graph.edges.length;
    graph.stats.calls = graph.edges.filter((edge) => edge.kind === "call").length;
    graph.stats.failed = pythonFailed + (rust?.failures.length ?? 0) + cargoFailures.length;
    graph.stats.files = analyzedFiles;
    graph.stats.modules += rust?.nodes.filter((node) => node.kind === "module").length ?? 0;
    graph.stats.packages += cargo ? new Set(cargo.targets.map((target) => target.crateName)).size : 0;
    graph.stats.entries += rust?.nodes.filter((node) => node.entry).length ?? 0;
    graph.stats.parsedCoverage = analyzedFiles === 0 ? 0 : Math.round(
      ((files.length - pythonFailed + (rust ? rust.files - rust.failures.length : 0)) / analyzedFiles) * 100,
    );
    graph.failures = [...cargoFailures];
    for (const record of records) {
      if (record.ast.error) graph.failures.push({ file: record.file.relpath, ...record.ast.error, stage: pythonStartupFailure ? "pyright" : "ast" });
      if (record.ast.analysisError) graph.failures.push({ file: record.file.relpath, ...record.ast.analysisError, stage: "pyright" });
    }
    graph.failures.push(...(rust?.failures ?? []));
    graph.stats.edgeCoverage = graph.edges.length === 0
      ? 0
      : Math.round((graph.edges.filter((edge) => edge.confidence === "exact").length / graph.edges.length) * 100);
    if (pyrightRuntime) graph.parameters.pyrightVersion = pyrightRuntime.version;

    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    for (const edge of graph.edges) {
      const from = nodesById.get(edge.from);
      const to = nodesById.get(edge.to);
      logger.debug(`${edge.site?.file ?? from?.file}:${edge.site?.line ?? 0} ${from?.qualname ?? edge.from} -> ${to?.qualname ?? edge.to} [${edge.confidence}] ${edge.note ?? ""}`);
    }

    const html = renderOfflineHtml(graph);
    const outFile = options.outFile ? resolve(options.outFile) : null;
    if (outFile) {
      await mkdir(dirname(outFile), { recursive: true });
      await writeFile(outFile, html, "utf8");
    }

    const durationMs = Date.now() - startedAt;
    logger.info(`生成完成 · 节点 ${graph.nodes.length} · 边 ${graph.edges.length} · 函数 ${graph.stats.functions} · 入口 ${graph.stats.entries} · 失败 ${graph.stats.failed} · 文件解析率 ${graph.stats.parsedCoverage}% · 边确定率 ${graph.stats.edgeCoverage}% · 缓存命中 ${cacheHits}/${analyzedFiles} · 耗时 ${durationMs} ms`);
    if (outFile) logger.info(`HTML ${outFile}`);
    options.onProgress?.({ type: "complete", nodes: graph.nodes.length, edges: graph.edges.length, durationMs });

    return {
      graph,
      html,
      outFile,
      storageDir,
      logFile: logger.file,
      durationMs,
      cache: { hits: cacheHits, misses: analyzedFiles - cacheHits },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger?.info(`生成失败 · ${message}`);
    options.onProgress?.({ type: "failed", error: message });
    throw error;
  } finally {
    await pyright?.dispose();
    await logger?.close();
  }
}

export function defaultOutputName(rootInput: string): string {
  return `${basename(resolve(rootInput)) || "graph"}.html`;
}
