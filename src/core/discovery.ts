import { readdirSync, statSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";

export const EXCLUDED_DIRECTORIES = [
  "node_modules",
  "target",
  "build",
  "dist",
  ".venv",
  "venv",
  "env",
  "pyenv",
  "site-packages",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".eggs",
  ".idea",
  "__pycache__",
  ".git",
] as const;

function isExcludedDirectory(name: string): boolean {
  return EXCLUDED_DIRECTORIES.includes(name as (typeof EXCLUDED_DIRECTORIES)[number])
    || /^\.?(?:venv|env)[-_]?\d+(?:\.\d+)*$/i.test(name);
}

export interface DiscoveredFile {
  absolutePath: string;
  relpath: string;
}

export function toPosixPath(value: string): string {
  return value.split(sep).join("/").replaceAll("\\", "/");
}

export function isExcludedFile(relpath: string): boolean {
  const name = basename(relpath);
  return name.endsWith("_pb2.py") || name.endsWith(".min.js") || name.includes(".generated.");
}

export function isSupportedPythonFile(relpath: string): boolean {
  const extension = extname(relpath);
  return extension === ".py" || extension === ".pyi";
}

function discoverFiles(rootInput: string, supported: (relpath: string) => boolean): DiscoveredFile[] {
  const root = resolve(rootInput);
  if (!statSync(root).isDirectory()) {
    throw new Error(`输入路径不是目录: ${root}`);
  }

  const files: DiscoveredFile[] = [];
  const visit = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!isExcludedDirectory(entry.name)) visit(absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;
      const relpath = toPosixPath(absolutePath.slice(root.length + 1));
      if (!isExcludedFile(relpath) && supported(relpath)) files.push({ absolutePath, relpath });
    }
  };

  visit(root);
  return files.sort((left, right) => left.relpath.localeCompare(right.relpath));
}

export function discoverPythonFiles(rootInput: string): DiscoveredFile[] {
  return discoverFiles(rootInput, isSupportedPythonFile);
}

export function discoverRustFiles(rootInput: string): DiscoveredFile[] {
  return discoverFiles(rootInput, (relpath) => extname(relpath) === ".rs");
}
