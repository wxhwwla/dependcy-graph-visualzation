import type { DependencyGraph } from "../core/types";
import { gzipGraphForHtml } from "../core/pack";
import { rendererBundle } from "./generated";

function escapeInlineScript(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script");
}

export function renderOfflineHtml(graph: DependencyGraph): string {
  if (!rendererBundle.trim()) {
    throw new Error("浏览器渲染器尚未构建，请先运行 build:renderer");
  }
  const payload = gzipGraphForHtml(graph);
  const title = `${graph.rootName} · 依赖图`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${title.replace(/[<>&"]/g, "")}</title>
<style>
:root{color-scheme:dark;font-family:Inter,"Segoe UI","Microsoft YaHei",sans-serif;background:#10131a;color:#e8edf7;font-synthesis:none}
*{box-sizing:border-box}body{margin:0;overflow:hidden}button,input{font:inherit}button{background:#242b38;color:#e8edf7;border:1px solid #3b4557;border-radius:6px;padding:6px 11px;cursor:pointer}button:hover{background:#303a4a}button:disabled{opacity:.45;cursor:default}
#header{height:58px;display:flex;align-items:center;gap:16px;padding:0 18px;border-bottom:1px solid #2b3341;background:#171b24}#header h1{font-size:16px;margin:0;white-space:nowrap}#summary{font-size:12px;color:#9da9bc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}#host-actions{display:flex;gap:8px}
#toolbar{height:48px;display:flex;align-items:center;gap:8px;padding:0 16px;border-bottom:1px solid #2b3341;background:#141922}#toolbar .spacer{flex:1}#depth{width:58px;background:#10151e;color:#e8edf7;border:1px solid #3b4557;border-radius:6px;padding:5px}#progress-text{font-size:12px;color:#aab6c9}
#layout{display:grid;grid-template-columns:minmax(0,1fr) 280px;height:calc(100vh - 106px)}#viewport{overflow:auto;position:relative;background-color:#10131a;background-image:radial-gradient(#28303d 1px,transparent 1px);background-size:22px 22px}#graph{display:block;min-width:100%;min-height:100%}.node{cursor:pointer}.node rect{fill:#202837;stroke:#60718d;stroke-width:1.2}.node.entry rect{fill:#163b36;stroke:#4fd1b5;stroke-width:2}.node.external rect{fill:#211f2c;stroke:#a295bf;stroke-dasharray:5 4}.node.failed rect{fill:#3b2026;stroke:#e37989}.node text{fill:#e8edf7;font-size:12px;pointer-events:none}.node .sub{fill:#9eabc0;font-size:10px}.edge{fill:none;stroke:#6c7b91;stroke-width:1.2;opacity:.78}.edge.possible{stroke-dasharray:6 4}.edge.heuristic{stroke-dasharray:2 4}.edge-label{fill:#8d9bb0;font-size:10px}
#sidebar{border-left:1px solid #2b3341;background:#171b24;overflow:auto;padding:16px}#sidebar h2{font-size:13px;margin:0 0 6px}#sidebar h3{font-size:12px;color:#aab6c9;margin:18px 0 8px}#module-path{font-size:11px;color:#8f9db2;word-break:break-all}#external-list{list-style:none;padding:0;margin:10px 0}#external-list li{padding:7px 8px;border-bottom:1px solid #293140;font-size:12px;word-break:break-word}#external-list .line{color:#8492a8;font-size:10px;margin-top:3px}.empty{color:#7f8ca1;font-size:12px;margin-top:18px}.link-button{padding:3px 7px;font-size:11px;margin-top:10px}#error{position:fixed;inset:20% 15%;padding:28px;background:#321e26;border:1px solid #a75465;border-radius:12px;white-space:pre-wrap;overflow:auto;z-index:10}
@media(max-width:1099px){#layout{grid-template-columns:1fr}#sidebar{display:none}#summary{display:none}}
</style>
</head>
<body>
<header id="header"><h1>模块依赖图 · M0</h1><div id="summary">正在解压图数据…</div><div id="host-actions"></div></header>
<div id="toolbar">
<button id="collapse-all">全部收起</button><button id="expand-depth">展开到</button><input id="depth" type="number" min="1" max="12" value="6" aria-label="展开层级"><button id="expand-all">展开全部</button><button id="cancel" hidden>中断</button><span id="progress-text"></span><span class="spacer"></span><button id="fullscreen">全屏</button>
</div>
<main id="layout"><section id="viewport"><svg id="graph" role="img" aria-label="Python 模块依赖图"></svg></section><aside id="sidebar"><h2 id="module-title">外部依赖</h2><div id="module-path">单击模块查看其外部依赖</div><button id="open-location" class="link-button" hidden>打开源码位置</button><h3>当前模块的外部包</h3><ul id="external-list"></ul><p id="external-empty" class="empty">尚未选择模块</p></aside></main>
<div id="error" hidden></div>
<script id="depgraph-data" type="application/octet-stream">${payload}</script>
<script>${escapeInlineScript(rendererBundle)}</script>
</body>
</html>`;
}
