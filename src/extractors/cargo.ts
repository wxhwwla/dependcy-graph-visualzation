import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { toPosixPath } from "../core/discovery";
import type { DepGraphEdge, DepGraphNode } from "../core/types";

export interface CargoTarget {
  name: string;
  kind: string;
  crateName: string;
  rootFile: string;
  srcPath: string;
}

export interface CargoPackage {
  name: string;
  manifest: string;
  dependencies: Array<{ name: string; rename?: string }>;
  features: Record<string, string[]>;
}

export interface CargoWorkspace {
  root: string;
  targets: CargoTarget[];
  packages: CargoPackage[];
}

interface CargoMetadata {
  packages: Array<{
    name: string;
    manifest_path: string;
    targets: Array<{
      name: string;
      kind: string[];
      src_path: string;
    }>;
    dependencies?: Array<{ name: string; rename?: string | null }>;
    features?: Record<string, string[]>;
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
  const packages = metadata.packages.map((pkg) => ({
    name: pkg.name,
    manifest: toPosixPath(relative(root, pkg.manifest_path)),
    dependencies: (pkg.dependencies ?? [])
      .map((dependency) => ({ name: dependency.name, rename: dependency.rename ?? undefined }))
      .sort((left, right) => left.name.localeCompare(right.name)),
    features: Object.fromEntries(Object.entries(pkg.features ?? {}).sort(([left], [right]) => left.localeCompare(right))),
  })).sort((left, right) => left.name.localeCompare(right.name));
  return { root, targets, packages };
}

export function cargoFingerprint(cargo: CargoWorkspace, rustAnalyzerArgs: string[] = []): string {
  const targets = cargo.targets.map(({ srcPath: _srcPath, ...target }) => target);
  return createHash("sha256").update(JSON.stringify({ targets, packages: cargo.packages, rustAnalyzerArgs })).digest("hex");
}

export function buildCargoGraph(cargo: CargoWorkspace): { nodes: DepGraphNode[]; edges: DepGraphEdge[] } {
  const crateByName = new Map<string, { target: CargoTarget; node: DepGraphNode }>();
  for (const pkg of cargo.packages) {
    const target = cargo.targets.find((item) => item.crateName === pkg.name && item.kind === "lib")
      ?? cargo.targets.find((item) => item.crateName === pkg.name);
    if (!target) continue;
    crateByName.set(pkg.name, {
      target,
      node: {
        id: `rs:${target.rootFile}:package:1`,
        lang: "rs",
        kind: "package",
        name: target.name,
        qualname: target.name,
        signature: "",
        unit: target.name,
        owner_type: null,
        file: target.rootFile,
        range: [1, 0, 1, 0],
        ownership: "first_party",
        parsed: "full",
        exported: true,
        entry: target.kind === "bin",
        boundary: null,
      },
    });
  }
  const nodes = [...crateByName.values()].map((crate) => crate.node);
  const edges: DepGraphEdge[] = [];
  const keys = new Set<string>();
  const add = (from: string, to: string, manifest: string, note: string): void => {
    const key = `${from}\0${to}`;
    if (keys.has(key)) return;
    keys.add(key);
    edges.push({ from, to, kind: "include", confidence: "exact", site: { file: manifest, line: 1 }, note, source: "cargo" });
  };
  for (const crate of crateByName.values()) {
    add(crate.node.id, `rs:${crate.target.rootFile}:module:1`, crate.target.rootFile, "Cargo target 根模块");
  }
  for (const pkg of cargo.packages) {
    const source = crateByName.get(pkg.name);
    if (!source) continue;
    for (const dependency of pkg.dependencies) {
      const target = crateByName.get(dependency.name);
      if (target) add(source.node.id, target.node.id, pkg.manifest, `Cargo 依赖 ${dependency.name}${dependency.rename ? `（别名 ${dependency.rename}）` : ""}`);
    }
  }
  return { nodes, edges };
}
