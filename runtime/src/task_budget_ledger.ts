import { defineDocFamily } from "@earendil-works/pi-durable";
import type { TaskInput } from "./generated/TaskInput.js";

export type BudgetLimit = { reason: string; cost?: true };
export type BudgetRoute = "coordinator" | "owner";

export type TaskBudgetLedger = {
  slice: number;
  autonomous_dispatches: number;
  model_calls: number;
  cost_usd_baseline: number;
  renewals?: number;
  paused: (BudgetLimit & { at: number; route?: BudgetRoute | "question" | "closed" | "pending" }) | null;
  notified_slice: number | null;
  deferred_dispatch?: string;
  held_results?: TaskInput[];
};

export const TaskBudgetDoc = defineDocFamily<TaskBudgetLedger, null>({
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

/** Older stops are owner-only even before a budget controller has been attached. */
export function unclassifiedPause(ledger: TaskBudgetLedger | undefined): boolean {
  return ledger?.paused != null && ledger.paused.route === undefined;
}
