import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { apply, createDepgraphTool } from "../src/host/dsh/index";
import type { AnalyzeProgress } from "../src/core/types";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];

after(async () => {
  await Promise.all(fixtures.map(removeFixture));
});

interface TestTool {
  name: string;
  output: {
    render: (args: unknown, value: Record<string, unknown>) => Array<{ type: string; text: string }>;
    presentationMeta: (args: unknown, value: Record<string, unknown>) => Record<string, unknown>;
  };
  execute: (
    args: { root: string; out: string; storage: string },
    exec: { signal: AbortSignal; reportProgress?: (event: AnalyzeProgress) => void },
  ) => Promise<Record<string, unknown>>;
}

test("dsh host half 注册工具并复用 analyze", async () => {
  let registered: unknown;
  apply({ tools: { register: (definition) => { registered = definition; } } });
  assert.equal((registered as TestTool).name, "depgraph_generate");
  assert.equal(createDepgraphTool().name, "depgraph_generate");

  const root = await createFixture("dsh");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": 'import json\n\nif __name__ == "__main__":\n    print(json.dumps({}))\n',
  });
  const progress: AnalyzeProgress[] = [];
  const args = {
    root,
    out: join(root, "result", "dsh.html"),
    storage: join(root, "result", "storage"),
    pyright: "pyright-langserver",
  };
  const value = await (registered as TestTool).execute(args, {
    signal: new AbortController().signal,
    reportProgress: (event) => progress.push(event),
  });

  assert.equal(existsSync(args.out), true);
  assert.match(String(value.html), /^<!doctype html>/);
  assert.ok(progress.some((event) => event.type === "start"));
  assert.ok(progress.some((event) => event.type === "complete"));
  const rendered = (registered as TestTool).output.render(args, value);
  assert.doesNotMatch(rendered[0].text, /<!doctype html>/);
  assert.match(rendered[0].text, /依赖图已生成/);
  const meta = (registered as TestTool).output.presentationMeta(args, value);
  assert.equal(meta.html, value.html);
  assert.equal(meta.root, root);
  assert.equal(meta.pyright, "pyright-langserver");
  assert.deepEqual(JSON.parse(JSON.stringify(meta)), meta);
});


test("包根入口同时暴露 dsh 宿主供 bundle 与客户端发现", async () => {
  const entry = await import("../src/index") as Record<string, unknown>;
  assert.equal(entry.apply, apply);
  assert.equal(entry.name, "depgraph");
  assert.deepEqual(entry.inject, ["tools", "connection"]);
});
