import { spawn } from "node:child_process";
import type { DiscoveredFile } from "../core/discovery";
import type { FileOutgoingCalls } from "./python-functions";
import type { PyrightSymbol } from "./pyright";

export const PYTHON_EXTRACTOR_VERSION = "m2-python-ast-4";

export interface AstImportName {
  name: string;
  asname: string | null;
}

export interface AstImport {
  kind: "import" | "from";
  module: string | null;
  level: number;
  names: AstImportName[];
  line: number;
}

export interface AstFailure {
  message: string;
  line: number;
}

export interface AstReference {
  name: string;
  line: number;
  column: number;
  scope: string[];
  kind: "value" | "decorator";
}

export interface AstNativeCall {
  name: string;
  line: number;
  scope: string[];
}

export interface FileAstResult {
  relpath: string;
  imports: AstImport[];
  references: AstReference[];
  nativeCalls?: AstNativeCall[];
  signatures?: Record<number, string>;
  functionSymbols?: PyrightSymbol[];
  functionCalls?: FileOutgoingCalls[];
  analysisError?: AstFailure | null;
  entry: boolean;
  mainGuard: boolean;
  error: AstFailure | null;
}

export interface CachedFileAst extends FileAstResult {
  contentHash: string;
  extractorVersion: string;
  pythonVersion: string;
  pyrightVersion?: string;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
}

interface PythonRuntime {
  executable: string;
  version: string;
}

const REFERENCE_VISITOR = String.raw`
class ReferenceVisitor(ast.NodeVisitor):
    def __init__(self, tree, output):
        self.output = output
        self.scope = []
        self.reference_kind = "value"
        self.call_functions = {id(node.func) for node in ast.walk(tree) if isinstance(node, ast.Call)}

    def add(self, node, name):
        self.output["references"].append({
            "name": name,
            "line": node.lineno,
            "column": node.col_offset,
            "scope": list(self.scope),
            "kind": self.reference_kind,
        })

    def dotted_name(self, node):
        parts = []
        current = node
        while isinstance(current, ast.Attribute):
            parts.append(current.attr)
            current = current.value
        if isinstance(current, ast.Name):
            parts.append(current.id)
            return ".".join(reversed(parts))
        return None

    def visit_Name(self, node):
        if isinstance(node.ctx, ast.Load) and id(node) not in self.call_functions:
            self.add(node, node.id)

    def visit_Attribute(self, node):
        if id(node) in self.call_functions or not isinstance(node.ctx, ast.Load):
            return
        name = self.dotted_name(node)
        if name:
            self.add(node, name)
        else:
            self.generic_visit(node)

    def visit_Call(self, node):
        name = self.dotted_name(node.func)
        if name:
            self.output["nativeCalls"].append({"name": name, "line": node.lineno, "scope": list(self.scope)})
        self.generic_visit(node)

    def visit_FunctionDef(self, node):
        self.visit_function(node)

    def visit_AsyncFunctionDef(self, node):
        self.visit_function(node)

    def visit_function(self, node):
        previous_kind = self.reference_kind
        self.reference_kind = "decorator"
        for decorator in node.decorator_list:
            self.visit(decorator)
        self.reference_kind = previous_kind
        for default in node.args.defaults + [value for value in node.args.kw_defaults if value is not None]:
            self.visit(default)
        self.scope.append(node.name)
        for statement in node.body:
            self.visit(statement)
        self.scope.pop()

    def visit_ClassDef(self, node):
        for decorator in node.decorator_list + node.bases:
            self.visit(decorator)
        self.scope.append(node.name)
        for statement in node.body:
            self.visit(statement)
        self.scope.pop()

    def visit_Lambda(self, node):
        self.scope.append("<lambda>")
        self.visit(node.body)
        self.scope.pop()
`;

const AST_SCRIPT = String.raw`
import ast
import json
import sys

${REFERENCE_VISITOR}

payload = json.load(sys.stdin)
results = []

def is_main_comparison(test):
    if not isinstance(test, ast.Compare) or len(test.ops) != 1 or not isinstance(test.ops[0], ast.Eq):
        return False
    if len(test.comparators) != 1:
        return False
    left = test.left
    right = test.comparators[0]
    name_on_left = isinstance(left, ast.Name) and left.id == "__name__" and isinstance(right, ast.Constant) and right.value == "__main__"
    name_on_right = isinstance(right, ast.Name) and right.id == "__name__" and isinstance(left, ast.Constant) and left.value == "__main__"
    return name_on_left or name_on_right

def contains_main_guard(test):
    if is_main_comparison(test):
        return True
    if isinstance(test, ast.BoolOp):
        return any(is_main_comparison(value) for value in test.values)
    return False

for item in payload["files"]:
    relpath = item["relpath"]
    record = {"relpath": relpath, "imports": [], "references": [], "nativeCalls": [], "signatures": {}, "entry": relpath.replace("\\", "/").endswith("/__main__.py") or relpath == "__main__.py", "mainGuard": False, "error": None}
    try:
        with open(item["absolutePath"], "rb") as source_file:
            source = source_file.read()
        tree = ast.parse(source, filename=relpath)
        ReferenceVisitor(tree, record).visit(tree)
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                signature = f"({ast.unparse(node.args)})"
                if node.returns is not None:
                    signature += f" -> {ast.unparse(node.returns)}"
                record["signatures"][str(node.lineno)] = signature
            elif isinstance(node, ast.Import):
                record["imports"].append({
                    "kind": "import",
                    "module": None,
                    "level": 0,
                    "line": node.lineno,
                    "names": [{"name": alias.name, "asname": alias.asname} for alias in node.names],
                })
            elif isinstance(node, ast.ImportFrom):
                record["imports"].append({
                    "kind": "from",
                    "module": node.module,
                    "level": node.level,
                    "line": node.lineno,
                    "names": [{"name": alias.name, "asname": alias.asname} for alias in node.names],
                })
            elif isinstance(node, ast.If) and contains_main_guard(node.test):
                record["entry"] = True
                record["mainGuard"] = True
    except SyntaxError as error:
        record["error"] = {"message": error.msg, "line": error.lineno or 1}
    except Exception as error:
        record["error"] = {"message": str(error), "line": 1}
    results.append(record)

json.dump({"results": results}, sys.stdout, ensure_ascii=False, separators=(",", ":"))
`;

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason as unknown;
  return reason instanceof Error ? reason : new Error("分析已取消");
}

async function runProcess(
  executable: string,
  args: string[],
  input: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolveProcess, rejectProcess) => {
    if (signal?.aborted) {
      rejectProcess(abortError(signal));
      return;
    }

    const child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
      },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectProcess(error);
    };
    const onAbort = (): void => {
      child.kill();
      fail(signal ? abortError(signal) : new Error("分析已取消"));
    };
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`Python 子进程超时 (${timeoutMs} ms)`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 64 * 1024 * 1024) {
        child.kill();
        fail(new Error("Python AST 输出超过 64 MB 限制"));
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 4 * 1024 * 1024) stderr = stderr.slice(-4 * 1024 * 1024);
    });
    child.on("error", (error) => fail(error));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolveProcess({ stdout, stderr });
      } else {
        rejectProcess(new Error(`Python 子进程退出码 ${code}: ${stderr.trim()}`));
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });

    if (input === undefined) {
      child.stdin.end();
    } else {
      child.stdin.on("error", (error) => fail(error));
      child.stdin.end(input, "utf8");
    }
  });
}

export async function detectPythonRuntime(
  requestedExecutable?: string,
  signal?: AbortSignal,
): Promise<PythonRuntime> {
  const candidates = requestedExecutable
    ? [requestedExecutable]
    : [...new Set([process.env.PYTHON, "python", "py"].filter((value): value is string => Boolean(value)))];
  let lastError: Error | null = null;

  for (const executable of candidates) {
    try {
      const result = await runProcess(
        executable,
        ["-B", "-c", "import platform; print(platform.python_version())"],
        undefined,
        15_000,
        signal,
      );
      return { executable, version: result.stdout.trim() };
    } catch (error) {
      const typedError = error as NodeJS.ErrnoException;
      if (typedError.code !== "ENOENT") throw error;
      lastError = typedError;
    }
  }
  throw new Error(`未找到 Python 解释器: ${lastError?.message ?? "请通过 --python 指定"}`);
}

export async function extractPythonAst(
  runtime: PythonRuntime,
  files: DiscoveredFile[],
  signal?: AbortSignal,
): Promise<FileAstResult[]> {
  if (files.length === 0) return [];
  const input = JSON.stringify({ files });
  const result = await runProcess(
    runtime.executable,
    ["-B", "-c", AST_SCRIPT],
    input,
    120_000,
    signal,
  );
  const parsed = JSON.parse(result.stdout) as { results: FileAstResult[] };
  if (!Array.isArray(parsed.results) || parsed.results.length !== files.length) {
    throw new Error("Python AST 返回的记录数与输入文件数不一致");
  }
  return parsed.results;
}
