import {
  ModuleTree,
  visibleRowRange,
  type TreeEdge,
  type TreeNode,
  type TreeRow,
} from "./tree-model";
import { buildFunctionTree, functionNodeLabel, type FunctionTreeResult } from "./function-tree";
import { buildFunctionDetails, formatNodeLanguage, searchGraph } from "./details-model";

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
    boundaries?: string[];
  };
  meta: {
    rootName: string;
    stats: { files: number; modules: number; packages: number; externalPackages: number; edges: number; entries: number; failed: number; parsedCoverage: number; edgeCoverage: number; functions?: number; calls?: number };
    failures?: Array<{ file: string; line: number; message: string; stage: string }>;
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
      lang: packed.pools.languages[Number(row[1])],
      kind: packed.pools.kinds[Number(row[2])],
      name: packed.pools.names[Number(row[3])],
      qualname: packed.pools.qualnames[Number(row[4])],
      signature: packed.pools.signatures[Number(row[5])],
      unit: String(packed.units[Number(row[6])]?.[1] ?? ""),
      file: Number(row[7]) >= 0 ? packed.files[Number(row[7])] : "",
      line: Number(row[8]),
      external: (flags & 1) !== 0,
      exported: (flags & 2) !== 0,
      entry: (flags & 4) !== 0,
      parsed: PARSED_STATES[(flags >> 3) & 3],
      ownerType: Number(row[11]) >= 0 ? packed.pools.ownerTypes[Number(row[11])] : undefined,
      boundary: Number(row[12]) >= 0 ? packed.pools.boundaries?.[Number(row[12])] : undefined,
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
      source: Number(row[7]) >= 0 ? packed.pools.sources[Number(row[7])] : undefined,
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
    const moduleNodes = nodes.map((node) =>
      node.kind === "module" || node.kind === "package" || node.kind === "extern" ? node : { ...node, external: true }
    );
    const moduleEdges = edges.filter((edge) => edge.kind === "import" || edge.kind === "include");
    const tree = new ModuleTree(moduleNodes, moduleEdges);
    const expanded = new Set<string>();
    let rows: TreeRow[] = [];
    let cancelExpansion = false;
    const host = resolveHost();

    summary.textContent = `${packed.meta.rootName} · ${packed.meta.stats.modules} 模块 · ${packed.meta.stats.functions ?? 0} 函数 · ${packed.meta.stats.packages} 包 · ${packed.meta.stats.externalPackages} 外部包 · ${packed.meta.stats.edges} 条依赖 · 失败 ${packed.meta.stats.failed} 文件 · 文件解析率 ${packed.meta.stats.parsedCoverage}% · 边确定率 ${packed.meta.stats.edgeCoverage}%`;
    summary.title = (packed.meta.failures ?? []).map((failure) => `${failure.file}:${failure.line} [${failure.stage}] ${failure.message}`).join("\n");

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
          if (node) {
            showExternalDependencies(node);
            if (node.kind === "module" || node.kind === "package") setCallModule(node.file);
          }
        };
        group.addEventListener("click", activate);
        group.addEventListener("dblclick", () => {
          if (node) showDetails(node.index);
        });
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

    const detailTitle = document.getElementById("detail-title") as HTMLHeadingElement;
    const detailPath = document.getElementById("detail-path") as HTMLDivElement;
    const detailMeta = document.getElementById("detail-meta") as HTMLDivElement;
    const globalSearch = document.getElementById("global-search") as HTMLInputElement;
    const searchResults = document.getElementById("search-results") as HTMLDivElement;
    const callSvg = document.getElementById("call-graph") as unknown as SVGSVGElement;
    const callViewport = document.getElementById("call-viewport") as HTMLElement;
    const callProgress = document.getElementById("call-progress") as HTMLSpanElement;
    const callFilter = document.getElementById("call-filter") as HTMLInputElement;
    let selectedId: number | null = null;
    let granularity: "function" | "module" = "function";
    let showPossible = true;
    let showHeuristic = false;
    let currentModuleFile = "";
    let functionTree: FunctionTreeResult | null = null;
    let callExpanded = new Set<string>();
    let callRows: TreeRow[] = [];
    let filterMatchIndex = -1;

    const fillDetailList = (id: string, items: Array<{ node: TreeNode; edge: TreeEdge; weight: number }>): void => {
      const list = document.getElementById(id) as HTMLUListElement;
      list.replaceChildren();
      for (const item of items) {
        const li = document.createElement("li");
        const button = document.createElement("button");
        const confidence = item.edge.confidence === "exact" ? "确定" : item.edge.confidence === "possible" ? "可能" : "启发式";
        const boundary = item.edge.source === "pyo3" ? " · PyO3 边界" : "";
        button.textContent = `${item.node.qualname} · ${confidence}${item.weight > 1 ? ` · ${item.weight} 次` : ""}${boundary}`;
        button.title = `${button.textContent}${item.edge.note ? `\n${item.edge.note}` : ""}`;
        button.addEventListener("click", () => showDetails(item.node.index));
        li.append(button);
        list.append(li);
      }
    };
    const renderDetails = (): void => {
      const details = buildFunctionDetails(nodes, edges, selectedId, granularity);
      if (!details) return;
      const node = details.selected;
      const bridged = edges.some((edge) => edge.source === "pyo3" && (edge.from === node.index || edge.to === node.index));
      detailTitle.textContent = node.qualname;
      detailPath.textContent = node.file ? `${node.file}:${node.line}` : "外部节点";
      detailMeta.textContent = `${node.signature ?? ""}\n${formatNodeLanguage({ lang: node.lang, boundary: node.boundary ?? (bridged ? "pyo3" : undefined) })} · 包 ${node.unit} · 类型 ${node.ownerType ?? "-"} · ${node.exported ? "导出" : "未导出"} · 解析 ${node.parsed} · 边确定率 ${packed.meta.stats.edgeCoverage}%`;
      const upstream = [...details.upstream.exact, ...(showPossible ? details.upstream.possible : []), ...(showHeuristic ? details.upstream.heuristic : [])];
      const downstream = [...details.downstream.exact, ...(showPossible ? details.downstream.possible : []), ...(showHeuristic ? details.downstream.heuristic : [])];
      fillDetailList("upstream-list", upstream);
      fillDetailList("downstream-list", downstream);
      setVisible(openLocation, Boolean(host?.openLocation && node.file));
      openLocation.onclick = () => host?.openLocation?.(node.file, node.line);
    };
    const showDetails = (index: number): void => {
      selectedId = index;
      granularity = nodes[index]?.kind === "module" || nodes[index]?.kind === "package" ? "module" : "function";
      document.getElementById("granularity-function")?.classList.toggle("active", granularity === "function");
      document.getElementById("granularity-module")?.classList.toggle("active", granularity === "module");
      renderDetails();
    };
    globalSearch.addEventListener("input", () => {
      searchResults.replaceChildren();
      for (const group of searchGraph(nodes, globalSearch.value)) {
        const heading = document.createElement("div");
        heading.className = "search-group";
        heading.textContent = group.label;
        searchResults.append(heading);
        for (const result of group.results) {
          const button = document.createElement("button");
          button.className = "search-result";
          const language = formatNodeLanguage(result);
          button.textContent = `${language ? `${language} · ` : ""}${result.qualname} · ${result.file}`;
          button.addEventListener("click", () => {
            if (result.kind === "module" || result.kind === "package") setCallModule(result.file);
            showDetails(result.index);
            searchResults.replaceChildren();
          });
          searchResults.append(button);
        }
      }
    });
    document.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        globalSearch.focus();
        globalSearch.select();
      }
    });
    document.getElementById("granularity-function")?.addEventListener("click", () => {
      granularity = "function";
      renderDetails();
    });
    document.getElementById("granularity-module")?.addEventListener("click", () => {
      granularity = "module";
      renderDetails();
    });
    document.getElementById("toggle-possible")?.addEventListener("click", (event) => {
      showPossible = !showPossible;
      (event.currentTarget as HTMLButtonElement).textContent = showPossible ? "隐藏可能边" : "显示可能边";
      renderDetails();
    });
    document.getElementById("toggle-heuristic")?.addEventListener("click", (event) => {
      showHeuristic = !showHeuristic;
      (event.currentTarget as HTMLButtonElement).textContent = showHeuristic ? "隐藏启发式边" : "显示启发式边";
      if (currentModuleFile) setCallModule(currentModuleFile);
      renderDetails();
    });

    const renderCallRows = (): void => {
      if (!functionTree) return;
      const rowHeight = 34;
      const maximumDepth = callRows.reduce((maximum, row) => Math.max(maximum, row.depth), 0);
      const width = Math.max(callViewport.clientWidth, (maximumDepth + 1) * 215 + 30);
      const height = Math.max(callViewport.clientHeight, callRows.length * rowHeight + 24);
      callSvg.setAttribute("width", String(width));
      callSvg.setAttribute("height", String(height));
      const scrollTop = Math.min(callViewport.scrollTop, Math.max(0, height - callViewport.clientHeight));
      const { start, end } = visibleRowRange(callRows.length, scrollTop, callViewport.clientHeight, rowHeight);
      const fragment = document.createDocumentFragment();
      const query = callFilter.value.trim().toLowerCase();
      for (let index = start; index < end; index += 1) {
        const row = callRows[index];
        const node = row.node;
        const summary = row.kind === "external-summary";
        if (!node && !summary) continue;
        const displayName = summary ? `外部调用 ${row.externalEdges.length} 项` : node!.kind === "group" ? node!.name : functionNodeLabel(node!);
        const group = svgElement("g");
        group.setAttribute("transform", `translate(${row.depth * 215 + 12},${index * rowHeight + 10})`);
        const classes = ["node"];
        if (summary || node?.external) classes.push("external");
        if (query && `${displayName}\n${node?.qualname ?? ""}`.toLowerCase().includes(query)) classes.push("match");
        group.setAttribute("class", classes.join(" "));
        group.setAttribute("tabindex", "0");
        group.setAttribute("role", "treeitem");
        const rect = svgElement("rect");
        rect.setAttribute("width", "190");
        rect.setAttribute("height", "26");
        rect.setAttribute("rx", "5");
        const text = svgElement("text");
        text.setAttribute("x", "8");
        text.setAttribute("y", "17");
        const hasChildren = summary || Boolean(node && (functionTree.tree.children(node).length > 0 || functionTree.tree.externalChildren(node).length > 0));
        const toggle = hasChildren && !row.cycle ? callExpanded.has(row.key) ? " ▾" : " ▸" : "";
        const prefix = row.cycle ? "↩ " : node?.kind === "type" ? "▣ " : node?.kind === "method" ? "◇ " : "";
        const label = `${prefix}${displayName}${toggle}`;
        text.textContent = label.length > 27 ? `${label.slice(0, 25)}…` : label;
        const title = svgElement("title");
        title.textContent = summary
          ? row.externalEdges.map((edge) => nodes[edge.to]?.qualname ?? "外部调用").join("\n")
          : `${node!.qualname}${node!.ownerType ? `\n${node!.ownerType}` : ""}`;
        group.append(rect, text, title);
        const activate = (): void => {
          if (hasChildren && !row.cycle) {
            if (callExpanded.has(row.key)) callExpanded.delete(row.key);
            else callExpanded.add(row.key);
            callRows = functionTree!.tree.buildRows(callExpanded);
            renderCallRows();
          }
        };
        group.addEventListener("click", activate);
        if (node) group.addEventListener("dblclick", () => showDetails(node.index));
        group.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") activate();
        });
        fragment.append(group);
      }
      callSvg.replaceChildren(fragment);
      callProgress.textContent = `${callRows.length} 行 · ${end - start} 渲染`;
    };
    const setCallModule = (file: string): void => {
      currentModuleFile = file;
      functionTree = buildFunctionTree(nodes, edges, file, { includeHeuristic: showHeuristic });
      callExpanded = new Set(functionTree.expanded);
      callRows = functionTree.rows;
      filterMatchIndex = -1;
      renderCallRows();
    };
    callViewport.addEventListener("scroll", () => requestAnimationFrame(renderCallRows));
    callFilter.addEventListener("input", () => {
      filterMatchIndex = -1;
      renderCallRows();
    });
    document.getElementById("call-filter-next")?.addEventListener("click", () => {
      const query = callFilter.value.trim().toLowerCase();
      if (!query) return;
      const matches = callRows.filter((row) => row.node && `${row.node.name}\n${row.node.qualname}`.toLowerCase().includes(query));
      if (matches.length === 0) return;
      filterMatchIndex = (filterMatchIndex + 1) % matches.length;
      callViewport.scrollTop = Math.max(0, callRows.indexOf(matches[filterMatchIndex]) * 34 - callViewport.clientHeight / 2);
      renderCallRows();
    });
    document.getElementById("call-collapse")?.addEventListener("click", () => {
      callExpanded.clear();
      callRows = functionTree?.tree.buildRows(callExpanded) ?? [];
      renderCallRows();
    });
    document.getElementById("call-expand-depth")?.addEventListener("click", () => {
      if (!functionTree) return;
      const input = document.getElementById("call-depth") as HTMLInputElement;
      const depth = Math.max(1, Math.min(12, Number(input.value) || 1));
      callExpanded.clear();
      for (const step of functionTree.tree.expansionSteps(depth)) {
        for (const key of step.keys) callExpanded.add(key);
      }
      callRows = functionTree.tree.buildRows(callExpanded);
      renderCallRows();
    });
    document.getElementById("call-expand-all")?.addEventListener("click", () => {
      if (!functionTree) return;
      callExpanded.clear();
      for (const step of functionTree.tree.expansionSteps(Number.POSITIVE_INFINITY)) {
        for (const key of step.keys) callExpanded.add(key);
      }
      callRows = functionTree.tree.buildRows(callExpanded);
      renderCallRows();
    });
    const initialModule = nodes.find((node) => node.entry && (node.kind === "module" || node.kind === "package"))
      ?? nodes.find((node) => node.kind === "module" || node.kind === "package");
    if (initialModule) setCallModule(initialModule.file);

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
