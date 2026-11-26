let buffer = Buffer.alloc(0);
const notifications = [];
const cancellations = [];

function send(message, fragmented = false) {
  const body = Buffer.from(JSON.stringify(message));
  const packet = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  if (fragmented) {
    process.stdout.write(packet.subarray(0, 7));
    setTimeout(() => process.stdout.write(packet.subarray(7)), 5);
  } else {
    process.stdout.write(packet);
  }
}

function handle(message) {
  if (message.method === "test/notify") {
    notifications.push(message.params);
    return;
  }
  if (message.method === "$/cancelRequest") {
    cancellations.push(message.params.id);
    return;
  }
  if (message.method === "exit") {
    process.exit(0);
  }
  if (message.id === undefined) return;
  if (message.method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: null });
    return;
  }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { capabilities: {}, serverInfo: { name: "mock", version: "9.9.9" } } });
    return;
  }
  if (message.method === "textDocument/documentSymbol") {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "simulated function analysis failure" } });
    return;
  }
  if (message.method === "test/exit") process.exit(0);
  if (message.method === "test/slow") return;
  if (message.method === "test/echo") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { params: message.params, notifications, cancellations },
    }, true);
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const length = Number(/Content-Length: (\d+)/i.exec(header)?.[1]);
    if (!Number.isInteger(length)) throw new Error("missing Content-Length");
    const start = headerEnd + 4;
    if (buffer.length < start + length) return;
    const body = buffer.subarray(start, start + length).toString("utf8");
    buffer = buffer.subarray(start + length);
    handle(JSON.parse(body));
  }
});
