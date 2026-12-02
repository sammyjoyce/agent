import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDocFamily, defineExtension, defineTask, GenerationTask, hook, hookTask, ToolTask, UsageDoc,
  type AfterToolsDecision, type Extension, type Harness } from "@earendil-works/pi-durable";
import type { TaskBudget } from "./generated/TaskBudget.js";
import type { TaskRecord } from "./generated/TaskRecord.js";
import { nativeConversationId, TaskError, type TaskBudgetPolicy } from "./tasks.js";

const BudgetStopTask = defineTask<Record<string, never>, { phase: "stop" }, AfterToolsDecision>({
  name: "agent.task_budget.stop",
  version: 1,
  initial: () => ({ phase: "stop" }),
  phases: {
    stop: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }),
      context,
    );
  },
});

type TaskBudgetLedger = {
  slice: number;
  autonomous_dispatches: number;
  model_calls: number;
  cost_usd_baseline: number;
  paused: { reason: string; at: number } | null;
  notified_slice: number | null;
};

const TaskBudgetDoc = defineDocFamily<TaskBudgetLedger, null>({
  kind: "agent.task.budget",
  scope: "session",
  family: true,
  version: 1,
  initial: () => ({
    slice: 0,
    autonomous_dispatches: 0,
    model_calls: 0,
    cost_usd_baseline: 0,
    paused: null,
    notified_slice: null,
  }),
  checkpointWhen: () => true,
});

export type TaskBudgetOwnerLookup = {
  findOwner(conversationId: string): Promise<{ task: TaskRecord; agent?: { id: string } } | undefined>;
};

function positiveInt(value: number | undefined | null): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function positiveFinite(value: number | undefined | null): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validBudget(budget: TaskBudget | undefined | null): TaskBudget | undefined {
  if (budget === undefined || budget === null) return undefined;
  const max_turns_per_run = positiveInt(budget.max_turns_per_run);
  const max_autonomous_dispatches = positiveInt(budget.max_autonomous_dispatches);
  const max_model_calls = positiveInt(budget.max_model_calls);
  const max_cost_usd = positiveFinite(budget.max_cost_usd);
  if (
    max_turns_per_run === undefined &&
    max_autonomous_dispatches === undefined &&
    max_model_calls === undefined &&
    max_cost_usd === undefined
  ) {
    return undefined;
  }
  return {
    ...(max_turns_per_run === undefined ? {} : { max_turns_per_run }),
    ...(max_autonomous_dispatches === undefined ? {} : { max_autonomous_dispatches }),
    ...(max_model_calls === undefined ? {} : { max_model_calls }),
    ...(max_cost_usd === undefined ? {} : { max_cost_usd }),
  };
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function formatBudgetPause(reason: string): string {
  return `Task paused after reaching its autonomous budget (${reason}). Reply directly to this task to continue with a fresh budget slice.`;
}

function budgetRefusal(reason: string): string {
  return `Task reached its autonomous budget (${reason}). Surface the current state to the user with notify and wait for explicit user input before continuing.`;
}

function usageCostUsd(usage: { models?: Record<string, { cost?: { total?: number } }>; tools?: Record<string, { cost?: { total?: number } }> } | undefined): number {
  if (usage === undefined) return 0;
  let total = 0;
  for (const bucket of [...Object.values(usage.models ?? {}), ...Object.values(usage.tools ?? {})]) {
    const cost = bucket.cost?.total;
    if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) total += cost;
  }
  return total;
}

function messageCostUsd(message: { usage?: { cost?: { total?: number } } }): number {
  const cost = message.usage?.cost?.total;
  return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

/** Durable per-task execution caps. Direct user input starts a fresh slice. */
export class TaskBudgetController implements TaskBudgetPolicy {
  private budget: TaskBudget | undefined;
  constructor(private readonly session: Harness, private readonly owners: TaskBudgetOwnerLookup, initial?: TaskBudget | null) {
    this.budget = validBudget(initial);
  }

  configure(budget: TaskBudget | undefined | null): void {
    this.budget = validBudget(budget);
  }

  maxTurnsPerRun(): number | undefined {
    return this.budget?.max_turns_per_run;
  }

  formatPause(reason: string): string {
    return formatBudgetPause(reason);
  }

  async currentSlice(taskId: string): Promise<number> {
    const ledger = await this.session.snapshot(TaskBudgetDoc, taskId, BACKGROUND_CONTEXT);
    return ledger?.slice ?? 0;
  }

  async currentCostUsd(task: Pick<TaskRecord, "conversation_id" | "agents">): Promise<number> {
    const conversationIds = [task.conversation_id, ...(task.agents ?? []).map((agent) => agent.conversation_id)];
    let total = 0;
    for (const id of conversationIds) {
      const usage = await this.session.snapshot(UsageDoc, nativeConversationId(id), BACKGROUND_CONTEXT);
      total += usageCostUsd(usage);
    }
    return total;
  }

  async resetSlice(task: Pick<TaskRecord, "id" | "conversation_id" | "agents">): Promise<void> {
    const baseline = await this.currentCostUsd(task);
    await this.session.commit(async (tx) => {
      const ledger = await tx.doc(TaskBudgetDoc, task.id, null);
      ledger.slice += 1;
      ledger.autonomous_dispatches = 0;
      ledger.model_calls = 0;
      ledger.cost_usd_baseline = baseline;
      ledger.paused = null;
      ledger.notified_slice = null;
    }, BACKGROUND_CONTEXT);
  }

  async pausedReason(taskId: string, expectedSlice?: number): Promise<string | undefined> {
    const ledger = await this.session.snapshot(TaskBudgetDoc, taskId, BACKGROUND_CONTEXT);
    if (ledger === undefined || ledger.paused === null) return undefined;
    if (expectedSlice !== undefined && ledger.slice !== expectedSlice) return undefined;
    return ledger.paused.reason;
  }

  async recordPause(taskId: string, reason: string, expectedSlice: number): Promise<number | undefined> {
    return this.session.commit(async (tx) => {
      const ledger = await tx.doc(TaskBudgetDoc, taskId, null);
      if (ledger.slice !== expectedSlice) return undefined;
      ledger.paused ??= { reason, at: Date.now() };
      return ledger.slice;
    }, BACKGROUND_CONTEXT);
  }

  async claimNotice(taskId: string, slice: number): Promise<boolean> {
    return this.session.commit(async (tx) => {
      const ledger = await tx.doc(TaskBudgetDoc, taskId, null);
      if (ledger.slice !== slice || ledger.notified_slice === slice) return false;
      ledger.notified_slice = slice;
      return true;
    }, BACKGROUND_CONTEXT);
  }

  async admitAutonomousDispatch(task: Pick<TaskRecord, "id" | "conversation_id" | "agents">): Promise<void> {
    const budget = this.budget;
    if (budget === undefined) return;
    const costUsd = await this.currentCostUsd(task);
    const refusal = await this.session.commit(async (tx) => {
      const ledger = await tx.doc(TaskBudgetDoc, task.id, null);
      if (ledger.paused !== null) return ledger.paused.reason;
      const limit = this.limitBreached(budget, ledger, costUsd, true);
      if (limit !== undefined) {
        // Do not set ledger.paused when rejecting an excess dispatch so an
        // already-admitted in-flight run is not aborted mid-flight.
        return limit;
      }
      ledger.autonomous_dispatches += 1;
      return undefined;
    }, BACKGROUND_CONTEXT);
    if (refusal !== undefined) throw new TaskError(budgetRefusal(refusal));
  }

  private limitBreached(budget: TaskBudget, ledger: TaskBudgetLedger, costUsd: number, checkingDispatch: boolean): string | undefined {
    if (checkingDispatch && budget.max_autonomous_dispatches !== undefined && ledger.autonomous_dispatches >= budget.max_autonomous_dispatches) {
      return `${ledger.autonomous_dispatches}/${budget.max_autonomous_dispatches} autonomous dispatches`;
    }
    if (budget.max_model_calls !== undefined && ledger.model_calls >= budget.max_model_calls) {
      return `${ledger.model_calls}/${budget.max_model_calls} model calls`;
    }
    const spentUsd = Math.max(0, costUsd - ledger.cost_usd_baseline);
    if (budget.max_cost_usd !== undefined && spentUsd >= budget.max_cost_usd) {
      return `${formatUsd(spentUsd)}/${formatUsd(budget.max_cost_usd)} estimated API cost`;
    }
    return undefined;
  }

  extension(): Extension {
    return defineExtension({
      name: "task-budget",
      tasks: [BudgetStopTask],
      hooks: [
        hook(GenerationTask, {
          afterResponse: async (message, api) => {
            const budget = this.budget;
            if (budget === undefined) return;
            const owner = await this.owners.findOwner(api.conversationId.toString());
            if (owner === undefined) return;
            // Pi runs afterResponse before recordUsage commits message.usage to UsageDoc.
            const costUsd = (await this.currentCostUsd(owner.task)) + messageCostUsd(message);
            await this.session.commit(async (tx) => {
              const ledger = await tx.doc(TaskBudgetDoc, owner.task.id, null);
              ledger.model_calls += 1;
              if (ledger.paused !== null) return;
              const limit = this.limitBreached(budget, ledger, costUsd, false);
              if (limit !== undefined) {
                ledger.paused = { reason: limit, at: Date.now() };
              }
            }, BACKGROUND_CONTEXT);
          },
          afterTools: async (_assistant, _results, api) => {
            if (this.budget === undefined) return undefined;
            const owner = await this.owners.findOwner(api.conversationId.toString());
            if (owner === undefined) return undefined;
            const reason = await this.pausedReason(owner.task.id);
            if (reason === undefined) return undefined;
            return { tasks: [hookTask(BudgetStopTask, {})] };
          },
        }),
        hook(ToolTask, {
          beforeTool: async (_call, api) => {
            if (this.budget === undefined) return undefined;
            const owner = await this.owners.findOwner(api.conversationId.toString());
            if (owner === undefined) return undefined;
            const reason = await this.pausedReason(owner.task.id);
            if (reason === undefined) return undefined;
            return { block: formatBudgetPause(reason) };
          },
        }),
      ],
    });
  }
}
