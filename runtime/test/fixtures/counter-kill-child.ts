import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { counterFixture } from "./counter-receiver.js";

const [, , directory, cut] = process.argv;
assert.ok(directory && cut);
function interrupt(point: string) {
  if (point !== cut) return;
  writeSync(1, point);
  process.kill(process.pid, "SIGKILL");
}

const app = await counterFixture(directory, {
  wrap(storage) {
    const commit = storage.commit.bind(storage);
    storage.commit = async (...args) => {
      const writes = JSON.stringify(args[0]);
      const claim = writes.includes('"attempting"');
      const settlement = writes.includes('"accepted"');
      if (claim) interrupt("claim-callback");
      if (settlement) interrupt("receipt-callback");
      const result = await commit(...args);
      if (claim) interrupt("stored-before-resolution");
      if (settlement) interrupt("receipt-stored");
      return result;
    };
    return storage;
  },
  async confirm(round) {
    if (round === 2) interrupt("apply-gate");
  },
  frame(command, respond) {
    if (command.type === "prepare") interrupt("before-claim");
    if (command.type === "apply") interrupt("before-consumption");
    respond();
  },
  consumed(receipt, callId) {
    interrupt("consumed-before-reply");
    app.hosts.reply(1, callId, { type: "applied", receipt });
  },
});
await app.admit(app.input);
await app.parked(app.assignmentId);
await app.close();
assert.fail("Crash boundary not reached: " + cut);
