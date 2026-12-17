import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { UsageDoc } from "@earendil-works/pi-durable";
import { SidechatStore } from "../../src/sidechats.js";
import { SourceJournal } from "../../src/sources.js";
import { TaskBudgetController } from "../../src/task_budget.js";
import { nativeConversationId } from "../../src/tasks.js";
import { UserNoticeEntry } from "../../src/transcript.js";
import { binding, host, open } from "../delegation.js";
import { fixtureModel } from "../model.js";

const [, , directory, boundary, route] = process.argv;
assert.ok(directory);
const { session, tasks, executions, registry, tools, faux } = await open(directory);
const root = await session.root(BACKGROUND_CONTEXT);
const sidechats = new SidechatStore(session);
tasks.useSidechats(sidechats);
const sources = new SourceJournal(session, tasks, executions);
const budget = new TaskBudgetController(session, tasks, { max_cost_usd: 1 });
tasks.useTaskBudget(budget);
const extension = budget.extension();
registry.install(extension);
const github = { provider: "github", account: "example" };
const source = { ...github, thread_id: "19" };
if (route === "reclassified") {
  await sources.admitPoll({ source: github, coverage: { status: "complete" }, checkpoint: { value: "issue" }, events: [
    { source, id: "19", version: "1", title: "Quote", text: "Check the quote", github: { kind: "other", subject_type: "Issue" } },
  ] }, null, undefined);
}
const side = route === "main" || route === "reclassified" ? undefined : await sidechats.create({ title: "Purchases", isolated: route === "private" });
const task = await tasks.create({ title: "Delivery", outcome: "Check the quote", model: fixtureModel,
  ...(route === "reclassified" ? { sources: [source] } : {}),
  ...(side === undefined ? {} : { delivery_conversation_id: side.conversation_id }) });
await tasks.enqueue(task.id, "Check the latest quote", "first", "user");
const { worker } = await tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
assert.equal(worker.state, "bound");
await session.commit(async tx => {
  const usage = await tx.doc(UsageDoc, nativeConversationId(task.conversation_id));
  usage.tools.lookup = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
    cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 } };
}, BACKGROUND_CONTEXT);

session.observeCommits({ advance({ changes }) {
  const reached = boundary === "before-send" && route !== "shared"
    ? changes.some(change => change.type === "document" && change.record.kind === "agent.task.budget") &&
      changes.some(change => change.type === "document" && change.record.kind === "agent.task.records")
    : changes.some(change => change.type === "entry" &&
      change.value.conversationId.toString() === (side?.conversation_id ?? root.id.toString()) &&
      change.value.kind === (boundary === "after-display" ? UserNoticeEntry.kind : "agent.notice_context"));
  if (reached) process.kill(process.pid, "SIGKILL");
}, end() {} });
faux.setResponses([fauxAssistantMessage(fauxToolCall("read_agents", {}), { stopReason: "toolUse" })]);
await tasks.run({ type: "run_task", task_id: task.id, allocation_id: worker.allocation_id, binding, instructions: "", model: fixtureModel, cwd: host.cwd },
  actor => executions.bind(actor.id.toString(), { role: "worker", cwd: host.cwd, hosts: [host], model: fixtureModel,
    async call() { throw new Error("Unexpected host call"); } }), [tools.worker, extension]);
throw new Error("Worker exited without reaching the notice boundary");
