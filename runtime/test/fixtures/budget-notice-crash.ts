import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { UsageDoc, type Conversation } from "@earendil-works/pi-durable";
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
new SourceJournal(session, tasks, executions);
const budget = new TaskBudgetController(session, tasks, { max_cost_usd: 1 });
tasks.useTaskBudget(budget);
const extension = budget.extension();
registry.install(extension);
const side = route === "main" ? undefined : await sidechats.create({ title: "Purchases", isolated: route === "private" });
const task = await tasks.create({ title: "Delivery", outcome: "Check the quote", model: fixtureModel,
  ...(side === undefined ? {} : { delivery_conversation_id: side.conversation_id }) });
await tasks.enqueue(task.id, "Check the latest quote", "first", "user");
const { worker } = await tasks.dispatch(task.id, host, async () => ({ type: "spawned", binding }));
assert.equal(worker.state, "bound");
await session.commit(async tx => {
  const usage = await tx.doc(UsageDoc, nativeConversationId(task.conversation_id));
  usage.tools.lookup = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
    cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, total: 2 } };
}, BACKGROUND_CONTEXT);

const target = route === "private" && side !== undefined ? await tasks.conversation(side.conversation_id) : root;
const submit = target.submit.bind(target);
target.submit = async (draft, context) => {
  if (draft.type !== "write" || draft.entry.kind !== UserNoticeEntry.kind) return submit(draft, context);
  if (boundary === "before-send") process.kill(process.pid, "SIGKILL");
  const display = await submit(draft, context);
  assert.equal((await display.status(context)).status, "done");
  if (boundary === "after-display") process.kill(process.pid, "SIGKILL");
  const status = display.status.bind(display);
  display.status = async context => {
    const result = await status(context);
    process.kill(process.pid, "SIGKILL");
    return result;
  };
  return display;
};
const conversation = session.conversation.bind(session);
session.conversation = (id, context): Promise<Conversation | undefined> => id === target.id ? Promise.resolve(target) : conversation(id, context);
session.root = async () => root;
faux.setResponses([fauxAssistantMessage(fauxToolCall("read_agents", {}), { stopReason: "toolUse" })]);
await tasks.run({ type: "run_task", task_id: task.id, allocation_id: worker.allocation_id, binding, instructions: "", model: fixtureModel, cwd: host.cwd },
  actor => executions.bind(actor.id.toString(), { role: "worker", cwd: host.cwd, hosts: [host], model: fixtureModel,
    async call() { throw new Error("Unexpected host call"); } }), [tools.worker, extension]);
throw new Error("Worker exited without reaching the notice boundary");
