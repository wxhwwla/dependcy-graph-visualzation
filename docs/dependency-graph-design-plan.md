# 多语言依赖链可视化工具 · 需求规格

v1.1 ｜ 2026-11-25 ｜ 待评审

---

## 1. 概述

**输入**：Python / Rust / C++ 项目源码目录。C++ 需提供 `compile_commands.json`。

**输出**：单个 `.html` 文件，零外部依赖，可离线打开。

**功能**：三栏界面浏览模块结构、函数调用链、单个函数的上游与下游。可选取历次构建记录，用时间轴回看版本。

**语言顺序**：Python → Rust → C++，其余语言后续评估。

### 1.1 技术栈

**语言：TypeScript（全栈）。** 三个宿主都要求或偏好 TS：DeepSeek Harness 插件是导出 `apply(ctx)` 的 TS 模块，VS Code 扩展只支持 JS/TS，两者都跑在 Node 上，可直接用 `child_process` 拉起语言服务器。

| 层 | 技术 |
|---|---|
| 核心（抽取器 / LSP 客户端 / IR / 裁剪 / 打包） | 纯 TS，零宿主依赖 |
| 渲染器（三栏界面） | TS + DOM/SVG，产物内联进 HTML |
| 壳 | ① dsh 插件（host 注册工具；browser half 用 `iframe` 承载产物）② VS Code 扩展（`WebviewPanel`）③ CLI |
| 桌面 | 单文件可执行（Bun 编译），复用同一套 core；优先级最低 |
| 工具链 | Node 20+，pnpm，tsdown |

**交付顺序**：核心同时以 CLI 与 dsh 插件暴露，共用同一个 `analyze(path, options)`；壳只是入口与容器，不承载逻辑。前端只有一套，按宿主能力探测降级（§2.8）。

**桌面版定位**：给没装 Node 与编辑器的机器用。默认捆绑 pyright（本身即 TS 实现，随产物打包），C++ / Rust 需用户自备 `clangd` / `rust-analyzer`，首次运行检测并提示。

**约束**：DeepSeek Harness 处于 developer preview，插件 API 在 RC 之间会变。核心代码不得 import 任何 `@deepseek-ai/*`，只在壳里出现。

---

## 2. 界面

### 2.1 布局

三栏并排。

| 栏 | 内容 |
|---|---|
| ① 左 | 模块图 |
| ② 中 | 模块内调用树 |
| ③ 右 | 函数详情 |

- 栏宽可拖拽，每栏可折叠成竖标签
- 视口宽度 < 1100px 退化为标签页
- 栏宽与折叠状态存 `localStorage`
- 顶部时间轴横跨三栏，仅历史模式出现

### 2.2 交互

| 动作 | ① 模块图 | ② 调用树 |
|---|---|---|
| 单击 | 模块：展开/收起成员函数，② 跟随切换 | 行：展开/收起子树 |
| 双击 | 模块：② 聚焦<br>函数：③ 详情 | 函数：③ 详情 |

- 无选中状态，不维护当前项
- ③ 显示的对象只由双击或搜索结果决定

### 2.3 栏头工具栏

①② 各一行，位于内容区上方。

| 控件 | 规格 |
|---|---|
| `展开到 N 层` | N ∈ 1–12，一次性批量展开到该深度 |
| `展开全部` | 递归展开所有节点，不去重；显示进度，可中断 |
| `全部收起` | 回到 1 层 |
| 过滤框 | 仅 ②，见 §2.7 |

层级控件为一次性操作，非持久状态：执行后手动操作从该基线继续，折叠单个节点不改变层级显示值。

### 2.4 ① 模块图

| 项 | 规格 |
|---|---|
| 节点 | 包 / 模块 / crate / CMake target |
| 边 | import / include / crate 依赖 |
| 标记 | 入口点高亮 |
| 侧栏 | 当前模块的外部依赖包清单 |
| 默认深度 | 6 层 |
| 布局 | 力导向或分层 |
| 放大 | 支持全屏 |

### 2.5 ② 调用树

| 项 | 规格 |
|---|---|
| 起点 | 该模块的导出函数（被模块外调用）；无导出则取模块内扇入最高者 |
| 节点范围 | 只含第一方函数 |
| 外部调用 | 折叠为一行 `外部调用 12 项 · requests, logging, json`，可展开 |
| 默认深度 | 6 层 |
| 展开全部 | 不去重；同一函数在不同路径下各自完整展开 |
| 渲染 | 行虚拟化，只渲染视口内的行 |
| 折叠规则 | 见 §5.2 |

### 2.6 ③ 函数详情

| 区域 | 规格 |
|---|---|
| 顶部 | 全局搜索框，见 §2.7 |
| 头部 | 全限定名、`file:line`、所属包、`owner_type`、是否导出、跨语言边界、解析覆盖度 |
| 粒度 | 函数级 / 模块级，随时切换 |
| 左列 | 上游，分「确定」「可能」两组 |
| 右列 | 下游，分「确定」「可能」两组 |
| 跳数 | 函数级 1 跳；模块级不限 |
| 模块级 | 节点为包 / 模块 / 类型；边宽 = 两模块间的调用条数 |

确定 / 可能用分组标题 + 行内标注（`validate() · 可能`），不用颜色区分。

### 2.7 搜索

| 入口 | 作用 | 规格 |
|---|---|---|
| ③ 顶部 | 全局定位 | 可搜模块 / 类型 / 函数；`Ctrl/Cmd + K` 唤起；结果分四组各前 8 条；前缀 `unit:` `type:` `file:`；点击结果即替换 ③ |
| ② 栏头 | 树内过滤 | 只高亮与「跳到下一处」，不重建树，不改变展开状态 |

### 2.8 宿主容器

同一份 HTML 产物，宿主只负责提供显示容器。

| 宿主 | 容器 | 构建入口 |
|---|---|---|
| CLI / 桌面 | 系统浏览器打开本地文件 | 无，重新执行命令 |
| dsh 插件 | browser half 内的 `iframe`，`blob:` URL | 页面内按钮 → host half |
| VS Code | `WebviewPanel`（`enableScripts: true`） | 页面内按钮 → 扩展 |

**能力探测**：页面启动时检查 `window.__DEPGRAPH_HOST__`，存在则渲染「重新构建」并绑定桥接调用，不存在则不渲染。前端只有一套，不按宿主分叉。

**桥接接口**（由宿主注入）

| 方法 | 说明 |
|---|---|
| `rebuild()` | 触发一次构建，异步返回进度事件 |
| `openLocation(file, line)` | 打开源码位置；宿主无此能力时隐藏入口 |

**三条实现约束**

1. **iframe 沙箱**：dsh 内使用 `blob:` + `sandbox="allow-scripts allow-same-origin"`。不加 `allow-same-origin` 会禁用 `localStorage`，§2.1 的栏宽与折叠状态会失效；因此 HTML 内所有状态读写必须 `try/catch` 降级到内存。
2. **构建必须异步**：分钟级任务，需推送「开始 / 当前文件 / 完成 / 失败」四类进度，按钮点击后立即进入 pending 态。
3. **释放 blob URL**：每次重建后 `URL.revokeObjectURL`，否则反复构建会累积内存。

---

## 3. 数据模型

### 3.1 节点

```jsonc
{
  "id": "py:src/order/svc.py:function:42",
  "lang": "py",              // py | rs | cpp
  "kind": "function",        // function | method | lambda | type | module | package | extern
  "name": "process_order",
  "qualname": "order.svc.process_order",
  "signature": "(order_id: str) -> Result",   // 区分重载与同名函数
  "unit": "order",           // 所属包 / 模块 / crate
  "owner_type": null,        // 成员函数所属类型，如 "Parser"
  "file": "src/order/svc.py",
  "range": [42, 0, 88, 0],   // startLine, startCol, endLine, endCol
  "ownership": "first_party",// first_party | external
  "parsed": "full",          // full | boundary | failed | none
  "exported": true,
  "entry": false,
  "boundary": null           // null | "pyo3" | "pybind11" | "extern_c" | "ctypes" | "cffi"
}
```

### 3.2 边

```jsonc
{
  "from": "py:src/order/svc.py:function:42",
  "to":   "py:src/order/svc.py:function:120",
  "kind": "call",            // call | reference | import | include
  "confidence": "exact",     // exact | possible | heuristic
  "site": { "file": "src/order/svc.py", "line": 57 },
  "note": null               // 如 "虚函数分派，3 个候选"
}
```

### 3.3 建模约束

| # | 约束 |
|---|---|
| 1 | `call` 与 `reference` 分离。函数被当值使用（传参、赋值、放容器、被装饰器接收）记 `reference`；装饰器、回调、事件订阅、`std::function` 赋值走此边 |
| 2 | 类型是独立节点 `kind: "type"`，不是函数。可搜索、可作树里的分组容器 |
| 3 | 成员函数必须有 `owner_type`，UI 显示 `Parser::run` |
| 4 | Python 类调用补一条 `call` 边指向 `__init__` |
| 5 | 主键 `id = {lang}:{relpath}:{kind}:{startLine}`；禁止用 `qualname` |
| 6 | 多 LSP 实例合并按 `id` 去重；同一文件以原生语言为准 |
| 7 | `ownership` 与 `parsed` 正交。第一方但不支持的语言 = `first_party` + `boundary` |
| 8 | 模块层以函数层为准；模块边带 `source` 字段标明来源 |
| 9 | 跨版本身份用 `(lang, qualname, signature)`，不用含行号的 `id` |
| 10 | 存储层边两端记 `(relpath, qualname, signature)`；`id` 仅在渲染时生成 |

### 3.4 嵌入格式

节点与边用数组，内嵌 gzip，浏览器端 `DecompressionStream('gzip')` 解压。

```jsonc
{
  "v": 1,
  "files": ["src/order/svc.py"],
  "units": [[0, "order", 0, 1]],
  "nodes": [[id, langIdx, kindIdx, name, qualnameIdx, sigIdx, unitIdx, fileIdx, startLine, endLine, flags, ownerTypeIdx]],
  "edges": [[fromIdx, toIdx, kindIdx, confIdx, fileIdx, line]]
}
```

`qualname` 与 `signature` 单独建字符串池后按索引引用。

---

## 4. 抽取

### 4.1 适配器接口

```ts
interface Extractor {
  lang: "py" | "rs" | "cpp"
  discover(root: string): Unit[]
  symbols(unit: Unit): Node[]
  edges(node: Node): Edge[]       // 单跳
  entries(unit: Unit): Node[]
}
```

递归与裁剪由调用方控制，适配器只负责单跳。

### 4.2 三语言

| | 模块层来源 | 函数层来源 | 前置条件与限制 |
|---|---|---|---|
| **Python** | `ast` 扫 Import / ImportFrom + `__init__.py` 判定包 | `pyright` 的 `prepareCallHierarchy` + `outgoingCalls` | 装饰器、`getattr`、动态 import 处只能给 `possible` / `heuristic` |
| **Rust** | `cargo metadata` 输出 | `rust-analyzer` callHierarchy | 宏展开后的代码不可见，接受盲区 |
| **C++** | 递归扫 `#include` + CMake target | `clangd` 同一组 callHierarchy 接口 | **必须有 `compile_commands.json`**，缺失则拒绝生成，不降级 |

### 4.3 跨语言桥接

```ts
interface BridgeAdapter {
  name: string
  detect(root: string): boolean
  resolve(): Array<{ from: NodeId, to: NodeId, confidence: Confidence }>
}
```

| 项 | 阶段 | 说明 |
|---|---|---|
| PyO3 `#[pyfunction]` 自由函数 | M2 | 从属性推导导出名 |
| pybind11 `m.def("name", &fn)` 简单形式 | M3 | 从字符串字面量 + 函数引用推导 |
| 名字匹配兜底（`mymod.foo` ↔ Rust/C++ `foo`） | M2 | 标 `heuristic` |
| 手写 `interfaces.json` | M0 | 见下 |
| PyO3 `#[pymethods]`、pybind11 lambda 与类方法 | ❌ | 需推断接收者类型，或源码中无对应实体 |
| ctypes / cffi / SWIG / Cython | ❌ | 无函数指针，或边界在生成代码里 |

```jsonc
[
  { "from": "py:mymod",       "to": "rs:src/lib.rs:function:42" },
  { "from": "py:mymod.scale", "to": "rs:src/scale.rs:function:18", "note": "手工确认" }
]
```

### 4.4 支持范围

| 层级 | 后缀 | 产出 |
|---|---|---|
| 完整解析 | `.py` `.rs` `.c` `.cc` `.cpp` `.cxx` `.h` `.hpp` `.hh` `.inl` | 模块节点 + 函数节点 |
| 仅模块层 | `.pyi` `.json` `.yaml` `.yml` `.toml` `.proto` `.sql` `.md` `.html` | 模块节点与依赖边，不产生函数节点 |
| 边界 stub | `.js` `.ts` `.jsx` `.tsx` `.go` `.java` `.kt` `.cs` `.rb` `.php` `.swift` `.lua` `.sh` | 模块级边界节点，可被指向，不可展开 |
| 忽略 | 未列出的后缀 | 不出现 |

**排除规则**（优先于后缀判定）

- 目录：`node_modules` `target` `build` `dist` `.venv` `venv` `__pycache__` `.git`
- 文件：`*_pb2.py` `*.min.js` `*.generated.*`

**边界节点**

| 项 | 规格 |
|---|---|
| 字段 | `parsed: "boundary"`，`kind: "extern"` |
| 粒度 | 模块级。不解析内部，无法确定具体函数 |
| 入边 | 保留 |
| 出边 | 无。不可展开，可看上游 |
| 样式 | 虚线边框 |
| 函数级边界 | 可选增强：正则抓声明，标 `heuristic` |

判定顺序：排除规则 → 后缀 → 解析层级 → 语言适配器。

### 4.5 条件编译与条件导入

C++ 的 `#ifdef`、Python 的 `if sys.platform` 会让部分代码不进入图。默认按一套构建配置分析，只进一条分支。

| 语言 | 排除粒度 | 依据 |
|---|---|---|
| C++ | 代码块（`#ifdef` 内的函数或语句） | `compile_commands.json` 的宏与平台 |
| Python | 代码块（条件分支内的定义） | pyright 解析配置中的平台假设 |

生成时记录被排除的 `文件:行范围` 与原因（宏 / 平台 / 条件导入），在覆盖率旁提供入口查看。不做全分支解析。

### 4.6 缓存与增量

| 项 | 规格 |
|---|---|
| 缓存键 | 文件内容 hash + 抽取器版本 + LSP 版本 |
| 位置 | `.depgraph/files/`（内容寻址），与 §5.5 的构建记录共用 |
| 命中策略 | 未变更文件读缓存；变更文件重算，并重算其 1 跳邻居 |

单文件解析失败记 `parsed: "failed"` 并继续，全部文件失败时才整体退出。

### 4.7 构建日志

| 项 | 规格 |
|---|---|
| 终端 | 实时打印 INFO 级 |
| 日志文件 | `.depgraph/logs/<seq>.log`，写入 DEBUG 级完整记录 |
| 保留 | 最近 20 份，随 `history prune` 一并清理 |
| 产物 | HTML 与日志分离，日志不内嵌进 HTML |

**分级**

| 级别 | 内容 |
|---|---|
| INFO | 语言服务器启动与握手、索引进度（每 100 个文件一行）、单文件失败、结尾汇总（节点数 / 边数 / 耗时 / 覆盖率 / 失败清单） |
| DEBUG | 每条边的建立（`a.py:12 parse → b.py:40 lexer`）、每条被排除的代码块及原因 |

逐条边只写入日志文件，不进终端：真实项目有几万条边，全打到终端会淹没有用信息。`-v` 可将 DEBUG 同步到终端。

---

## 5. 规则

### 5.1 数据与渲染的边界

| 层 | 上限 |
|---|---|
| 单版本数据（图） | 未压缩 ≤ 20 MB |
| 首屏 | 6 层 |
| 展开全部 | 无节点上限，不去重 |

树在布局上是一维行序列（每节点独占一行，x 由深度决定），可做行虚拟化：DOM 内只保留视口内的 40–60 行。10 万节点约占 10 MB 内存。

| 操作 | 实现 | 成本 |
|---|---|---|
| 取视口内第 i–i+40 行 | 数组下标随机访问 | O(1) |
| 单节点展开 / 折叠 | 数组 `splice` 插入 / 移除子树行 | O(n)，10 万行 < 1 ms |
| 展开到 N 层 / 展开全部 | 一次性重建行数组 | O(n) |

行序列用数组实现，不用链表。批量操作不得循环调用单节点展开。

### 5.2 过滤与折叠

| 规则 | 条件 | 效果 |
|---|---|---|
| 外部函数 | `external` + `none` | 不进入树，归入外部调用汇总行 |
| 边界节点 | `first_party` + `boundary` | 保留为叶子，虚线边框，可看上游、不可展开 |
| 高扇入 | 第一方且扇入 > 20 | 默认折叠 |
| 广度分组 | 单节点子节点 > 12 | 按调用点文件分组，组可展开 |
| 类型分组 | 成员函数 | 收在类型节点下 |

### 5.3 可信度

| 档位 | 定义 | UI |
|---|---|---|
| `exact` | 静态唯一确定 | 实线，默认显示 |
| `possible` | 候选集有限 | 虚线，默认显示，可一键隐藏 |
| `heuristic` | 只有名字或字符串线索 | 点线，默认隐藏 |

一条边都不丢，每条边标明档位。

### 5.4 覆盖率

统计 `已解析边 / 估算总调用点`，在 ③ 头部显示"解析覆盖度 62%"。

### 5.5 历史模式

| 模式 | 命令 | 内容 |
|---|---|---|
| 单版本 | `gen --out graph.html` | 一份完整图 |
| 历史 | `gen --out graph-hist.html --history 20` | 最近 N 次构建的图 + 时间轴 |

`--history` 默认 `0`，显式指定才打包历史。

**本地存储**

| 路径 | 内容 |
|---|---|
| `.depgraph/files/<contentHash>.json` | 单文件抽取结果（节点 + 出边） |
| `.depgraph/builds/<seq>.json` | 一次构建：文件 hash 列表 + 时间戳 + 环境指纹 |

历史 HTML = 取最近 N 条 build，打包涉及的 file 记录。按构建次数聚合，不读 git。

**构建记录规则**

| 规则 | 说明 |
|---|---|
| 无变化不记录 | 文件 hash 全等时复用上一条，时间轴不新增刻度 |
| 环境指纹 | 记录 LSP 版本、抽取器版本、平台；与上一条不同则在时间轴标警告 |
| 清理 | `depgraph history prune --keep 20` |

**时间轴**

| 项 | 规格 |
|---|---|
| 位置 | 全局顶部，横跨三栏 |
| 控件 | 滑块 + 刻度，每刻度一次构建 |
| 每步徽标 | `+3 −2 ~5`：新增 / 删除 / 变更的函数数 |
| 拖动 | 切换版本，保留展开状态（按 `(qualname, signature)` 匹配，匹配不到则收起） |
| 点击某步 | 高亮该步新增、删除、变更的节点与边 |

每版本单独一段 gzip，按需解压。

---

## 6. 实施要求

1. 项目内路径一律 POSIX 风格相对路径，只在调用外部工具时转换。
2. LSP 子进程需处理：退出、stderr 静默、请求超时、重试上限、`$/cancelRequest`。
3. 生成物内嵌参数快照（阈值、工具版本、LSP 版本）。
4. 布局与视图分离：数据是图，展开状态是一组节点 id，行序列实时推导。
5. 树视图必须行虚拟化，不得一次性将全部节点写入 DOM。

---

## 7. 交付阶段

| 阶段 | 交付 | 验收 |
|---|---|---|
| **M0** | core 骨架 + CLI + dsh 插件壳；Python 模块层 → 单文件 HTML（仅 ①） | 能在 dsh 会话里调用工具生成 HTML 并打开，模块依赖与入口标记正确 |
| **M1** | Python 函数层：② ③ 两栏、行虚拟化、双粒度、搜索、压缩格式、文件级缓存 | 200+ 函数项目生成 < 10 分钟，HTML < 5 MB；二次生成只重算变更文件；展开全部后滚动保持 60fps |
| **M2** | Rust 接入：`cargo metadata` + rust-analyzer + PyO3 `#[pyfunction]` 桥 | PyO3 项目可从 Python 函数点到 Rust 实现 |
| **M3** | C++ 接入：clangd + pybind11 桥 | pybind11 项目可从 Python 函数点到 C++ 实现 |
| **M4** | 覆盖率提示、孤儿视图、改动影响面、`file:line` 复制、VS Code 扩展壳 | 按项验收 |
| **M5** | 历史模式：时间轴、多版本嵌入、变更徽标 | 20 次构建的 HTML < 15 MB；拖动切换 < 300 ms |
| **M6** | 桌面：单文件可执行（Bun 编译），捆绑 pyright | 无 Node 环境的机器可直接生成 Python 项目图 |

---

## 8. 待定

| # | 待定项 | 现状 |
|---|---|---|
| Q1 | `possible` 边默认显示还是隐藏 | 暂定默认显示、可一键隐藏，待真实数据校准 |
| Q2 | 是否为超大规模项目提供按目录分片 | 视单文件体积的实际情况而定 |
| Q3 | 窄屏（< 1100px）标签页模式下时间轴放哪 | 待定 |
