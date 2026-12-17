import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { SidechatStore } from "../src/sidechats.js";
import { SourceJournal } from "../src/sources.js";
import { TaskBudgetController } from "../src/task_budget.js";
import { UserNoticeEntry } from "../src/transcript.js";
import { open } from "./delegation.js";

async function transcript(conversation: Conversation) {
  const { items } = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
  return {
    notices: items.filter(UserNoticeEntry.is).map(entry => entry.data.text),
    contexts: items.filter(entry => entry.kind === "agent.notice_context").length,
  };
}

for (const [boundary, route] of [
  ["before-send", "main"], ["after-display", "main"], ["before-ack", "main"],
  ["before-send", "shared"], ["before-send", "private"], ["before-send", "reclassified"],
] as const) test(route === "reclassified" ? "a pending budget notice stays held when an issue becomes a PR" :
  `SIGKILL ${boundary} recovers one owner budget notice per ${route} destination`, { timeout: 60_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "budget-notice-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("./fixtures/budget-notice-crash.js", import.meta.url));
  const child = spawnSync(process.execPath, [script, directory, boundary, route], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(child.error);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  for (let restart = 0; restart < 2; restart++) {
    const { session, tasks, executions } = await open(directory);
    try {
      const sidechats = new SidechatStore(session);
      tasks.useSidechats(sidechats);
      tasks.useTaskBudget(new TaskBudgetController(session, tasks));
      const sources = new SourceJournal(session, tasks, executions);
      await tasks.prepare();
      const [task] = await tasks.list();
      assert.ok(task?.state.state === "waiting" && task.state.target === "owner");
      assert.match(task.summary, /estimated API cost/u);
      assert.equal(await sources.hasWork("budgets"), false);
      const main = await session.root(BACKGROUND_CONTEXT);
      const side = task.delivery_conversation_id === undefined ? undefined : await tasks.conversation(task.delivery_conversation_id);
      const visible = { notices: [task.summary], contexts: 1 };
      const empty = { notices: [], contexts: 0 };
      if (restart === 0) {
        assert.deepEqual(await transcript(main), boundary === "before-send" ? empty :
          { notices: [task.summary], contexts: boundary === "after-display" ? 0 : 1 });
        if (route === "reclassified") {
          const github = { provider: "github", account: "example" };
          await sources.admitPoll({ source: github, coverage: { status: "complete" }, checkpoint: { value: "pr" }, events: [
            { source: { ...github, thread_id: "19" }, id: "19", version: "2", title: "Quote", text: "Check the quote",
              github: { kind: "pull_request", repository_id: "R_widget", repository: "example/widget", number: 19 } },
          ] }, { value: "issue" }, undefined);
        }
        if (side !== undefined) {
          assert.deepEqual(await transcript(side), route === "private" ? empty : visible);
          if (route === "private") await sidechats.update({ conversation_id: side.id.toString(), isolated: false });
        }
      }
      await tasks.resumeActors();
      assert.deepEqual(await transcript(main), route === "private" || route === "reclassified" ? empty : visible);
      if (side !== undefined) {
        assert.deepEqual(await transcript(side), visible);
        const conversation_id = side.id.toString();
        if (restart === 0) await sidechats.update({ conversation_id, archived: true });
        else assert.ok((await sidechats.require(conversation_id)).archived_at, "A delivered notice must not reopen an archived chat");
      }
    } finally { await session.close(BACKGROUND_CONTEXT); }
  }
});
