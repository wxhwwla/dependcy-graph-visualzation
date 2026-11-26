import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { analyze } from "../../core/analyze";
import type { AnalyzeProgress } from "../../core/types";

interface ToolExecution {
  signal: AbortSignal;
  reportProgress?: (event: AnalyzeProgress) => void;
}

interface ToolArguments {
  root: string;
  out: string;
  storage: string;
  python?: string;
  pyright?: string;
  rust_analyzer?: string;
  no_cache?: boolean;
}

interface ToolResult {
  html: string;
  path: string;
  root: string;
  storageDir: string;
  logFile: string;
  nodes: number;
  edges: number;
  entries: number;
  durationMs: number;
}

interface HostConnection {
  fetch: {
    register: (route: {
      path: string;
      methods: readonly ["POST"];
      requestBody: "buffered";
      fetch: (request: Request) => Promise<Response>;
    }) => () => Promise<void>;
  };
}

interface DshContext {
  tools: {
    register: (definition: Record<string, unknown>) => void;
  };
  connection?: HostConnection;
  effect?: (effect: () => void | (() => void)) => void;
}

interface PresentationMeta {
  html: string;
  path: string;
  root: string;
  storage: string;
  python?: string;
  pyright?: string;
  rustAnalyzer?: string;
  noCache?: boolean;
  nodes: number;
  edges: number;
}

interface RebuildJob {
  identity: { requestKey: string; storageKey: string; outputKey: string };
  events: AnalyzeProgress[];
  done: boolean;
  result: PresentationMeta | null;
  error: string | null;
  controller: AbortController;
  expiration?: ReturnType<typeof setTimeout>;
}

async function runAnalysis(
  args: ToolArguments,
  signal: AbortSignal,
  onProgress?: (event: AnalyzeProgress) => void,
): Promise<ToolResult> {
  if (!args.root.trim() || !args.out.trim() || !args.storage.trim()) {
    throw new Error("root、out、storage 不能为空");
  }
  const result = await analyze(resolve(args.root), {
    outFile: resolve(args.out),
    storageDir: resolve(args.storage),
    pythonExecutable: args.python,
    pyrightExecutable: args.pyright,
    rustAnalyzerExecutable: args.rust_analyzer,
    useCache: !args.no_cache,
    signal,
    onProgress,
  });
  return {
    html: result.html,
    path: result.outFile!,
    root: result.graph.root,
    storageDir: result.storageDir,
    logFile: result.logFile,
    nodes: result.graph.nodes.length,
    edges: result.graph.edges.length,
    entries: result.graph.stats.entries,
    durationMs: result.durationMs,
  };
}

function createPresentationMeta(args: ToolArguments, value: ToolResult): PresentationMeta {
  return {
    html: value.html,
    path: value.path,
    root: value.root,
    storage: value.storageDir,
    ...(args.python === undefined ? {} : { python: args.python }),
    ...(args.pyright === undefined ? {} : { pyright: args.pyright }),
    ...(args.rust_analyzer === undefined ? {} : { rustAnalyzer: args.rust_analyzer }),
    ...(args.no_cache === undefined ? {} : { noCache: args.no_cache }),
    nodes: value.nodes,
    edges: value.edges,
  };
}

function registerRebuildConnection(connection: HostConnection) {
  const jobs = new Map<string, RebuildJob>();
  const activeJobs = new Map<string, RebuildJob>();
  const start = (value: unknown): { id: string } => {
    const args = value as ToolArguments;
    const identity = {
      requestKey: JSON.stringify({
        root: resolve(args.root),
        out: resolve(args.out),
        storage: resolve(args.storage),
        python: args.python ?? "",
        pyright: args.pyright ?? "",
        rustAnalyzer: args.rust_analyzer ?? "",
        noCache: Boolean(args.no_cache),
      }),
      storageKey: resolve(args.storage),
      outputKey: resolve(args.out),
    };
    const active = [...activeJobs.entries()].find(([, job]) =>
      job.identity.storageKey === identity.storageKey || job.identity.outputKey === identity.outputKey
    );
    if (active) {
      const [activeId, activeJob] = active;
      if (activeJob.identity.requestKey === identity.requestKey) return { id: activeId };
      throw new Error("相同存储目录或输出文件已有重建任务，请等待其完成");
    }

    const id = randomUUID();
    const job: RebuildJob = {
      identity,
      events: [],
      done: false,
      result: null,
      error: null,
      controller: new AbortController(),
    };
    jobs.set(id, job);
    activeJobs.set(id, job);
    void runAnalysis(args, job.controller.signal, (event) => job.events.push(event))
      .then((result) => { job.result = createPresentationMeta(args, result); })
      .catch((error) => { job.error = error instanceof Error ? error.message : String(error); })
      .finally(() => {
        job.done = true;
        activeJobs.delete(id);
        job.expiration = setTimeout(() => jobs.delete(id), 10 * 60 * 1000);
        job.expiration.unref();
      });
    return { id };
  };
  const status = (value: unknown) => {
    const { id, cursor: requestedCursor } = value as { id: string; cursor?: number };
    const job = jobs.get(id);
    if (!job) throw new Error("重建任务不存在或已过期");
    const cursor = Number.isSafeInteger(requestedCursor) ? Math.max(0, requestedCursor!) : 0;
    const done = job.done;
    return {
      events: job.events.slice(cursor),
      cursor: job.events.length,
      done,
      result: done ? job.result : null,
      error: done ? job.error : null,
    };
  };
  const disposers = [
    { suffix: "start", execute: start },
    { suffix: "status", execute: status },
  ].map(({ suffix, execute }) => connection.fetch.register({
    path: `/api/depgraph-rebuild-${suffix}`,
    methods: ["POST"],
    requestBody: "buffered",
    fetch: async (request) => {
      const { rpcId, payload } = await request.json() as { rpcId: string; payload: unknown };
      try {
        return Response.json({
          type: "server-response",
          rpcId,
          result: { ok: true, value: execute(payload) },
        });
      } catch (error) {
        return Response.json({
          type: "server-response",
          rpcId,
          result: {
            ok: false,
            error: {
              code: "depgraph/failed",
              message: error instanceof Error ? error.message : String(error),
              details: {},
            },
          },
        });
      }
    },
  }));
  return () => {
    for (const job of jobs.values()) {
      job.controller.abort();
      if (job.expiration) clearTimeout(job.expiration);
    }
    jobs.clear();
    activeJobs.clear();
    return Promise.all(disposers.map((dispose) => dispose())).then(() => undefined);
  };
}

export const name = "depgraph";
export const inject = ["tools", "connection"];

export function createDepgraphTool(): Record<string, unknown> {
  return {
    name: "depgraph_generate",
    description: "分析 Python / Rust 项目的模块与函数依赖，生成零外部依赖的离线 HTML，并在支持的工具卡片中打开。out 与 storage 必须显式指定，避免写入被分析项目。",
    parameters: {
      type: "object",
      properties: {
        root: { type: "string", description: "只读分析的 Python / Rust 项目绝对路径" },
        out: { type: "string", description: "HTML 输出绝对路径" },
        storage: { type: "string", description: "文件分析缓存与日志的绝对路径" },
        python: { type: "string", description: "可选 Python 解释器路径" },
        pyright: { type: "string", description: "可选 pyright-langserver 路径" },
        rust_analyzer: { type: "string", description: "可选 rust-analyzer 路径" },
        no_cache: { type: "boolean", description: "是否禁用缓存" },
      },
      required: ["root", "out", "storage"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          html: { type: "string" },
          path: { type: "string" },
          root: { type: "string" },
          storageDir: { type: "string" },
          logFile: { type: "string" },
          nodes: { type: "number" },
          edges: { type: "number" },
          entries: { type: "number" },
          durationMs: { type: "number" },
        },
        required: ["html", "path", "root", "storageDir", "logFile", "nodes", "edges", "entries", "durationMs"],
        additionalProperties: false,
      },
      render: (_args: ToolArguments, value: ToolResult) => [{
        type: "text",
        text: `依赖图已生成: ${value.path}\n${value.nodes} 个节点，${value.edges} 条边，${value.entries} 个入口；日志: ${value.logFile}`,
      }],
      presentationMeta: createPresentationMeta,
    },
    presentCall: (args: ToolArguments) => ({
      card: "generic",
      title: "生成 Python 模块依赖图",
      rawInput: { root: args.root, out: args.out },
    }),
    presentResult: (_args: ToolArguments, result: { isError: boolean; meta?: { path?: string } }) => ({
      card: "generic",
      title: result.isError ? "依赖图生成失败" : "依赖图已生成",
      content: result.meta?.path ?? "",
    }),
    async execute(args: ToolArguments, exec: ToolExecution): Promise<ToolResult> {
      return runAnalysis(args, exec.signal, exec.reportProgress);
    },
  };
}

export function apply(ctx: DshContext): void {
  ctx.tools.register(createDepgraphTool());
  if (!ctx.connection) return;
  if (ctx.effect) ctx.effect(() => registerRebuildConnection(ctx.connection!));
  else registerRebuildConnection(ctx.connection);
}
