import {
  ModuleTree,
  visibleRowRange,
  type TreeEdge,
  type TreeNode,
  type TreeRow,
} from "./tree-model";

interface PackedGraph {
  v: number;
  files: string[];
  units: unknown[][];
  nodes: unknown[][];
  edges: unknown[][];
  pools: {
    languages: string[];
    kinds: string[];
    edgeKinds: string[];
    confidences: string[];
    names: string[];
    qualnames: string[];
    signatures: string[];
    ownerTypes: string[];
    notes: string[];
    sources: string[];
  };
  meta: {
    rootName: string;
    stats: { files: number; modules: number; packages: number; externalPackages: number; edges: number; entries: number; failed: number; parsedCoverage: number; edgeCoverage: number };
  };
}

interface HostBridge {
  rebuild?: () => Promise<unknown> | AsyncIterable<{ type?: string; file?: string; error?: string }>;
  openLocation?: (file: string, line: number) => void;
}

declare global {
  interface Window {
    __DEPGRAPH_HOST__?: HostBridge;
    __DEPGRAPH_HOSTS__?: Record<string, HostBridge>;
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
const PARSED_STATES = ["full", "boundary", "failed", "none"];

function svgElement<K extends keyof SVGElementTagNameMap>(name: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, name);
}

export function decodeGraph(packed: PackedGraph): { nodes: TreeNode[]; edges: TreeEdge[] } {
  const nodes = packed.nodes.map((row) => {
    const flags = Number(row[10]);
    return {
      index: Number(row[0]),
      kind: packed.pools.kinds[Number(row[2])],
      name: packed.pools.names[Number(row[3])],
      qualname: packed.pools.qualnames[Number(row[4])],
      unit: String(packed.units[Number(row[6])]?.[1] ?? ""),
      file: Number(row[7]) >= 0 ? packed.files[Number(row[7])] : "",
      line: Number(row[8]),
      external: (flags & 1) !== 0,
      exported: (flags & 2) !== 0,
      entry: (flags & 4) !== 0,
      parsed: PARSED_STATES[(flags >> 3) & 3],
    };
  });
  const edges = packed.edges.flatMap((row) => {
    const from = Number(row[0]);
    const to = Number(row[1]);
    if (row[0] == null || row[1] == null || !Number.isInteger(from) || !Number.isInteger(to) || !nodes[from] || !nodes[to]) {
      return [];
    }
    return [{
      from,
      to,
      kind: packed.pools.edgeKinds[Number(row[2])],
      confidence: packed.pools.confidences[Number(row[3])],
      file: Number(row[4]) >= 0 ? packed.files[Number(row[4])] : "",
      line: Number(row[5]),
      note: Number(row[6]) >= 0 ? packed.pools.notes[Number(row[6])] : "",
    }];
  });
  return { nodes, edges };
}

async function decompressPayload(): Promise<PackedGraph> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("当前浏览器不支持 DecompressionStream('gzip')，请使用近期版本的 Chrome、Edge 或 Firefox。");
  }
  const encoded = document.getElementById("depgraph-data")?.textContent?.trim() ?? "";
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const json = await new Response(stream).text();
  return JSON.parse(json) as PackedGraph;
}

function resolveHost(): HostBridge | null {
  if (window.__DEPGRAPH_HOST__) return window.__DEPGRAPH_HOST__;
  try {
    if (window.parent === window) return null;
    const instanceId = new URLSearchParams(window.location.hash.slice(1)).get("depgraph");
    if (instanceId) {
      const bridge = window.parent.__DEPGRAPH_HOSTS__?.[instanceId];
      if (bridge) return bridge;
    }
    return window.parent.__DEPGRAPH_HOST__ ?? null;
  } catch {
    return null;
  }
}

function setVisible(element: HTMLElement, visible: boolean): void {
  element.hidden = !visible;
}

export async function bootstrap(): Promise<void> {
  const summary = document.getElementById("summary") as HTMLDivElement;
  const svg = document.getElementById("graph") as unknown as SVGSVGElement;
  const viewport = document.getElementById("viewport") as HTMLElement;
  const depthInput = document.getElementById("depth") as HTMLInputElement;
  const expandAllButton = document.getElementById("expand-all") as HTMLButtonElement;
  const cancelButton = document.getElementById("cancel") as HTMLButtonElement;
  const progressText = document.getElementById("progress-text") as HTMLSpanElement;
  const externalList = document.getElementById("external-list") as HTMLUListElement;
  const externalEmpty = document.getElementById("external-empty") as HTMLParagraphElement;
  const moduleTitle = document.getElementById("module-title") as HTMLHeadingElement;
  const modulePath = document.getElementById("module-path") as HTMLDivElement;
  const openLocation = document.getElementById("open-location") as HTMLButtonElement;

  try {
    const packed = await decompressPayload();
    const { nodes, edges } = decodeGraph(packed);
    const tree = new ModuleTree(nodes, edges);
    const expanded = new Set<string>();
    let rows: TreeRow[] = [];
    let cancelExpansion = false;
    const host = resolveHost();

    summary.textContent = `${packed.meta.rootName} · ${packed.meta.stats.modules} 模块 · ${packed.meta.stats.packages} 包 · ${packed.meta.stats.externalPackages} 外部包 · ${packed.meta.stats.edges} 条依赖 · 文件解析率 ${packed.meta.stats.parsedCoverage}% · 边确定率 ${packed.meta.stats.edgeCoverage}%`;

    const showExternalDependencies = (node: TreeNode): void => {
      moduleTitle.textContent = node.qualname;
      modulePath.textContent = node.file ? `${node.file}:${node.line}` : "外部包";
      externalList.replaceChildren();
      const externalEdges = tree.externalChildren(node);
      for (const edge of externalEdges) {
        const item = document.createElement("li");
        const name = document.createElement("div");
        name.textContent = `${nodes[edge.to].qualname} · ${edge.confidence === "exact" ? "确定" : edge.confidence === "possible" ? "可能" : "启发式"}`;
        const line = document.createElement("div");
        line.className = "line";
        line.textContent = `${edge.file}:${edge.line}`;
        item.append(name, line);
        externalList.append(item);
      }
      externalEmpty.textContent = externalEdges.length === 0 ? "该模块没有未解析的外部包依赖" : "";
      setVisible(openLocation, Boolean(host?.openLocation && node.file));
      openLocation.onclick = () => host?.openLocation?.(node.file, node.line);
    };

    const rowHeight = 38;
    const columnWidth = 240;
    const renderVisibleRows = (): void => {
      const maximumDepth = rows.reduce((maximum, row) => Math.max(maximum, row.depth), 0);
      const width = Math.max(viewport.clientWidth, (maximumDepth + 1) * columnWidth + 40);
      const height = Math.max(viewport.clientHeight, rows.length * rowHeight + 32);
      svg.setAttribute("width", String(width));
      svg.setAttribute("height", String(height));
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const scrollTop = Math.min(viewport.scrollTop, Math.max(0, height - viewport.clientHeight));
      const { start, end } = visibleRowRange(rows.length, scrollTop, viewport.clientHeight, rowHeight);
      const fragment = document.createDocumentFragment();

      for (let index = start; index < end; index += 1) {
        const row = rows[index];
        const x = row.depth * columnWidth + 20;
        const y = index * rowHeight + 16;
        if (row.parent >= 0) {
          const parent = rows[row.parent];
          const parentX = parent.depth * columnWidth + 220;
          const parentY = row.parent * rowHeight + 31;
          const path = svgElement("path");
          path.setAttribute("d", `M ${parentX} ${parentY} C ${parentX + 35} ${parentY}, ${x - 35} ${y + 15}, ${x} ${y + 15}`);
          path.setAttribute("class", `edge ${row.incomingEdge?.confidence ?? "exact"}`);
          fragment.append(path);
        }
      }

      for (let index = start; index < end; index += 1) {
        const row = rows[index];
        const x = row.depth * columnWidth + 20;
        const y = index * rowHeight + 16;
        const group = svgElement("g");
        group.setAttribute("transform", `translate(${x},${y})`);
        const node = row.node;
        const summaryRow = row.kind === "external-summary";
        const classes = ["node"];
        if (summaryRow) classes.push("external", "external-summary");
        if (node?.entry) classes.push("entry");
        if (node?.external) classes.push("external");
        if (node?.parsed === "failed") classes.push("failed");
        group.setAttribute("class", classes.join(" "));
        group.setAttribute("tabindex", "0");
        group.setAttribute("role", "treeitem");
        group.setAttribute("aria-expanded", String(expanded.has(row.key)));
        const rect = svgElement("rect");
        rect.setAttribute("width", "200");
        rect.setAttribute("height", "30");
        rect.setAttribute("rx", "6");
        const label = svgElement("text");
        label.setAttribute("x", "10");
        label.setAttribute("y", "19");
        const hasChildren = summaryRow || Boolean(node && !row.cycle && (tree.children(node).length > 0 || tree.externalChildren(node).length > 0));
        const toggle = hasChildren ? (expanded.has(row.key) ? " ▾" : " ▸") : "";
        let fullLabel: string;
        let titleText: string;
        if (summaryRow) {
          const names = row.externalEdges.map((edge) => nodes[edge.to].qualname);
          fullLabel = `◇ 外部依赖 ${names.length} 项 · ${names.slice(0, 3).join(", ")}${toggle}`;
          titleText = `外部依赖\n${names.join("\n")}`;
        } else if (node) {
          const marker = row.cycle ? "↩ " : node.entry ? "● " : node.kind === "package" ? "▣ " : node.external ? "◇ " : "";
          fullLabel = `${marker}${node.name}${toggle}`;
          titleText = `${node.qualname}${node.file ? `\n${node.file}:${node.line}` : ""}${row.incomingEdge?.note ? `\n${row.incomingEdge.note}` : ""}`;
        } else {
          continue;
        }
        label.textContent = fullLabel.length > 29 ? `${fullLabel.slice(0, 27)}…` : fullLabel;
        const title = svgElement("title");
        title.textContent = titleText;
        group.append(rect, label, title);
        const activate = (): void => {
          if (hasChildren) {
            if (expanded.has(row.key)) expanded.delete(row.key);
            else expanded.add(row.key);
            render();
          }
          if (node) showExternalDependencies(node);
        };
        group.addEventListener("click", activate);
        group.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            activate();
          }
        });
        fragment.append(group);
      }
      svg.replaceChildren(fragment);
      progressText.textContent = `${rows.length} 个展开节点 · 已渲染 ${end - start}`;
    };

    let scheduledFrame: number | null = null;
    viewport.addEventListener("scroll", () => {
      if (scheduledFrame !== null) return;
      scheduledFrame = requestAnimationFrame(() => {
        scheduledFrame = null;
        renderVisibleRows();
      });
    });

    const render = (): void => {
      rows = tree.buildRows(expanded);
      renderVisibleRows();
    };

    const expandToDepth = (targetDepth: number): void => {
      expanded.clear();
      for (const step of tree.expansionSteps(targetDepth)) {
        for (const key of step.keys) expanded.add(key);
      }
      render();
    };

    const expandAll = async (): Promise<void> => {
      expanded.clear();
      cancelExpansion = false;
      expandAllButton.disabled = true;
      setVisible(cancelButton, true);
      for (const step of tree.expansionSteps(Number.POSITIVE_INFINITY)) {
        if (cancelExpansion) break;
        for (const key of step.keys) expanded.add(key);
        if (step.visited % 250 === 0) {
          progressText.textContent = `正在展开 · 已遍历 ${step.visited} 个路径节点`;
          await new Promise<void>((resolveFrame) => requestAnimationFrame(() => resolveFrame()));
        }
      }
      expandAllButton.disabled = false;
      setVisible(cancelButton, false);
      render();
      if (cancelExpansion) progressText.textContent = `已中断 · ${rows.length} 个展开节点`;
    };

    document.getElementById("collapse-all")?.addEventListener("click", () => {
      expanded.clear();
      depthInput.value = "1";
      render();
    });
    document.getElementById("expand-depth")?.addEventListener("click", () => {
      const depth = Math.max(1, Math.min(12, Number(depthInput.value) || 1));
      depthInput.value = String(depth);
      expandToDepth(depth);
    });
    expandAllButton.addEventListener("click", () => void expandAll());
    cancelButton.addEventListener("click", () => { cancelExpansion = true; });
    document.getElementById("fullscreen")?.addEventListener("click", () => {
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    });

    if (host?.rebuild) {
      const rebuildButton = document.createElement("button");
      rebuildButton.textContent = "重新构建";
      rebuildButton.addEventListener("click", () => {
        void (async () => {
          rebuildButton.disabled = true;
          rebuildButton.textContent = "构建中…";
          try {
            const result = host.rebuild!();
            if (Symbol.asyncIterator in Object(result)) {
              for await (const event of result as AsyncIterable<{ type?: string; file?: string; error?: string }>) {
                rebuildButton.textContent = event.type === "file" && event.file ? `构建中 · ${event.file}` : "构建中…";
                if (event.type === "failed") throw new Error(event.error ?? "构建失败");
              }
            } else {
              await result;
            }
            rebuildButton.textContent = "构建完成";
          } catch (error) {
            rebuildButton.textContent = `构建失败: ${(error as Error).message}`;
          } finally {
            window.setTimeout(() => {
              rebuildButton.disabled = false;
              rebuildButton.textContent = "重新构建";
            }, 1800);
          }
        })();
      });
      document.getElementById("host-actions")?.append(rebuildButton);
    }

    expandToDepth(6);
  } catch (error) {
    const errorPanel = document.getElementById("error") as HTMLDivElement;
    errorPanel.textContent = `依赖图加载失败\n\n${(error as Error).stack ?? (error as Error).message}`;
    setVisible(errorPanel, true);
    summary.textContent = "加载失败";
  }
}

if (typeof document !== "undefined") void bootstrap();
