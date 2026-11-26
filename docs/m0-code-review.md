# M0 代码审查 · 问题清单

审查日期 2026-11-25 ｜ 对象：`dependency-graph-visualization` v0.1.0（M0）｜ 依据：`docs/dependency-graph-design-plan.md`

**总结**：M0 交付范围基本达成——Python 模块层可端到端跑通，产物自包含，缓存与日志机制正确，测试覆盖主路径。但存在 3 个影响**图的可信度**的问题，其中 1 个会让带包装目录的项目解析大面积失效。

---

## 一、实测数据

对 `artifacts/endfield/graph.html` 解码内嵌数据的统计结果：

| 项 | 值 |
|---|---|
| 文件 / 模块 / 包 / 外部 | 2920 / 2610 / 310 / 310 |
| 节点 / 边 | 3230 / 20389 |
| 解析失败 | 0 |
| HTML 体积 | 262 KB（其中内联渲染器 11.5 KB） |
| 缓存条目 | 2803 |
| 边可信度 | `exact` 6441（32%）／`possible` 13948（68%） |
| `possible` 边的目标 | 13946 条指向 `extern` 节点，note 均为「项目内未解析到目标，按外部包候选处理」 |
| `parsed` 分布 | `full` 2914 ／ `boundary` 6（`.pyi`）／`none` 310（外部） |

---

## 二、P0 · 影响可信度

### M0-01 模块名推导只识别 `src` / `python` 前缀，带包装目录的布局会整片失败

**位置**：`src/extractors/python-graph.ts:42-51`

```ts
const sourceRootIndexes = parts
  .map((part, index) => (part === "src" || part === "python" ? index : -1))
```

只有路径中出现 `src` 或 `python` 时才剥离前缀。以下布局会推导出错误的模块全名，导致该目录下所有绝对导入无法匹配：

| 实际路径 | 推导出的 qualname | 代码里写的 | 结果 |
|---|---|---|---|
| `myproj/pkg/mod.py` | `myproj.pkg.mod` | `import pkg.mod` | 未命中 → extern |
| `Lib/os.py` | `Lib.os` | `import os` | 未命中 → extern |
| `pkg/mod.py` | `pkg.mod` | `import pkg.mod` | ✅ 命中 |

**证据**：本次产物的 extern 节点里出现 `_frozen_importlib`、`_aix_support`、`_abcoll`、`_frozen_importlib_external`——这些是 CPython 标准库自身的内部模块，普通业务项目不会 import。推断被分析目录中包含了一份标准库副本，`Lib/` 前缀使裸模块名全部落空。此条为推断，需确认当时的实际分析路径。

**修法**：不要用固定目录名猜源码根。改为「按文件所在目录建立候选别名」——对每个模块同时登记 `全路径名`、`逐级去掉首段后的名字`、`基于包根的相对名`三类别名，让 `import x` 与 `from x import y` 在索引里做多路匹配。成本可控，且对任意布局成立。

---

### M0-02 68% 的边是猜测，却标记为 `possible`

**位置**：`src/extractors/python-graph.ts:171-179`

```ts
if (allowExternal) {
  addEdge(source, getExternal(target.requestedName), line, "possible",
    "项目内未解析到目标，按外部包候选处理");
}
```

规格 §5.3 的定义：

| 档位 | 定义 | 本实现 |
|---|---|---|
| `exact` | 静态唯一确定 | ✅ |
| `possible` | **候选集有限**但不确定 | ❌ 这里是零候选、纯猜测 |
| `heuristic` | 只有名字或字符串线索 | 应归此类 |

**后果**：69% 的边在前端渲染为虚线（`.edge.possible { stroke-dasharray: 6 4 }`），整张图呈现为「大面积不确定」，用户会直接质疑工具准确性。

**修法**：外部分支改用 `heuristic`。若要保留信息量，可进一步区分：命中已知 stdlib 模块名清单（`sys.stdlib_module_names`）的记 `possible`，其余记 `heuristic`。

---

### M0-03 覆盖率的计算对象错误

**位置**：`src/extractors/python-graph.ts:250`

```ts
parsedCoverage: files === 0 ? 0 : Math.round(((files - failed) / files) * 100)
```

这是**文件语法解析成功率**。本次产物显示 `100%`，而真实的边解析率是 `6441 / 20389 = 32%`。

**后果**：用户看到「解析覆盖度 100%」会认为图是完整的，与实际情况相差三倍以上。规格 §5.4 要求的是「已解析边 / 估算总调用点」。

**修法**：拆成两个指标分别展示——`文件解析率`（当前值）与`边确定率`（`exact` / 总边数）。后者才是用户判断可信度的依据。

---

## 三、P1 · 正确性与功能缺失

### M0-04 悬空边会被静默重定向到 0 号节点

**位置**：`src/core/pack.ts:67-68`

```ts
const packedEdges = graph.edges.map((edge) => [
  nodeIndexes.get(edge.from),   // 未命中时为 undefined
  nodeIndexes.get(edge.to),
```

`undefined` 经 `JSON.stringify` 变为 `null`，前端 `Number(row[0])` 得到 `0`，于是这条坏边被画成指向第一个节点，且不会报错。

本次产物中悬空边为 0 条（`to is None: 0`），但这是数据恰好干净的偶然结果。

**修法**：`map` 前先过滤，或 `get` 后断言并抛错。同时在前端 `decodeGraph` 里对 `row[0] == null` 做跳过。

---

### M0-05 宿主桥接是全局单例，多张图会互相覆盖

**位置**：`src/host/dsh/client.ts:71-75`

```ts
window.__DEPGRAPH_HOST__ = {
  openLocation: openFile ? (file, line) => openFile(`${root}/...`, line) : undefined,
};
```

一个会话里出现两张工具卡片时，后挂载的组件覆盖前一个，`openLocation` 闭包中捕获的 `root` 会指向另一个项目——点击 A 卡片的「打开源码位置」会打开 B 项目的文件。

**修法**：不要挂在全局。改为在 iframe 的 `src` 上附加实例标识，或由宿主 `postMessage` 到对应实例；至少要用 `Map<id, bridge>` 并在卸载时精确删除自己那一项（当前 `componentWillUnmount` 只 revoke URL，未清理 bridge）。

---

### M0-06 `展开到 N 层` 与 `展开全部` 语义不一致

**位置**：`src/renderer/module-graph.ts:319-321` 与 `334-355`

```ts
// expandToDepth：去重
const visited = new Set<number>();
if (ancestors.has(node.index) || visited.has(node.index)) return;

// expandAll：不去重（只有祖先环检测）
while (stack.length > 0 && !cancelExpansion) {
  if (current.ancestors.has(current.node.index)) continue;
```

同一个节点出现在多条路径下时，`expandToDepth` 只展开第一条，`expandAll` 全部展开。两个按钮产出的树结构不同，且规格 §5.1 明确要求「不去重」。

**修法**：`expandToDepth` 去掉 `visited`，仅保留 `ancestors` 环检测。

---

### M0-07 页面内「重新构建」按钮永远不会出现

**位置**：`src/host/dsh/client.ts:71-75`

`HostBridge` 接口声明了 `rebuild`，`module-graph.ts:384` 也在 `host?.rebuild` 存在时渲染按钮，但 `client.ts` 只注入了 `openLocation`，从未提供 `rebuild`。

这是需求 §2.8 明确要求的「页面内可直接发起构建」，当前未实现。

**修法**：在 client half 里注入 `rebuild`，通过 dsh 的 host→client 调用通道触发 host half 的 `analyze()`，并把 `AnalyzeProgress` 事件流回传给 iframe。

---

## 四、P2 · 性能与结构隐患

### M0-08 `packedUnits` 是 O(units × nodes)

**位置**：`src/core/pack.ts:77-85`

```ts
const packageNode = graph.nodes.find((node) => node.qualname === unit && node.kind === "package");
...
graph.nodes.filter((node) => node.unit === unit && node.entry).length
```

每个 unit 都全表扫描一次。5000 节点 × 500 unit ≈ 250 万次遍历。

**修法**：一次遍历建立 `Map<unit, {packageNode, entryCount}>`。

---

### M0-09 `Extractor` 实现是空壳，会在 M1 成为瓶颈

**位置**：`src/extractors/python-graph.ts:277-284`

`symbols()` 与 `edges()` 都在对全量图做 `filter`。接入 pyright 后，`edges(node)` 是核心热路径，每次全表扫不可接受。

**修法**：现在改为基于 `Map<fromId, Edge[]>` 的邻接表；接口签名不变。

---

### M0-10 渲染器全量重建，未做行虚拟化

**位置**：`src/renderer/module-graph.ts:242-314`

每次点击 `svg.replaceChildren(fragment)` 重建全部行，无视口裁剪。

模块图数百行时尚可接受，但规格 §5.1 与实施要求第 5 条要求行虚拟化。**M1 的函数调用树必须重写这部分**，属于结构性返工点，建议在 M1 开始前先处理。

---

### M0-11 外部包作为叶子行，未折叠为汇总行

**位置**：`src/renderer/module-graph.ts:196` + `214-216`

`children()` 返回全部出边（含指向 extern 的），于是每个外部 import 都占据一行。规格 §5.2 要求折叠成 `外部调用 12 项 · requests, logging, json` 一行。

一个模块 import 20 个外部包时，树里会多出 20 行噪声。§5.2 的「高扇入 > 20 折叠」也未实现。

---

### M0-12 排除目录清单偏窄

**位置**：`src/core/discovery.ts:4-13`

当前只有 8 项。缺 `site-packages`、`.tox`、`.mypy_cache`、`.pytest_cache`、`.eggs`、`.idea`。

风险：若虚拟环境目录名不是 `.venv` / `venv`（例如 `env`、`pyenv`、`venv310`），整个依赖树会被当作第一方代码扫描，图会被彻底污染。

**修法**：补全清单；并考虑读取 `.gitignore` 作为补充（可选）。

---

### M0-13 Python 解释器探测无回退

**位置**：`src/extractors/python-ast.ts:200-203`

```ts
const candidates = requestedExecutable ? [requestedExecutable] : [process.env.PYTHON ?? "python", "py"];
```

`PYTHON` 环境变量存在但指向无效路径时，候选列表只有一项，不会回退到 `python` / `py`。

**修法**：`[process.env.PYTHON, "python", "py"].filter(Boolean)`，逐个尝试。

---

## 五、规格对齐情况

| 规格 | 状态 | 说明 |
|---|---|---|
| §3.1 / §3.2 节点与边字段 | ✅ | 逐字段对齐，含 `signature`、`parsed`、`boundary`、`source` |
| §3.3 建模约束 | ⚠️ 部分 | 1/2/3/5/6/7/8/10 已落地；4（类调用补边）、9（跨版本身份）属 M1/M5 |
| §3.4 嵌入格式 | ✅ | 完整字符串池，体积控制到位 |
| §4.4 支持范围 | ✅ 部分 | 仅 `.py`/`.pyi`；排除规则与规格一致（见 M0-12） |
| §4.5 条件编译 | ❌ | 未记录被排除的代码块与行范围 |
| §4.6 缓存 | ✅ | 键设计正确，原子写，三因素校验 |
| §4.7 日志 | ✅ 部分 | INFO/DEBUG 分级正确；缺保留 20 份的清理 |
| §5.1 行虚拟化 | ❌ | 见 M0-10 |
| §5.2 过滤与折叠 | ⚠️ | 见 M0-11 |
| §5.3 可信度 | ⚠️ | 见 M0-02 |
| §5.4 覆盖率 | ⚠️ | 见 M0-03 |
| §2.8 宿主容器 | ⚠️ | iframe/blob/revoke 正确；见 M0-05、M0-07 |

---

## 六、测试缺口

现有测试 236 行，覆盖主路径、缓存命中、排除规则、`src` 布局、全失败中止、HTML 自包含、payload 往返。以下场景无覆盖：

1. 渲染器 424 行完全无测试（浏览器侧），是最大未测代码块
2. 多级相对导入（`from ..pkg import x`）
3. 循环导入（A→B→A）
4. 悬空边的处理（对应 M0-04）
5. `expandToDepth` 与 `expandAll` 的一致性
6. 带包装目录的布局（对应 M0-01）

---

## 七、修复顺序建议

| 顺序 | 项 | 理由 |
|---|---|---|
| 1 | M0-01 | 根因。不改的话 M1 接入 pyright 会继承同一套名字推导 |
| 2 | M0-02 + M0-03 | 可信度。改动小，但对用户观感影响最大 |
| 3 | M0-07 | 需求中明确要求但缺失的功能 |
| 4 | M0-04 / 05 / 06 | 都是十几行的修复，涉及正确性 |
| 5 | M0-10 | M1 的前置条件，晚做要返工 |
| 6 | M0-08 / 09 / 11 / 12 / 13 | 优化与健壮性 |

---

## 附：复查方法

```bash
python - <<'PY'
import re, base64, gzip, json, collections
s = open(r'artifacts/endfield/graph.html', encoding='utf-8').read()
payload = re.search(r'id="depgraph-data"[^>]*>(.*?)</script>', s, re.S).group(1)
g = json.loads(gzip.decompress(base64.b64decode(payload)))
nodes, edges, pools = g['nodes'], g['edges'], g['pools']
kinds, confs = pools['kinds'], pools['confidences']
print('nodes/edges', len(nodes), len(edges))
print('confidence by target kind',
      collections.Counter((kinds[nodes[e[1]][2]], confs[e[3]]) for e in edges))
print('dangling', sum(1 for e in edges if e[0] is None or e[1] is None))
PY
```
