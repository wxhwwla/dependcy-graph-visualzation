import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient } from "../core/lsp";
import type { DiscoveredFile } from "../core/discovery";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface PyrightSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: PyrightSymbol[];
}

export interface CallHierarchyItem extends PyrightSymbol {
  uri: string;
}

export interface OutgoingCall {
  to: CallHierarchyItem;
  fromRanges: LspRange[];
}

export interface PyrightRuntime {
  executable: string;
  version: string;
  args?: string[];
}

function commandVersion(command: string): Promise<string> {
  return new Promise((resolveVersion, rejectVersion) => {
    const child = spawn(command, ["--version"], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectVersion(new Error(`pyright 版本查询超时: ${command}`));
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectVersion(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectVersion(new Error(`pyright 版本查询失败: ${stderr.trim()}`));
        return;
      }
      const version = /(\d+\.\d+\.\d+)/.exec(stdout)?.[1];
      if (!version) rejectVersion(new Error(`无法解析 pyright 版本: ${stdout.trim()}`));
      else resolveVersion(version);
    });
  });
}

export async function detectPyrightRuntime(requested?: string, args = ["--stdio"]): Promise<PyrightRuntime> {
  const executable = requested ?? process.env.PYRIGHT_LANGSERVER ?? "pyright-langserver";
  const version = await commandVersion(process.env.PYRIGHT ?? "pyright");
  return { executable, version, args };
}

interface InitializeResult {
  serverInfo?: { name?: string; version?: string };
}

export class PyrightClient {
  private constructor(
    private readonly client: LspClient,
    readonly version: string,
  ) {}

  static async create(
    root: string,
    runtime?: PyrightRuntime,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<PyrightClient> {
    const resolvedRuntime = runtime ?? await detectPyrightRuntime();
    const client = new LspClient(resolvedRuntime.executable, resolvedRuntime.args ?? ["--stdio"], options);
    try {
      const rootUri = pathToFileURL(resolve(root)).href;
      const initialized = await client.request<InitializeResult>("initialize", {
        processId: null,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: "depgraph" }],
        capabilities: {
          workspace: { configuration: true },
          textDocument: {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            callHierarchy: { dynamicRegistration: false },
          },
        },
      });
      client.notify("initialized", {});
      return new PyrightClient(client, initialized.serverInfo?.version ?? resolvedRuntime.version);
    } catch (error) {
      await client.dispose();
      throw error;
    }
  }

  async openFile(file: DiscoveredFile, contents: string): Promise<void> {
    this.client.notify("textDocument/didOpen", {
      textDocument: {
        uri: pathToFileURL(file.absolutePath).href,
        languageId: "python",
        version: 1,
        text: contents,
      },
    });
  }

  async symbols(file: DiscoveredFile): Promise<PyrightSymbol[]> {
    const symbols = await this.client.request<PyrightSymbol[] | null>("textDocument/documentSymbol", {
      textDocument: { uri: pathToFileURL(file.absolutePath).href },
    });
    return symbols ?? [];
  }

  async outgoingCalls(file: DiscoveredFile, symbol: PyrightSymbol): Promise<OutgoingCall[]> {
    const items = await this.client.request<CallHierarchyItem[] | null>("textDocument/prepareCallHierarchy", {
      textDocument: { uri: pathToFileURL(file.absolutePath).href },
      position: symbol.selectionRange.start,
    });
    if (!items || items.length === 0) return [];
    const calls = await this.client.request<OutgoingCall[] | null>("callHierarchy/outgoingCalls", { item: items[0] });
    return calls ?? [];
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
  }
}
