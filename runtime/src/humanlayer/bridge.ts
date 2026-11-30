import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type Harness } from "@earendil-works/pi-durable";
import type { OwnerGate } from "../failover/owner-gate.js";
import type { HumanLayerConfig } from "../generated/HumanLayerConfig.js";
import type { HumanLayerHandoff } from "../generated/HumanLayerHandoff.js";
import { UserNoticeEntry, type UserNoticeData } from "../transcript.js";
import { hostLabel, launchCodingTask, type LaunchIds, type LaunchOutcome, type LaunchRequest } from "./launches.js";
import { HostRows, SessionRows, TaskRows } from "./rows.js";
import { HumanLayerError, HumanLayerRpc, type Fetch } from "./rpc.js";
import { HumanLayerSession, type DeviceSignIn, type Identity } from "./session.js";

/**
 * `auth_expired`: the user must sign in (the report carries the code while one waits).
 * `contract_mismatch`: a reply no longer matches `rows.ts`. `unreachable`: HumanLayer did not answer.
 */
export type BridgeHealth = "ok" | "auth_expired" | "contract_mismatch" | "unreachable";
export type HealthReport = { state: BridgeHealth; detail?: string; sign_in?: { url: string; code: string; expires_at: number } };
export type BridgeOptions = { gate?: OwnerGate | undefined; workosOrigin?: string; fetch?: Fetch; now?: () => number; retryDelayMs?: (attempt: number) => number;
  /** Where a Coding task runs when the request names no host; HumanLayer names a daemon's host by its hostname. */
  defaultHost?: string };

export type TaskStatus = {
  task_id: string; name: string; workflow: string; archived: boolean; slack_notifications_muted: boolean; deep_link: string;
  sessions: { session_id: string; status: string; host: string | null; title: string | null; permissions_mode: string; error: string | null }[];
};
export type StatusReport = { status: "found"; tasks: TaskStatus[] } | { status: "not_found"; task_id: string };

const OPEN_TASK_LIMIT = 20;
/** HumanLayer's IDs are UUIDs; sync filters cast them, so anything else is answered here rather than refused there. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSIONS_PER_TASK = 5;

function digest(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 16); }

/**
 * Beep Boop's link to HumanLayer: its own sign-in, the API client and the
 * health the user sees. Every request leaves this host only after the owner gate,
 * so a standby never acts on HumanLayer. Nothing HumanLayer returns is stored
 * in Pi; only the notices the user was shown are durable.
 */
export class HumanLayerBridge {
  readonly config: HumanLayerConfig;
  readonly defaultHost: string;
  readonly session: HumanLayerSession;
  readonly rpc: HumanLayerRpc;
  private report: HealthReport = { state: "ok" };
  private readonly closing = new AbortController();

  constructor(private readonly harness: Harness, handoff: HumanLayerHandoff, private readonly options: BridgeOptions = {}) {
    this.config = handoff.section;
    this.defaultHost = options.defaultHost ?? hostname();
    this.session = new HumanLayerSession(handoff.section, handoff.session_file, {
      ...(options.workosOrigin === undefined ? {} : { workosOrigin: options.workosOrigin }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }) });
    this.rpc = new HumanLayerRpc(handoff.section.api_origin, this.session, { gate: options.gate,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }) });
  }

  health(): HealthReport { return { ...this.report, ...(this.report.sign_in === undefined ? {} : { sign_in: { ...this.report.sign_in } }) }; }

  /** Combines a caller's cancellation with the bridge's own lifetime. */
  signal(caller?: AbortSignal): AbortSignal {
    return caller === undefined ? this.closing.signal : AbortSignal.any([caller, this.closing.signal]);
  }

  /** A coordinator without a saved sign-in starts one at once and says so in Main. */
  async start(): Promise<void> {
    try {
      if (await this.session.identity() !== undefined) return;
    } catch (error) { this.record(error); }
    await this.signIn();
  }

  close(): void { this.closing.abort(new HumanLayerError("unreachable", "The coordinator is stopping")); }

  /**
   * Starts a device sign-in, or finds the one still waiting, and posts its URL
   * and code in Main once per code. When the user confirms it, the session file is
   * written and Main says so.
   */
  async signIn(): Promise<DeviceSignIn | undefined> {
    const signal = this.closing.signal;
    try {
      await this.options.gate?.fresh(signal);
      const signIn = await this.session.beginDeviceSignIn(signal);
      const key = digest(`${signIn.code}\n${signIn.expires_at}`);
      this.report = { state: "auth_expired", detail: "Beep Boop needs a HumanLayer sign-in",
        sign_in: { url: signIn.url, code: signIn.code, expires_at: signIn.expires_at } };
      const minutes = Math.max(1, Math.round((signIn.expires_at - (this.options.now ?? Date.now)()) / 60_000));
      await this.notice(`humanlayer:sign-in:${key}`, `HumanLayer needs a sign-in before Beep Boop can start Coding tasks. ` +
        `Open ${signIn.url} and confirm the code ${signIn.code}. The code expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
      void signIn.completed.then(async () => {
        if (this.report.sign_in?.code === signIn.code) this.report = { state: "ok" };
        await this.notice(`humanlayer:signed-in:${key}`, "Beep Boop is signed in to HumanLayer, so Coding tasks can start.");
      }, (error: unknown) => {
        if (!signal.aborted && this.report.sign_in?.code === signIn.code) this.record(error);
      }).catch(() => { if (!signal.aborted) console.error("The HumanLayer sign-in notice could not be saved."); });
      return signIn;
    } catch (error) {
      if (!signal.aborted) this.record(error);
      return undefined;
    }
  }

  async launch(request: LaunchRequest, ids: LaunchIds, caller?: AbortSignal): Promise<LaunchOutcome> {
    return this.tracked(async (signal) => launchCodingTask(this.rpc, await this.identity(), request, ids, this.config.app_origin,
      (this.options.now ?? Date.now)(), signal), caller);
  }

  /** One task with its newest sessions, or the user's open tasks, most recently changed first. Read on each call. */
  async status(taskId: string | undefined, caller?: AbortSignal): Promise<StatusReport> {
    // Postgres refuses a non-UUID id with a 500, which would read as an outage.
    if (taskId !== undefined && !UUID.test(taskId.trim())) return { status: "not_found", task_id: taskId };
    return this.tracked(async (signal) => {
      const identity = await this.identity();
      const comparison = (field: string, value: unknown, operator = "eq") => ({ type: "comparison", field: [field], operator, value });
      const newest = [{ field: ["updated_at"], direction: "desc", nulls: "last" }];
      const tasks = await this.rpc.call("sync.v2.tasks", { where: taskId !== undefined ? comparison("id", taskId.trim()) : { type: "and", conditions: [
        comparison("archived", false), comparison("is_draft", false), comparison("resource_owner_user_id", identity.user_id)] },
      sorts: newest, limit: taskId === undefined ? OPEN_TASK_LIMIT : 1 }, TaskRows, signal);
      if (taskId !== undefined && tasks.rows.length === 0) return { status: "not_found", task_id: taskId };
      const ids = tasks.rows.map((task) => task.id);
      const sessions = ids.length === 0 ? [] : (await this.rpc.call("sync.v2.sessions",
        { where: comparison("task_id", ids, "in"), sorts: newest, limit: 1000 }, SessionRows, signal)).rows;
      const hosts = new Map((await this.rpc.call("sync.v2.onlineHosts", { limit: 1000 }, HostRows, signal)).rows.map((host) => [host.host_id, hostLabel(host)]));
      return { status: "found", tasks: tasks.rows.map((task) => ({
        task_id: task.id, name: task.name, workflow: task.workflow_type, archived: task.archived,
        slack_notifications_muted: task.slack_notifications_muted, deep_link: `${this.config.app_origin}/tasks/${task.id}`,
        sessions: sessions.filter((session) => session.task_id === task.id).slice(0, SESSIONS_PER_TASK).map((session) => ({
          session_id: session.id, status: session.status, host: session.host_id === null ? null : hosts.get(session.host_id) ?? session.host_id,
          title: session.title, permissions_mode: session.permissions_mode, error: session.error_message })),
      })) };
    }, caller);
  }

  private async identity(): Promise<Identity> {
    const identity = await this.session.identity();
    if (identity === undefined) throw new HumanLayerError("auth_expired", "Beep Boop is not signed in to HumanLayer");
    return identity;
  }

  private async tracked<T>(operation: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
    try {
      const value = await operation(this.signal(caller));
      this.report = { state: "ok" };
      return value;
    } catch (error) {
      this.record(error);
      throw error;
    }
  }

  /** A refusal of one request says nothing about the link, so only the other kinds change health. */
  private record(error: unknown): void {
    if (!(error instanceof HumanLayerError) || error.kind === "refused") return;
    if (error.kind === "auth_expired" && this.report.state === "auth_expired" && this.report.sign_in !== undefined) return;
    this.report = { state: error.kind, detail: error.message };
  }

  /** A display-only notice in Main, written at most once per `requestId`. Main's notices are what Beep Boop pushes. */
  private async notice(requestId: string, text: string): Promise<void> {
    await this.harness.root(BACKGROUND_CONTEXT);
    const source = { provider: "humanlayer", account: new URL(this.config.api_origin).host, thread_id: "sign-in", title: "HumanLayer sign-in" };
    const data: UserNoticeData = { task_id: null, source_conversation_id: "humanlayer", source_entry_id: requestId, text,
      notice_details: { source_conversation_id: "humanlayer", source_entry_id: requestId, sources: [source] } };
    await this.harness.commit(async (tx) => {
      if (await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId) !== undefined) return;
      const entry = await tx.appendEntry(UserNoticeEntry, ROOT_CONVERSATION_ID, { data });
      await tx.createSubmission({ type: "write", status: "done", conversationId: ROOT_CONVERSATION_ID, requestId, entry: entry.id });
    }, BACKGROUND_CONTEXT);
  }
}
