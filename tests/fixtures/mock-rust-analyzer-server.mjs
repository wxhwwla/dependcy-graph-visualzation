let buffer = Buffer.alloc(0);
let ready = false;

function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function range(line) {
  return {
    start: { line, character: 0 },
    end: { line, character: 20 },
  };
}

function symbol(name, line) {
  return { name, kind: 12, range: range(line), selectionRange: range(line) };
}

function handle(message) {
  if (message.method === "exit") {
    process.exit(0);
    return;
  }
  if (message.method === "textDocument/didOpen") {
    if (process.argv.includes("--never-ready")) return;
    setTimeout(() => {
      ready = true;
      send({ jsonrpc: "2.0", method: "$/progress", params: { token: "rustAnalyzer/cachePriming", value: { kind: "end" } } });
    }, 50);
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: null });
  } else if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {}, serverInfo: { name: "mock-rust-analyzer", version: "9.8.7" } } });
  } else if (message.method === "textDocument/documentSymbol") {
    send({ jsonrpc: "2.0", id: message.id, result: [symbol("helper", 0), symbol("run", 1)] });
  } else if (message.method === "textDocument/prepareCallHierarchy") {
    send({ jsonrpc: "2.0", id: message.id, result: ready ? [{ ...symbol("run", 1), uri: message.params.textDocument.uri }] : [] });
  } else if (message.method === "callHierarchy/outgoingCalls") {
    send({ jsonrpc: "2.0", id: message.id, result: ready ? [{ to: { ...symbol("helper", 0), uri: message.params.item.uri }, fromRanges: [] }] : [] });
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString("ascii"))?.[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString("utf8"));
    buffer = buffer.subarray(end + 4 + length);
    handle(message);
  }
});
