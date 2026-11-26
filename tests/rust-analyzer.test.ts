import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import type { DepGraphNode } from "../src/core/types";
import { detectRustAnalyzerRuntime, RustAnalyzerClient } from "../src/extractors/rust-analyzer";
import type { PyrightSymbol } from "../src/extractors/pyright";
import { buildRustEdges, buildRustNodes } from "../src/extractors/rust-ir";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

const fixtures: string[] = [];
const mockServer = fileURLToPath(new URL("./fixtures/mock-rust-analyzer-server.mjs", import.meta.url));
after(async () => Promise.all(fixtures.map(removeFixture)));

function findSymbol(symbols: PyrightSymbol[], name: string): PyrightSymbol | undefined {
  for (const symbol of symbols) {
    if (symbol.name === name) return symbol;
    const child = findSymbol(symbol.children ?? [], name);
    if (child) return child;
  }
  return undefined;
}

function rustModule(file: string): DepGraphNode {
  return {
    id: `rs:${file}:module:1`, lang: "rs", kind: "module", name: "demo", qualname: "demo",
    signature: "", unit: "demo", owner_type: null, file, range: [1, 0, 1, 0],
    ownership: "first_party", parsed: "full", exported: true, entry: false, boundary: null,
  };
}

test("rust-analyzer 等待索引完成后再获取调用，并使用握手版本", async () => {
  const root = await createFixture("rust-lsp-ready");
  fixtures.push(root);
  const runtime = await detectRustAnalyzerRuntime(process.execPath, [mockServer]);
  const client = await RustAnalyzerClient.create(root, runtime, { timeoutMs: 500 });
  try {
    const file = { absolutePath: join(root, "main.rs"), relpath: "main.rs" };
    await client.openFile(file, "fn helper() {}\nfn run() { helper(); }\n");
    const symbols = await client.symbols(file);
    const run = symbols.find((symbol) => symbol.name === "run")!;
    const calls = await client.outgoingCalls(file, run);
    assert.equal(client.version, "9.8.7");
    assert.ok(calls.some((call) => call.to.name === "helper"));
  } finally {
    await client.dispose();
  }
});

test("rust-analyzer 索引未就绪时报告超时而不是返回空图", async () => {
  const root = await createFixture("rust-lsp-timeout");
  fixtures.push(root);
  const runtime = await detectRustAnalyzerRuntime(process.execPath, [mockServer, "--never-ready"]);
  const client = await RustAnalyzerClient.create(root, runtime, { timeoutMs: 1_000 });
  try {
    const file = { absolutePath: join(root, "main.rs"), relpath: "main.rs" };
    await assert.rejects(client.openFile(file, "fn run() {}\n"), /通知等待超时/);
  } finally {
    await client.dispose();
  }
});

test("真实 rust-analyzer 提取 impl、递归和跨文件调用", async () => {
  const root = await createFixture("rust-lsp");
  fixtures.push(root);
  const libSource = [
    "mod nested;",
    "fn helper() -> i32 { 1 }",
    "fn run() -> i32 { nested::twice(helper()) }",
    "fn recur(n: u32) -> u32 { if n == 0 { 0 } else { recur(n - 1) } }",
    "struct Parser;",
    "enum Mode { One }",
    "trait Runnable { fn run(&self) -> i32; }",
    "impl Parser { fn parse(&self) -> i32 { helper() } }",
    "",
  ].join("\n");
  const nestedSource = "pub fn twice(value: i32) -> i32 { value * 2 }\n";
  await writeFixtureFiles(root, {
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\npath = "src/lib.rs"\n',
    "src/lib.rs": libSource,
    "src/nested.rs": nestedSource,
  });
  const runtime = await detectRustAnalyzerRuntime();
  const client = await RustAnalyzerClient.create(root, runtime);
  try {
    const libFile = { absolutePath: join(root, "src", "lib.rs"), relpath: "src/lib.rs" };
    const nestedFile = { absolutePath: join(root, "src", "nested.rs"), relpath: "src/nested.rs" };
    await client.openFile(libFile, libSource);
    await client.openFile(nestedFile, nestedSource);
    const symbols = await client.symbols(libFile);
    const nodes = [
      ...buildRustNodes(rustModule(libFile.relpath), symbols),
      ...buildRustNodes(rustModule(nestedFile.relpath), await client.symbols(nestedFile)),
    ];
    const parse = findSymbol(symbols, "parse")!;
    const run = findSymbol(symbols, "run")!;
    const recur = findSymbol(symbols, "recur")!;
    const parseNode = nodes.find((node) => node.name === "parse");
    assert.equal(parseNode?.kind, "method");
    assert.equal(parseNode?.owner_type, "Parser");
    assert.equal(parseNode?.qualname, "demo::Parser::parse");
    assert.ok(nodes.some((node) => node.name === "Mode" && node.kind === "type"));
    assert.ok(nodes.some((node) => node.name === "Runnable" && node.kind === "type"));
    const runCalls = await client.outgoingCalls(libFile, run);
    assert.ok(runCalls.some((call) => call.to.name === "helper"));
    const recursiveCalls = await client.outgoingCalls(libFile, recur);
    assert.ok(recursiveCalls.some((call) => call.to.name === "recur"));
    const parseCalls = await client.outgoingCalls(libFile, parse);
    assert.ok(parseCalls.some((call) => call.to.name === "helper"));
    const edges = buildRustEdges(root, rustModule(libFile.relpath), nodes, [
      { source: run, calls: runCalls },
      { source: recur, calls: recursiveCalls },
      { source: parse, calls: parseCalls },
    ]);
    const runNode = nodes.find((node) => node.file === libFile.relpath && node.name === "run")!;
    assert.ok(edges.some((edge) => edge.from === runNode.id && edge.to === "rs:src/nested.rs:function:1" && edge.confidence === "exact"));
    assert.ok(edges.some((edge) => edge.from === parseNode!.id && edge.to === "rs:src/lib.rs:function:2"));
    assert.match(client.version, /^\d+\.\d+\.\d+/);
  } finally {
    await client.dispose();
  }
});
