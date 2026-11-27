import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { apply as applyHost, createDepgraphTool } from "../src/host/dsh/index";
import { apply as applyClient, DepgraphToolView } from "../src/host/dsh/client";
import type { AnalyzeProgress } from "../src/core/types";
import { createFixture, removeFixture, writeFixtureFiles } from "./helpers";

interface TestBridge {
  rebuild?: () => AsyncIterable<AnalyzeProgress>;
  openLocation?: (file: string, line: number) => void;
}

interface TestGlobal {
  window?: {
    __DEPGRAPH_HOSTS__?: Record<string, TestBridge>;
  };
  host?: {
    call: (method: string, args?: unknown) => Promise<never>;
  };
  harness?: {
    handle: (name: string, handler: (args: never) => unknown) => void | (() => void);
  };
}

type ToolViewProps = ConstructorParameters<typeof DepgraphToolView>[0];
const runtime = globalThis as unknown as TestGlobal;
const mounted: DepgraphToolView[] = [];
const fixtures: string[] = [];
const disposers: Array<() => void> = [];

afterEach(async () => {
  while (mounted.length > 0) mounted.pop()!.componentWillUnmount();
  while (disposers.length > 0) disposers.pop()!();
  delete runtime.window;
  delete runtime.host;
  delete runtime.harness;
  await Promise.all(fixtures.splice(0).map(removeFixture));
});

function mount(props: ToolViewProps): DepgraphToolView {
  const view = new DepgraphToolView(props);
  Object.assign(view, {
    setState(update: Partial<DepgraphToolView["state"]>) {
      view.state = { ...view.state, ...update };
      view.componentDidUpdate();
    },
  });
  mounted.push(view);
  view.componentDidMount();
  return view;
}

function registry(): Record<string, TestBridge> {
  const bridges = runtime.window?.__DEPGRAPH_HOSTS__;
  assert.ok(bridges);
  return bridges;
}

function installConnection() {
  type RpcResult = { ok: true; value: unknown } | { ok: false; error: { message: string } };
  const routes = new Map<string, (request: Request) => Promise<Response>>();
  const invoke = async (endpoint: string, payload: unknown): Promise<RpcResult> => {
    const route = routes.get(`/api/${endpoint}`);
    assert.ok(route);
    const response = await route(new Request(`http://test/api/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rpcId: "test", payload }),
    }));
    const body = await response.json() as { result: RpcResult };
    return body.result;
  };
  applyHost({
    tools: { register: () => undefined },
    connection: {
      fetch: {
        register(route: { path: string; fetch: (request: Request) => Promise<Response> }) {
          routes.set(route.path, route.fetch);
          return async () => { routes.delete(route.path); };
        },
      },
    },
    effect(effect: () => void | (() => void)) {
      const dispose = effect();
      if (dispose) disposers.push(dispose);
    },
  });
  applyClient({
    slots: { inject: () => undefined, register: () => undefined },
    connection: {
      rpc: {
        async call(channel: string, endpoint: string, payload: unknown): Promise<RpcResult> {
          assert.equal(channel, "/api");
          return invoke(endpoint, payload);
        },
      },
    },
  });
  return invoke;
}

test("每张工具卡片持有独立桥接并在卸载时精确清理", () => {
  runtime.window = {};
  const opened: string[] = [];
  const first = mount({
    result: { meta: { html: "<html>first</html>", root: "/first" } },
    openFile: (path) => opened.push(path),
  });
  const firstId = Object.keys(registry())[0];
  const second = mount({
    result: { meta: { html: "<html>second</html>", root: "/second" } },
    openFile: (path) => opened.push(path),
  });

  assert.equal(Object.keys(registry()).length, 2);
  registry()[firstId].openLocation?.("src/main.py", 12);
  assert.deepEqual(opened, ["/first/src/main.py"]);

  first.componentWillUnmount();
  mounted.splice(mounted.indexOf(first), 1);
  assert.equal(Object.keys(registry()).length, 1);
  assert.ok(registry()[firstId] === undefined);
  second.componentWillUnmount();
  mounted.splice(mounted.indexOf(second), 1);
  assert.equal(Object.keys(registry()).length, 0);
});

test("普通 dsh 包复用并发重建、替换当前图并保留终态结果", async () => {
  const root = await createFixture("rebuild");
  fixtures.push(root);
  await writeFixtureFiles(root, {
    "main.py": "import helper\n",
    "helper.py": "def run():\n    return 1\n",
  });
  const invoke = installConnection();

  runtime.window = {};
  const out = join(root, "output", "graph.html");
  const storage = join(root, "storage");
  const request = { root, out, storage };
  const [first, second] = await Promise.all([
    invoke("depgraph-rebuild-start", request),
    invoke("depgraph-rebuild-start", request),
  ]);
  assert.ok(first.ok && second.ok);
  const jobId = (first.value as { id: string }).id;
  assert.equal((second.value as { id: string }).id, jobId);

  const view = mount({
    result: {
      meta: {
        html: "<html>old</html>",
        path: out,
        root,
        storage,
        nodes: 1,
        edges: 1,
      },
    },
  });
  const bridge = Object.values(registry())[0];
  assert.ok(bridge.rebuild);

  const events: AnalyzeProgress[] = [];
  for await (const event of bridge.rebuild!()) events.push(event);

  assert.ok(events.some((event) => event.type === "start"));
  assert.ok(events.some((event) => event.type === "file"));
  assert.ok(events.some((event) => event.type === "complete"));
  assert.match(view.state.html ?? "", /^<!doctype html>/);
  assert.notEqual(view.state.html, "<html>old</html>");
  const rendered = view.render() as unknown as {
    props: { children: Array<{ props: { children: string } }> };
  };
  assert.match(rendered.props.children[0].props.children, /3 节点/);

  const terminal = await invoke("depgraph-rebuild-status", { id: jobId, cursor: 0 });
  const repeated = await invoke("depgraph-rebuild-status", { id: jobId, cursor: 0 });
  assert.ok(terminal.ok && repeated.ok);
  assert.equal((terminal.value as { done: boolean }).done, true);
  assert.match(((repeated.value as { result: { html: string } }).result.html), /^<!doctype html>/);
});


test("工具卡片卸载会中止重建状态轮询", async () => {
  runtime.window = {};
  let statusSignal: AbortSignal | undefined;
  let statusCalls = 0;
  let finishStatus: ((result: { ok: true; value: unknown }) => void) | null = null;
  applyClient({
    slots: { inject: () => undefined, register: () => undefined },
    connection: {
      rpc: {
        async call(channel: string, endpoint: string, _payload: unknown, signal?: AbortSignal) {
          assert.equal(channel, "/api");
          if (endpoint === "depgraph-rebuild-start") return { ok: true, value: { id: "slow-job" } };
          statusCalls += 1;
          statusSignal = signal;
          return new Promise<{ ok: true; value: unknown }>((resolve) => { finishStatus = resolve; });
        },
      },
    },
  });
  const view = mount({
    result: {
      meta: {
        html: "<html>old</html>",
        path: "/tmp/graph.html",
        root: "/tmp",
        storage: "/tmp/storage",
      },
    },
  });
  const bridge = Object.values(registry())[0];
  assert.ok(bridge.rebuild);
  const iterator = bridge.rebuild!()[Symbol.asyncIterator]();
  const pending = iterator.next();
  for (let attempt = 0; attempt < 20 && !finishStatus; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.ok(finishStatus);

  view.componentWillUnmount();
  const finish = finishStatus as unknown as (result: { ok: true; value: unknown }) => void;
  finish({
    ok: true,
    value: { events: [], cursor: 0, done: true, result: { html: "new" }, error: null },
  });
  await pending;
  assert.equal(statusSignal?.aborted, true);
  assert.equal(statusCalls, 1);
});


test("dsh Rust 参数进入工具与重建快照", async () => {
  const tool = createDepgraphTool() as {
    parameters: { properties: Record<string, unknown> };
    output: { presentationMeta: (args: Record<string, unknown>, value: Record<string, unknown>) => Record<string, unknown> };
  };
  assert.ok(tool.parameters.properties.rust_analyzer);
  const meta = tool.output.presentationMeta(
    { root: "/project", out: "/output/graph.html", storage: "/output/cache", rust_analyzer: "custom-rust-analyzer" },
    { html: "<html>rust</html>", path: "/output/graph.html", root: "/project", storageDir: "/output/cache", logFile: "/output/cache/log", nodes: 1, edges: 1, entries: 0, durationMs: 1 },
  );
  assert.equal(meta.rustAnalyzer, "custom-rust-analyzer");

  runtime.window = {};
  let rebuildArgs: unknown;
  applyClient({
    slots: { inject: () => undefined, register: () => undefined },
    connection: {
      rpc: {
        async call(channel: string, endpoint: string, payload: unknown): Promise<{ ok: true; value: unknown }> {
          assert.equal(channel, "/api");
          if (endpoint === "depgraph-rebuild-start") {
            rebuildArgs = payload;
            return { ok: true, value: { id: "rust-job" } };
          }
          return { ok: true, value: { events: [], cursor: 0, done: true, result: meta, error: null } };
        },
      },
    },
  });
  const view = mount({ result: { meta } });
  for await (const event of Object.values(registry())[0].rebuild!()) void event;
  assert.deepEqual(rebuildArgs, {
    root: "/project",
    out: "/output/graph.html",
    storage: "/output/cache",
    python: undefined,
    pyright: undefined,
    rust_analyzer: "custom-rust-analyzer",
    no_cache: undefined,
  });
});


test("永久 pending 的重建请求有界超时并沿用任务与游标", async () => {
  runtime.window = {};
  const statusArgs: Array<{ id?: string; cursor?: number }> = [];
  applyClient({
    slots: { inject: () => undefined, register: () => undefined },
    connection: {
      rpc: {
        async call(channel: string, endpoint: string, payload: unknown): Promise<{ ok: true; value: unknown }> {
          assert.equal(channel, "/api");
          if (endpoint === "depgraph-rebuild-start") return { ok: true, value: { id: "pending-job" } };
          statusArgs.push(payload as { id?: string; cursor?: number });
          return new Promise<{ ok: true; value: unknown }>(() => undefined);
        },
      },
    },
  }, { rebuildRequestTimeoutMs: 15, rebuildRpcAttempts: 2 });
  const view = mount({ result: { meta: { html: "<html>old</html>", path: "/tmp/graph.html", root: "/tmp", storage: "/tmp/storage" } } });
  const bridge = Object.values(registry())[0];
  await assert.rejects(async () => {
    for await (const event of bridge.rebuild!()) void event;
  }, /超时/);
  assert.equal(statusArgs.length, 2);
  assert.deepEqual(statusArgs, [{ id: "pending-job", cursor: 0 }, { id: "pending-job", cursor: 0 }]);
});


test("永久 pending 的重建启动请求也有界失败", async () => {
  runtime.window = {};
  let startCalls = 0;
  applyClient({
    slots: { inject: () => undefined, register: () => undefined },
    connection: {
      rpc: {
        async call(channel: string, endpoint: string): Promise<{ ok: true; value: unknown }> {
          assert.equal(channel, "/api");
          assert.equal(endpoint, "depgraph-rebuild-start");
          startCalls += 1;
          return new Promise<{ ok: true; value: unknown }>(() => undefined);
        },
      },
    },
  }, { rebuildRequestTimeoutMs: 10, rebuildRpcAttempts: 2 });
  const view = mount({ result: { meta: { html: "<html>old</html>", path: "/tmp/graph.html", root: "/tmp", storage: "/tmp/storage" } } });
  await assert.rejects(async () => {
    for await (const event of Object.values(registry())[0].rebuild!()) void event;
  }, /连续超时/);
  assert.equal(startCalls, 2);
});

test("客户端同时挂载工具卡片与两个常驻启动入口", () => {
  const registrations: Array<{ name: string; key?: string; id?: string }> = [];
  applyClient({
    slots: {
      inject: (_name: string, callback: () => void) => { callback(); },
      register: (entry: { name: string; key?: string; id?: string }) => {
        registrations.push(entry);
        return undefined;
      },
    },
    connection: {
      rpc: {
        async call(): Promise<never> {
          throw new Error("本用例不应发起 RPC");
        },
      },
    },
  });

  const toolView = registrations.find((entry) => entry.name === "tool.call.toolview");
  assert.equal(toolView?.key, "depgraph_generate");

  for (const slot of ["sidebar.footer.action", "conversation.input.right"]) {
    assert.ok(
      registrations.some((entry) => entry.name === slot && entry.id === "depgraph-launcher"),
      `缺少常驻入口: ${slot}`,
    );
  }
});
