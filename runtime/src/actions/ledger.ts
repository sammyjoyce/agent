import { randomUUIDv7 } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import type { InputOrigin } from "../generated/InputOrigin.js";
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
 * What the ledger keeps under one key. `announced` and `notice` say a notice
 * showed it to the user, and where; `acts` are the human-originated turns that
 * acted on it. The audit ID is how HumanLayer and Beep Boop refer to the
 * same record, and a proposal's ID.
 */
export type LedgerRecord = {
  key: string; audit_id: string; created_at: number; announced: boolean; notice?: NoticeRef; proposal?: Proposal; acts: HumanAct[];
};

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

  /** When `announcer` first followed its source. Written once; every later call returns the first value. */
  async horizon(announcer: string): Promise<number> {
    return this.harness.commit(async (tx) => {
      const horizons = await tx.doc(Horizons);
      return horizons.since[announcer] ??= this.now();
    }, BACKGROUND_CONTEXT);
  }
}
