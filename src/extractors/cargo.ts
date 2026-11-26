import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { toPosixPath } from "../core/discovery";

export interface CargoTarget {
  name: string;
  kind: string;
  crateName: string;
  rootFile: string;
  srcPath: string;
}

export interface CargoWorkspace {
  root: string;
  targets: CargoTarget[];
}

interface CargoMetadata {
  packages: Array<{
    name: string;
    targets: Array<{
      name: string;
      kind: string[];
      src_path: string;
    }>;
  }>;
}

function readMetadata(root: string): Promise<CargoMetadata> {
  return new Promise((resolveMetadata, rejectMetadata) => {
    const child = spawn("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
      cwd: root,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectMetadata(error);
    };
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error("Cargo metadata 超时 (30000 ms)"));
    }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 64 * 1024 * 1024) {
        child.kill();
        fail(new Error("Cargo metadata 输出超过 64 MB 限制"));
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4 * 1024 * 1024);
    });
    child.once("error", fail);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        rejectMetadata(new Error(`Cargo metadata 失败 (${code}): ${stderr.trim()}`));
        return;
      }
      try {
        resolveMetadata(JSON.parse(stdout) as CargoMetadata);
      } catch (error) {
        rejectMetadata(new Error(`Cargo metadata JSON 无效: ${(error as Error).message}`));
      }
    });
  });
}

export async function discoverCargoWorkspace(rootInput: string): Promise<CargoWorkspace | null> {
  const root = resolve(rootInput);
  if (!existsSync(join(root, "Cargo.toml")) && !existsSync(join(root, "cargo.toml"))) return null;
  const metadata = await readMetadata(root);
  const targets = metadata.packages.flatMap((pkg) => pkg.targets.map((target) => ({
    name: target.name,
    kind: target.kind[0] ?? "lib",
    crateName: pkg.name,
    rootFile: toPosixPath(relative(root, target.src_path)),
    srcPath: target.src_path,
  })));
  targets.sort((left, right) => left.crateName.localeCompare(right.crateName) || left.name.localeCompare(right.name));
  return { root, targets };
}
