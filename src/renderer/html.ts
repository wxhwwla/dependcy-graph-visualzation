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
*{box-sizing:border-box}body{margin:0;overflow:hidden}button,input{font:inherit}button{background:#242b38;color:#e8edf7;border:1px solid #3b4557;border-radius:6px;padding:5px 9px;cursor:pointer}button:hover{background:#303a4a}button:disabled{opacity:.45;cursor:default}input{background:#10151e;color:#e8edf7;border:1px solid #3b4557;border-radius:6px;padding:5px 7px}
#header{height:58px;display:flex;align-items:center;gap:16px;padding:0 18px;border-bottom:1px solid #2b3341;background:#171b24}#header h1{font-size:16px;margin:0;white-space:nowrap}#summary{font-size:12px;color:#9da9bc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}#host-actions{display:flex;gap:8px}
#toolbar,.panel-toolbar{min-height:46px;display:flex;align-items:center;gap:7px;padding:6px 12px;border-bottom:1px solid #2b3341;background:#141922}#toolbar .spacer{flex:1}#depth,#call-depth{width:48px}#progress-text,#call-progress{font-size:11px;color:#aab6c9;white-space:nowrap}
#layout{display:grid;grid-template-columns:minmax(280px,1fr) minmax(330px,1.15fr) 340px;height:calc(100vh - 104px)}.panel{min-width:0;min-height:0;display:flex;flex-direction:column;border-right:1px solid #2b3341}#viewport,#call-viewport{overflow:auto;position:relative;flex:1;min-height:0;background-color:#10131a;background-image:radial-gradient(#28303d 1px,transparent 1px);background-size:22px 22px}#graph,#call-graph{display:block;min-width:100%;min-height:100%}.node{cursor:pointer}.node rect{fill:#202837;stroke:#60718d;stroke-width:1.2}.node.entry rect{fill:#163b36;stroke:#4fd1b5;stroke-width:2}.node.external rect{fill:#211f2c;stroke:#a295bf;stroke-dasharray:5 4}.node.failed rect{fill:#3b2026;stroke:#e37989}.node.match rect{stroke:#f4c95d;stroke-width:2.5}.node text{fill:#e8edf7;font-size:12px;pointer-events:none}.edge{fill:none;stroke:#6c7b91;stroke-width:1.2;opacity:.78}.edge.possible{stroke-dasharray:6 4}.edge.heuristic{stroke-dasharray:2 4}
#call-filter{min-width:80px;flex:1}#sidebar{border-left:1px solid #2b3341;background:#171b24;overflow:auto;padding:12px}#global-search{width:100%}#search-results:empty{display:none}#search-results{margin:8px 0;border:1px solid #334055;border-radius:8px;max-height:280px;overflow:auto}.search-group{padding:5px 8px;color:#8f9db2;font-size:10px}.search-result{display:block;width:100%;text-align:left;border:0;border-radius:0;background:transparent;padding:6px 8px;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.search-result:hover{background:#273244}
#sidebar h2{font-size:13px;margin:12px 0 6px}#sidebar h3{font-size:11px;color:#aab6c9;margin:12px 0 6px}#module-path,#detail-path{font-size:11px;color:#8f9db2;word-break:break-all}#detail-meta{font-size:11px;color:#aab6c9;line-height:1.7;margin:8px 0}#granularity{display:flex;gap:6px;margin-top:10px}#granularity button.active{background:#31506b;border-color:#6ca4cf}.detail-columns{display:grid;grid-template-columns:1fr 1fr;gap:10px}.detail-list{list-style:none;padding:0;margin:0}.detail-list li{margin:4px 0}.detail-list button{width:100%;text-align:left;font-size:10px;padding:5px;border:0;background:#202837;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#external-list{list-style:none;padding:0;margin:8px 0}#external-list li{padding:6px;border-bottom:1px solid #293140;font-size:11px;word-break:break-word}#external-list .line{color:#8492a8;font-size:10px;margin-top:3px}.empty{color:#7f8ca1;font-size:11px;margin-top:12px}.link-button{padding:3px 7px;font-size:11px;margin-top:8px}#error{position:fixed;inset:20% 15%;padding:28px;background:#321e26;border:1px solid #a75465;border-radius:12px;white-space:pre-wrap;overflow:auto;z-index:10}
@media(max-width:1099px){#layout{grid-template-columns:1fr}#call-panel,#sidebar{display:none}#summary{display:none}}
</style>
</head>
<body>
<header id="header"><h1>模块与函数依赖图 · ${graph.milestone}</h1><div id="summary">正在解压图数据…</div><div id="host-actions"></div></header>
<div id="toolbar"><button id="collapse-all">全部收起</button><button id="expand-depth">展开到</button><input id="depth" type="number" min="1" max="12" value="6" aria-label="展开层级"><button id="expand-all">展开全部</button><button id="cancel" hidden>中断</button><span id="progress-text"></span><span class="spacer"></span><button id="fullscreen">全屏</button></div>
<main id="layout">
<section class="panel"><section id="viewport"><svg id="graph" role="img" aria-label="项目模块依赖图"></svg></section></section>
<section class="panel" id="call-panel"><div class="panel-toolbar"><button id="call-collapse">收起</button><button id="call-expand-depth">展开到</button><input id="call-depth" type="number" min="1" max="12" value="6" aria-label="调用树展开层级"><button id="call-expand-all">全部</button><input id="call-filter" placeholder="过滤调用树" aria-label="过滤调用树"><button id="call-filter-next">下一处</button><span id="call-progress"></span></div><section id="call-viewport"><svg id="call-graph" role="img" aria-label="项目函数调用树"></svg></section></section>
<aside id="sidebar"><input id="global-search" placeholder="搜索模块 / 类型 / 函数（Ctrl+K）" aria-label="全局搜索"><div id="search-results"></div><div id="granularity"><button id="granularity-function" class="active">函数级</button><button id="granularity-module">模块级</button><button id="toggle-possible">隐藏可能边</button><button id="toggle-heuristic">显示启发式边</button></div><h2 id="detail-title">函数详情</h2><div id="detail-path">双击函数或点击搜索结果</div><div id="detail-meta"></div><div class="detail-columns"><section><h3>上游</h3><ul id="upstream-list" class="detail-list"></ul></section><section><h3>下游</h3><ul id="downstream-list" class="detail-list"></ul></section></div><h2 id="module-title">外部依赖</h2><div id="module-path">单击模块查看其外部依赖</div><button id="open-location" class="link-button" hidden>打开源码位置</button><h3>当前模块的外部包</h3><ul id="external-list"></ul><p id="external-empty" class="empty">尚未选择模块</p></aside>
</main>
<div id="error" hidden></div>
<script id="depgraph-data" type="application/octet-stream">${payload}</script>
<script>${escapeInlineScript(rendererBundle)}</script>
</body>
</html>`;
}
