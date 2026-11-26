import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export async function createFixture(prefix: string): Promise<string> {
  return mkdtemp(join(PROJECT_ROOT, `tests/.tmp-${prefix}-`));
}

export async function writeFixtureFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relpath, contents] of Object.entries(files)) {
    const absolutePath = join(root, ...relpath.split("/"));
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, contents, "utf8");
  }
}

export async function removeFixture(root: string): Promise<void> {
  if (!root.startsWith(join(PROJECT_ROOT, "tests") + (process.platform === "win32" ? "\\" : "/"))) {
    throw new Error(`拒绝清理项目测试目录之外的路径: ${root}`);
  }
  await rm(root, { recursive: true, force: true });
}
