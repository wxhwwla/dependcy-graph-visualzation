import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LspOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * LSP 规范中表示「服务端主动放弃该请求」的错误码，调用方应重新发起：
 * - ContentModified (-32801)：请求发出后文档内容已变更，服务端放弃了基于旧快照的计算。
 * - ServerCancelled (-32802)：服务端因自身原因取消了请求。
 * rust-analyzer 在 didOpen 后触发 VFS 重载时会返回这两个错误码，
 * 此时内容本身是稳定的，重试即可得到结果。
 */
const CONTENT_MODIFIED = -32801;
const SERVER_CANCELLED = -32802;
const RETRIABLE_ERROR_CODES = new Set([CONTENT_MODIFIED, SERVER_CANCELLED]);
const MAX_RETRIES = 5;
const RETRY_BASE_DELAY_MS = 25;

interface NotificationWaiter {
  method: string;
  predicate: (params: unknown) => boolean;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class LspClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationWaiters = new Map<number, NotificationWaiter>();
  private readonly timeoutMs: number;
  private readonly closePromise: Promise<void>;
  private buffer = Buffer.alloc(0);
  private nextId = 0;
  private stderr = "";
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  get stderrTail(): string {
    return this.stderr;
  }

  constructor(command: string, args: string[], options: LspOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.read(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4 * 1024 * 1024);
    });
    this.child.stdin.on("error", (error) => this.rejectPending(error));
    this.child.on("error", (error) => this.rejectPending(error));
    this.closePromise = new Promise<void>((resolveClose) => {
      this.child.once("close", (code) => {
        this.disposed = true;
        this.rejectPending(new Error(`LSP 子进程退出 (${code ?? "unknown"}): ${this.stderr.trim()}`));
        options.signal?.removeEventListener("abort", this.onAbort);
        resolveClose();
      });
    });
    if (options.signal?.aborted) this.onAbort();
    else options.signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  private readonly onAbort = (): void => {
    this.disposed = true;
    this.rejectPending(new Error("LSP 分析已取消"));
    this.child.kill();
  };

  private send(message: Record<string, unknown>): void {
    if (this.child.stdin.destroyed) throw new Error("LSP 子进程输入流已关闭");
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  async request<T>(method: string, params: unknown): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.requestOnce<T>(method, params);
      } catch (error) {
        const code = (error as { code?: number }).code;
        if (
          this.disposed ||
          attempt >= MAX_RETRIES ||
          code === undefined ||
          !RETRIABLE_ERROR_CODES.has(code)
        ) {
          throw error;
        }
        await new Promise<void>((resolveRetry) => {
          setTimeout(resolveRetry, RETRY_BASE_DELAY_MS * (attempt + 1));
        });
      }
    }
  }

  private requestOnce<T>(method: string, params: unknown): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("LSP 客户端已关闭"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        try {
          this.notify("$/cancelRequest", { id });
        } catch {
          // The process error is reported by the timeout below.
        }
        reject(new Error(`LSP 请求超时: ${method} (${this.timeoutMs} ms)`));
      }, this.timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  waitForNotification<T>(method: string, predicate: (params: T) => boolean): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("LSP 客户端已关闭"));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.notificationWaiters.delete(id)) return;
        reject(new Error(`LSP 通知等待超时: ${method} (${this.timeoutMs} ms)`));
      }, this.timeoutMs);
      this.notificationWaiters.set(id, {
        method,
        predicate: predicate as (params: unknown) => boolean,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
    });
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > 64 * 1024 * 1024) {
      this.rejectPending(new Error("LSP 输入超过 64 MB 限制"));
      this.child.kill();
      this.buffer = Buffer.alloc(0);
      return;
    }
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1]);
      if (!Number.isInteger(length) || length < 0) {
        this.rejectPending(new Error("LSP 响应缺少有效 Content-Length"));
        this.child.kill();
        return;
      }
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString("utf8");
      this.buffer = this.buffer.subarray(start + length);
      this.handle(JSON.parse(body) as {
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: { code?: number; message?: string };
      });
    }
  }

  private handle(message: {
    id?: number;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code?: number; message?: string };
  }): void {
    if (message.id !== undefined && message.method) {
      this.handleServerRequest(message.id, message.method, message.params);
      return;
    }
    if (message.id === undefined) {
      if (!message.method) return;
      for (const [id, waiter] of this.notificationWaiters) {
        if (waiter.method !== message.method) continue;
        try {
          if (!waiter.predicate(message.params)) continue;
          clearTimeout(waiter.timer);
          this.notificationWaiters.delete(id);
          waiter.resolve(message.params);
        } catch (error) {
          clearTimeout(waiter.timer);
          this.notificationWaiters.delete(id);
          waiter.reject(error as Error);
        }
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(
        `${pending.method}: ${message.error.message ?? "LSP 请求失败"}`,
      ) as Error & { code?: number };
      error.code = message.error.code;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  private handleServerRequest(id: number, method: string, params: unknown): void {
    try {
      if (method === "workspace/configuration") {
        const items = (params as { items?: unknown[] }).items ?? [];
        this.send({ id, result: items.map(() => ({})) });
      } else if (method === "window/workDoneProgress/create" || method === "client/registerCapability") {
        this.send({ id, result: null });
      } else {
        this.send({ id, error: { code: -32601, message: `不支持的服务端请求: ${method}` } });
      }
    } catch (error) {
      this.rejectPending(error as Error);
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.notificationWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.notificationWaiters.clear();
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        this.disposed = true;
        await this.closePromise;
        return;
      }
      if (!this.disposed) {
        try {
          await this.request("shutdown", null);
          this.notify("exit", null);
        } catch {
          this.child.kill();
        }
      } else {
        this.child.kill();
      }
      const closed = await Promise.race([
        this.closePromise.then(() => true),
        new Promise<false>((resolveWait) => setTimeout(() => resolveWait(false), 1_000)),
      ]);
      if (!closed) {
        this.child.kill();
        await this.closePromise;
      }
      this.disposed = true;
    })();
    return this.disposePromise;
  }
}
