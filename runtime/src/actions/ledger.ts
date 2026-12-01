import { randomUUIDv7 } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Draft } from "@earendil-works/chord/delta";
import { defineDoc, defineDocFamily, type DocumentReader, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { ActionCardState } from "../generated/ActionCardState.js";
import type { ActionKind } from "../generated/ActionKind.js";
import type { InputOrigin } from "../generated/InputOrigin.js";
import type { ReversalKind } from "../generated/ReversalKind.js";
import { PartitionedRecords } from "../partitioned-records.js";

/** One act a human-originated turn took on a ledger record: what, from which interface, and when. */
export type HumanAct = {
  action: string;
  origin: InputOrigin;
  /** The interface the turn came from, as a person reads it. */
  device: string;
  conversation_id: string;
  call_id: string;
  at: number;
  /** What the act named, such as the command an approval ran or the pull request a merge took. */
  detail?: string;
};

/**
 * The notice that showed a record to the user: its entry, and the
 * conversation it is in. Entry IDs come from one sequence across every
 * conversation, so an entry ID orders the notice against any input.
 */
export type NoticeRef = { entry_id: number; conversation_id: string };

/**
 * An action Beep Boop showed the user and holds until they confirm it: what
 * it is, the conversation that proposed it and must confirm it, when it
 * lapses, and exactly what it will do.
 */
export type Proposal = { kind: string; conversation_id: string; expires_at: number; spec: JsonObject };

/**
 * An action the engine holds or ran, as its card shows it. Only
 * `ActionEngine` changes one, through `ActionLedger.updateAction`; every
 * change bumps `revision`, which is how a client tells a newer card from an
 * older copy. `args` is what the adapter acts on, fixed when it was proposed,
 * and `title`, `summary`, `host` and `voice_refusal` are what its card says.
 */
export type ActionRecord = {
  kind: ActionKind; state: ActionCardState; revision: number; args: JsonObject;
  /** The adapter's words for going ahead and for stopping, so a card offers its own. */
  verbs: { go: "approve" | "confirm"; stop: "deny" | "cancel" };
  title: string; summary: string; host?: string; voice_refusal?: string;
  reversal: ReversalKind; delivery_status?: string; rate_budget?: string; expires_at?: number;
  /** What the effect returned, for an undo. */
  receipt?: JsonObject;
  error?: string;
  updated_at: number;
};

/**
 * States in which an action is not settled: it waits on a decision or an
 * effect, or it failed with an outcome only its target can tell. A start
 * recovers these, and a target's own state may settle them.
 */
export const OPEN_ACTION_STATES: ReadonlySet<ActionCardState> = new Set(["paused", "queued_for_orion", "executing", "failed"]);

/**
 * What the ledger keeps under one key. `announced` and `notice` say a notice
 * showed it to the user, and where; `acts` are the human-originated turns that
 * acted on it. The audit ID is how HumanLayer and Beep Boop refer to the
 * same record, and a proposal's ID. `action` is present when the record is an
 * action card's.
 */
export type LedgerRecord = {
  key: string; audit_id: string; created_at: number; announced: boolean; notice?: NoticeRef; proposal?: Proposal; acts: HumanAct[];
  action?: ActionRecord;
};

/** An action record's key by its audit ID, written once with the action. */
const ActionKeys = defineDocFamily<{ key: string | null }, null>({ kind: "agent.action_ledger.audit", scope: "session", family: true, version: 1,
  initial: () => ({ key: null }), checkpointWhen: () => true });
/** Actions not yet settled, by audit ID: what a start recovers and what HumanLayer's own answers may settle. */
const OpenActions = defineDoc<{ keys: Record<string, string> }>({ kind: "agent.action_ledger.open", scope: "session", version: 1,
  initial: () => ({ keys: {} }), checkpointWhen: () => true });

/** Pi's drafts are proxies over the commit; hand back plain data. */
function plain<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

/** The key an action record is kept under, by its audit ID. */
async function actionKey(reader: DocumentReader, auditId: string): Promise<string | undefined> {
  return (await reader.snapshot(ActionKeys, auditId, BACKGROUND_CONTEXT))?.key ?? undefined;
}

/** First times, by announcer: what happened before an announcer first followed its source is never announced. */
const Horizons = defineDoc<{ since: Record<string, number> }>({ kind: "agent.action_ledger.horizons", scope: "session", version: 1,
  initial: () => ({ since: {} }), checkpointWhen: () => true });

/** `aud_` and a UUIDv7 without dashes: unique, and ordered by when it was made. */
export function auditId(): string { return "aud_" + randomUUIDv7().replaceAll("-", ""); }

/** The key a proposal is kept under, by its audit ID. */
export function proposalKey(auditId: string): string { return `proposal:${auditId}`; }

/**
 * `agent.action_ledger`: what Beep Boop showed the user, what it proposed,
 * and what a human turn did about it, one record per key. Records live in
 * Pi, so they replicate with the failover log and survive a restart; an
 * announced key is how a restart knows the user was told.
 */
export class ActionLedger {
  private readonly records = new PartitionedRecords<LedgerRecord>("agent.action_ledger");
  private preparing: Promise<void> | undefined;

  constructor(private readonly harness: Harness, private readonly now: () => number = Date.now) {}

  private prepare(): Promise<void> {
    return this.preparing ??= this.records.prepare(this.harness, async () => [], (record) => record.key)
      .catch((error: unknown) => { this.preparing = undefined; throw error; });
  }

  private fresh(key: string): LedgerRecord {
    return { key, audit_id: auditId(), created_at: this.now(), announced: false, acts: [] };
  }

  /**
   * Shows a record to the user once. The record, its announced mark and the
   * notice `publish` writes commit together, so a notice is never written
   * without its record or recorded without its notice. True when this call
   * published; false when the key was already announced.
   */
  async announceOnce(key: string, publish: (tx: Tx, auditId: string) => Promise<NoticeRef>): Promise<boolean> {
    await this.prepare();
    return this.harness.commit(async (tx) => {
      const { value } = await this.records.insertIn(tx, key, this.fresh(key));
      if (value.announced) return false;
      value.notice = { ...await publish(tx, value.audit_id) };
      value.announced = true;
      return true;
    }, BACKGROUND_CONTEXT);
  }

  /** Records a proposal and the notice that shows it, in one commit; its audit ID is its proposal ID. */
  async propose(proposal: Proposal, publish: (tx: Tx, auditId: string) => Promise<NoticeRef>): Promise<LedgerRecord> {
    await this.prepare();
    const id = auditId(), key = proposalKey(id);
    return this.harness.commit(async (tx) => {
      const { value } = await this.records.insertIn(tx, key, { key, audit_id: id, created_at: this.now(), announced: false,
        proposal: structuredClone(proposal), acts: [] });
      value.notice = { ...await publish(tx, id) };
      value.announced = true;
      // The draft is Pi's proxy over the commit; hand back plain data.
      return JSON.parse(JSON.stringify(value)) as LedgerRecord;
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Takes a proposal for `act`, once. False when another act took it first:
   * a proposal is confirmed by one call, and a failed effect is not tried
   * again on it.
   */
  async claim(auditId: string, act: HumanAct): Promise<boolean> {
    await this.prepare();
    return this.harness.commit(async (tx) => {
      const value = await this.records.valueIn(tx, proposalKey(auditId));
      if (value === undefined || value.acts.length > 0) return false;
      value.acts.push({ ...act });
      return true;
    }, BACKGROUND_CONTEXT);
  }

  /** Records what a human-originated turn did under `key`, giving the key a record when it has none; returns its audit ID. */
  async recordAct(key: string, act: HumanAct): Promise<string> {
    await this.prepare();
    return this.harness.commit(async (tx) => {
      const { value } = await this.records.insertIn(tx, key, this.fresh(key));
      value.acts.push({ ...act });
      return value.audit_id;
    }, BACKGROUND_CONTEXT);
  }

  async get(key: string): Promise<LedgerRecord | undefined> {
    await this.prepare();
    return this.records.get(this.harness, key);
  }

  /**
   * Opens an action under `key` with its notice, once. A key that already
   * holds an action keeps it and writes nothing; a key announced before
   * actions existed gains the action without a second notice. The record, the
   * action, its audit index and its notice commit together.
   */
  async openAction(key: string, action: ActionRecord, publish: (tx: Tx, auditId: string) => Promise<NoticeRef>): Promise<{ record: LedgerRecord; opened: boolean }> {
    await this.prepare();
    return this.harness.commit(async (tx) => {
      const { value } = await this.records.insertIn(tx, key, this.fresh(key));
      if (value.action !== undefined) return { record: plain(value) as LedgerRecord, opened: false };
      value.action = structuredClone(action);
      (await tx.doc(ActionKeys, value.audit_id, null)).key = key;
      if (OPEN_ACTION_STATES.has(action.state)) (await tx.doc(OpenActions)).keys[value.audit_id] = key;
      if (!value.announced) {
        value.notice = { ...await publish(tx, value.audit_id) };
        value.announced = true;
      }
      return { record: plain(value) as LedgerRecord, opened: true };
    }, BACKGROUND_CONTEXT);
  }

  /**
   * Changes an action in one commit, for `ActionEngine` alone. `change`
   * returns false to leave it as it was; otherwise its revision bumps and the
   * open index follows its state. Undefined when no action has this audit ID.
   */
  async updateAction(auditId: string, change: (action: Draft<ActionRecord>, record: Draft<LedgerRecord>) => boolean):
    Promise<{ record: LedgerRecord; changed: boolean } | undefined> {
    await this.prepare();
    return this.harness.commit(async (tx) => {
      const key = (await tx.doc(ActionKeys, auditId, null)).key;
      const record = key === null ? undefined : await this.records.valueIn(tx, key);
      const action = record?.action;
      if (record === undefined || action === undefined) return undefined;
      const before = action.state;
      if (!change(action, record)) return { record: plain(record) as LedgerRecord, changed: false };
      action.revision += 1;
      action.updated_at = this.now();
      if (action.state !== before) {
        const open = await tx.doc(OpenActions);
        if (OPEN_ACTION_STATES.has(action.state)) open.keys[auditId] = record.key;
        else delete open.keys[auditId];
      }
      return { record: plain(record) as LedgerRecord, changed: true };
    }, BACKGROUND_CONTEXT);
  }

  /** The record of an action, by its audit ID. */
  async action(auditId: string): Promise<LedgerRecord | undefined> {
    await this.prepare();
    const key = await actionKey(this.harness, auditId);
    if (key === undefined) return undefined;
    const record = await this.records.get(this.harness, key);
    return record?.action === undefined ? undefined : record;
  }

  /** Actions not settled: waiting on a decision or an effect, or failed with an unknown outcome. */
  async openActions(): Promise<LedgerRecord[]> {
    await this.prepare();
    const open = await this.harness.snapshot(OpenActions, BACKGROUND_CONTEXT);
    return (await this.records.selected(this.harness, Object.values(open?.keys ?? {}))).filter((record) => record.action !== undefined);
  }

  /** When `announcer` first followed its source. Written once; every later call returns the first value. */
  async horizon(announcer: string): Promise<number> {
    return this.harness.commit(async (tx) => {
      const horizons = await tx.doc(Horizons);
      return horizons.since[announcer] ??= this.now();
    }, BACKGROUND_CONTEXT);
  }
}
