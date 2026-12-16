import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeRequest } from "../../src/generated/RuntimeRequest.js";
import { writerActions } from "../../src/coding/writer.js";
import { invalidHostReply, protocolLines, validEvent, validRequest } from "../../src/protocol.js";
import { openWriter, parseWriterPlan, writerPlan } from "./coding-writer.js";

const [, , placement, specification, directory, mode, select] = process.argv;
assert.ok(placement && specification);
const request: unknown = JSON.parse(placement);
assert.ok(validRequest(request) && request.command.type === "set_connected_nodes");
const route = request.command.placement?.coding[0];
assert.ok(route && route.profile === "portable" && route.owner_epoch === null);
const plan = parseWriterPlan(JSON.parse(specification));
const { targets, offer } = writerPlan(route, plan);
if (!directory) {
  process.stdout.write(JSON.stringify(targets));
} else {
  assert.ok(mode === "fresh" || mode === "reopen" || mode === "inspect");
  assert.equal(existsSync(join(directory, "session.sqlite")), mode !== "fresh");
  const action = writerActions(offer).find(item => item === select);
  assert.ok(!select || (action && mode !== "inspect"));
  const app = await openWriter(directory, { route, plan, mode, ...(action && { action }), requestId: request.id,
    emit(id, call_id, command) {
      assert.ok(command.type === "on_node" && command.host_id === route.host_id);
      const frame = { version: request.version, id, event: { type: "host_call", call_id, command } };
      assert.ok(validEvent(frame));
      process.stdout.write(JSON.stringify(frame) + "\n");
    },
  });
  try {
    await app.start();
    for await (const line of protocolLines(process.stdin)) {
      const input: unknown = JSON.parse(line);
      const frame: RuntimeRequest | undefined = validRequest(input) ? input : invalidHostReply(input, request.version);
      assert.ok(frame && frame.version === request.version && frame.command.type === "host_reply");
      assert.ok(app.hosts.reply(frame.id, frame.command.call_id, frame.command.result));
    }
    app.hosts.finish(request.id);
    await app.settled();
    assert.equal(app.faux.state.callCount, 0);
    assert.deepEqual(app.reports, []);
    process.stderr.write(JSON.stringify({ assignmentId: app.assignmentId, parentId: app.parentId, operations: await app.operations() }) + "\n");
  } finally { await app.close(); }
}
