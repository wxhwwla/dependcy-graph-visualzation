import { createElement, useCallback, useEffect, useRef, useState } from "react";
import type { AnalyzeProgress } from "../../core/types";

type ClientRpcResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { message: string } };

interface ClientConnection {
  rpc: {
    call: (
      channel: string,
      endpoint: string,
      payload: unknown,
      signal?: AbortSignal,
    ) => Promise<ClientRpcResult>;
  };
}

interface LauncherSlotContext {
  connection: ClientConnection;
  slots: {
    register: (
      entry: { name: string; id: string },
      component: (props: LauncherProps) => ReturnType<typeof createElement>,
    ) => unknown;
  };
}

interface LauncherProps {
  /** 侧边栏底部槽位会在空间充足时传入 true，用于切换图标 + 文案形态。 */
  wide?: boolean;
}

type Caller = (method: string, args: unknown, signal?: AbortSignal) => Promise<unknown>;

interface LauncherConfig {
  root: string;
  out: string;
  storage: string;
}

interface RebuildStatus {
  events: AnalyzeProgress[];
  cursor: number;
  done: boolean;
  result: { html?: string; path?: string; nodes?: number; edges?: number } | null;
  error: string | null;
}

interface Preview {
  path: string;
  nodes: number;
  edges: number;
  url: string;
}

const STORAGE_KEY = "depgraph.launcher.config";
const RPC_TIMEOUT_MS = 120_000;
const EMPTY_CONFIG: LauncherConfig = { root: "", out: "", storage: "" };
const MONO_FONT = "var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)";

let launcherCaller: Caller | null = null;

function loadConfig(): LauncherConfig {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return EMPTY_CONFIG;
    const parsed = JSON.parse(raw) as Partial<LauncherConfig>;
    return {
      root: typeof parsed.root === "string" ? parsed.root : "",
      out: typeof parsed.out === "string" ? parsed.out : "",
      storage: typeof parsed.storage === "string" ? parsed.storage : "",
    };
  } catch {
    return EMPTY_CONFIG;
  }
}

function saveConfig(config: LauncherConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // 隐私模式下 localStorage 不可写，忽略即可。
  }
}

function describeProgress(event: AnalyzeProgress): string {
  switch (event.type) {
    case "start":
      return `扫描到 ${event.files} 个待分析文件…`;
    case "file":
      return `分析 ${event.file}（${event.index}/${event.total}）`;
    case "complete":
      return `完成 · ${event.nodes} 节点 / ${event.edges} 边`;
    case "failed":
      return `失败：${event.error}`;
    default:
      return "";
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolveDelay();
    }, { once: true });
  });
}

function createCaller(connection: ClientConnection, timeoutMs: number): Caller {
  return async (method, args, signal) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`DSH RPC 超时: ${method} (${timeoutMs} ms)`)),
        timeoutMs,
      );
    });
    try {
      const result = await Promise.race([
        connection.rpc.call("/api", method, args, signal),
        timeout,
      ]);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

const inputStyle = {
  width: "100%",
  boxSizing: "border-box" as const,
  padding: "6px 8px",
  fontSize: "12px",
  fontFamily: MONO_FONT,
  color: "var(--dsw-alias-label-primary, #e6e9ef)",
  background: "var(--dsw-alias-bg-layer-1, #171b24)",
  border: "1px solid var(--dsw-alias-border-l2, #313a49)",
  borderRadius: "6px",
  outline: "none",
};

const labelStyle = {
  display: "block",
  fontSize: "11px",
  color: "var(--dsw-alias-label-tertiary, #8a94a6)",
  marginBottom: "4px",
};

const primaryButtonStyle = {
  padding: "6px 14px",
  fontSize: "12px",
  fontWeight: 600,
  // 深色主题下 button-primary-fill 为近白色，配套文字必须用 inverted，否则白底白字。
  color: "var(--dsw-alias-label-primary-inverted, #15171a)",
  background: "var(--dsw-alias-button-primary-fill, #f2f4f7)",
  border: "1px solid transparent",
  borderRadius: "6px",
  cursor: "pointer",
};

const primaryHoverHandlers = {
  onMouseEnter: (event: { currentTarget: HTMLElement }) => {
    event.currentTarget.style.background = "var(--dsw-alias-button-primary-hover, #e8ecf2)";
  },
  onMouseLeave: (event: { currentTarget: HTMLElement }) => {
    event.currentTarget.style.background = "var(--dsw-alias-button-primary-fill, #f2f4f7)";
  },
};

const secondaryButtonStyle = {
  padding: "6px 12px",
  fontSize: "12px",
  color: "var(--dsw-alias-label-primary, #e6e9ef)",
  background: "var(--dsw-alias-button-tool-bar-fill, rgba(255,255,255,0.06))",
  border: "1px solid var(--dsw-alias-border-l2, #313a49)",
  borderRadius: "6px",
  cursor: "pointer",
};

const secondaryHoverHandlers = {
  onMouseEnter: (event: { currentTarget: HTMLElement }) => {
    event.currentTarget.style.background = "var(--dsw-alias-button-tool-bar-hover, rgba(255,255,255,0.1))";
  },
  onMouseLeave: (event: { currentTarget: HTMLElement }) => {
    event.currentTarget.style.background = "var(--dsw-alias-button-tool-bar-fill, rgba(255,255,255,0.06))";
  },
};

function LauncherSeat(props: LauncherProps): ReturnType<typeof createElement> {
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<LauncherConfig>(loadConfig);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [anchor, setAnchor] = useState<{ left: number; bottom: number; maxHeight: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  useEffect(() => () => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  }, []);

  const updateField = useCallback((field: keyof LauncherConfig, value: string) => {
    setConfig((previous) => {
      const next = { ...previous, [field]: value };
      saveConfig(next);
      return next;
    });
  }, []);

  const openPanel = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    const margin = 12;
    const width = 420;
    if (rect) {
      // 按钮可能在左侧栏或右侧输入区，统一按左边界定位并钳制进视口，避免面板被推到屏幕外。
      // 左侧栏的按钮让面板向右展开，避免遮挡导航。
      const preferredLeft = rect.left < 240 ? rect.right + 12 : rect.left;
      const left = Math.max(margin, Math.min(preferredLeft, window.innerWidth - width - margin));
      const bottom = Math.min(
        Math.max(margin, window.innerHeight - rect.top + 10),
        window.innerHeight - 120,
      );
      setAnchor({
        left,
        bottom,
        maxHeight: Math.max(240, window.innerHeight - bottom - margin),
      });
    }
    setOpen(true);
  }, []);

  const generate = useCallback(async () => {
    if (busy) return;
    const root = config.root.trim();
    const out = config.out.trim();
    const storage = config.storage.trim();
    setError(null);
    setPreview(null);
    setNotice("");
    if (!root || !out || !storage) {
      setError("三个路径都必须填写");
      return;
    }
    if (!launcherCaller) {
      setError("DSH connection RPC 不可用");
      return;
    }
    const caller = launcherCaller;
    // 先同步开一个空白标签页：异步结束后再跳转会被浏览器拦截弹窗。
    // 必须显式写 about:blank——空字符串会按当前文档地址解析，等于又打开一个 DSH。
    const tab = window.open("about:blank", "_blank");
    if (tab) tab.document.title = "正在生成依赖图…";
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setBusy(true);
    setStatus("正在启动分析…");
    try {
      const started = await caller("depgraph-rebuild-start", { root, out, storage }) as { id?: string };
      if (!started?.id) throw new Error("宿主未返回重建任务标识");
      let cursor = 0;
      let meta: RebuildStatus["result"] = null;
      for (;;) {
        const snapshot = await caller("depgraph-rebuild-status", {
          id: started.id,
          cursor,
        }) as RebuildStatus;
        for (const event of snapshot.events ?? []) {
          const text = describeProgress(event);
          if (text) setStatus(text);
        }
        cursor = Number.isSafeInteger(snapshot.cursor) ? snapshot.cursor : cursor;
        if (snapshot.error) throw new Error(snapshot.error);
        if (snapshot.done) {
          meta = snapshot.result;
          break;
        }
        await delay(150);
      }
      if (!meta?.html) throw new Error("分析结束但宿主未返回 HTML");
      const url = URL.createObjectURL(new Blob([meta.html], { type: "text/html" }));
      previewUrlRef.current = url;
      setPreview({
        path: meta.path ?? out,
        nodes: meta.nodes ?? 0,
        edges: meta.edges ?? 0,
        url,
      });
      setStatus("");
      if (tab && !tab.closed) {
        try {
          tab.location.href = url;
        } catch {
          tab.close();
        }
      }
    } catch (failure) {
      tab?.close();
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }, [busy, config]);

  const showLabel = props.wide !== false;
  const button = createElement(
    "button",
    {
      ref: buttonRef,
      type: "button",
      title: "生成 Python / Rust 依赖图",
      "aria-label": "生成依赖图",
      onClick: openPanel,
      style: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "5px",
        height: "28px",
        padding: showLabel ? "0 10px" : "0",
        width: showLabel ? undefined : "28px",
        marginRight: props.wide === undefined ? "6px" : undefined,
        fontSize: "12px",
        color: "var(--dsw-alias-label-secondary, #b6bfcd)",
        background: "var(--dsw-alias-button-tool-bar-fill, rgba(255,255,255,0.06))",
        border: "1px solid var(--dsw-alias-border-l1, #2a3342)",
        borderRadius: showLabel ? "999px" : "8px",
        cursor: "pointer",
      },
    },
    createElement(
      "svg",
      { width: "13", height: "13", viewBox: "0 0 20 18", "aria-hidden": "true" },
      createElement("g", {
        fill: "none",
        stroke: "currentColor",
        strokeWidth: "1.6",
        strokeLinecap: "round",
      },
        createElement("path", { d: "M6 4.5 10 11.5" }),
        createElement("path", { d: "M14 4.5 10 11.5" }),
        createElement("path", { d: "M6 16.5 10 11.5" }),
      ),
      createElement("g", { fill: "currentColor" },
        createElement("circle", { cx: "5", cy: "3.5", r: "2.2" }),
        createElement("circle", { cx: "15", cy: "3.5", r: "2.2" }),
        createElement("circle", { cx: "6", cy: "16.2", r: "2" }),
        createElement("circle", { cx: "10", cy: "11.8", r: "2.4" }),
      ),
    ),
    showLabel ? "依赖图" : null,
  );

  if (!open) return button;

  const overlay = createElement("div", {
    onClick: () => setOpen(false),
    style: {
      position: "fixed",
      inset: "0",
      zIndex: 2_147_483_000,
      background: "transparent",
    },
  });

  const field = (label: string, key: keyof LauncherConfig, placeholder: string) =>
    createElement(
      "label",
      { style: { display: "block", marginBottom: "10px" } },
      createElement("span", { style: labelStyle }, label),
      createElement("input", {
        type: "text",
        value: config[key],
        placeholder,
        spellCheck: false,
        onChange: (event: { currentTarget: { value: string } }) => updateField(key, event.currentTarget.value),
        style: inputStyle,
      }),
    );

  const footer = createElement(
    "div",
    { style: { display: "flex", alignItems: "center", gap: "8px" } },
    createElement(
      "button",
      {
        type: "button",
        onClick: () => { void generate(); },
        disabled: busy,
        ...primaryHoverHandlers,
        style: busy
          ? { ...primaryButtonStyle, opacity: 0.6, cursor: "default" }
          : primaryButtonStyle,
      },
      busy ? "生成中…" : "生成",
    ),
    createElement(
      "button",
      {
        type: "button",
        onClick: () => setOpen(false),
        ...secondaryHoverHandlers,
        style: secondaryButtonStyle,
      },
      "关闭",
    ),
    createElement(
      "span",
      { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary, #8a94a6)", marginLeft: "auto" } },
      "缓存复用，重复生成更快",
    ),
  );

  const feedback = error
    ? createElement(
        "div",
        {
          role: "alert",
          style: {
            marginTop: "10px",
            fontSize: "12px",
            color: "var(--dsw-alias-function-error, #ff6b6b)",
            wordBreak: "break-all",
          },
        },
        error,
      )
    : status
      ? createElement(
          "div",
          {
            role: "status",
            style: {
              marginTop: "10px",
              fontSize: "12px",
              color: "var(--dsw-alias-label-tertiary, #8a94a6)",
              wordBreak: "break-all",
            },
          },
          status,
        )
      : null;

  const resultBlock = preview
    ? createElement(
        "div",
        { style: { marginTop: "12px" } },
        createElement(
          "div",
          {
            style: {
              fontSize: "12px",
              color: "var(--dsw-alias-label-secondary, #b6bfcd)",
              marginBottom: "6px",
            },
          },
          `${preview.nodes} 节点 · ${preview.edges} 边`,
        ),
        createElement("iframe", {
          title: "依赖图预览",
          src: preview.url,
          sandbox: "allow-scripts allow-same-origin",
          style: {
            width: "100%",
            height: "260px",
            border: "1px solid var(--dsw-alias-border-l2, #313a49)",
            borderRadius: "8px",
            background: "#10131a",
          },
        }),
        createElement(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "8px" } },
          createElement(
            "button",
            {
              type: "button",
              onClick: () => window.open(preview.url, "_blank"),
              ...primaryHoverHandlers,
              style: primaryButtonStyle,
            },
            "在新标签页打开",
          ),
          createElement(
            "button",
            {
              type: "button",
              onClick: () => {
                void navigator.clipboard?.writeText(preview.path);
                setNotice("已复制文件路径");
              },
              ...secondaryHoverHandlers,
              style: secondaryButtonStyle,
            },
            "复制路径",
          ),
          notice
            ? createElement(
                "span",
                {
                  role: "status",
                  style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary, #8a94a6)" },
                },
                notice,
              )
            : null,
        ),
        createElement(
          "div",
          {
            style: {
              marginTop: "6px",
              fontSize: "11px",
              fontFamily: MONO_FONT,
              color: "var(--dsw-alias-label-quaternary, #6b7484)",
              wordBreak: "break-all",
            },
          },
          preview.path,
        ),
      )
    : null;

  const panel = createElement(
    "div",
    {
      role: "dialog",
      "aria-label": "生成依赖图",
      style: {
        position: "fixed",
        left: `${anchor?.left ?? 16}px`,
        bottom: `${anchor?.bottom ?? 16}px`,
        width: "420px",
        maxWidth: "calc(100vw - 24px)",
        maxHeight: `${anchor?.maxHeight ?? 560}px`,
        overflowY: "auto",
        padding: "14px",
        zIndex: 2_147_483_001,
        background: "var(--dsw-alias-bg-base, #0f131a)",
        border: "1px solid var(--dsw-alias-border-l2, #313a49)",
        borderRadius: "12px",
        boxShadow: "0 16px 40px rgba(0, 0, 0, 0.45)",
        color: "var(--dsw-alias-label-primary, #e6e9ef)",
      },
    },
    createElement(
      "div",
      {
        style: {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: "12px",
          fontSize: "13px",
          fontWeight: 600,
        },
      },
      "生成依赖图",
      createElement(
        "button",
        {
          type: "button",
          onClick: () => setOpen(false),
          "aria-label": "关闭",
          style: {
            border: "none",
            background: "transparent",
            color: "var(--dsw-alias-label-tertiary, #8a94a6)",
            fontSize: "16px",
            lineHeight: 1,
            cursor: "pointer",
          },
        },
        "×",
      ),
    ),
    field("项目根目录（Python / Rust 项目绝对路径）", "root", "E:/my-project"),
    field("输出 HTML（绝对路径）", "out", "E:/my-project-out/graph.html"),
    field("缓存目录（绝对路径）", "storage", "E:/my-project-out/cache"),
    footer,
    feedback,
    resultBlock,
  );

  return createElement("span", { style: { display: "contents" } }, button, overlay, panel);
}

export function registerLauncher(ctx: LauncherSlotContext): void {
  launcherCaller = createCaller(ctx.connection, RPC_TIMEOUT_MS);
  // 侧边栏底部是 root 作用域，欢迎页与任意会话中都常驻可见。
  ctx.slots.register(
    { name: "sidebar.footer.action", id: "depgraph-launcher" },
    LauncherSeat,
  );
  // 输入框右侧是 session 作用域，对话过程中更顺手。
  ctx.slots.register(
    { name: "conversation.input.right", id: "depgraph-launcher" },
    LauncherSeat,
  );
}
