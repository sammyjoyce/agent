import { ActionNotSent, type ActionAdapter, type EffectContext, type EffectOutcome } from "../engine.js";
import { carPlayRefusal } from "../policy.js";

/** What an approval card acts on: the HumanLayer approval, where it waits, and the command it would run. */
export type ApprovalArgs = {
  approval_id: string; task_id: string; task: string; project?: string; session_id: string; tool: string; command: string; host?: string;
};

/** What HumanLayer says of an approval now: its status, and the comment its answer left. */
export type ApprovalState = { status: "pending" | "approved" | "denied" | "gone"; comment?: string | null };

/**
 * What the adapter needs of HumanLayer. The bridge implements it: every call
 * leaves this host only after the owner gate, as the bridge's calls do.
 */
export interface ApprovalPort {
  /** The sign-in, refreshed now if it is due, and the owner gate; what fails here never reached HumanLayer. */
  ready(signal: AbortSignal): Promise<void>;
  /** `approvals.resolve`. HumanLayer answers success for an approval no longer pending, so callers read it back. */
  resolve(approvalId: string, decision: "approve" | "deny", comment: string, signal: AbortSignal): Promise<void>;
  state(approvalId: string, signal: AbortSignal): Promise<ApprovalState>;
  /** Whether an error says HumanLayer refused the call outright, so it changed nothing; and whether it says the approval is gone. */
  refusedOutright(error: unknown): "not_found" | "refused" | undefined;
}

/** A card's summary shows this much of a command; the notice and HumanLayer show all of it. */
const SUMMARY_LIMIT = 1_000;

/**
 * What an answer leaves in HumanLayer's approval comment: the user's reason,
 * if any, then the stamp as JSON a reader can parse. `approvals.resolve`
 * takes the comment as text, and HumanLayer hands a denial's comment to the
 * coding agent as the user's feedback.
 */
export function auditComment(provenance: { audit_id: string; origin: string; device: string }, reason?: string): string {
  const stamp = `Beep Boop audit ${JSON.stringify({ audit_id: provenance.audit_id, origin: provenance.origin, device: provenance.device })}`;
  const said = reason?.trim() ?? "";
  return said.length === 0 ? stamp : `${said}\n\n${stamp}`;
}

/**
 * HumanLayer tool approvals as action cards. Approve and Deny each answer the
 * approval in HumanLayer with the audit stamp, then read it back: HumanLayer
 * reports success for an approval already answered, so only the read says
 * whose answer stands. A driver may not approve a destructive, publishing or
 * financial command; a denial is always theirs to make.
 */
export function humanLayerApprovalAdapter(port: ApprovalPort): ActionAdapter<ApprovalArgs> {
  async function answer(args: ApprovalArgs, decision: "approve" | "deny", context: EffectContext): Promise<EffectOutcome> {
    const comment = auditComment({ audit_id: context.audit_id, origin: context.origin, device: context.device }, decision === "deny" ? context.note : undefined);
    try {
      await port.resolve(args.approval_id, decision, comment, context.signal);
    } catch (error) {
      const refusal = port.refusedOutright(error);
      if (refusal === "not_found") return { state: "cancelled", delivery: "No longer waiting in HumanLayer", receipt: { answered: "none" } };
      // A refused call changed nothing. Any other failure may have landed, so HumanLayer says which.
      if (refusal === "refused") throw new ActionNotSent(`HumanLayer did not take the answer: ${error instanceof Error ? error.message : String(error)}`);
      let now: ApprovalState;
      try { now = await port.state(args.approval_id, context.signal); } catch { throw error; }
      if (now.status === "pending") throw new ActionNotSent(`HumanLayer did not take the answer: ${error instanceof Error ? error.message : String(error)}`);
      return outcome(now, decision, context);
    }
    let now: ApprovalState;
    // HumanLayer took the call; a read that fails leaves it as answered.
    try { now = await port.state(args.approval_id, context.signal); } catch { now = { status: decision === "approve" ? "approved" : "denied", comment }; }
    return outcome(now.status === "pending" ? { status: decision === "approve" ? "approved" : "denied", comment } : now, decision, context);
  }
  function outcome(now: ApprovalState, decision: "approve" | "deny", context: EffectContext): EffectOutcome {
    if (now.status === "gone") return { state: "cancelled", delivery: "No longer waiting in HumanLayer", receipt: { answered: "none" } };
    const ours = now.comment?.includes(context.audit_id) === true;
    const approved = now.status === "approved";
    if (ours) {
      return { state: approved ? "completed" : "cancelled", delivery: `${approved ? "Approved" : "Denied"} from ${context.device}`,
        receipt: { answered: approved ? "approve" : "deny", by: "beep_boop" } };
    }
    const before = decision === "approve" ? "before this approval" : "before this denial";
    return { state: approved ? "completed" : "cancelled", delivery: `${approved ? "Approved" : "Denied"} in HumanLayer ${before}`,
      receipt: { answered: approved ? "approve" : "deny", by: "elsewhere" } };
  }
  return {
    kind: "humanlayer_approval",
    verbs: { go: "approve", stop: "deny" },
    describe(args) {
      const summary = args.command.length <= SUMMARY_LIMIT ? args.command : `${args.command.slice(0, SUMMARY_LIMIT)}…`;
      const refusal = carPlayRefusal({ tool_name: args.tool, tool_input: args.command });
      return { title: `${args.tool} in ${args.project === undefined ? "" : `${args.project} · `}"${args.task}"`, summary,
        ...(args.host === undefined ? {} : { host: args.host }), ...(refusal === undefined ? {} : { voice_refusal: refusal }) };
    },
    policy: () => "confirm",
    detail: (args) => `${args.tool}: ${args.command}`,
    refusal(args, decision, origin) {
      return origin === "carplay" && decision === "approve" ? carPlayRefusal({ tool_name: args.tool, tool_input: args.command }) : undefined;
    },
    ready: (signal) => port.ready(signal),
    execute: (args, context) => answer(args, "approve", context),
    decline: (args, context) => answer(args, "deny", context),
  };
}

/** How a card for an approval HumanLayer answered elsewhere ends. */
export function settledElsewhere(status: ApprovalState["status"]): { state: "completed" | "cancelled"; delivery: string } | undefined {
  switch (status) {
    case "approved": return { state: "completed", delivery: "Approved in HumanLayer" };
    case "denied": return { state: "cancelled", delivery: "Denied in HumanLayer" };
    case "gone": return { state: "cancelled", delivery: "No longer waiting in HumanLayer" };
    case "pending": return undefined;
    default: return status satisfies never;
  }
}
