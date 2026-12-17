import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UserEntry } from "@earendil-works/pi-durable";
import { open } from "./delegation.js";
import { fixtureModel } from "./model.js";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "task-history-search-"));
  const app = await open(directory);
  t.after(async () => {
    await app.session.close(BACKGROUND_CONTEXT);
    await rm(directory, { recursive: true, force: true });
  });
  return app;
}

test("task history stops at the last distinct match, but reads to the end for a missing term", async t => {
  const { tasks, storage } = await fixture(t);
  const task = await tasks.create({ title: "Harvest", outcome: "Check the delivery" });
  const conversation = await tasks.conversation(task.conversation_id);
  await conversation.commit(async tx => {
    for (let index = 999; index >= 0; index--) {
      const content = index === 0 ? "apple" : index === 200 ? "orchard" : "other fruit";
      await tx.appendEntry(UserEntry, conversation.id, { model: [{ role: "user", content, timestamp: 1000 - index }] });
    }
  }, BACKGROUND_CONTEXT);
  let reads = 0;
  const scan = storage.scanEntries.bind(storage);
  storage.scanEntries = (...args) => { reads++; return scan(...args); };
  const counts: Record<string, number> = {};
  for (const query of ["apple", "apple apple", "apple orchard", "APPLE orchard ａｐｐｌｅ", "apple pear apple"]) {
    reads = 0;
    assert.deepEqual((await tasks.search(query)).map(item => item.id), [task.id]);
    counts[query] = reads;
  }
  assert.deepEqual(counts, { apple: 1, "apple apple": 1, "apple orchard": 3, "APPLE orchard ａｐｐｌｅ": 3, "apple pear apple": 10 });
});

test("repeated terms retain title and summary weight but count only once per task or agent history", async t => {
  const { tasks } = await fixture(t);
  const title = await tasks.create({ title: "Apple", outcome: "Check the delivery" });
  const both = await tasks.create({ title: "Orchard", outcome: "Arrange pickup" });
  await tasks.update(both.id, task => { task.summary = "Apple"; });
  const summary = await tasks.create({ title: "Harvest", outcome: "Set a date" });
  await tasks.update(summary.id, task => { task.summary = "Apple"; });
  const parent = await tasks.create({ title: "Supplier", outcome: "Find a supplier" });
  const agent = await tasks.createAgent(parent.id, { id: "buyer", title: "Orchard", outcome: "Inspect produce",
    input: "Check the list", inputId: "list", model: fixtureModel });
  const history = await tasks.create({ title: "Inventory", outcome: "Count fruit" });
  for (const actor of [agent, history]) {
    const conversation = await tasks.conversation(actor.conversation_id);
    await conversation.commit(tx => tx.appendEntry(UserEntry, conversation.id,
      { model: [{ role: "user", content: "Apple apple", timestamp: 1 }] }), BACKGROUND_CONTEXT);
  }
  const rank = async (query: string) => (await tasks.search(query)).map(item => item.id);
  assert.deepEqual(await rank("apple orchard"), [both.id, parent.id, title.id, summary.id, history.id]);
  assert.deepEqual(await rank("apple apple apple orchard"), [title.id, both.id, summary.id, parent.id, history.id]);
});
