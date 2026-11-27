# Dependency Graph Visualization

为 Python 与 Rust 项目生成**模块级与函数级**依赖图，输出**单文件、零外部依赖**的离线 HTML。
同时提供命令行工具与 [DeepSeek Harness](https://github.com/deepseek-ai)（`dsh`）插件两种用法。

## 特性

- **静态分析，只读项目**：不会修改被分析项目，缓存与日志写入独立目录
- **单文件离线产物**：HTML 内嵌渲染器与图数据，双击即可打开，无需服务器与外网
- **模块图 + 函数图**：支持跳转、按目录折叠、入口标注、边置信度（`exact` / 推断）
- **增量缓存**：按文件内容哈希复用分析结果，重复生成明显更快
- **Dsh 集成**：作为工具供模型调用，也可从界面按钮直接生成并打开

## 环境要求

| 项 | 要求 |
| --- | --- |
| Node.js | `>= 20` |
| Python 项目 | Python 3 与 `pyright-langserver`（缺失时回退到 AST 解析） |
| Rust 项目 | `rust-analyzer` 与 `cargo` |

## 命令行用法

```bash
# 全局安装
npm install -g dependency-graph-visualization

# 生成依赖图
depgraph gen <项目根目录> --out <输出.html> --storage <缓存目录>
```

示例：

```bash
depgraph gen ./my-python-project \
  --out ./out/graph.html \
  --storage ./out/cache \
  --open
```

常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <file>` | 输出 HTML 路径，默认 `<项目名>.html` |
| `--storage <dir>` | 缓存与日志目录，默认 `<root>/.depgraph` |
| `--python <path>` | 指定 Python 解释器 |
| `--pyright <path>` | 指定 `pyright-langserver` |
| `--rust-analyzer <path>` | 指定 `rust-analyzer` |
| `--no-cache` | 禁用文件分析缓存 |
| `--open` | 生成后用系统浏览器打开 |

## 作为 DSH 插件

```bash
dsh plugin --profile web add dependency-graph-visualization
```

安装后重启 DSH，有两种使用方式：

1. **界面按钮**（不经过模型）：左下角侧边栏或输入框右侧的「依赖图」按钮，填写项目根目录、输出 HTML、缓存目录三个绝对路径后点击生成，完成后自动在新标签页打开图表。
2. **模型工具**：工具名 `depgraph_generate`，参数为 `root` / `out` / `storage`（必填）与 `python` / `pyright` / `rust_analyzer` / `no_cache`（可选）。

> 插件需要 `connection` 服务，仅在 `web` profile 下激活；`headless` 与 `tui` 不会加载。

## 编程接口

```js
import { analyze } from "dependency-graph-visualization";

const result = await analyze("/path/to/project", {
  outFile: "/path/to/graph.html",
  storageDir: "/path/to/cache",
});

console.log(result.graph.nodes.length, result.graph.edges.length);
```

## 开发

```bash
pnpm install
pnpm run typecheck   # 类型检查（会先生成渲染器产物）
pnpm test            # 运行测试
pnpm run build       # 构建 dist
```

## 状态

当前为 M2：覆盖 Python 与 Rust（含 PyO3 桥接）的模块与函数依赖。C++ 与历史模式属于后续阶段。

## 许可证

[MIT](./LICENSE)
