# M1 Python 函数层实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在保留 M0 模块图和 CLI/dsh 入口的前提下，用 pyright 生成 Python 函数调用图，并提供三栏浏览、函数详情、全局搜索和文件级增量缓存。

**架构：** 新增零依赖 LSP stdio 客户端和 pyright 适配器，将 documentSymbol 与 callHierarchy 的单文件结果并入现有 AST 缓存。核心仍产出统一 `DependencyGraph`；浏览器复用压缩格式和虚拟行模型，新增函数调用树与详情/搜索视图，宿主只负责容器和重建。

**技术栈：** TypeScript、Node 20+ `child_process`、pyright LSP、现有 Node test runner、DOM/SVG、pnpm/tsdown。

**规格：** `docs/dependency-graph-design-plan.md` §2、§3、§4.1–4.2、§4.6–4.7、§5.1–5.4、§6、§7 M1。

## 全局约束

- core 不 import 任何 `@deepseek-ai/*`；宿主专用类型只放在 `src/host/dsh/`。
- 项目内路径一律 POSIX 相对路径，只在调用外部工具时转换。
- 函数 id 使用 `{lang}:{relpath}:{kind}:{startLine}`，成员函数必须有 `owner_type`，类调用指向 `__init__`。
- `call` 与 `reference` 分离；`exact`/`possible`/`heuristic` 不丢边，UI 默认显示前两者、隐藏后者。
- 缓存键包含文件内容 hash、抽取器版本、Python 版本和 pyright 版本；单文件失败继续，全部失败才退出。
- 树按路径展开且仅做祖先环检测，不做全局去重；DOM 只保留视口附近行。
- M1 验收目标：200+ 函数项目生成 < 10 分钟、HTML < 5 MB，二次生成只重算变更文件。

## 审查重点（Review Focus）

- pyright 退出、超时或单文件 callHierarchy 失败：记录该文件失败并继续其他文件，不能把模块图静默伪装成完整函数图；任务 1、3 覆盖。
- 装饰器、回调和函数作为值传递：生成 `reference` 而非 `call`，动态目标只能是 `possible`/`heuristic`；任务 2 覆盖。
- 只修改一个文件且工具版本不变：只重算该文件，其他文件读取缓存；pyright 版本变化必须使旧缓存失效；任务 3 覆盖。
- 递归调用、菱形依赖和大量平行路径：界面不无限递归、不合并不同路径，也不把全部行写入 DOM；任务 4、6 覆盖。
- 外部函数与 heuristic 边：默认归入汇总或隐藏，仍能在详情/外部清单查看，不得重定向到 0 号节点；任务 4、5 覆盖。

## 文件结构与接口

- 创建 `src/core/lsp.ts`：`LspClient` 负责 stdio 分帧、请求关联、取消、超时和关闭。
- 创建 `src/extractors/pyright.ts`：`PyrightClient` 负责运行时发现、握手、单文件符号和 outgoingCalls。
- 创建 `src/extractors/python-functions.ts`：LSP 符号/调用与 AST 引用转换为统一节点边。
- 修改 `src/extractors/python-ast.ts`：AST 输出装饰器/函数值引用及 M1 缓存字段。
- 修改 `src/core/types.ts`、`analyze.ts`、`storage.ts`：M1 图字段、进度和缓存版本。
- 创建 `src/renderer/function-tree.ts`、`details-model.ts`：模块内函数树与搜索/详情纯模型。
- 修改 `src/renderer/tree-model.ts`、`module-graph.ts`、`html.ts`：三栏交互和虚拟化。
- 测试按职责放在 `tests/lsp.test.ts`、`python-functions.test.ts`、`function-tree.test.ts`、`details-model.test.ts`，并扩展现有集成测试。

---

### 任务 1：LSP stdio 与 pyright 单文件适配器

**文件：**
- 创建：`src/core/lsp.ts`
- 创建：`src/extractors/pyright.ts`
- 测试：`tests/lsp.test.ts`

**Interfaces / Produces：**
- `new LspClient(command: string, args: string[], options?: { timeoutMs?: number; signal?: AbortSignal })`
- `client.request<T>(method: string, params: unknown): Promise<T>`；超时发送 `$/cancelRequest`。
- `client.notify(method: string, params: unknown): void`、`client.dispose(): Promise<void>`。
- `detectPyrightRuntime(requested?: string): Promise<{ executable: string; version: string }>`。
- `PyrightClient.openFile(file, contents)`、`symbols(file)`、`outgoingCalls(file, symbol)`、`dispose()`。

- [ ] **步骤 1：编写失败的 LSP 测试**
  - 用项目内临时 Node 假服务器验证 Content-Length 分片、请求响应关联、通知、超时取消、进程退出拒绝 pending 请求。
  - 用真实 `pyright-langserver --stdio` 验证 initialize/documentSymbol/prepareCallHierarchy/outgoingCalls 的最小函数样例；无 pyright 时测试明确失败并提示环境要求。
- [ ] **步骤 2：运行测试验证失败**
  - 运行：`node_modules/.bin/tsx --test tests/lsp.test.ts`
  - 预期：模块不存在或适配器未实现而 FAIL。
- [ ] **步骤 3：实现 LSP 与 pyright 适配器**
  - stderr 最多保留 4 MB；请求默认 30 秒超时；取消和 dispose 幂等；退出后拒绝所有 pending 请求。
  - 初始化使用 rootUri、hierarchicalDocumentSymbol 和 callHierarchy capability；文本通过 didOpen 发送，不依赖被分析文件编码猜测。
- [ ] **步骤 4：运行测试验证通过**
  - 运行：`node_modules/.bin/tsx --test tests/lsp.test.ts`
  - 预期：全部 PASS，无未处理拒绝。
- [ ] **步骤 5：Commit**
  - `git add src/core/lsp.ts src/extractors/pyright.ts tests/lsp.test.ts && git commit -m "feat: 接入 pyright LSP 函数分析"`

### 任务 2：函数、类型、调用与引用 IR

**文件：**
- 创建：`src/extractors/python-functions.ts`
- 修改：`src/extractors/python-ast.ts`、`src/extractors/python-graph.ts`、`src/core/types.ts`
- 测试：`tests/python-functions.test.ts`

**Interfaces / Produces：**
- `FileAstResult` 增加 `references: AstReference[]`，旧缓存反序列化时默认空数组。
- `buildFunctionNodes(module, symbols): DepGraphNode[]`；方法 `owner_type` 为最近类名，行号转为 1 基。
- `buildFunctionEdges(functions, calls, references): DepGraphEdge[]`；LSP outgoingCalls 为 `call/exact`，动态或候选目标为 `possible`，AST 函数值使用为 `reference`。
- `DependencyGraph.milestone` 支持 `M1`，统计增加 `functions`、`calls`。

- [ ] **步骤 1：编写失败的 IR 测试**
  - 固定样例包含自由函数、类方法、嵌套类、递归、装饰器、回调参数和 `Class()` 调用。
  - 断言 id、qualname、signature、owner_type、1 基 range、类到 `__init__` 的 call、回调 reference，以及模块节点不被函数边替代。
- [ ] **步骤 2：运行测试验证失败**
  - 运行：`node_modules/.bin/tsx --test tests/python-functions.test.ts`
  - 预期：函数节点/引用边缺失而 FAIL。
- [ ] **步骤 3：实现最小 IR 合并**
  - documentSymbol 递归展开类成员；按 `(uri, selectionRange.start.line)` 建立函数索引。
  - 模块别名规则沿用 M0；不复制模块解析逻辑。
- [ ] **步骤 4：运行测试验证通过**
  - 运行：`node_modules/.bin/tsx --test tests/python-functions.test.ts tests/python-graph.test.ts`
  - 预期：全部 PASS。
- [ ] **步骤 5：Commit**
  - `git add src/extractors src/core/types.ts tests/python-functions.test.ts tests/python-graph.test.ts && git commit -m "feat: 建立 Python 函数调用 IR"`

### 任务 3：M1 分析管线与文件级缓存

**文件：**
- 修改：`src/core/analyze.ts`、`src/core/storage.ts`、`src/core/types.ts`、`src/cli/run.ts`、`src/host/dsh/index.ts`
- 测试：`tests/python-graph.test.ts`、`tests/cli.test.ts`、`tests/dsh-plugin.test.ts`

**Interfaces / Produces：**
- `AnalyzeOptions.pyrightExecutable?: string`；CLI 增加 `--pyright <path>`，dsh 工具增加可选 `pyright` 参数。
- 缓存记录增加 `pyrightVersion`、函数 symbols/calls/references；任一工具版本不符即 miss。
- 单文件 LSP 失败记录结构化失败信息并继续；统计头显示函数文件失败，文件解析率不冒充边解析率。

- [ ] **步骤 1：编写失败的集成测试**
  - 首次分析生成函数与调用边；第二次全命中；修改一个文件后仅该文件 miss；改变 pyright 版本参数后全部 miss。
  - 一个文件 LSP 失败时其他函数仍存在；CLI/dsh 显式传递 pyright 路径。
- [ ] **步骤 2：运行测试验证失败**
  - 运行：`node_modules/.bin/tsx --test tests/python-graph.test.ts tests/cli.test.ts tests/dsh-plugin.test.ts`
  - 预期：函数结果和增量语义缺失而 FAIL。
- [ ] **步骤 3：接入分析管线**
  - 每批 AST 后调用 PyrightClient；缓存命中跳过该文件 LSP；关闭所有 LSP 资源后再写 HTML。
  - 保持 M0 输出目录约束、日志分级和 dsh 无损 JSON。
- [ ] **步骤 4：运行测试验证通过**
  - 运行：`corepack pnpm test`
  - 预期：全套 PASS。
- [ ] **步骤 5：Commit**
  - `git add src tests && git commit -m "feat: 缓存 Python 函数级分析结果"`

### 任务 4：通用树与模块内函数调用树

**文件：**
- 创建：`src/renderer/function-tree.ts`
- 修改：`src/renderer/tree-model.ts`
- 测试：`tests/function-tree.test.ts`、`tests/renderer.test.ts`

**Interfaces / Produces：**
- `buildFunctionTree(graphNodes, graphEdges, moduleFile): { roots, rows, outgoing }`，输入使用解码后的树节点边。
- 根节点优先模块导出函数，其次扇入最高函数；外部函数不进入普通行，使用现有 external-summary。
- 支持高扇入默认折叠、类型分组、深度展开、全部展开、祖先环检测和视口窗口。

- [ ] **步骤 1：编写失败的树测试**
  - 覆盖无导出回退、递归、菱形路径、>20 扇入折叠、>12 子节点按调用文件分组、类型成员分组、外部汇总和启发式默认隐藏。
- [ ] **步骤 2：运行测试验证失败**
  - 运行：`node_modules/.bin/tsx --test tests/function-tree.test.ts tests/renderer.test.ts`
  - 预期：函数树模型不存在而 FAIL。
- [ ] **步骤 3：实现函数树并复用虚拟窗口**
  - 批量展开不循环调用单节点展开；不为函数树复制一套滚动算法。
- [ ] **步骤 4：运行测试验证通过**
  - 运行：`node_modules/.bin/tsx --test tests/function-tree.test.ts tests/renderer.test.ts`
  - 预期：全部 PASS。
- [ ] **步骤 5：Commit**
  - `git add src/renderer tests/function-tree.test.ts tests/renderer.test.ts && git commit -m "feat: 添加函数调用树模型"`

### 任务 5：三栏界面、函数详情和搜索

**文件：**
- 创建：`src/renderer/details-model.ts`
- 修改：`src/renderer/module-graph.ts`、`src/renderer/html.ts`、`src/core/pack.ts`
- 测试：`tests/details-model.test.ts`、`tests/python-graph.test.ts`

**Interfaces / Produces：**
- `searchGraph(nodes, query): SearchGroup[]`：支持 `unit:`、`type:`、`file:`，四组各最多 8 条。
- `buildFunctionDetails(nodes, edges, selectedId, granularity)`：函数级 1 跳；模块级聚合边宽为调用条数；确定/可能分组。
- ③头部显示 qualname、file:line、包、owner_type、导出状态、边界和边确定率。

- [ ] **步骤 1：编写失败的纯模型测试**
  - 搜索大小写、前缀、分组上限和 Ctrl+K 所选结果；详情上下流分组、模块聚合、无选择状态。
  - 测试会捕获遗漏 owner_type/signature、错误聚合边宽和跨模块函数混入。
- [ ] **步骤 2：运行测试验证失败**
  - 运行：`node_modules/.bin/tsx --test tests/details-model.test.ts`
  - 预期：模型不存在而 FAIL。
- [ ] **步骤 3：实现三栏 UI**
  - ①沿用模块图；单击模块更新②，双击函数/搜索结果更新③；②复用行虚拟化。
  - ③搜索支持 Ctrl/Cmd+K；②过滤只高亮并跳到下一处，不重建展开状态。
  - possible 可切换隐藏，heuristic 默认隐藏；无选中时不维护当前详情。
- [ ] **步骤 4：运行测试与构建**
  - 运行：`corepack pnpm check`
  - 预期：全部测试、类型检查和三种构建 PASS。
- [ ] **步骤 5：Commit**
  - `git add src tests && git commit -m "feat: 实现 M1 三栏函数浏览界面"`

### 任务 6：端到端验收与性能检查

**文件：**
- 修改：仅在验收发现问题时修改对应实现和测试。
- 测试：现有全套测试及临时验收 fixture（不提交生成物）。

- [ ] **步骤 1：生成 200+ 函数项目并验证增量**
  - 用临时 fixture 记录首次/二次耗时、节点边数、HTML 字节数和每文件 cache miss；断言 HTML < 5 MB、二次仅变更文件重算。
- [ ] **步骤 2：验证真实 CLI 和离线 HTML**
  - 打开生成 HTML，验证默认 6 层、展开全部、搜索、双击详情和滚动 DOM 窗口。
- [ ] **步骤 3：验证真实 dsh**
  - 以 bundle 安装当前 worktree，生成图、打开 iframe、修改 fixture 后页面内重建，检查新 Blob、详情和错误面板。
- [ ] **步骤 4：完整验证与独立审查**
  - 运行：`corepack pnpm check`，随后按 requesting-code-review 审查 `main..HEAD`；Critical/Important 以失败测试修复。
- [ ] **步骤 5：提交验收修复**
  - 若无代码变化不创建空提交；若有则提交对应测试和修复，并保证工作树干净。
