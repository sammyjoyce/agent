import { setTimeout as sleep } from "node:timers/promises";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { ApprovalRow, ArtifactRow, HostRow, SessionRow, TaskRow, TaskUserSettingsRow } from "./rows.js";
import { HumanLayerError, mismatch, type CredentialSource, type Fetch, type HumanLayerRpc, type Procedure } from "./rpc.js";

/**
 * The six HumanLayer tables the bridge follows. Each is an Electric shape on
 * the sync origin, scoped by the proxy to this account's organization, and a
 * `sync.v2.*` procedure that answers the same rows when Electric cannot.
 */
export const SHAPES = {
  tasks: { path: "/v2/tasks", procedure: "sync.v2.tasks", row: TaskRow, key: ["id"],
    poll: () => comparison("archived", false) },
  sessions: { path: "/v2/sessions", procedure: "sync.v2.sessions", row: SessionRow, key: ["id"],
    poll: () => comparison("archived", false) },
  approvals: { path: "/v2/approvals", procedure: "sync.v2.approvals", row: ApprovalRow, key: ["id"],
    poll: () => comparison("status", "pending") },
  artifacts: { path: "/v2/artifacts/metadata", procedure: "sync.v2.artifactsMetadata", row: ArtifactRow, key: ["id"],
    poll: () => comparison("is_deleted", false) },
  task_user_settings: { path: "/v2/task-user-settings", procedure: "sync.v2.taskUserSettings", row: TaskUserSettingsRow, key: ["id"],
    poll: (owner: string | undefined) => owner === undefined ? undefined : comparison("user_id", owner) },
  hosts: { path: "/v3/hosts", procedure: "sync.v2.onlineHosts", row: HostRow, key: ["host_id", "user_id"],
    poll: () => undefined },
} as const satisfies Record<string, ShapeSpec>;
export type ShapeName = keyof typeof SHAPES;
export const SHAPE_NAMES = Object.keys(SHAPES) as ShapeName[];
export type ShapeRow<N extends ShapeName> = Static<(typeof SHAPES)[N]["row"]>;

export type ShapeSpec = {
  /** Where the sync origin serves the shape. */
  path: string;
  /** The procedure that answers the shape's rows while Electric cannot. */
  procedure: Procedure;
  row: TSchema;
  /** The table's primary key columns; Electric's delete and update messages always carry them. */
  key: readonly string[];
  /**
   * The rows a poll asks for. Electric's shape holds every row of the
   * organization; a poll asks only for those the projection reads, so a row
   * that leaves the filter reads as deleted, which the projection treats as
   * the same thing.
   */
  poll(owner: string | undefined): unknown;
};

function comparison(field: string, value: unknown) { return { type: "comparison", field: [field], operator: "eq", value }; }

export type ShapeChange<Row> = { type: "insert" | "update" | "delete"; key: string; value: Row; previous?: Row };

/**
 * `ok`: Electric answers. `degraded_polling`: Electric failed three times in a
 * row, and `sync.v2.*` answers every 10 s. `unreachable`: neither answers.
 * `auth_expired` and `contract_mismatch` are as for a call.
 */
export type FeedState = "ok" | "degraded_polling" | "unreachable" | "auth_expired" | "contract_mismatch";
export type FeedHealth = { state: FeedState; detail?: string };

/** Electric failures in a row before a feed polls, and healthy Electric answers in a row before it stops. */
export const DEGRADE_AFTER_ERRORS = 3;
export const RECOVER_AFTER_PROBES = 3;
export const POLL_INTERVAL_MS = 10_000;
const PAGE_ROWS = 10_000;
const REPLY_LIMIT_BYTES = 16 * 1024 * 1024;

export type FeedTiming = {
  /** Between polls while Electric is down. */
  pollIntervalMs?: number;
  /** Before Electric is asked again after failure `count` (1-based). */
  errorBackoffMs?: (count: number) => number;
  /** Before a signed-out or mismatched feed tries again. */
  retryMs?: number;
  /** A live request waits on the server; Electric answers after about 20 s. */
  liveTimeoutMs?: number;
  fetchTimeoutMs?: number;
};

export type FeedOptions = FeedTiming & {
  syncOrigin: string;
  credentials: CredentialSource;
  rpc: HumanLayerRpc;
  fetch?: Fetch;
  /** The signed-in user, whose own rows a filtered poll asks for. */
  owner(): string | undefined;
  /** Aborts when a signed-out or mismatched feed should try again before its wait ends, as after a sign-in. */
  wake?: () => AbortSignal;
  /** The clock `readSince` is on; the bridge shares its own so the two compare. */
  now?: () => number;
};

type ColumnType = { type: string; dims?: number };
type ShapeMessage = { key?: string; value?: Record<string, unknown>; headers?: { operation?: string; control?: string } };
const ShapeMessages = Type.Array(Type.Object({
  key: Type.Optional(Type.String()),
  value: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  headers: Type.Optional(Type.Object({ operation: Type.Optional(Type.String()), control: Type.Optional(Type.String()) })),
}));

/** Electric sends every value as text; its `electric-schema` header names each column's type. */
function parseValue(value: unknown, column: ColumnType | undefined): unknown {
  if (typeof value !== "string" || column === undefined || (column.dims ?? 0) > 0) return value;
  switch (column.type) {
    case "bool": return value === "true" || value === "t";
    case "int2": case "int4": case "float4": case "float8": return Number(value);
    case "json": case "jsonb": return JSON.parse(value);
    // int8 stays a decimal string, as the `sync.v2.*` procedures send it.
    default: return value;
  }
}

class ElectricFailure extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = "ElectricFailure"; }
}

/**
 * A plain-fetch reader of one Electric shape, ported from HumanLayer's
 * `ShapeReader`: it long-polls with Electric's offset, handle and cursor, and
 * starts again from a snapshot when Electric answers 409 or `must-refetch`.
 */
class ElectricReader {
  private handle: string | undefined;
  private offset = "-1";
  private cursor: string | undefined;
  private live = false;
  private columns: Record<string, ColumnType> = {};

  constructor(private readonly url: string, private readonly options: { fetch?: Fetch; liveTimeoutMs: number; fetchTimeoutMs: number }) {}

  /** True from a fresh start until the shape is first up to date: the messages are a snapshot, not news. */
  get snapshotting(): boolean { return !this.live; }

  reset(handle?: string): void {
    this.handle = handle; this.offset = "-1"; this.cursor = undefined; this.live = false;
  }

  /**
   * One request. Returns the row messages it brought, parsed, and whether the
   * shape is now up to date. A 409 restarts the shape and returns `restarted`.
   * Throws `ElectricFailure` on a transport or HTTP failure, with 401 named.
   */
  async poll(token: string, signal: AbortSignal): Promise<{ messages: ShapeMessage[]; upToDate: boolean; restarted: boolean }> {
    const url = new URL(this.url);
    url.searchParams.set("offset", this.offset);
    if (this.handle !== undefined) url.searchParams.set("handle", this.handle);
    if (this.live) {
      url.searchParams.set("live", "true");
      if (this.cursor !== undefined) url.searchParams.set("cursor", this.cursor);
    }
    const response = await request(url, token, signal, this.live ? this.options.liveTimeoutMs : this.options.fetchTimeoutMs, this.options.fetch);
    if (response.status === 409) {
      await response.body?.cancel();
      this.reset(response.headers.get("electric-handle") ?? undefined);
      return { messages: [], upToDate: false, restarted: true };
    }
    if (response.status < 200 || response.status > 299) {
      await response.body?.cancel();
      throw new ElectricFailure(`${url.pathname} answered HTTP ${response.status}`, response.status);
    }
    const schema = response.headers.get("electric-schema");
    if (schema !== null) {
      try { this.columns = JSON.parse(schema) as Record<string, ColumnType>; }
      catch { throw new HumanLayerError("contract_mismatch", `${url.pathname} sent an electric-schema header Beep Boop cannot read`); }
    }
    let text: string;
    try { text = response.status === 204 ? "[]" : await response.text(); }
    catch { signal.throwIfAborted(); throw new ElectricFailure(`${url.pathname} stopped answering mid-reply`); }
    if (Buffer.byteLength(text) > REPLY_LIMIT_BYTES) throw new HumanLayerError("contract_mismatch", `${url.pathname} replied with more than 16 MiB`);
    let body: unknown;
    try { body = text.length === 0 ? [] : JSON.parse(text); } catch { body = undefined; }
    if (!Check(ShapeMessages, body)) throw new HumanLayerError("contract_mismatch", `${url.pathname} did not answer with Electric messages: ${mismatch(ShapeMessages, body)}`);
    this.handle = response.headers.get("electric-handle") ?? this.handle;
    this.offset = response.headers.get("electric-offset") ?? this.offset;
    this.cursor = response.headers.get("electric-cursor") ?? this.cursor;
    const messages: ShapeMessage[] = [];
    let upToDate = false;
    for (const message of body) {
      const control = message.headers?.control;
      if (control === "up-to-date") { this.live = true; upToDate = true; continue; }
      if (control === "must-refetch") {
        this.reset();
        return { messages: [], upToDate: false, restarted: true };
      }
      if (message.headers?.operation === undefined || message.value === undefined) continue;
      let value: Record<string, unknown>;
      try { value = Object.fromEntries(Object.entries(message.value).map(([column, raw]) => [column, parseValue(raw, this.columns[column])])); }
      catch { throw new HumanLayerError("contract_mismatch", `${url.pathname} sent a JSON column Beep Boop cannot read`); }
      messages.push({ ...message, value });
    }
    return { messages, upToDate, restarted: false };
  }
}

async function request(url: URL, token: string, signal: AbortSignal, timeoutMs: number, fetcher: Fetch | undefined): Promise<Response> {
  try {
    return await (fetcher ?? fetch)(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
  } catch (error) {
    signal.throwIfAborted();
    throw new ElectricFailure(`${url.origin} did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sameRow(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right); }

/**
 * One followed table. `next()` waits for and returns the next changes to its
 * rows: from Electric's long-poll while it answers, and from `sync.v2.*`
 * every 10 s after three Electric failures in a row, until three healthy
 * Electric answers in a row bring it back. Only transport and HTTP failures
 * count; a failure never throws out of `next()`, it shows in `health()`.
 * Rows are kept whole in memory and never written anywhere.
 */
export class ShapeFeed<N extends ShapeName> {
  private readonly spec: ShapeSpec;
  private readonly reader: ElectricReader;
  private readonly rows = new Map<string, ShapeRow<N>>();
  /** Keys a snapshot in progress has sent; the rest are deleted when it is up to date. */
  private snapshotKeys = new Set<string>();
  private mode: "electric" | "polling" = "electric";
  private errors = 0;
  private probes = 0;
  private lastPoll = Number.NEGATIVE_INFINITY;
  private state: FeedHealth = { state: "ok" };
  private ready = false;
  private read = Number.NEGATIVE_INFINITY;
  /** When the request that began the snapshot in progress was sent. */
  private snapshotSentAt: number | undefined;

  constructor(readonly name: N, private readonly options: FeedOptions) {
    this.spec = SHAPES[name];
    this.reader = new ElectricReader(options.syncOrigin + this.spec.path, { ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      liveTimeoutMs: options.liveTimeoutMs ?? 60_000, fetchTimeoutMs: options.fetchTimeoutMs ?? 20_000 });
  }

  health(): FeedHealth { return { ...this.state }; }
  /**
   * When the request behind the rows this feed last applied was sent: every
   * row is HumanLayer's as of at least then. It moves only when a read
   * succeeds and is applied, a 2xx Electric reply once the shape is live or
   * a completed poll, never on a failure, a restart or a read still under
   * way. A snapshot counts from its first request, since its earlier pages
   * may predate its last. A long-poll sent before some moment and answered
   * after it does not count as a read after that moment.
   */
  get readSince(): number { return this.read; }
  private now(): number { return (this.options.now ?? Date.now)(); }
  /** Each row as it stands now. */
  get current(): ReadonlyMap<string, ShapeRow<N>> { return this.rows; }
  /** Holds a whole first snapshot, from Electric or a poll. */
  get seeded(): boolean { return this.ready; }
  get polling(): boolean { return this.mode === "polling"; }

  async next(signal: AbortSignal): Promise<ShapeChange<ShapeRow<N>>[]> {
    try {
      return this.mode === "electric" ? await this.fromElectric(signal) : await this.fromPolling(signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HumanLayerError) {
        // A refresh that could not reach HumanLayer, or that it refused for a reason other than the sign-in.
        this.state = { state: error.kind === "auth_expired" || error.kind === "contract_mismatch" ? error.kind : "unreachable", detail: error.message };
        // A mismatch may be a reply changed mid-stream: start the next attempt from a snapshot.
        if (error.kind === "contract_mismatch") this.restart();
        const wake = this.options.wake?.();
        const woken = await sleep(this.options.retryMs ?? 15_000, undefined, { signal: wake === undefined ? signal : AbortSignal.any([signal, wake]) })
          .then(() => false, (reason: unknown) => { if (signal.aborted) throw reason; return true; });
        // Woken by a sign-in: try again now, so the health that comes back is the new attempt's and not the one the sign-in fixed.
        return woken ? this.next(signal) : [];
      }
      throw error;
    }
  }

  private restart(handle?: string): void {
    this.reader.reset(handle);
    this.snapshotKeys = new Set();
    this.snapshotSentAt = undefined;
  }

  /**
   * A feed only reads, and a read changes nothing in HumanLayer, so it does
   * not wait at the owner gate: a long-poll every few seconds per shape would
   * cost the failover authority a round each. Every call that acts does wait.
   */
  private async token(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return (await this.options.credentials.accessToken(signal)).token;
  }

  /** One Electric request, refreshing the sign-in once if the proxy refuses it. */
  private async electric(signal: AbortSignal) {
    try { return await this.reader.poll(await this.token(signal), signal); }
    catch (error) {
      if (!(error instanceof ElectricFailure) || error.status !== 401) throw error;
    }
    await this.options.credentials.refreshNow(signal);
    try { return await this.reader.poll(await this.token(signal), signal); }
    catch (error) {
      if (error instanceof ElectricFailure && error.status === 401) {
        throw new HumanLayerError("auth_expired", `${this.spec.path} refused this coordinator's sign-in; sign in again`, "UNAUTHORIZED");
      }
      throw error;
    }
  }

  private async fromElectric(signal: AbortSignal): Promise<ShapeChange<ShapeRow<N>>[]> {
    // The reader goes live inside the reply that ends a snapshot, so ask first.
    const snapshot = this.reader.snapshotting;
    const sentAt = this.now();
    let reply;
    try { reply = await this.electric(signal); }
    catch (error) {
      if (!(error instanceof ElectricFailure)) throw error;
      this.errors += 1;
      if (this.errors >= DEGRADE_AFTER_ERRORS) {
        this.mode = "polling"; this.probes = 0;
        this.state = { state: "degraded_polling", detail: error.message };
        return this.fromPolling(signal);
      }
      await sleep((this.options.errorBackoffMs ?? ((count) => Math.min(5_000, 1_000 * 2 ** (count - 1))))(this.errors), undefined, { signal });
      return [];
    }
    this.errors = 0;
    this.state = { state: "ok" };
    if (reply.restarted) { this.snapshotKeys = new Set(); this.snapshotSentAt = undefined; return []; }
    const changes: ShapeChange<ShapeRow<N>>[] = [];
    for (const message of reply.messages) {
      const change = this.applyMessage(message, snapshot);
      if (change !== undefined) changes.push(change);
    }
    if (snapshot) {
      this.snapshotSentAt ??= sentAt;
      if (reply.upToDate) {
        changes.push(...this.finishSnapshot());
        this.read = this.snapshotSentAt;
        this.snapshotSentAt = undefined;
      }
    } else {
      this.read = sentAt;
    }
    return changes;
  }

  /**
   * A snapshot that just became up to date deletes the rows it did not send
   * again: after a 409 or a spell of polling, those are rows that went away
   * while this feed was not following Electric's log.
   */
  private finishSnapshot(): ShapeChange<ShapeRow<N>>[] {
    const sent = this.snapshotKeys;
    this.snapshotKeys = new Set();
    this.ready = true;
    return this.removeExcept(sent);
  }

  private removeExcept(kept: ReadonlySet<string>): ShapeChange<ShapeRow<N>>[] {
    const removed: ShapeChange<ShapeRow<N>>[] = [];
    for (const [key, value] of this.rows) {
      if (kept.has(key)) continue;
      this.rows.delete(key);
      removed.push({ type: "delete", key, value });
    }
    return removed;
  }

  private keyOf(value: Record<string, unknown>): string | undefined {
    const parts = this.spec.key.map((column) => value[column]);
    return parts.every((part) => typeof part === "string" && part.length > 0) ? parts.join("/") : undefined;
  }

  private validated(value: unknown): ShapeRow<N> {
    if (!Check(this.spec.row, value)) {
      throw new HumanLayerError("contract_mismatch", `A ${this.spec.path} row does not match what Beep Boop reads: ${mismatch(this.spec.row, value)}`);
    }
    return value as ShapeRow<N>;
  }

  private applyMessage(message: ShapeMessage, snapshot: boolean): ShapeChange<ShapeRow<N>> | undefined {
    const value = message.value ?? {}, operation = message.headers?.operation;
    const key = this.keyOf(value);
    if (key === undefined) throw new HumanLayerError("contract_mismatch", `A ${this.spec.path} message names no ${this.spec.key.join(" and ")}`);
    const previous = this.rows.get(key);
    if (operation === "delete") {
      this.snapshotKeys.delete(key);
      if (previous === undefined) return undefined;
      this.rows.delete(key);
      return { type: "delete", key, value: previous };
    }
    if (operation !== "insert" && operation !== "update") return undefined;
    // An update carries only the columns that changed, so it needs the row it changes.
    if (operation === "update" && previous === undefined) return undefined;
    if (snapshot) this.snapshotKeys.add(key);
    // A snapshot resends a known row as an insert: whole, so it replaces it.
    const merged = this.validated(operation === "update" ? { ...previous, ...value } : value);
    if (previous !== undefined && sameRow(previous, merged)) return undefined;
    this.rows.set(key, merged);
    return previous === undefined ? { type: "insert", key, value: merged } : { type: "update", key, value: merged, previous };
  }

  private async fromPolling(signal: AbortSignal): Promise<ShapeChange<ShapeRow<N>>[]> {
    const interval = this.options.pollIntervalMs ?? POLL_INTERVAL_MS;
    const wait = this.lastPoll + interval - Date.now();
    if (wait > 0) await sleep(wait, undefined, { signal });
    this.lastPoll = Date.now();
    if (await this.probe(signal)) {
      this.probes += 1;
      if (this.probes >= RECOVER_AFTER_PROBES) {
        // Back on Electric from a fresh snapshot, which reconciles what the polls left.
        this.mode = "electric"; this.errors = 0; this.restart();
        this.state = { state: "ok" };
        return [];
      }
    } else {
      this.probes = 0;
    }
    let polled: Map<string, ShapeRow<N>>;
    const sentAt = this.now();
    try { polled = await this.pollRows(signal); }
    catch (error) {
      if (!(error instanceof HumanLayerError) || error.kind !== "unreachable" && error.kind !== "refused") throw error;
      this.state = { state: "unreachable", detail: error.message };
      return [];
    }
    this.state = { state: "degraded_polling", detail: `Electric is not answering ${this.spec.path}; polling ${this.spec.procedure} every ${Math.round(interval / 1000)} s` };
    const changes: ShapeChange<ShapeRow<N>>[] = [];
    for (const [key, value] of polled) {
      const previous = this.rows.get(key);
      if (previous !== undefined && sameRow(previous, value)) continue;
      this.rows.set(key, value);
      changes.push(previous === undefined ? { type: "insert", key, value } : { type: "update", key, value, previous });
    }
    changes.push(...this.removeExcept(new Set(polled.keys())));
    this.ready = true;
    this.read = sentAt;
    return changes;
  }

  /** One request Electric must answer with 2xx or 409; the rows it sends are not used. */
  private async probe(signal: AbortSignal): Promise<boolean> {
    try {
      const url = new URL(this.options.syncOrigin + this.spec.path);
      url.searchParams.set("offset", "-1");
      const response = await request(url, await this.token(signal), signal, this.options.fetchTimeoutMs ?? 20_000, this.options.fetch);
      await response.body?.cancel();
      return response.status >= 200 && response.status <= 299 || response.status === 409;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HumanLayerError && error.kind === "auth_expired") throw error;
      return false;
    }
  }

  /** Every row the procedure answers for this feed's filter, a page at a time. */
  private async pollRows(signal: AbortSignal): Promise<Map<string, ShapeRow<N>>> {
    const where = this.spec.poll(this.options.owner());
    const reply = Type.Object({ rows: Type.Array(this.spec.row) });
    const rows = new Map<string, ShapeRow<N>>();
    for (let offset = 0; ; offset += PAGE_ROWS) {
      const page = await this.options.rpc.call(this.spec.procedure, { ...(where === undefined ? {} : { where }), limit: PAGE_ROWS, offset }, reply, signal,
        { follow: true });
      for (const row of page.rows as ShapeRow<N>[]) {
        const key = this.keyOf(row as Record<string, unknown>);
        if (key !== undefined) rows.set(key, row);
      }
      if (page.rows.length < PAGE_ROWS) return rows;
    }
  }
}
