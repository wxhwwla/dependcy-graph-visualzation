import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CachedFileAst } from "../extractors/python-ast";
import type { CachedRustFile, RustFileResult } from "../extractors/rust-analysis";

const pendingCacheWrites = new Map<string, Promise<void>>();

async function writeCacheRecord(directory: string, contentHash: string, record: unknown): Promise<void> {
  const destination = join(directory, `${contentHash}.json`);
  const previous = pendingCacheWrites.get(destination) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    await rename(temporary, destination);
  });
  pendingCacheWrites.set(destination, operation);
  try {
    await operation;
  } finally {
    if (pendingCacheWrites.get(destination) === operation) pendingCacheWrites.delete(destination);
  }
}

export class FileAstCache {
  private readonly directory: string;

  constructor(storageDir: string) {
    this.directory = join(storageDir, "files");
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async read(
    contentHash: string,
    extractorVersion: string,
    pythonVersion: string,
    pyrightVersion = "",
  ): Promise<FileAstResultView | null> {
    try {
      const raw = await readFile(join(this.directory, `${contentHash}.json`), "utf8");
      const record = JSON.parse(raw) as CachedFileAst;
      if (
        record.contentHash !== contentHash ||
        record.extractorVersion !== extractorVersion ||
        record.pythonVersion !== pythonVersion ||
        (record.pyrightVersion ?? "") !== pyrightVersion
      ) {
        return null;
      }
      return {
        relpath: record.relpath,
        imports: record.imports,
        references: record.references ?? [],
        nativeCalls: record.nativeCalls ?? [],
        signatures: record.signatures ?? {},
        functionSymbols: record.functionSymbols ?? [],
        functionCalls: record.functionCalls ?? [],
        analysisError: record.analysisError ?? null,
        entry: record.entry,
        mainGuard: record.mainGuard,
        error: record.error,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async write(record: CachedFileAst): Promise<void> {
    await writeCacheRecord(this.directory, record.contentHash, record);
  }
}

export class FileRustCache {
  private readonly directory: string;

  constructor(storageDir: string) {
    this.directory = join(storageDir, "rust-files");
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async read(contentHash: string, extractorVersion: string, analyzerVersion: string, environmentHash: string): Promise<RustFileResult | null> {
    try {
      const record = JSON.parse(await readFile(join(this.directory, `${contentHash}.json`), "utf8")) as CachedRustFile;
      if (
        record.contentHash !== contentHash ||
        record.extractorVersion !== extractorVersion ||
        record.rustAnalyzerVersion !== analyzerVersion ||
        record.environmentHash !== environmentHash ||
        record.analysisError
      ) return null;
      return {
        relpath: record.relpath,
        symbols: record.symbols ?? [],
        functionCalls: (record.functionCalls ?? []).map((record) => ({ ...record, fromCache: true })),
        pyo3Exports: record.pyo3Exports ?? { functions: [], modules: [] },
        analysisError: null,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async write(record: CachedRustFile): Promise<void> {
    if (record.analysisError) throw new Error("Rust 分析失败结果不得写入缓存");
    await writeCacheRecord(this.directory, record.contentHash, record);
  }
}

export interface FileAstResultView {
  relpath: CachedFileAst["relpath"];
  imports: CachedFileAst["imports"];
  references: CachedFileAst["references"];
  nativeCalls: CachedFileAst["nativeCalls"];
  signatures: CachedFileAst["signatures"];
  functionSymbols: CachedFileAst["functionSymbols"];
  functionCalls: CachedFileAst["functionCalls"];
  analysisError: CachedFileAst["analysisError"];
  entry: CachedFileAst["entry"];
  mainGuard: CachedFileAst["mainGuard"];
  error: CachedFileAst["error"];
}

export class BuildLogger {
  readonly file: string;
  private readonly stream: ReturnType<typeof createWriteStream>;

  private constructor(
    file: string,
    private readonly verbose: boolean,
    private readonly onLog?: (level: "INFO" | "DEBUG", message: string) => void,
  ) {
    this.file = file;
    this.stream = createWriteStream(file, { encoding: "utf8", flags: "a" });
  }

  static async create(
    storageDir: string,
    verbose = false,
    onLog?: (level: "INFO" | "DEBUG", message: string) => void,
  ): Promise<BuildLogger> {
    const directory = join(storageDir, "logs");
    await mkdir(directory, { recursive: true });
    const entries = await readdir(directory);
    const logs = entries.flatMap((entry) => {
      const match = /^(\d+)\.log$/.exec(entry);
      return match ? [{ entry, sequence: Number(match[1]) }] : [];
    }).sort((left, right) => left.sequence - right.sequence);
    const maximum = logs.at(-1)?.sequence ?? 0;
    const staleLogs = logs.slice(0, Math.max(0, logs.length - 19));
    await Promise.all(staleLogs.map(({ entry }) => unlink(join(directory, entry))));
    return new BuildLogger(join(directory, `${String(maximum + 1).padStart(4, "0")}.log`), verbose, onLog);
  }

  info(message: string): void {
    this.write("INFO", message);
    this.onLog?.("INFO", message);
  }

  debug(message: string): void {
    this.write("DEBUG", message);
    if (this.verbose) this.onLog?.("DEBUG", message);
  }

  private write(level: "INFO" | "DEBUG", message: string): void {
    this.stream.write(`${new Date().toISOString()} ${level} ${message}\n`);
  }

  async close(): Promise<void> {
    if (this.stream.closed) return;
    this.stream.end();
    await new Promise<void>((resolveClose, rejectClose) => {
      this.stream.once("finish", resolveClose);
      this.stream.once("error", rejectClose);
    });
  }
}
