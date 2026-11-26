import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { runCli } from "../src/cli/run";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];

after(async () => {
  await Promise.all(fixtures.map(removeFixture));
});

test("CLI gen 使用显式输出与存储目录", async () => {
  const root = await createFixture("cli");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "app.py": 'import os\n\nif __name__ == "__main__":\n    print(os.name)\n',
  });
  const outFile = join(root, "artifacts", "cli.html");
  const storageDir = join(root, "artifacts", "storage");
  const logs: string[] = [];
  const errors: string[] = [];
  const code = await runCli([
    "gen",
    root,
    "--out",
    outFile,
    "--storage",
    storageDir,
    "--pyright",
    "pyright-langserver",
  ], {
    log: (message) => logs.push(message),
    error: (message) => errors.push(message),
  });

  assert.equal(code, 0);
  assert.deepEqual(errors, []);
  assert.equal(existsSync(outFile), true);
  assert.equal(existsSync(join(storageDir, "logs")), true);
  assert.ok(logs.some((message) => message.includes("生成完成")));
});

test("CLI help 不创建文件", async () => {
  const messages: string[] = [];
  const code = await runCli(["--help"], { log: (message) => messages.push(message), error: () => undefined });
  assert.equal(code, 0);
  assert.match(messages.join("\n"), /depgraph gen/);
});


test("CLI 接受 rust-analyzer 路径选项", async () => {
  const errors: string[] = [];
  const code = await runCli(["gen", "--rust-analyzer"], {
    log: () => undefined,
    error: (message) => errors.push(message),
  });
  assert.equal(code, 1);
  assert.match(errors[0], /--rust-analyzer 需要一个路径参数/);
});
