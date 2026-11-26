import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { discoverCargoWorkspace } from "../src/extractors/cargo";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];
after(async () => Promise.all(fixtures.map(removeFixture)));

test("没有 Cargo.toml 时按非 Rust 项目处理", async () => {
  const root = await createFixture("cargo-none");
  fixtures.push(root);
  assert.equal(await discoverCargoWorkspace(root), null);
});

test("单 crate 返回目标、crate 名称和相对入口文件", async () => {
  const root = await createFixture("cargo-single");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n\n[[bin]]\nname = "app"\npath = "src/main.rs"\n',
    "src/main.rs": "fn main() {}\n",
  });
  const workspace = await discoverCargoWorkspace(root);
  assert.ok(workspace);
  assert.equal(workspace.targets.length, 1);
  assert.equal(workspace.targets[0].name, "app");
  assert.equal(workspace.targets[0].crateName, "demo");
  assert.equal(workspace.targets[0].rootFile, "src/main.rs");
});

test("workspace 返回多个 Rust target 并过滤非 Rust target", async () => {
  const root = await createFixture("cargo-workspace");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "Cargo.toml": '[workspace]\nmembers = ["crate-a", "crate-b"]\n',
    "crate-a/Cargo.toml": '[package]\nname = "crate-a"\nversion = "0.1.0"\nedition = "2021"\n',
    "crate-a/src/lib.rs": "pub fn run() {}\n",
    "crate-b/Cargo.toml": '[package]\nname = "crate-b"\nversion = "0.1.0"\nedition = "2021"\n',
    "crate-b/src/main.rs": "fn main() {}\n",
  });
  const workspace = await discoverCargoWorkspace(root);
  assert.ok(workspace);
  assert.deepEqual(workspace.targets.map((target) => target.crateName).sort(), ["crate-a", "crate-b"]);
  assert.ok(workspace.targets.every((target) => !target.rootFile.includes("\\")));
});

test("损坏 Cargo metadata 返回可读错误", async () => {
  const root = await createFixture("cargo-invalid");
  fixtures.push(root);
  await writeFixtureFiles(root, { "Cargo.toml": "this is not valid toml ===\n" });
  await assert.rejects(discoverCargoWorkspace(root), /Cargo metadata|metadata|error/i);
});
