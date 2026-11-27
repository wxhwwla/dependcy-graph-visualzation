import { Component, createElement } from "react";
import type { AnalyzeProgress } from "../../core/types";
import { registerLauncher } from "./launcher";

interface ToolViewProps {
  block?: unknown;
  result?: unknown;
  openFile?: (path: string, line?: number) => void;
}

interface ToolViewState {
  html: string | null;
  url: string | null;
}

interface ResultMeta {
  html?: string;
  path?: string;
  root?: string;
  storage?: string;
  python?: string;
  pyright?: string;
  rustAnalyzer?: string;
  noCache?: boolean;
  nodes?: number;
  edges?: number;
}

interface HostBridge {
  rebuild?: () => Promise<unknown> | AsyncIterable<{ type?: string; file?: string; error?: string }>;
  openLocation?: (file: string, line: number) => void;
}

interface HostCaller {
  call: (method: string, args?: unknown, signal?: AbortSignal) => Promise<unknown>;
}

type ClientRpcResult = { ok: true; value: unknown } | { ok: false; error: { message: string } };

class RebuildRpcTimeoutError extends Error {}

let rebuildRpcAttempts = 3;

interface ClientConnection {
  rpc: {
    call: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<ClientRpcResult>;
  };
}

interface RebuildStatus {
  events: AnalyzeProgress[];
  cursor: number;
  done: boolean;
  result: ResultMeta | null;
  error: string | null;
}

declare global {
  interface Window {
    __DEPGRAPH_HOSTS__?: Record<string, HostBridge>;
  }
}

interface SlotContext {
  connection: ClientConnection;
  slots: {
    inject: (name: string, callback: () => void) => void;
    register: (
      entry: { name: string; key?: string; id?: string },
      component: unknown,
    ) => unknown;
  };
}

let hostCaller: HostCaller | null = null;

function findMeta(value: unknown): ResultMeta | null {
  if (!value || typeof value !== "object") return null;
  const candidates = [
    (value as { result?: { data?: { meta?: ResultMeta } } }).result?.data?.meta,
    (value as { result?: { meta?: ResultMeta } }).result?.meta,
    (value as { data?: { meta?: ResultMeta } }).data?.meta,
    (value as { meta?: ResultMeta }).meta,
  ];
  return candidates.find((candidate): candidate is ResultMeta => Boolean(candidate?.html)) ?? null;
}

function readResultMeta(props: ToolViewProps): ResultMeta | null {
  return findMeta(props.block) ?? findMeta(props.result);
}

let nextInstanceId = 0;

export class DepgraphToolView extends Component<ToolViewProps, ToolViewState> {
  state: ToolViewState = { html: null, url: null };
  private readonly instanceId = `depgraph-${nextInstanceId += 1}`;
  private currentMeta: ResultMeta | null = null;
  private sourceHtml: string | null = null;
  private active = false;
  private rebuildController: AbortController | null = null;

  componentDidMount(): void {
    this.active = true;
    this.syncHtml();
  }

  componentDidUpdate(): void {
    const meta = readResultMeta(this.props);
    if ((meta?.html ?? null) !== this.sourceHtml) {
      this.syncHtml();
      return;
    }
    if (meta && this.state.html === this.sourceHtml) this.currentMeta = meta;
    this.registerBridge(this.currentMeta);
  }

  componentWillUnmount(): void {
    this.active = false;
    this.rebuildController?.abort();
    this.rebuildController = null;
    this.releaseUrl();
  }

  private releaseUrl(): void {
    delete window.__DEPGRAPH_HOSTS__?.[this.instanceId];
    if (this.state.url) URL.revokeObjectURL(this.state.url);
  }

  private syncHtml(): void {
    const meta = readResultMeta(this.props);
    this.sourceHtml = meta?.html ?? null;
    if (meta?.html) this.installMeta(meta);
  }

  private installMeta(meta: ResultMeta): void {
    if (!this.active || !meta.html) return;
    this.releaseUrl();
    const url = URL.createObjectURL(new Blob([meta.html], { type: "text/html" }));
    this.currentMeta = meta;
    this.registerBridge(meta);
    this.setState({ html: meta.html, url });
  }

  private registerBridge(meta: ResultMeta | null): void {
    if (!meta?.html) return;
    const registry = window.__DEPGRAPH_HOSTS__ ??= {};
    const openFile = this.props.openFile;
    const host = hostCaller;
    registry[this.instanceId] = {
      openLocation: openFile && meta.root
        ? (file, line) => openFile(`${meta.root!.replace(/[\\/]+$/, "")}/${file}`, line)
        : undefined,
      rebuild: host && meta.path && meta.root && meta.storage
        ? () => this.rebuild(meta)
        : undefined,
    };
  }

  private async *rebuild(meta: ResultMeta): AsyncGenerator<AnalyzeProgress> {
    const host = hostCaller;
    if (!host) throw new Error("DSH connection RPC 不可用");
    this.rebuildController?.abort();
    const controller = new AbortController();
    this.rebuildController = controller;
    const { signal } = controller;
    let jobId: string | undefined;
    let cursor = 0;
    let failures = 0;
    try {
      for (;;) {
        try {
          if (signal.aborted) return;
          if (!jobId) {
            const started = await host.call("depgraph-rebuild-start", {
              root: meta.root,
              out: meta.path,
              storage: meta.storage,
              python: meta.python,
              pyright: meta.pyright,
              rust_analyzer: meta.rustAnalyzer,
              no_cache: meta.noCache,
            }, signal) as { id?: string };
            if (!started.id) throw new Error("宿主未返回重建任务标识");
            jobId = started.id;
          }
          const status = await host.call("depgraph-rebuild-status", { id: jobId, cursor }, signal) as RebuildStatus;
          if (signal.aborted) return;
          if (!Array.isArray(status.events)) throw new Error("宿主返回了无效的重建进度");
          for (const event of status.events) yield event;
          if (!Number.isSafeInteger(status.cursor) || status.cursor < cursor) throw new Error("宿主返回了无效的重建游标");
          cursor = status.cursor;
          failures = 0;
          if (status.error) throw new Error(status.error);
          if (status.done) {
            if (!status.result?.html) throw new Error("重建完成但宿主未返回 HTML");
            this.installMeta(status.result);
            return;
          }
          await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 100));
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof RebuildRpcTimeoutError)) throw error;
          failures += 1;
          if (failures >= rebuildRpcAttempts) throw new Error(`DSH 重建连续超时 ${failures} 次，已停止等待`);
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        controller.abort();
        throw error;
      }
    } finally {
      if (this.rebuildController === controller) this.rebuildController = null;
    }
  }

  render(): ReturnType<typeof createElement> {
    const meta = this.currentMeta ?? readResultMeta(this.props);
    if (!meta?.html || !this.state.url) {
      return createElement("div", { role: "status", style: { padding: "10px 0" } }, "正在生成依赖图…");
    }
    return createElement("section", { "aria-label": "Python 模块依赖图" },
      createElement("div", { style: { fontSize: "12px", margin: "6px 0" } }, `${meta.path ?? "graph.html"} · ${meta.nodes ?? 0} 节点 · ${meta.edges ?? 0} 边`),
      createElement("iframe", {
        title: "Python 模块依赖图",
        src: `${this.state.url}#depgraph=${this.instanceId}`,
        sandbox: "allow-scripts allow-same-origin",
        style: { width: "100%", height: "720px", border: "1px solid #3b4557", borderRadius: "8px", background: "#10131a" },
      }),
    );
  }
}

export const inject = ["slots", "connection"];

export function apply(
  ctx: SlotContext,
  options: { rebuildRequestTimeoutMs?: number; rebuildRpcAttempts?: number } = {},
): void {
  const timeoutMs = Math.max(1, options.rebuildRequestTimeoutMs ?? 120_000);
  rebuildRpcAttempts = Math.max(1, options.rebuildRpcAttempts ?? 3);
  hostCaller = {
    async call(method, args, signal) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RebuildRpcTimeoutError(`DSH RPC 超时: ${method} (${timeoutMs} ms)`)), timeoutMs);
      });
      try {
        const result = await Promise.race([ctx.connection.rpc.call("/api", method, args, signal), timeout]);
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
  ctx.slots.inject("tool.call.toolview", () => {
    ctx.slots.register({ name: "tool.call.toolview", key: "depgraph_generate" }, DepgraphToolView);
  });
  registerLauncher(ctx);
}
