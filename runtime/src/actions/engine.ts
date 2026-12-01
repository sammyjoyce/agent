import type { JsonObject, Tx } from "@earendil-works/pi-durable";
import type { ActionCard } from "../generated/ActionCard.js";
import type { ActionDecision } from "../generated/ActionDecision.js";
import type { ActionKind } from "../generated/ActionKind.js";
import type { InputOrigin } from "../generated/InputOrigin.js";
import type { ReversalKind } from "../generated/ReversalKind.js";
import type { ActionLedger, ActionRecord, HumanAct, LedgerRecord, NoticeRef } from "./ledger.js";
import { deviceOf } from "./policy.js";

/**
 * How a person's decision reached the engine. A tap is made on the card
 * itself, so the person saw what they decided. A turn is a message in chat:
 * it decides only a card whose notice was committed before the message that
 * started the turn, so content the assistant reads in the turn cannot pick a
 * card the person never saw.
 */
export type Confirmation = { kind: "tap" } | { kind: "turn"; input_entry_id: number; conversation_id: string; call_id: string };

/** Who decides: where they are (none is no one Beep Boop can name), how the decision arrived, and what they said with it. */
export type Decider = { origin: InputOrigin | null; confirmation: Confirmation; note?: string | undefined };

/** What a card says about an action, before any effect. */
export type Described = { title: string; summary: string; host?: string | undefined; voice_refusal?: string | undefined };

/**
 * What an effect did. `state` is where the action ends: completed unless the
 * effect found its target already decided the other way. `delivery` says so
 * as the person reads it.
 */
export type EffectOutcome = { state?: "completed" | "cancelled"; delivery?: string; receipt?: JsonObject; reversal?: ReversalKind };
export type EffectContext = { audit_id: string; decision: ActionDecision; origin: InputOrigin; device: string; note?: string | undefined; signal: AbortSignal };

/**
 * One kind of action. The engine owns the state machine, the audit trail and
 * the human-origin rule; an adapter only describes its action and performs
 * it. `execute` runs the go decision (approve or confirm), `decline` the stop
 * decision when stopping has an effect of its own, as denying an approval does.
 */
export interface ActionAdapter<Args extends JsonObject = JsonObject> {
  readonly kind: ActionKind;
  readonly verbs: ActionRecord["verbs"];
  describe(args: Args): Described;
  /** `immediate` runs on proposal; `confirm` waits on a person. */
  policy(args: Args): "immediate" | "confirm";
  /** The act's detail in the audit trail, such as the command an approval ran. */
  detail?(args: Args): string;
  /** Why `origin` may not make `decision` here, such as a driver approving a destructive command by voice. */
  refusal?(args: Args, decision: ActionDecision, origin: InputOrigin): string | undefined;
  /** What must hold before a decision leaves this host, checked before the decision is spent: a sign-in, the owner gate. */
  ready?(signal: AbortSignal): Promise<void>;
  execute(args: Args, context: EffectContext): Promise<EffectOutcome>;
  decline?(args: Args, context: EffectContext): Promise<EffectOutcome>;
  undo?(args: Args, receipt: JsonObject | undefined, context: EffectContext): Promise<void>;
}

/** Thrown by an effect that provably changed nothing, so its action waits for a decision again. */
export class ActionNotSent extends Error {}

export type Refusal = "not_found" | "not_human" | "not_shown" | "not_allowed" | "voice" | "busy" | "not_sent";
/**
 * `resolved`: the decision was taken, and the record says where the action
 * ended, including `failed` when its effect's outcome is unknown. `refused`:
 * nothing changed, and `message` says why.
 */
export type Resolution = { status: "resolved"; record: LedgerRecord } | { status: "refused"; refusal: Refusal; message: string; record?: LedgerRecord };

/** Reads a card by its audit ID, as a transcript joins it at render time. */
export interface ActionCards { card(auditId: string): Promise<ActionCard | undefined> }

/** What a start makes of an action it finds mid-effect: the engine never repeats an effect it cannot prove did not happen. */
export const INTERRUPTED = "Beep Boop restarted while this was being carried out, and did not try it again. Check its result where it happened.";
const WAITING: ReadonlySet<string> = new Set(["paused", "queued_for_orion"]);

/** The decisions an action's state allows now, in the order a client offers them. */
export function allowedDecisions(action: ActionRecord): ActionDecision[] {
  if (WAITING.has(action.state)) return [action.verbs.go, action.verbs.stop];
  if (action.state === "completed" && action.reversal.type === "undo") return ["undo"];
  return [];
}

/** A record's card as clients render it. */
export function actionCard(record: LedgerRecord): ActionCard | undefined {
  const action = record.action;
  if (action === undefined) return undefined;
  const delivery = action.delivery_status ?? (action.state === "failed" ? action.error : undefined);
  return { audit_id: record.audit_id, revision: action.revision, action_kind: action.kind, state: action.state, title: action.title, summary: action.summary,
    ...(action.host === undefined ? {} : { host: action.host }),
    ...(delivery === undefined ? {} : { delivery_status: delivery }),
    ...(action.rate_budget === undefined ? {} : { rate_budget: action.rate_budget }),
    reversal: action.reversal,
    ...(action.expires_at === undefined ? {} : { expires_at: action.expires_at }),
    decisions: allowedDecisions(action),
    ...(action.voice_refusal === undefined ? {} : { voice_refusal: action.voice_refusal }) };
}

function refused(refusal: Refusal, message: string, record?: LedgerRecord): Resolution {
  return { status: "refused", refusal, message, ...(record === undefined ? {} : { record }) };
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/**
 * The only code that changes an action's state. Each change is one ledger
 * commit with a higher revision, and watchers hear of it after it commits.
 *
 *   propose       new -> paused (a decision is needed) | executing (immediate)
 *   go            paused -> executing -> completed | cancelled (the target was
 *                 already decided the other way) | failed (outcome unknown) |
 *                 paused (the effect provably changed nothing)
 *   stop          paused -> cancelled, after the adapter's decline effect if it
 *                 has one; completed when that effect found it already went ahead
 *   undo          completed -> undone, after the adapter's undo
 *   settle        paused -> completed | cancelled, when the action's target was
 *                 decided outside Beep Boop
 *   recover       executing -> failed, for what a start finds mid-effect
 *   reconcile     failed -> paused, when the target shows the effect did not
 *                 happen; failed -> completed | cancelled, when it shows how
 *                 it was decided
 *
 * Every decision needs a person: a decider with no origin changes nothing.
 */
export class ActionEngine implements ActionCards {
  private readonly adapters = new Map<ActionKind, ActionAdapter>();
  /** Audit IDs with a decision being carried out in this process; a second decision waits its turn by being refused. */
  private readonly deciding = new Set<string>();
  private readonly listeners = new Set<(record: LedgerRecord) => void>();

  constructor(readonly ledger: ActionLedger, private readonly now: () => number = Date.now) {}

  register<Args extends JsonObject>(adapter: ActionAdapter<Args>): void {
    this.adapters.set(adapter.kind, adapter as unknown as ActionAdapter);
  }

  /** Calls `listener` after each committed change to an action, with the record as committed. */
  watch(listener: (record: LedgerRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(record: LedgerRecord): void {
    for (const listener of this.listeners) {
      try { listener(record); } catch (error) { console.error(`An action card watcher failed: ${messageOf(error)}`); }
    }
  }

  private adapter(kind: ActionKind): ActionAdapter {
    const adapter = this.adapters.get(kind);
    if (adapter === undefined) throw new Error(`No adapter runs ${kind} actions on this coordinator`);
    return adapter;
  }

  async card(auditId: string): Promise<ActionCard | undefined> {
    const record = await this.ledger.action(auditId);
    return record === undefined ? undefined : actionCard(record);
  }

  /**
   * Opens an action under `key`, once, with the notice `publish` writes.
   * Proposing a key again changes nothing and returns its record. An
   * immediate action runs at once; one that needs a decision waits, paused.
   * `origin` is who asked, which an immediate action's effect is stamped with.
   */
  async propose<Args extends JsonObject>(kind: ActionKind, args: Args, options: { key: string; publish(tx: Tx, auditId: string): Promise<NoticeRef>; origin?: InputOrigin }):
    Promise<{ record: LedgerRecord; opened: boolean }> {
    const adapter = this.adapter(kind);
    const described = adapter.describe(args);
    const immediate = adapter.policy(args) === "immediate";
    if (immediate && options.origin === undefined) throw new Error("An immediate action needs the origin of the turn that asked for it");
    const action: ActionRecord = { kind, state: immediate ? "executing" : "paused", revision: 1, args: structuredClone(args), verbs: adapter.verbs,
      title: described.title, summary: described.summary,
      ...(described.host === undefined ? {} : { host: described.host }),
      ...(described.voice_refusal === undefined ? {} : { voice_refusal: described.voice_refusal }),
      reversal: { type: "no_undo" }, updated_at: this.now() };
    const opened = await this.ledger.openAction(options.key, action, options.publish);
    if (!opened.opened) return opened;
    this.changed(opened.record);
    if (!immediate || options.origin === undefined) return opened;
    const decided = await this.finish(opened.record, adapter, adapter.verbs.go, options.origin, undefined, undefined);
    return { record: decided.status === "resolved" ? decided.record : decided.record ?? opened.record, opened: true };
  }

  /**
   * A person's decision. Refused without a change when no person is named,
   * when the card's state does not allow it, when a turn's message did not
   * follow the card's notice, when the adapter refuses this origin, or while
   * another decision on the card is under way.
   */
  async resolve(auditId: string, decision: ActionDecision, decider: Decider, signal: AbortSignal = new AbortController().signal): Promise<Resolution> {
    const record = await this.ledger.action(auditId);
    const action = record?.action;
    if (record === undefined || action === undefined) return refused("not_found", "No action card has this audit ID.");
    if (decider.origin === null) {
      return refused("not_human", "Only a person at a client can decide an action card, and this decision came from no one Beep Boop can name.", record);
    }
    if (!allowedDecisions(action).includes(decision)) return refused("not_allowed", notAllowed(action, decision), record);
    const adapter = this.adapter(action.kind);
    const refusal = adapter.refusal?.(action.args, decision, decider.origin);
    if (refusal !== undefined) return refused("voice", refusal, record);
    if (decider.confirmation.kind === "turn" && (record.notice === undefined || record.notice.entry_id >= decider.confirmation.input_entry_id)) {
      return refused("not_shown", "The user was not shown this card before the message that started this turn. Beep Boop shows it now; " +
        "ask them to answer it in their next message.", record);
    }
    if (this.deciding.has(auditId)) return refused("busy", "Another decision on this card is being carried out.", record);
    this.deciding.add(auditId);
    try {
      const act = this.act(record, decision, decider, adapter);
      if (decision === "undo") return await this.undo(record, adapter, act, decider, signal);
      if (decision === action.verbs.go) return await this.go(record, adapter, act, decider, signal);
      return await this.stop(record, adapter, act, decider, signal);
    } finally { this.deciding.delete(auditId); }
  }

  private act(record: LedgerRecord, decision: ActionDecision, decider: Decider, adapter: ActionAdapter): HumanAct {
    const origin = decider.origin ?? "cli";
    const where = decider.confirmation.kind === "turn" ? { conversation_id: decider.confirmation.conversation_id, call_id: decider.confirmation.call_id }
      : { conversation_id: record.notice?.conversation_id ?? "", call_id: "tap" };
    const detail = adapter.detail?.(record.action?.args ?? {}) ?? record.action?.summary;
    return { action: decision, origin, device: deviceOf(origin), ...where, at: this.now(), ...(detail === undefined ? {} : { detail: detail.slice(0, 1_000) }) };
  }

  private context(record: LedgerRecord, decision: ActionDecision, origin: InputOrigin, note: string | undefined, signal: AbortSignal): EffectContext {
    return { audit_id: record.audit_id, decision, origin, device: deviceOf(origin), ...(note === undefined ? {} : { note }), signal };
  }

  /** Claims the action for its effect, then runs it. */
  private async go(record: LedgerRecord, adapter: ActionAdapter, act: HumanAct, decider: Decider, signal: AbortSignal): Promise<Resolution> {
    await adapter.ready?.(signal);
    const claimed = await this.ledger.updateAction(record.audit_id, (action, draft) => {
      if (!WAITING.has(action.state)) return false;
      action.state = "executing";
      delete action.delivery_status;
      draft.acts.push({ ...act });
      return true;
    });
    if (claimed === undefined || !claimed.changed) return refused("not_allowed", "This card was decided already.", claimed?.record);
    this.changed(claimed.record);
    return this.finish(claimed.record, adapter, act.action as ActionDecision, decider.origin ?? "cli", decider.note, signal);
  }

  /** Runs an executing action's effect and records where it ended. */
  private async finish(record: LedgerRecord, adapter: ActionAdapter, decision: ActionDecision, origin: InputOrigin, note: string | undefined,
    signal: AbortSignal | undefined): Promise<Resolution> {
    const args = record.action?.args ?? {};
    let outcome: EffectOutcome;
    try {
      outcome = await adapter.execute(args, this.context(record, decision, origin, note, signal ?? new AbortController().signal));
    } catch (error) {
      const notSent = error instanceof ActionNotSent;
      const ended = await this.ledger.updateAction(record.audit_id, (action) => {
        if (action.state !== "executing") return false;
        if (notSent) { action.state = "paused"; action.delivery_status = messageOf(error); }
        else { action.state = "failed"; action.error = messageOf(error); }
        return true;
      });
      if (ended?.changed === true) this.changed(ended.record);
      return notSent ? refused("not_sent", messageOf(error), ended?.record) : { status: "resolved", record: ended?.record ?? record };
    }
    const ended = await this.ledger.updateAction(record.audit_id, (action) => {
      if (action.state !== "executing") return false;
      action.state = outcome.state ?? "completed";
      if (outcome.delivery !== undefined) action.delivery_status = outcome.delivery;
      if (outcome.receipt !== undefined) action.receipt = structuredClone(outcome.receipt);
      if (outcome.reversal !== undefined) action.reversal = structuredClone(outcome.reversal);
      return true;
    });
    if (ended?.changed === true) this.changed(ended.record);
    return { status: "resolved", record: ended?.record ?? record };
  }

  /** Stops a waiting action, after its decline effect when it has one. */
  private async stop(record: LedgerRecord, adapter: ActionAdapter, act: HumanAct, decider: Decider, signal: AbortSignal): Promise<Resolution> {
    const decision = act.action as ActionDecision;
    let outcome: EffectOutcome = {};
    if (adapter.decline !== undefined) {
      await adapter.ready?.(signal);
      try {
        outcome = await adapter.decline(record.action?.args ?? {}, this.context(record, decision, decider.origin ?? "cli", decider.note, signal));
      } catch (error) {
        // Not sent, nothing changed; anything else may have, and the action stays waiting until its target says which.
        if (error instanceof ActionNotSent) return refused("not_sent", error.message, record);
        throw error;
      }
    }
    const ended = await this.ledger.updateAction(record.audit_id, (action, draft) => {
      if (!WAITING.has(action.state)) return false;
      action.state = outcome.state ?? "cancelled";
      if (outcome.delivery !== undefined) action.delivery_status = outcome.delivery;
      if (outcome.receipt !== undefined) action.receipt = structuredClone(outcome.receipt);
      draft.acts.push({ ...act });
      return true;
    });
    if (ended === undefined || !ended.changed) return refused("not_allowed", "This card was decided already.", ended?.record);
    this.changed(ended.record);
    return { status: "resolved", record: ended.record };
  }

  private async undo(record: LedgerRecord, adapter: ActionAdapter, act: HumanAct, decider: Decider, signal: AbortSignal): Promise<Resolution> {
    if (adapter.undo === undefined) return refused("not_allowed", "This action cannot be undone.", record);
    await adapter.ready?.(signal);
    await adapter.undo(record.action?.args ?? {}, record.action?.receipt, this.context(record, "undo", decider.origin ?? "cli", decider.note, signal));
    const ended = await this.ledger.updateAction(record.audit_id, (action, draft) => {
      if (action.state !== "completed") return false;
      action.state = "undone";
      draft.acts.push({ ...act });
      return true;
    });
    if (ended === undefined || !ended.changed) return refused("not_allowed", "This card changed before the undo was recorded.", ended?.record);
    this.changed(ended.record);
    return { status: "resolved", record: ended.record };
  }

  /**
   * Records that a waiting action's target was decided outside Beep Boop, as
   * when an approval is answered in HumanLayer's own window. A decision under
   * way here owns the action, so this leaves it alone.
   */
  async settle(auditId: string, outcome: { state: "completed" | "cancelled"; delivery: string }): Promise<LedgerRecord | undefined> {
    if (this.deciding.has(auditId)) return undefined;
    const settled = await this.ledger.updateAction(auditId, (action) => {
      if (!WAITING.has(action.state)) return false;
      action.state = outcome.state;
      action.delivery_status = outcome.delivery;
      return true;
    });
    if (settled?.changed === true) this.changed(settled.record);
    return settled?.record;
  }

  /**
   * Puts a failed action right from what its target shows now. A failed
   * effect's outcome is unknown, so nothing repeats it; once the target shows
   * the action was not carried out, as an approval still pending with no
   * answer from this card does, the effect provably did not happen and the
   * action waits for a decision again. When the target shows how it was
   * decided, the action ends to match. A decision under way owns the action.
   */
  async reconcile(auditId: string, observed: { state: "paused" | "completed" | "cancelled"; delivery: string }): Promise<LedgerRecord | undefined> {
    if (this.deciding.has(auditId)) return undefined;
    const reconciled = await this.ledger.updateAction(auditId, (action) => {
      if (action.state !== "failed") return false;
      action.state = observed.state;
      action.delivery_status = observed.delivery;
      delete action.error;
      return true;
    });
    if (reconciled?.changed === true) this.changed(reconciled.record);
    return reconciled?.record;
  }

  /** At a start: an action still executing was interrupted mid-effect, so it failed. Returns how many were. */
  async recover(): Promise<number> {
    let failed = 0;
    for (const record of await this.ledger.openActions()) {
      if (record.action?.state !== "executing" || this.deciding.has(record.audit_id)) continue;
      const ended = await this.ledger.updateAction(record.audit_id, (action) => {
        if (action.state !== "executing") return false;
        action.state = "failed";
        action.error = INTERRUPTED;
        return true;
      });
      if (ended?.changed === true) { failed += 1; this.changed(ended.record); }
    }
    return failed;
  }

  /** Actions of one kind that their target may still settle: waiting on a decision, or failed with an unknown outcome. */
  async unsettled(kind: ActionKind): Promise<LedgerRecord[]> {
    return (await this.ledger.openActions()).filter((record) => record.action?.kind === kind
      && (WAITING.has(record.action.state) || record.action.state === "failed"));
  }
}

function notAllowed(action: ActionRecord, decision: ActionDecision): string {
  switch (action.state) {
    case "executing": return "This card is being carried out now.";
    case "completed": return decision === "undo" ? "This action cannot be undone." : `This card was settled already: ${action.delivery_status ?? "completed"}.`;
    case "cancelled": return `This card was settled already: ${action.delivery_status ?? "cancelled"}.`;
    case "undone": return "This action was undone already.";
    case "failed": return `This card failed: ${action.error ?? action.delivery_status ?? "its outcome is unknown"}.`;
    default: return `A card waiting on a decision takes ${action.verbs.go} or ${action.verbs.stop}, not ${decision}.`;
  }
}
