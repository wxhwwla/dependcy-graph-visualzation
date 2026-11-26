import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient } from "../core/lsp";
import type { DiscoveredFile } from "../core/discovery";
import type { CallHierarchyItem, OutgoingCall, PyrightRuntime, PyrightSymbol } from "./pyright";

export type { OutgoingCall, PyrightRuntime, PyrightSymbol } from "./pyright";

export async function detectRustAnalyzerRuntime(requested?: string, args: string[] = []): Promise<PyrightRuntime> {
  return {
    executable: requested ?? process.env.RUST_ANALYZER ?? "rust-analyzer",
    version: "unknown",
    args,
  };
}

interface InitializeResult {
  serverInfo?: { name?: string; version?: string };
}

interface ProgressNotification {
  token: string;
  value: { kind: "begin" | "report" | "end" };
}

export class RustAnalyzerClient {
  private constructor(
    private readonly client: LspClient,
    readonly version: string,
    private readonly ready: Promise<void>,
  ) {}

  static async create(
    root: string,
    runtime?: PyrightRuntime,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<RustAnalyzerClient> {
    const resolvedRuntime = runtime ?? await detectRustAnalyzerRuntime();
    const client = new LspClient(resolvedRuntime.executable, resolvedRuntime.args ?? [], {
      ...options,
      timeoutMs: options.timeoutMs ?? 120_000,
    });
    try {
      const rootUri = pathToFileURL(resolve(root)).href;
      const initialized = await client.request<InitializeResult>("initialize", {
        processId: null,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: "depgraph" }],
        initializationOptions: { cachePriming: { enable: true } },
        capabilities: {
          workspace: { configuration: true },
          window: { workDoneProgress: true },
          textDocument: {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            callHierarchy: { dynamicRegistration: false },
          },
        },
      });
      const ready = client.waitForNotification<ProgressNotification>(
        "$/progress",
        (progress) => progress.token === "rustAnalyzer/cachePriming" && progress.value.kind === "end",
      ).then(() => {});
      client.notify("initialized", {});
      return new RustAnalyzerClient(client, initialized.serverInfo?.version ?? resolvedRuntime.version, ready);
    } catch (error) {
      await client.dispose();
      throw error;
    }
  }

  async openFile(file: DiscoveredFile, contents: string): Promise<void> {
    this.client.notify("textDocument/didOpen", {
      textDocument: {
        uri: pathToFileURL(file.absolutePath).href,
        languageId: "rust",
        version: 1,
        text: contents,
      },
    });
    await this.ready;
  }

  async symbols(file: DiscoveredFile): Promise<PyrightSymbol[]> {
    await this.ready;
    const symbols = await this.client.request<PyrightSymbol[] | null>("textDocument/documentSymbol", {
      textDocument: { uri: pathToFileURL(file.absolutePath).href },
    });
    return symbols ?? [];
  }

  async outgoingCalls(file: DiscoveredFile, symbol: PyrightSymbol): Promise<OutgoingCall[]> {
    await this.ready;
    const items = await this.client.request<CallHierarchyItem[] | null>("textDocument/prepareCallHierarchy", {
      textDocument: { uri: pathToFileURL(file.absolutePath).href },
      position: symbol.selectionRange.start,
    });
    if (!items?.length) return [];
    const calls = await this.client.request<OutgoingCall[] | null>("callHierarchy/outgoingCalls", { item: items[0] });
    return calls ?? [];
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
    await this.ready.catch(() => {});
  }
}
