import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { coordinatorWorld, held } from "./fixtures/coordinator-world.js";

test("concurrent scripts preserve each other and the provider's progress through overlapping keys", { timeout: 30_000 }, async (t) => {
  const { directory, queue, script, start, events, until } = await coordinatorWorld(t);
  const gate = join(directory, "action");
  await script("fixture-live", [held(gate), { text: "First answer." }, { text: "Next answer." }]);
  await script("fixture-live-longer", [{ text: "Wrong key." }]);
  const chat = start(0, ["chat", "fixture-live-longer"], "");
  await until(() => stat(gate + ".started").then(() => true, () => false), "The provider must consume the held step");
  await writeFile(gate + ".release", "");
  let revision = 0;
  do {
    revision++;
    await Promise.all([script("left", [{ text: `left ${revision}` }]), script("right", [{ text: `right ${revision}` }])]);
    assert.partialDeepStrictEqual(JSON.parse(await readFile(queue, "utf8")), {
      left: [{ text: `left ${revision}` }], right: [{ text: `right ${revision}` }],
    });
  } while (chat.child.exitCode === null && chat.child.signalCode === null);
  assert.equal(await chat.exited, 0, chat.errors());
  assert.deepEqual(events(chat.output()).flatMap((event) => event.type === "answer" ? [event.text] : []), ["First answer."]);
  assert.deepEqual(JSON.parse(await readFile(queue, "utf8")), {
    "fixture-live": [{ text: "Next answer." }], "fixture-live-longer": [{ text: "Wrong key." }],
    left: [{ text: `left ${revision}` }], right: [{ text: `right ${revision}` }],
  });
});
