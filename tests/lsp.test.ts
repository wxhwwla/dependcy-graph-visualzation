import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { LspClient } from "../src/core/lsp";
import { detectPyrightRuntime, PyrightClient } from "../src/extractors/pyright";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const mockServer = fileURLToPath(new URL("./fixtures/mock-lsp-server.mjs", import.meta.url));
const fixtures: string[] = [];

after(async () => {
  await Promise.all(fixtures.map(removeFixture));
});

test("LSP 客户端处理分片响应与通知", async () => {
  const client = new LspClient(process.execPath, [mockServer], { timeoutMs: 1_000 });
  try {
    client.notify("test/notify", { value: 42 });
    const result = await client.request<{
      params: { value: number };
      notifications: Array<{ value: number }>;
    }>("test/echo", { value: 7 });
    assert.deepEqual(result.params, { value: 7 });
    assert.deepEqual(result.notifications, [{ value: 42 }]);
  } finally {
    await client.dispose();
  }
});

test("LSP 请求超时发送取消通知", async () => {
  const client = new LspClient(process.execPath, [mockServer], { timeoutMs: 100 });
  try {
    await assert.rejects(client.request("test/slow", {}), /超时|timed out/i);
    const result = await client.request<{ cancellations: number[] }>("test/echo", {});
    assert.deepEqual(result.cancellations, [1]);
  } finally {
    await client.dispose();
  }
});

test("LSP 进程退出会拒绝待处理请求", async () => {
  const client = new LspClient(process.execPath, [mockServer], { timeoutMs: 1_000 });
  await assert.rejects(client.request("test/exit", {}), /退出|exit|closed/i);
  await client.dispose();
});

test("pyright 返回函数符号与 outgoingCalls", async () => {
  const root = await createFixture("pyright-lsp");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": "def helper():\n    return 1\n\ndef run():\n    return helper()\n",
  });
  const runtime = await detectPyrightRuntime();
  assert.match(runtime.version, /^\d+\.\d+/);
  const client = await PyrightClient.create(root, runtime);
  try {
    const file = { absolutePath: join(root, "main.py"), relpath: "main.py" };
    await client.openFile(file, await readFile(file.absolutePath, "utf8"));
    const symbols = await client.symbols(file);
    const run = symbols.find((symbol) => symbol.name === "run");
    assert.ok(run);
    const calls = await client.outgoingCalls(file, run);
    assert.ok(calls.some((call) => call.to.name === "helper"));
    assert.match(client.version, /^\d+\.\d+/);
  } finally {
    await client.dispose();
  }
});


test("缓存运行时版本来自实际自定义服务器握手", async () => {
  const root = await createFixture("custom-pyright-version");
  fixtures.push(root);
  const runtime = await detectPyrightRuntime(process.execPath, [mockServer, "--stdio"]);
  const client = await PyrightClient.create(root, runtime);
  try {
    assert.equal(client.version, "9.9.9");
  } finally {
    await client.dispose();
  }
});
