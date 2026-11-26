import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { analyze, defaultOutputName } from "../core/analyze";

export interface CliIo {
  log: (message: string) => void;
  error: (message: string) => void;
}

const HELP = `depgraph M2 · Python / Rust 模块与函数依赖图

用法:
  depgraph gen [root] --out <graph.html> [选项]

选项:
  --out <file>           输出 HTML（默认: 当前目录/<项目名>.html）
  --storage <dir>        缓存与日志目录（默认: <root>/.depgraph）
  --python <path>        Python 解释器（默认: PYTHON、python、py）
  --pyright <path>       pyright-langserver（默认: PYRIGHT_LANGSERVER、pyright-langserver）
  --rust-analyzer <path> rust-analyzer（默认: RUST_ANALYZER、rust-analyzer）
  --no-cache             禁用文件分析缓存
  --open                 生成后在系统浏览器打开
  -v, --verbose          DEBUG 日志同步到终端
  -h, --help             显示帮助

C++ 与历史模式属于后续阶段。`;

function takeValue(argv: string[], index: number, option: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${option} 需要一个路径参数`);
  return value;
}

function openInBrowser(file: string): void {
  const command = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", file] : [file];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
      io.log(HELP);
      return 0;
    }
    const [command, ...rest] = argv;
    if (command !== "gen") throw new Error(`未知命令: ${command}\n\n${HELP}`);

    let root = process.cwd();
    let outFile: string | undefined;
    let storageDir: string | undefined;
    let pythonExecutable: string | undefined;
    let pyrightExecutable: string | undefined;
    let rustAnalyzerExecutable: string | undefined;
    let useCache = true;
    let verbose = false;
    let shouldOpen = false;
    let hasRoot = false;

    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index];
      if (argument === "--out") {
        outFile = takeValue(rest, index, argument);
        index += 1;
      } else if (argument === "--storage") {
        storageDir = takeValue(rest, index, argument);
        index += 1;
      } else if (argument === "--python") {
        pythonExecutable = takeValue(rest, index, argument);
        index += 1;
      } else if (argument === "--pyright") {
        pyrightExecutable = takeValue(rest, index, argument);
        index += 1;
      } else if (argument === "--rust-analyzer") {
        rustAnalyzerExecutable = takeValue(rest, index, argument);
        index += 1;
      } else if (argument === "--no-cache") {
        useCache = false;
      } else if (argument === "-v" || argument === "--verbose") {
        verbose = true;
      } else if (argument === "--open") {
        shouldOpen = true;
      } else if (argument.startsWith("-")) {
        throw new Error(`未知选项: ${argument}`);
      } else if (!hasRoot) {
        root = argument;
        hasRoot = true;
      } else {
        throw new Error(`多余的位置参数: ${argument}`);
      }
    }

    const absoluteRoot = resolve(root);
    const output = resolve(outFile ?? defaultOutputName(absoluteRoot));
    const result = await analyze(absoluteRoot, {
      outFile: output,
      storageDir,
      pythonExecutable,
      pyrightExecutable,
      rustAnalyzerExecutable,
      useCache,
      verbose,
      onLog: (level, message) => io.log(`[${level}] ${message}`),
    });
    io.log(`完成: ${result.outFile}`);
    if (shouldOpen && result.outFile) openInBrowser(result.outFile);
    return 0;
  } catch (error) {
    io.error(`depgraph: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
