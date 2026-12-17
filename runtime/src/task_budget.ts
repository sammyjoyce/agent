import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTask, GenerationTask, hook, hookTask, ToolTask, UsageDoc,
  type AfterToolsDecision, type Extension, type Harness, type Tx } from "@earendil-works/pi-durable";
import type { TaskBudget } from "./generated/TaskBudget.js";
import type { TaskInput } from "./generated/TaskInput.js";
import type { TaskRecord } from "./generated/TaskRecord.js";
import { TaskBudgetDoc, type BudgetLimit as Limit, type BudgetRoute, type TaskBudgetLedger } from "./task_budget_ledger.js";
import { nativeConversationId, ownerWaitSince, TaskError } from "./tasks.js";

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

const MAX_RENEWALS = 3;

export type BudgetAdmission = "user" | "autonomous" | "relay" | { slice: number };
export type BudgetStop = {
  slice: number;
  route: BudgetRoute;
  reason: string;
  model_calls: number;
  autonomous_dispatches: number;
  spent_usd: number;
  limits: TaskBudget;
  renewals_left: number;
};

export type TaskBudgetOwnerLookup = {
  reviewHeldIn(tx: Tx, taskId: string, directReply?: boolean): Promise<boolean>;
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
export class TaskBudgetController {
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

  async currentSlice(taskId: string): Promise<number> {
    const ledger = await this.session.snapshot(TaskBudgetDoc, taskId, BACKGROUND_CONTEXT);
    return ledger?.slice ?? 0;
  }

  async assertRenewalIn(tx: Tx, taskId: string, slice: number): Promise<void> {
    const ledger = await tx.doc(TaskBudgetDoc, taskId, null);
    if (ledger.slice !== slice || ledger.paused?.route !== "coordinator" || await this.owners.reviewHeldIn(tx, taskId)) {
      throw new TaskError("This budget decision is stale or not renewable. Read the current task before acting.");
    }
  }

  async holdResultIn(tx: Tx, taskId: string, result: TaskInput): Promise<boolean> {
    const ledger = await tx.doc(TaskBudgetDoc, taskId, null);
    if (ledger.paused === null || ledger.paused.route === "pending") return false;
    const held = ledger.held_results ?? [];
    if (!held.some(input => input.id === result.id)) ledger.held_results = [...held, result];
    return true;
  }

  async takeResultsIn(tx: Tx, taskId: string): Promise<TaskInput[]> {
    const ledger = await tx.doc(TaskBudgetDoc, taskId, null);
    if (ledger.paused !== null || await this.owners.reviewHeldIn(tx, taskId)) return [];
    const held = [...(ledger.held_results ?? [])];
    delete ledger.held_results;
    return held;
  }

  async currentIn(tx: Tx, taskId: string, slice: number): Promise<boolean> {
    return (await tx.doc(TaskBudgetDoc, taskId, null)).slice === slice;
  }

  private async costIn(tx: Tx, task: TaskRecord): Promise<number> {
    let total = 0;
    for (const actor of [task, ...task.agents]) {
      total += usageCostUsd(await tx.doc(UsageDoc, nativeConversationId(actor.conversation_id)));
    }
    return total;
  }

  async pausedReason(taskId: string, expectedSlice?: number): Promise<string | undefined> {
    const ledger = await this.session.snapshot(TaskBudgetDoc, taskId, BACKGROUND_CONTEXT);
    if (expectedSlice !== undefined && ledger?.slice !== expectedSlice) return undefined;
    return ledger?.paused?.reason;
  }

  private limit(ledger: TaskBudgetLedger, spent: number, dispatch: boolean): Limit | undefined {
    const budget = this.budget;
    if (budget === undefined) return ledger.paused ?? undefined;
    if (budget.max_cost_usd !== undefined && spent >= budget.max_cost_usd) {
      return { reason: `${formatUsd(spent)}/${formatUsd(budget.max_cost_usd)} estimated API cost`, cost: true };
    }
    if (ledger.paused !== null) return ledger.paused;
    if (budget.max_model_calls !== undefined && ledger.model_calls >= budget.max_model_calls) {
      return { reason: `${ledger.model_calls}/${budget.max_model_calls} model calls` };
    }
    if (dispatch && budget.max_autonomous_dispatches !== undefined && ledger.autonomous_dispatches >= budget.max_autonomous_dispatches) {
      return { reason: `${ledger.autonomous_dispatches}/${budget.max_autonomous_dispatches} autonomous dispatches` };
    }
    return undefined;
  }

  private stop(ledger: TaskBudgetLedger, limit: Limit, spent: number): BudgetStop {
    const left = MAX_RENEWALS - (ledger.renewals ?? 0);
    return { slice: ledger.slice, route: limit.cost || left <= 0 || ledger.paused?.route === "owner" || ledger.paused?.route === "question" ? "owner" : "coordinator",
      reason: limit.cost || left > 0 ? limit.reason : `${MAX_RENEWALS} automatic renewals exhausted; ${limit.reason}`,
      model_calls: ledger.model_calls, autonomous_dispatches: ledger.autonomous_dispatches,
      spent_usd: spent, limits: this.budget ?? {}, renewals_left: left };
  }

  async deferredIn(tx: Tx, taskId: string): Promise<{ slice: number; reason: string } | undefined> {
    if (this.budget === undefined) return undefined;
    const ledger = await tx.doc(TaskBudgetDoc, taskId, null);
    if (ledger.deferred_dispatch === undefined || (ledger.paused !== null && ledger.paused.route !== "pending")) return undefined;
    return { slice: ledger.slice, reason: ledger.deferred_dispatch };
  }

  async pauseIn(tx: Tx, task: TaskRecord, expectedSlice: number, reason: string, isolated: boolean): Promise<BudgetStop | undefined> {
    const ledger = await tx.doc(TaskBudgetDoc, task.id, null);
    if (ledger.slice !== expectedSlice || await this.owners.reviewHeldIn(tx, task.id)) return undefined;
    const spent = Math.max(0, await this.costIn(tx, task) - ledger.cost_usd_baseline);
    const limit = this.limit(ledger, spent, false) ?? { reason };
    const stop = this.stop(ledger, limit, spent);
    const privateQuestion = isolated && stop.route === "coordinator";
    if (isolated) stop.route = "owner";
    if (ledger.paused !== null && ledger.paused.route !== "pending" && !(limit.cost && ledger.paused.route !== "owner")) return undefined;
    delete ledger.deferred_dispatch;
    ledger.notified_slice = ledger.slice;
    ledger.paused = { ...limit, at: Date.now(), route: privateQuestion ? "question" : stop.route };
    return stop;
  }

  async decideIn(tx: Tx, task: TaskRecord, slice: number | undefined, action: "owner" | "closed" | undefined): Promise<void> {
    if (await this.owners.reviewHeldIn(tx, task.id)) throw new TaskError("This task is held and cannot receive budget decisions");
    const ledger = await tx.doc(TaskBudgetDoc, task.id, null);
    if (slice === undefined && ledger.paused?.route !== "coordinator") return;
    if (slice !== ledger.slice || ledger.paused?.route !== "coordinator" || action === undefined) {
      throw new TaskError("Use the current budget_slice to continue, resolve or request a necessary owner decision");
    }
    ledger.paused.route = action === "owner" ? "question" : "closed";
  }

  /** Runs in the outbox transaction. Only a new, accepted user input resets the spending baseline. */
  async admitIn(tx: Tx, task: TaskRecord, input: BudgetAdmission): Promise<BudgetStop | undefined> {
    if (await this.owners.reviewHeldIn(tx, task.id, input === "user")) throw new TaskError("This task is held and cannot renew its budget");
    const ledger = await tx.doc(TaskBudgetDoc, task.id, null);
    if (this.budget === undefined && ledger.paused === null && (input === "autonomous" || input === "relay")) return undefined;
    const cost = await this.costIn(tx, task);
    const spent = Math.max(0, cost - ledger.cost_usd_baseline);
    if (input === "user") {
      ledger.renewals = 0;
      ledger.cost_usd_baseline = cost;
    } else {
      const limit = this.limit(ledger, spent, true);
      const route = ledger.paused?.route === "pending" ? undefined : ledger.paused?.route;
      const answer = input === "relay" && (route === "question" ||
        (route === undefined && limit !== undefined && ownerWaitSince(task) !== undefined));
      if (typeof input === "object") {
        await this.assertRenewalIn(tx, task.id, input.slice);
      } else if (route !== "closed" && !answer) {
        if (limit !== undefined) {
          if (route === undefined) ledger.deferred_dispatch = limit.reason;
          return this.stop(ledger, limit, spent);
        }
        ledger.autonomous_dispatches += 1;
        return undefined;
      }
      if (limit?.cost || (ledger.renewals ?? 0) >= MAX_RENEWALS) {
        return this.stop(ledger, limit ?? { reason: "renewal limit" }, spent);
      }
      ledger.renewals = (ledger.renewals ?? 0) + 1;
    }
    delete ledger.deferred_dispatch;
    ledger.slice += 1;
    ledger.autonomous_dispatches = input === "user" ? 0 : 1;
    ledger.model_calls = 0;
    ledger.paused = null;
    ledger.notified_slice = null;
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
            await this.session.commit(async (tx) => {
              if (await this.owners.reviewHeldIn(tx, owner.task.id)) return;
              const ledger = await tx.doc(TaskBudgetDoc, owner.task.id, null);
              ledger.model_calls += 1;
              const cost = await this.costIn(tx, owner.task) + messageCostUsd(message);
              const limit = this.limit(ledger, Math.max(0, cost - ledger.cost_usd_baseline), false);
              if (limit !== undefined && (ledger.paused === null || limit.cost)) {
                ledger.paused = { route: "pending", ...ledger.paused, ...limit, at: Date.now() };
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
            const owner = await this.owners.findOwner(api.conversationId.toString());
            if (owner === undefined) return undefined;
            if (await this.session.commit(tx => this.owners.reviewHeldIn(tx, owner.task.id), BACKGROUND_CONTEXT)) {
              return { block: "Task is held. No operation is authorized." };
            }
            if (this.budget === undefined) return undefined;
            const reason = await this.pausedReason(owner.task.id);
            if (reason === undefined) return undefined;
            return { block: `Task budget reached (${reason}). Stop this run.` };
          },
        }),
      ],
    });
  }
}
