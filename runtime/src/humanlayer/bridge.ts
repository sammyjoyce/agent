import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type Harness } from "@earendil-works/pi-durable";
import type { ExternalWork } from "../active-work.js";
import type { OwnerGate } from "../failover/owner-gate.js";
import type { ActiveWorkItem } from "../generated/ActiveWorkItem.js";
import type { HumanLayerConfig } from "../generated/HumanLayerConfig.js";
import type { HumanLayerHandoff } from "../generated/HumanLayerHandoff.js";
import { UserNoticeEntry, type UserNoticeData } from "../transcript.js";
import { hostLabel, launchCodingTask, type LaunchIds, type LaunchOutcome, type LaunchRequest } from "./launches.js";
import { HumanLayerProjection, pullRequestOpened, REVIEWABLE_ARTIFACTS, type TaskState } from "./projection.js";
import { ArtifactReply, ArtifactRows, ArtifactUpsertReply, ContinueReply, HostRows, InterruptReply, ProjectsReply,
  PullRequestBranchesReply, SessionRows, TaskRows, type ArtifactRow, type SessionRow, type TaskRow } from "./rows.js";
import { HumanLayerError, HumanLayerRpc, type Fetch } from "./rpc.js";
import { HumanLayerSession, type DeviceSignIn, type Identity } from "./session.js";
import { SHAPE_NAMES, ShapeFeed, type FeedHealth, type FeedTiming, type ShapeName } from "./shapes.js";

/**
 * `auth_expired`: the user must sign in (the report carries the code while one waits).
 * `contract_mismatch`: a reply no longer matches `rows.ts`. `unreachable`: HumanLayer did not answer.
 * `degraded_polling`: Electric is down, so Active Work follows HumanLayer every 10 s instead of live.
 */
export type BridgeHealth = "ok" | "degraded_polling" | "auth_expired" | "contract_mismatch" | "unreachable";
export type HealthReport = { state: BridgeHealth; detail?: string; sign_in?: { url: string; code: string; expires_at: number } };
export type BridgeOptions = { gate?: OwnerGate | undefined; workosOrigin?: string; fetch?: Fetch; now?: () => number; retryDelayMs?: (attempt: number) => number;
  /** Where a Coding task runs when the request names no host; HumanLayer names a daemon's host by its hostname. */
  defaultHost?: string;
  /** How the followed shapes poll and back off; tests shorten them. */
  feeds?: FeedTiming };

export type TaskStatus = {
  task_id: string; name: string; workflow: string; archived: boolean; slack_notifications_muted: boolean; deep_link: string;
  /** What Active Work shows for it, or why it left. Read from the followed shapes; absent when they were not ready. */
  active_work?: { status: string; detail?: string; pending_approval_id?: string };
  sessions: { session_id: string; status: string; host: string | null; title: string | null; permissions_mode: string; error: string | null }[];
};
export type StatusReport = { status: "found"; tasks: TaskStatus[] } | { status: "not_found"; task_id: string };
export type ContinueIntent = "send" | "queue" | "interrupt_and_send";
export type ContinueReport = { status: "queued" | "continued" | "rejected" | "not_found"; task_id: string; session_id?: string; reason?: string };
export type InterruptReport = { status: "interrupted" | "not_running" | "not_found"; task_id: string; session_id?: string };
export type ArtifactSummary = { file_name: string; type?: string; updated_at: string };
export type ArtifactsReport =
  | { status: "found"; task_id: string; artifacts: ArtifactSummary[];
    shown?: { file_name: string; type?: string; content: string; truncated: boolean } | { file_name: string; type?: string; stored_as_file: true; deep_link: string } }
  | { status: "not_found"; task_id: string; file_name?: string };
export type UploadReport = { status: "uploaded"; task_id: string; artifact_id: string; file_name: string; created: boolean; deep_link: string }
  | { status: "not_found"; task_id: string }
  | { status: "refused"; task_id: string; file_name: string; reason: string };

const OPEN_TASK_LIMIT = 20;
/** HumanLayer's IDs are UUIDs; sync filters cast them, so anything else is answered here rather than refused there. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSIONS_PER_TASK = 5;
const ARTIFACTS_LISTED = 30;
/** What `coding_task_artifacts` shows of one artifact's text. */
export const ARTIFACT_TEXT_LIMIT = 48_000;
const PROJECTS_REFRESH_MS = 60_000;
const SEVERITY: Record<BridgeHealth, number> = { ok: 0, degraded_polling: 1, unreachable: 2, contract_mismatch: 3, auth_expired: 4 };
/** Session statuses HumanLayer can interrupt: the turn has started or is about to. */
const INTERRUPTIBLE = new Set(["launching", "running", "resuming", "needs_approval", "waiting_for_usage_limit"]);

function digest(value: string): string { return createHash("sha256").update(value).digest("hex").slice(0, 16); }

/** Where uploads go. `artifacts.upsert` replaces a task's file of the same name, frontmatter included, so uploads stay out of the RPI documents' way. */
export const UPLOADS_DIRECTORY = "uploads/";
/** The artifact name an upload gets: under `uploads/`, or undefined for a name that is not a plain relative path. */
export function uploadName(requested: string): string | undefined {
  const parts = requested.trim().replace(/^uploads\//, "").split("/");
  if (requested.trim().startsWith("/") || parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  return UPLOADS_DIRECTORY + parts.join("/");
}
function comparison(field: string, value: unknown, operator = "eq") { return { type: "comparison", field: [field], operator, value }; }
function iso(epoch: string | number): string { return new Date(Number(epoch)).toISOString(); }
function artifactType(artifact: ArtifactRow): string | undefined {
  const type = artifact.frontmatter?.type;
  return typeof type === "string" ? type : undefined;
}

/**
 * Beep Boop's link to HumanLayer: its own sign-in, the API client, the six
 * followed shapes and the health the user sees. Every call leaves this host
 * only after the owner gate, so a fenced owner never acts on HumanLayer; the
 * shapes' reads, which change nothing there, do not wait. Nothing HumanLayer
 * returns is stored in Pi; the rows live in the projection, and each start
 * reads them again. Only the notices the user was shown are durable.
 */
export class HumanLayerBridge implements ExternalWork {
  readonly config: HumanLayerConfig;
  readonly defaultHost: string;
  readonly session: HumanLayerSession;
  readonly rpc: HumanLayerRpc;
  readonly projection: HumanLayerProjection;
  private readonly feeds: { [N in ShapeName]: ShapeFeed<N> };
  private report: HealthReport = { state: "ok" };
  private readonly closing = new AbortController();
  /** Aborted when a sign-in completes, so signed-out feeds try again at once. */
  private nudge = new AbortController();
  private owner: string | undefined;
  private following = false;
  private readonly listeners = new Set<() => void>();
  private shown = "[]";
  private readingPullRequests = false;
  private readingProjects = false;
  private projectsReadAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly harness: Harness, handoff: HumanLayerHandoff, private readonly options: BridgeOptions = {}) {
    this.config = handoff.section;
    this.defaultHost = options.defaultHost ?? hostname();
    this.session = new HumanLayerSession(handoff.section, handoff.session_file, {
      ...(options.workosOrigin === undefined ? {} : { workosOrigin: options.workosOrigin }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }) });
    this.rpc = new HumanLayerRpc(handoff.section.api_origin, this.session, { gate: options.gate,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }) });
    this.projection = new HumanLayerProjection(handoff.section.app_origin);
    const feed = <N extends ShapeName>(name: N) => new ShapeFeed(name, { ...options.feeds, syncOrigin: handoff.section.sync_origin,
      credentials: this.session, rpc: this.rpc, owner: () => this.owner, wake: () => this.nudge.signal,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });
    this.feeds = { tasks: feed("tasks"), sessions: feed("sessions"), approvals: feed("approvals"), artifacts: feed("artifacts"),
      task_user_settings: feed("task_user_settings"), hosts: feed("hosts") };
  }

  private now(): number { return (this.options.now ?? Date.now)(); }

  /** The worst of the last call's outcome and every feed's; a waiting sign-in keeps its code. */
  health(): HealthReport {
    let worst: HealthReport = this.report;
    for (const name of SHAPE_NAMES) {
      const feed: FeedHealth = this.feeds[name].health();
      if (SEVERITY[feed.state] > SEVERITY[worst.state]) worst = { state: feed.state, ...(feed.detail === undefined ? {} : { detail: feed.detail }) };
    }
    return { ...worst, ...(worst.sign_in === undefined ? {} : { sign_in: { ...worst.sign_in } }) };
  }

  /** Combines a caller's cancellation with the bridge's own lifetime. */
  signal(caller?: AbortSignal): AbortSignal {
    return caller === undefined ? this.closing.signal : AbortSignal.any([caller, this.closing.signal]);
  }

  /**
   * Starts following HumanLayer. A coordinator without a saved sign-in starts
   * one at once and says so in Main; the shapes wait for it.
   */
  async start(): Promise<void> {
    this.follow();
    try {
      if (await this.session.identity() !== undefined) return;
    } catch (error) { this.record(error); }
    await this.signIn();
  }

  close(): void { this.closing.abort(new HumanLayerError("unreachable", "The coordinator is stopping")); }

  /** Whether the followed rows can answer for HumanLayer: tasks and sessions hold a whole first snapshot. */
  get ready(): boolean { return this.feeds.tasks.seeded && this.feeds.sessions.seeded; }

  /** The device sign-in code still waiting for the user, if one is and it has not expired. */
  private waitingSignIn(): HealthReport["sign_in"] {
    const signIn = this.report.sign_in;
    return signIn !== undefined && signIn.expires_at > this.now() ? signIn : undefined;
  }

  /** Active Work's HumanLayer rows, and a row asking for a sign-in while one is needed. */
  activeWork(): ActiveWorkItem[] {
    const rows = this.ready ? this.projection.activeWork(this.owner) : [];
    if (this.health().state === "auth_expired") {
      const signIn = this.waitingSignIn();
      rows.push({ id: "humanlayer:sign-in", conversation_id: "humanlayer:sign-in", title: "HumanLayer sign-in expired", status: "waiting_owner", is_job: false,
        detail: signIn === undefined ? "Ask Beep Boop for a new HumanLayer sign-in code" : `Open ${signIn.url} and confirm the code ${signIn.code}`,
        source: { type: "system_alert", kind: "humanlayer_auth_expired" } });
    }
    return rows;
  }

  /** Calls `changed` whenever `activeWork()` would return something different. */
  watch(changed: () => void): () => void {
    this.listeners.add(changed);
    return () => { this.listeners.delete(changed); };
  }

  private changed(): void {
    const shown = JSON.stringify(this.activeWork());
    if (shown === this.shown) return;
    this.shown = shown;
    for (const listener of this.listeners) {
      try { listener(); } catch (error) { console.error(`An Active Work watcher failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  /** One loop per shape, for the bridge's lifetime. */
  private follow(): void {
    if (this.following) return;
    this.following = true;
    for (const name of SHAPE_NAMES) void this.followShape(name);
  }

  private async followShape<N extends ShapeName>(name: N): Promise<void> {
    const feed = this.feeds[name], signal = this.closing.signal;
    while (!signal.aborted) {
      try { this.owner = (await this.session.identity())?.user_id ?? this.owner; } catch { /* The feed reports a sign-in it cannot read. */ }
      const before = feed.health().state;
      let changes;
      try { changes = await feed.next(signal); }
      catch (error) {
        if (signal.aborted) return;
        console.error(`HumanLayer ${name} stopped unexpectedly: ${error instanceof Error ? error.message : String(error)}`);
        await sleep(15_000, undefined, { signal }).catch(() => {});
        continue;
      }
      // A feed that just found the sign-in spent, with none waiting, asks for one. Shared with the other feeds and the tools.
      if (feed.health().state === "auth_expired" && before !== "auth_expired" && this.waitingSignIn() === undefined) void this.signIn();
      this.projection.apply(name, changes);
      this.settle();
    }
  }

  /** After any feed moves: fill in what the rows lack, and tell watchers. */
  private settle(): void {
    if (this.ready) { this.readPullRequests(); this.readProjects(); }
    this.changed();
  }

  /**
   * When a structured task's session goes idle, whether a pull request is open
   * decides if it stays in Active Work, and no shape carries pull requests. So
   * the bridge asks HumanLayer's branch listing then, one task at a time.
   */
  private readPullRequests(): void {
    if (this.readingPullRequests) return;
    const lookups = this.projection.pullRequestLookups(this.owner, this.now());
    if (lookups.length === 0) return;
    this.readingPullRequests = true;
    const signal = this.closing.signal;
    void (async () => {
      for (const lookup of lookups) {
        try {
          const reply = await this.rpc.call("integrations.github.pullRequests.listPullRequestBranches", { taskId: lookup.task_id }, PullRequestBranchesReply, signal);
          this.projection.recordPullRequests(lookup, { opened: pullRequestOpened(reply) }, this.now());
        } catch {
          if (signal.aborted) return;
          this.projection.recordPullRequests(lookup, "failed", this.now());
        }
      }
    })().finally(() => { this.readingPullRequests = false; if (!signal.aborted) this.changed(); });
  }

  /** Names the projects of shown tasks, at most once a minute while one is unknown. */
  private readProjects(): void {
    if (this.readingProjects || this.now() - this.projectsReadAt < PROJECTS_REFRESH_MS || this.projection.missingProjects(this.owner).length === 0) return;
    this.readingProjects = true;
    this.projectsReadAt = this.now();
    const signal = this.closing.signal;
    void (async () => {
      for (const archived of [false, true]) {
        this.projection.setProjects((await this.rpc.call("projects.v2.list", { archived }, ProjectsReply, signal)).projects);
      }
    })().catch(() => {}).finally(() => { this.readingProjects = false; if (!signal.aborted) this.changed(); });
  }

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
      this.changed();
      const minutes = Math.max(1, Math.round((signIn.expires_at - this.now()) / 60_000));
      await this.notice(`humanlayer:sign-in:${key}`, `HumanLayer needs a sign-in before Beep Boop can start Coding tasks. ` +
        `Open ${signIn.url} and confirm the code ${signIn.code}. The code expires in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
      // The report still shows this code, and not a newer one that reuses its text.
      const shown = () => this.report.sign_in?.code === signIn.code && this.report.sign_in.expires_at === signIn.expires_at;
      void signIn.completed.then(async () => {
        if (shown()) this.report = { state: "ok" };
        this.nudge.abort(); this.nudge = new AbortController();
        this.changed();
        await this.notice(`humanlayer:signed-in:${key}`, "Beep Boop is signed in to HumanLayer, so Coding tasks can start.");
      }, (error: unknown) => {
        // A code that expired or was refused is no code: the report drops it, so the next expiry asks for a new one.
        if (signal.aborted || !shown()) return;
        this.report = { state: "auth_expired", detail: error instanceof Error ? error.message : "The HumanLayer sign-in code was not confirmed" };
        this.changed();
      }).catch(() => { if (!signal.aborted) console.error("The HumanLayer sign-in notice could not be saved."); });
      return signIn;
    } catch (error) {
      if (!signal.aborted) { this.record(error); this.changed(); }
      return undefined;
    }
  }

  async launch(request: LaunchRequest, ids: LaunchIds, caller?: AbortSignal): Promise<LaunchOutcome> {
    return this.tracked(async (signal) => launchCodingTask(this.rpc, await this.identity(), request, ids, this.config.app_origin,
      this.now(), signal), caller);
  }

  /**
   * One task with its newest sessions, or the user's open tasks, most recently
   * changed first. From the followed shapes once they hold a snapshot, else
   * read from HumanLayer on the call.
   */
  async status(taskId: string | undefined, caller?: AbortSignal): Promise<StatusReport> {
    // Postgres refuses a non-UUID id with a 500, which would read as an outage.
    if (taskId !== undefined && !UUID.test(taskId.trim())) return { status: "not_found", task_id: taskId };
    if (this.ready) return this.statusFromProjection(taskId?.trim());
    return this.tracked(async (signal) => {
      const identity = await this.identity();
      const newest = [{ field: ["updated_at"], direction: "desc", nulls: "last" }];
      const tasks = await this.rpc.call("sync.v2.tasks", { where: taskId !== undefined ? comparison("id", taskId.trim()) : { type: "and", conditions: [
        comparison("archived", false), comparison("is_draft", false), comparison("resource_owner_user_id", identity.user_id)] },
      sorts: newest, limit: taskId === undefined ? OPEN_TASK_LIMIT : 1 }, TaskRows, signal);
      if (taskId !== undefined && tasks.rows.length === 0) return { status: "not_found", task_id: taskId };
      const ids = tasks.rows.map((task) => task.id);
      const sessions = ids.length === 0 ? [] : (await this.rpc.call("sync.v2.sessions",
        { where: comparison("task_id", ids, "in"), sorts: newest, limit: 1000 }, SessionRows, signal)).rows;
      const hosts = new Map((await this.rpc.call("sync.v2.onlineHosts", { limit: 1000 }, HostRows, signal)).rows.map((host) => [host.host_id, hostLabel(host)]));
      return { status: "found", tasks: tasks.rows.map((task) => this.taskStatus(task,
        sessions.filter((session) => session.task_id === task.id), (hostId) => hostId === null ? null : hosts.get(hostId) ?? hostId)) };
    }, caller);
  }

  private statusFromProjection(taskId: string | undefined): StatusReport {
    const byNewest = (left: TaskRow, right: TaskRow) => BigInt(right.updated_at) > BigInt(left.updated_at) ? 1 : BigInt(right.updated_at) < BigInt(left.updated_at) ? -1 : 0;
    const tasks = taskId === undefined ? this.projection.ownTasks(this.owner).sort(byNewest).slice(0, OPEN_TASK_LIMIT)
      : [this.projection.task(taskId)].filter((task) => task !== undefined);
    if (taskId !== undefined && tasks.length === 0) return { status: "not_found", task_id: taskId };
    return { status: "found", tasks: tasks.map((task) => ({ ...this.taskStatus(task, this.projection.sessionsOf(task.id),
      (hostId) => this.projection.hostLabel(hostId) ?? null), active_work: activeWorkOf(this.projection.state(task)) })) };
  }

  private taskStatus(task: TaskRow, sessions: readonly SessionRow[], host: (hostId: string | null) => string | null): TaskStatus {
    return { task_id: task.id, name: task.name, workflow: task.workflow_type, archived: task.archived,
      slack_notifications_muted: task.slack_notifications_muted, deep_link: this.deepLink(task.id),
      sessions: sessions.slice(0, SESSIONS_PER_TASK).map((session) => ({ session_id: session.id, status: session.status, host: host(session.host_id),
        title: session.title, permissions_mode: session.permissions_mode, error: session.error_message })) };
  }

  private deepLink(taskId: string): string { return `${this.config.app_origin}/tasks/${taskId}`; }

  /** A task's sessions that ran or will run, newest first: from the followed rows, or read on the call. */
  private async sessionsOf(taskId: string, signal: AbortSignal): Promise<SessionRow[]> {
    if (this.ready) return this.projection.sessionsOf(taskId);
    const { rows } = await this.rpc.call("sync.v2.sessions", { where: { type: "and", conditions: [comparison("task_id", taskId), comparison("archived", false)] },
      sorts: [{ field: ["created_at"], direction: "desc", nulls: "last" }], limit: 100 }, SessionRows, signal);
    return rows.filter((session) => session.status !== "draft");
  }

  /** Sends the user's words to the task's newest session; HumanLayer queues them while a turn runs. */
  async continueTask(request: { task_id: string; message: string; intent: ContinueIntent; session_id?: string | undefined },
    ids: { message_id: string; event_id: string }, caller?: AbortSignal): Promise<ContinueReport> {
    const taskId = request.task_id.trim();
    if (!UUID.test(taskId) || request.session_id !== undefined && !UUID.test(request.session_id.trim())) return { status: "not_found", task_id: request.task_id };
    return this.tracked(async (signal) => {
      const sessions = await this.sessionsOf(taskId, signal);
      const session = request.session_id === undefined ? sessions[0] : sessions.find((candidate) => candidate.id === request.session_id?.trim());
      if (session === undefined) return { status: "not_found", task_id: taskId };
      const reply = await this.rpc.call("sessions.v2.continue", { sessionId: session.id, messageId: ids.message_id, eventId: ids.event_id,
        text: request.message, intent: request.intent }, ContinueReply, signal);
      return reply.kind === "rejected" ? { status: "rejected", task_id: taskId, session_id: session.id, reason: reply.reason }
        : { status: reply.kind, task_id: taskId, session_id: session.id };
    }, caller);
  }

  /**
   * Stops the task's turning session, or the named one, and leaves it stopped.
   * It sends no `message`: HumanLayer queues one to deliver on the interrupt,
   * which resumes the session with it as a new prompt.
   */
  async interrupt(request: { task_id: string; session_id?: string | undefined }, caller?: AbortSignal): Promise<InterruptReport> {
    const taskId = request.task_id.trim();
    if (!UUID.test(taskId) || request.session_id !== undefined && !UUID.test(request.session_id.trim())) return { status: "not_found", task_id: request.task_id };
    return this.tracked(async (signal) => {
      const sessions = await this.sessionsOf(taskId, signal);
      if (sessions.length === 0) return { status: "not_found", task_id: taskId };
      const session = request.session_id === undefined ? sessions.find((candidate) => INTERRUPTIBLE.has(candidate.status))
        : sessions.find((candidate) => candidate.id === request.session_id?.trim());
      if (session === undefined) return { status: request.session_id === undefined ? "not_running" : "not_found", task_id: taskId };
      if (!INTERRUPTIBLE.has(session.status)) return { status: "not_running", task_id: taskId, session_id: session.id };
      await this.rpc.call("sessions.interrupt", { sessionId: session.id }, InterruptReply, signal);
      return { status: "interrupted", task_id: taskId, session_id: session.id };
    }, caller);
  }

  /**
   * A task's artifacts, newest first, with the text of one: the named file,
   * else the newest RPI document, else the newest artifact.
   */
  async artifacts(request: { task_id: string; file_name?: string | undefined }, caller?: AbortSignal): Promise<ArtifactsReport> {
    const taskId = request.task_id.trim();
    if (!UUID.test(taskId)) return { status: "not_found", task_id: request.task_id };
    return this.tracked(async (signal) => {
      let rows: ArtifactRow[];
      if (this.ready && this.feeds.artifacts.seeded) {
        if (this.projection.task(taskId) === undefined) return { status: "not_found", task_id: taskId };
        rows = this.projection.artifactsOf(taskId);
      } else {
        rows = (await this.rpc.call("sync.v2.artifactsMetadata", { where: { type: "and", conditions: [comparison("task_id", taskId), comparison("is_deleted", false)] },
          sorts: [{ field: ["last_updated_at"], direction: "desc", nulls: "last" }], limit: 500 }, ArtifactRows, signal)).rows;
      }
      const listed = rows.slice(0, ARTIFACTS_LISTED).map((artifact) => {
        const type = artifactType(artifact);
        return { file_name: artifact.file_name, ...(type === undefined ? {} : { type }), updated_at: iso(artifact.last_updated_at) };
      });
      const wanted = request.file_name?.trim();
      const chosen = wanted !== undefined ? rows.find((artifact) => artifact.file_name === wanted)
        : rows.find((artifact) => REVIEWABLE_ARTIFACTS[artifactType(artifact) ?? ""] !== undefined) ?? rows[0];
      if (wanted !== undefined && chosen === undefined) return { status: "not_found", task_id: taskId, file_name: wanted };
      if (chosen === undefined) return { status: "found", task_id: taskId, artifacts: listed };
      const type = artifactType(chosen);
      const reply = await this.rpc.call("artifacts.get", { taskId, fileName: chosen.file_name }, ArtifactReply, signal);
      const shown = reply.storageType === "s3"
        ? { file_name: chosen.file_name, ...(type === undefined ? {} : { type }), stored_as_file: true as const, deep_link: this.deepLink(taskId) }
        : { file_name: chosen.file_name, ...(type === undefined ? {} : { type }), content: reply.content.slice(0, ARTIFACT_TEXT_LIMIT),
          truncated: reply.content.length > ARTIFACT_TEXT_LIMIT };
      return { status: "found", task_id: taskId, artifacts: listed, shown };
    }, caller);
  }

  /** Saves text as an artifact of the task, where its sessions read it. */
  async upload(request: { task_id: string; file_name: string; content: string }, artifactId: string, caller?: AbortSignal): Promise<UploadReport> {
    const taskId = request.task_id.trim();
    if (!UUID.test(taskId)) return { status: "not_found", task_id: request.task_id };
    const fileName = uploadName(request.file_name);
    if (fileName === undefined) return { status: "refused", task_id: taskId, file_name: request.file_name, reason: "A file name is a relative path without . or .. parts" };
    return this.tracked(async (signal) => {
      const reply = await this.rpc.call("artifacts.upsert", { id: artifactId, taskId, fileName, content: request.content }, ArtifactUpsertReply, signal);
      return { status: "uploaded", task_id: taskId, artifact_id: reply.artifactId, file_name: fileName, created: reply.created, deep_link: this.deepLink(taskId) };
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
      if (this.report.state !== "ok") { this.report = { state: "ok" }; this.changed(); }
      return value;
    } catch (error) {
      this.record(error);
      this.changed();
      throw error;
    }
  }

  /** A refusal of one request says nothing about the link, so only the other kinds change health. */
  private record(error: unknown): void {
    if (!(error instanceof HumanLayerError) || error.kind === "refused") return;
    if (error.kind === "auth_expired" && this.report.state === "auth_expired" && this.waitingSignIn() !== undefined) return;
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

function activeWorkOf(state: TaskState): NonNullable<TaskStatus["active_work"]> {
  switch (state.status) {
    case "no_session": return { status: "no_session" };
    case "done": return { status: "done", detail: state.reason === "idle" ? "Idle with nothing waiting on the owner" : "A pull request is open" };
    default: return { status: state.status, ...(state.detail === undefined ? {} : { detail: state.detail }),
      ...(state.pending_approval_id === undefined ? {} : { pending_approval_id: state.pending_approval_id }) };
  }
}
