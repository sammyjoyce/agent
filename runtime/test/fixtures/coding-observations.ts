import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { CodingObservations } from "../../src/coding/observations.js";
import type { RuntimeEventKind } from "../../src/generated/RuntimeEventKind.js";
import { protocolLines, validEvent, validRequest } from "../../src/protocol.js";
import { HostRequests } from "../../src/tools.js";

const directory = process.argv[2];
assert.ok(directory);
const mode = () => readFileSync(join(directory, "mode"), "utf8");
const host_id = "11111111-1111-4111-8111-111111111111";
const instance_id = "22222222-2222-4222-8222-222222222222";
const session_id = "session:" + randomUUID(), window_id = "window:" + randomUUID(), block_id = "block:" + randomUUID();
const server = createServer();
const secret = "private-payload";
const tail = ("\nerror: " + secret + "\nwarning: " + secret + "\n").padStart(64, "x");
const output = Buffer.from("x".repeat(100_000) + tail);
const sockets = new WebSocketServer({ server, path: "/api/control" });
let observing: WebSocket | undefined;
const closed = (block_id: string, seq: number) => JSON.stringify({ type: "event", seq, payload: { type: "session_event",
  payload: { session_id, event: { type: "block_closed", payload: { block_id } } } } });
sockets.on("connection", (socket) => {
  let attached = false;
  let inspected = false;
  socket.on("message", (message) => {
    const { type, id, method, payload, api_revision } = JSON.parse(message.toString());
    if (type === "hello") {
      assert.equal(api_revision, 18);
      socket.send(JSON.stringify({ type: "welcome", protocol: "rex.control.v1", api_revision, limits: { max_message_bytes: 1_048_576 } }));
      return;
    }
    const respond = (result: unknown) => socket.send(JSON.stringify({ type: "response", id, seq: 0, payload: result }));
    appendFileSync(join(directory, "reads"), method + "\n");
    if (method === "server.status") {
      respond({ host_id, instance_id: mode() === "stale" || (mode() === "replaced" && inspected) ? randomUUID() : instance_id });
    } else if (method === "session.attach") {
      assert.deepEqual(payload, { session_id });
      attached = true; observing = socket;
      respond({ view: { session_id } });
    } else if (method === "session.describe_block") {
      assert.ok(attached); assert.deepEqual(payload, { session_id, block_id });
      respond({ block: { block_id, host_id: mode() === "remote" ? randomUUID() : host_id,
        window_id: mode() === "transfer" || (mode() === "moved" && inspected) ? "window:" + randomUUID() : window_id, label: "do not forward",
        creator_name: "com.superlogical.terminal", placement: mode() === "detach" ? "detached" : "placed" } });
    } else if (method === "com.superlogical.terminal.process") {
      assert.ok(attached); assert.deepEqual(payload, { session_id, block_id, args: {} });
      inspected = true;
      if (mode() === "race") socket.send(closed(block_id, 1));
      respond({ child: { pid: 42, user_id: 123, name: "fixture", argv0: "private" }, last_exit: null });
    } else if (method === "com.superlogical.terminal.format") {
      assert.ok(attached);
      assert.deepEqual(payload, { session_id, block_id, args: { format: "text", max_bytes: 16 } });
      if (mode() === "tiny") respond({ content: secret, total: 15, eof: true });
      else if (mode() === "empty") respond({ content: "", total: 0, eof: true });
      else if (mode() === "max-tail") respond({ content: secret, total: 4096, id: 17, eof: false });
      else respond({ content: secret, total: output.length, id: 17, eof: false });
    } else if (method === "com.superlogical.terminal.blob_read") {
      assert.ok(attached);
      const { args } = payload;
      assert.equal(args.id, 17);
      if (mode() === "max-tail") {
        assert.equal(args.offset, 0);
        assert.ok(args.max_bytes > 0 && args.max_bytes <= 6 * 4096 + 2);
        respond({ id: 17, total: 4096, data: "\n".repeat(4096), eof: true });
        return;
      }
      assert.ok(args.max_bytes > 0 && args.max_bytes <= 6 * 64 + 2);
      assert.ok([100_000, 100_012].includes(args.offset));
      const ranged = ["range", "changed-total", "no-progress"].includes(mode());
      if (ranged) assert.equal(args.max_bytes, 64);
      const end = ranged && args.offset === 100_000 ? 100_012 : output.length;
      const data = output.subarray(args.offset, end).toString();
      inspected = true;
      const total = output.length + Number(mode() === "changed-total" && args.offset === 100_012);
      respond({ id: mode() === "wrong-blob" ? 18 : 17, total, eof: mode() !== "wrong-end" && end === total,
        data: mode() === "overflow" ? data + secret : mode() === "split" ? "\ufffd" + data.slice(3) : mode() === "no-progress" ? "" : data });
    } else assert.fail("Unexpected Rex method: " + method);
  });
});
await new Promise<void>((resolve) => server.listen(join(directory, "rex.sock"), resolve));

function emit(id: number, event: RuntimeEventKind): void {
  const frame = { version: 1, id, event };
  assert.ok(validEvent(frame), JSON.stringify(validEvent.errors));
  process.stdout.write(JSON.stringify(frame) + "\n");
}
const requests = new HostRequests((id, call_id, command) => emit(id, { type: "host_call", call_id, command }));
let request = 0;
const coding = new CodingObservations((command, signal) => requests.call(request, command, signal));
async function probe(id: number): Promise<string> {
  request = id;
  const signal = AbortSignal.timeout(25_000);
  const description = await coding.describe(host_id, "portable", {
    assignment_id: "1".repeat(64), writer_generation: 1, attempt_id: randomUUID(),
  }, signal);
  if (!description) return "unavailable";
  const binding = { host_id, rex_instance_id: instance_id, session_id, window_id, block_id };
  const name = mode();
  if (["tail", "range", "overflow", "wrong-blob", "wrong-end", "split", "past-end", "oversize", "tiny", "empty", "max-tail",
    "no-progress", "changed-total"].includes(name)) {
    const offset = ["range", "changed-total", "no-progress"].includes(name) ? 100_000 : name === "past-end" ? output.length + 1 : null;
    const max_bytes = name === "oversize" ? 4097 : name === "max-tail" ? 4096 : 64;
    const result = await coding.anomaly(description, binding, { offset, max_bytes }, signal);
    if (result.type === "incomplete") return result.reason;
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 256);
    if (name === "tiny" || name === "empty" || name === "max-tail") {
      const total = name === "tiny" ? 15 : name === "empty" ? 0 : 4096;
      assert.deepEqual(result.page, { start: 0, end: total, total, line_breaks: name === "max-tail" ? 4096 : 0,
        tail: name === "tiny" ? ["partial"] : name === "empty" ? [] : Array(8).fill("redacted") });
      return name;
    }
    if (name === "range" || name === "changed-total") {
      assert.equal(result.page.start, 100_000);
      assert.equal(result.page.end, 100_012);
      assert.equal(result.page.total, output.length);
      assert.ok(result.next);
      const last = await result.next();
      if (last.type === "incomplete") return last.reason;
      assert.ok(!last.next);
      assert.equal(last.page.start, 100_012);
      assert.equal(last.page.end, output.length);
      assert.equal(last.page.line_breaks + result.page.line_breaks, 3);
      assert.deepEqual(await result.next(), { type: "incomplete", reason: "gap" });
      return "pages";
    }
    assert.equal(result.next, undefined);
    return JSON.stringify(result.page);
  }
  const snapshot = await coding.observe(description, binding, signal);
  if (snapshot.type === "incomplete") return snapshot.reason;
  assert.deepEqual(snapshot.process, { type: "running", pid: 42 });
  assert.ok(observing);
  if (mode() === "loss") observing.terminate();
  else {
    observing.send(closed("block:" + randomUUID(), 1));
    observing.send(closed(block_id, mode() === "gap" ? 3 : 2));
  }
  return "snapshot/" + await snapshot.invalidated;
}

for await (const line of protocolLines(process.stdin)) {
  assert.doesNotMatch(line, /private-payload|blob_id/u);
  const frame: unknown = JSON.parse(line);
  assert.ok(validRequest(frame), JSON.stringify(validRequest.errors));
  const { id, command } = frame;
  if (command.type === "host_reply") { requests.reply(id, command.call_id, command.result); continue; }
  if (command.type === "environment") {
    void probe(id).then((text) => { emit(id, { type: "answer", text, conversation_id: "fixture" }); emit(id, { type: "done" }); });
    continue;
  }
  if (command.type === "configure_coordinator" && command.bootstrap.node) coding.register(command.bootstrap.node);
  if (command.type === "register_node") coding.register(command.node);
  if (command.type === "set_connected_nodes") coding.connect(new Set(command.host_ids), command.placement?.coding ?? []);
  emit(id, { type: "configured" }); emit(id, { type: "done" });
}
for (const socket of sockets.clients) socket.terminate();
sockets.close(); server.close();
