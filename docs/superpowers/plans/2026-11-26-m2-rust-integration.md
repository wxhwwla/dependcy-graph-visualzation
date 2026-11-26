# M2 Rust 接入与 PyO3 桥接实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法跟踪进度。

**目标：** 在保留 M1 Python 功能的前提下，发现 Rust crate/函数/调用，并让 Python 函数能通过 PyO3 `#[pyfunction]` 点到对应 Rust 实现。

**架构：** `cargo metadata` 提供 crate 单元，复用现有 LSP stdio 客户端接 rust-analyzer 的 documentSymbol/callHierarchy。Rust 结果使用独立缓存，合并进统一 DependencyGraph；PyO3 属性提供确定边界，名称匹配仅作 heuristic 兜底。

**技术栈：** TypeScript、Cargo metadata、rust-analyzer、现有 Node test runner、DOM/SVG。

**规格：** `docs/dependency-graph-design-plan.md` §3、§4.1–4.3、§4.6、§5、§7 M2。

**当前状态：** M2 已完成并合并到 `main`。任务 1–5 全部完成；独立审查的 Important 项已修复，78/78 测试与构建通过，真实 PyO3、dsh 和 endfield 验收通过。

## 全局约束

- 保持 Python/M1 行为不变；无 Cargo.toml 时按 Python-only 项目处理。
- Rust id 为 `rs:{relpath}:{kind}:{startLine}`，impl 成员有 owner_type，宏展开盲区接受并记录。
- 缓存键包含内容 hash、Rust 抽取器版本、rust-analyzer 版本；变化文件重算，热/冷逻辑边一致。
- 仅 PyO3 `#[pyfunction]` 自由函数提供确定桥；`#[pymethods]`、lambda/类方法不在 M2 推断。
- 名称兜底只能是 heuristic；不得把同名函数标 exact。
- core 不依赖宿主包；CLI/dsh 共用 analyze 和统一 HTML。

## 审查重点（Review Focus）

- Cargo.toml 缺失、损坏、无 Rust target 或 cargo metadata 失败：Python-only 正常继续，Rust 失败要可见。
- rust-analyzer 退出/超时：单文件失败继续，全部 Rust 文件失败不应破坏 Python 图；瞬时失败不写缓存。
- 同名 Rust 自由函数/impl 方法、同名 Python 函数：PyO3 属性优先，名称匹配不可伪造确定边界。
- 文件移动、重命名、crate target 改名：缓存后不得使用旧绝对 URI 或行号错连。
- 大量宏、条件编译和跨 crate 调用：不能无限递归或生成假 exact 边；HTML 仍只渲染视口行。

## 文件结构与接口

- 创建 `src/extractors/cargo.ts`：`discoverCargoWorkspace(root): Promise<CargoWorkspace | null>`，解析 package/target/src_path/crate name。
- 创建 `src/extractors/rust-analyzer.ts`：`RustAnalyzerClient` 提供 symbols/outgoingCalls/openFile/dispose/version。
- 创建 `src/extractors/rust-ir.ts`：documentSymbol/callHierarchy 转统一节点边，支持 struct/enum/trait/impl。
- 创建 `src/extractors/pyo3.ts`：`resolvePyO3Bridges(pythonNodes, rustNodes): DepGraphEdge[]`。
- 修改 `src/core/{types,analyze,storage}.ts`：M2 合并管线与独立 Rust 缓存。
- 修改 `src/cli/run.ts`、`src/host/dsh/{index,client}.ts`：rust-analyzer 参数与重建快照。
- 测试新增 `cargo.test.ts`、`rust-ir.test.ts`、`pyo3.test.ts`、`rust-analyzer.test.ts`，扩展现有集成测试。

---

### 任务 1：Cargo workspace 发现

**文件：** `src/extractors/cargo.ts`、`tests/cargo.test.ts`

- [x] **步骤 1：写失败测试**
  - 覆盖无 Cargo.toml、单 crate、workspace 多 target、src_path 相对/绝对路径和损坏 metadata。
- [x] **步骤 2：运行测试确认失败**
  - `node_modules/.bin/tsx --test tests/cargo.test.ts`
- [x] **步骤 3：实现 cargo metadata 适配**
  - 执行 `cargo metadata --format-version 1 --no-deps`，限制输出大小并处理退出码/stderr。
  - 返回 crate target 的 name、kind、crateName、rootFile 和 src_path；POSIX 相对化。
- [x] **步骤 4：运行测试确认通过并提交**
  - 同一命令 PASS 后 `git add src/extractors/cargo.ts tests/cargo.test.ts && git commit -m "feat: 发现 Rust cargo workspace"`

### 任务 2：rust-analyzer 函数 IR

**文件：** `src/extractors/rust-analyzer.ts`、`src/extractors/rust-ir.ts`、`tests/rust-analyzer.test.ts`、`tests/rust-ir.test.ts`

- [x] **步骤 1：写失败测试**
  - 复用假 LSP 验证版本握手与失败；真实 rust-analyzer 验证自由函数、impl 方法、struct/enum/trait、递归与跨文件 outgoingCalls。
- [x] **步骤 2：运行测试确认失败**
  - `node_modules/.bin/tsx --test tests/rust-analyzer.test.ts tests/rust-ir.test.ts`
- [x] **步骤 3：实现 LSP 与 IR**
  - `detectRustAnalyzerRuntime(requested?, args?)`；initialize 返回版本作为唯一缓存版本。
  - `buildRustNodes(unit, symbols)` 与 `buildRustEdges(root, nodes, calls)`，使用 selectionRange 身份行和稳定名称回退。
- [x] **步骤 4：运行测试确认通过并提交**
  - 测试 PASS 后提交 `feat: 建立 Rust 函数调用 IR`。

### 任务 3：Rust 缓存与统一分析管线

**文件：** `src/core/{types,analyze,storage}.ts`、`src/cli/run.ts`、`src/host/dsh/{index,client}.ts`

- [x] **步骤 1：写失败集成测试**
  - 首次生成 Rust 函数；二次全命中；修改一个文件仅该文件 miss；移动目标行后热/冷逻辑边一致；Rust 失败不破坏 Python 图。
  - CLI `--rust-analyzer` 与 dsh `rust_analyzer` 参数及重建快照。
- [x] **步骤 2：运行测试确认失败**
  - `node_modules/.bin/tsx --test tests/rust-analyzer.test.ts tests/python-graph.test.ts tests/dsh-client.test.ts`
- [x] **步骤 3：实现统一管线和独立 Rust 缓存**
  - 无 Cargo workspace 不启动 rust-analyzer；Rust 分析失败使用结构化 failures，成功结果不写失败缓存。
  - milestone 升为 M2，保留 M1 的 Python 统计与签名。
- [x] **步骤 4：运行全套测试并提交**
  - `corepack pnpm test` 全绿后提交 `feat: 合并 Rust 分析与增量缓存`。

### 任务 4：PyO3 桥接与 UI 可信度

**文件：** `src/extractors/pyo3.ts`、`src/renderer/{details-model,function-tree,module-graph}.ts`

- [x] **步骤 1：写失败桥接测试**
  - `#[pyfunction] fn scale` 属性确定 Python `mymod.scale` 到 Rust `scale`；`#[pyfunction(name="different")]` 使用导出名。
  - 同名名称兜底为 heuristic；`#[pymethods]` 不生成桥；显示 Python/Rust 语言和边界说明。
- [x] **步骤 2：运行测试确认失败**
  - `node_modules/.bin/tsx --test tests/pyo3.test.ts`
- [x] **步骤 3：实现桥接与 UI 展示**
  - `resolvePyO3Bridges(pythonNodes, rustNodes)` 属性解析、crate/module 映射和 confidence；不修改 Python 节点身份。
  - 详情与搜索显示 lang/boundary；heuristic 仍默认隐藏且可独立开启。
- [x] **步骤 4：运行测试与构建并提交**
  - `corepack pnpm check` 全绿后提交 `feat: 连接 Python 与 Rust PyO3 实现`。

### 任务 5：真实 PyO3 验收与整分支审查

**文件：** 临时 fixture 和必要修复，不提交生成物。

- [x] **步骤 1：真实项目验证**
  - 构造同一根目录 Python 调用 `mymod.scale` 与 Rust `#[pyfunction] fn scale`；生成图并从 Python 详情跳到 Rust 实现。
  - 验证二次缓存、Rust/分析失败恢复、离线三栏和 dsh 页面内重建。
- [x] **步骤 2：完整检查**
  - `corepack pnpm check` 全绿，检查最终 HTML 的节点/边和浏览器错误面板。
- [x] **步骤 3：独立审查与修复**
  - 按 requesting-code-review 审查 main..HEAD；Critical/Important 先失败测试再修，Minor 记录延后。
- [x] **步骤 4：提交并收尾**
  - 提交必要修复，随后执行 finishing-a-development-branch。
