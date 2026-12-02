import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ConversationId, type EntryRecord, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { humanLayerApprovalAdapter, settledElsewhere, type ApprovalArgs, type ApprovalState } from "../actions/adapters/humanlayer-approval.js";
import { ActionEngine } from "../actions/engine.js";
import { ActionLedger, proposalKey, type LedgerRecord, type NoticeRef } from "../actions/ledger.js";
import { approvalCommand, CARPLAY_MERGE_REFUSAL, carPlayPermissionsRefusal, deviceOf, firstHumanInputAfter } from "../actions/policy.js";
import type { ExternalWork } from "../active-work.js";
import type { OwnerGate } from "../failover/owner-gate.js";
import type { ActiveWorkItem } from "../generated/ActiveWorkItem.js";
import type { HumanLayerConfig } from "../generated/HumanLayerConfig.js";
import type { HumanLayerHandoff } from "../generated/HumanLayerHandoff.js";
import type { InputOrigin } from "../generated/InputOrigin.js";
import { nativeConversationId } from "../tasks.js";
import { UserNoticeEntry, type UserNoticeData } from "../transcript.js";
import { hostLabel, launchCodingTask, type LaunchIds, type LaunchOutcome, type LaunchRequest } from "./launches.js";
import { HumanLayerProjection, pullRequestOpened, REVIEWABLE_ARTIFACTS, type AnnounceScope, type TaskState, type Transition } from "./projection.js";
import { ApprovalRows, ArtifactReply, ArtifactRows, ArtifactUpsertReply, ContinueReply, HostRows, InterruptReply, MergeBranchesReply, MutatePullRequestReply,
  ProjectsReply, PullRequestBranchesReply, ResolveApprovalReply, SessionRows, TaskRows, UpdateSessionReply, type ApprovalRow, type ArtifactRow,
  type MergeablePullRequest, type MergeMethod, type SessionRow, type TaskRow } from "./rows.js";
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
  feeds?: FeedTiming;
  /**
   * The action engine approval cards run through, and its ledger, where
   * announcements and human acts are recorded. The coordinator shares one
   * with its other announcers and with card taps; absent, the bridge makes its own.
   */
  actions?: ActionEngine };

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

/** The turn a human-gated call came from: who started it, from where, and the input entry that started it. */
export type HumanTurn = { origin: InputOrigin; conversation_id: string; call_id: string; input_entry_id: number };
/** What the audit stamp says: the ledger record, and where the person who acted was. */
export type Provenance = { audit_id: string; origin: InputOrigin; device: string };
export type ApprovalDecision = "approve" | "deny";
export type PendingApprovalSummary = { approval_id: string; task_id: string; task: string; tool: string; command: string };
/** Nothing happened: Beep Boop showed the user what this would do, and acts only once their next message confirms it. */
type AwaitingConfirmation = { status: "confirm_next_message"; message: string };
type ProposalRefused = { status: "proposal_refused"; proposal_id: string; reason: string };
export type ApprovalReport =
  | ({ status: "approved" | "denied"; approval_id: string; task_id: string; task: string; tool: string; command: string; deep_link: string } & Provenance)
  | ({ approval_id: string; task_id: string; task: string; tool: string; command: string } & AwaitingConfirmation)
  | { status: "needs_choice"; reason: "several_pending" | "carplay_needs_id"; question: string; pending: PendingApprovalSummary[] }
  | { status: "none_pending"; task_id?: string }
  | { status: "not_pending"; approval_id: string; reason: string }
  | { status: "refused"; approval_id: string; tool: string; command: string; reason: string }
  /** Nothing is known to have changed: HumanLayer did not take the answer, or its outcome is unknown; `reason` says which. */
  | { status: "not_answered"; approval_id: string; reason: string };
/** A merge as proposed and as done: the pull request at exactly this head, by this method. */
type MergeSpec = { task_id: string; task: string; repository: string; branch: string; number: number; title: string; url: string; head_sha: string; method: MergeMethod };
export type MergeReport =
  | ({ status: "merged" | "not_merged" | "unknown"; reason?: string } & Omit<MergeSpec, "task" | "title" | "branch"> & Provenance)
  | ({ proposal_id: string; expires_at: string } & Omit<MergeSpec, "branch"> & AwaitingConfirmation)
  | { status: "needs_choice"; task_id: string; question: string; pull_requests: { repository: string; number: number; title: string; url: string }[] }
  | { status: "no_open_pull_request"; task_id: string }
  | { status: "not_found"; task_id: string; number?: number }
  | { status: "refused"; task_id: string; number?: number; url?: string; reason: string }
  | ProposalRefused;
export type PermissionsMode = "default" | "accept_edits" | "auto" | "bypass";
/** A permission change as proposed and as done. */
type PermissionsSpec = { task_id: string; task: string; session_id: string; mode: PermissionsMode; previous_mode: string };
export type PermissionsReport =
  | ({ status: "updated"; task_id: string; session_id: string; mode: PermissionsMode; previous_mode: string; pending_approvals: number } & Provenance)
  | ({ proposal_id: string; expires_at: string; pending_approvals: number } & PermissionsSpec & AwaitingConfirmation)
  | { status: "not_found"; task_id: string; session_id?: string }
  | { status: "refused"; task_id: string; mode: PermissionsMode; reason: string }
  | ProposalRefused;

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
/** The tables the announcement and push-hold rules read; until each holds a whole snapshot, nothing is news. */
const ANNOUNCED_SHAPES = ["tasks", "sessions", "approvals", "artifacts", "task_user_settings"] as const satisfies readonly ShapeName[];
/** The ledger's announcer name for HumanLayer's horizon, and the prefix of its keys. */
const ANNOUNCER = "humanlayer";
/** A command longer than this is cut in a notice, which says so and links to HumanLayer. */
const NOTICE_COMMAND_LIMIT = 2_000;
const PENDING_APPROVAL_LIMIT = 1_000;
/** A proposal lapses this long after Beep Boop shows it. */
export const PROPOSAL_TTL_MS = 10 * 60_000;
/**
 * How long a HumanLayer focus stamp holds a task's pushes. HumanLayer's
 * window stamps one every 30 s while it shows the task visible and focused,
 * so one missed stamp still holds, and a minute after the user looks away
 * pushes resume.
 */
export const FOCUS_HOLD_MS = 60_000;
/** What a proposal's result tells the model to do. */
const CONFIRM_NEXT_MESSAGE = "Nothing has changed yet. Beep Boop showed the user exactly what this does. Ask them to confirm it in their next message; " +
  "if they do, call this tool again with proposal_id. Any other reply cancels it, and it lapses in 10 minutes.";
/** What a permission mode does, as a proposal tells the user. */
const MODE_EFFECT: Readonly<Record<PermissionsMode, string>> = {
  default: "asks before most tools",
  accept_edits: "runs file edits without asking and approves waiting file edits",
  auto: "lets the coding agent decide when to ask",
  bypass: "runs every tool without asking and approves every waiting approval",
};
/** GitHub's merge state when the merge box refuses: conflicts, or missing checks or reviews. */
const UNMERGEABLE: Readonly<Record<string, string>> = {
  DIRTY: "The branch has conflicts with its base; resolve them first",
  BLOCKED: "Required checks or reviews are missing",
};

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
  readonly ledger: ActionLedger;
  readonly actions: ActionEngine;
  /**
   * Approval cards HumanLayer's rows may still settle, by approval ID: those
   * waiting on a decision, and those that failed with an unknown outcome,
   * with when they did. Undefined until read.
   */
  private unsettledCards: Map<string, UnsettledCard> | undefined;
  /** Cards whose approval is being read directly now, so a batch asks once. */
  private readonly asking = new Set<string>();
  /** When this coordinator first followed HumanLayer, from the ledger; nothing is announced until it is read. */
  private since: number | undefined;
  /** Transition keys being announced now, so two feeds that find the same one publish it once. */
  private readonly announcing = new Set<string>();

  constructor(readonly harness: Harness, handoff: HumanLayerHandoff, private readonly options: BridgeOptions = {}) {
    this.config = handoff.section;
    this.actions = options.actions ?? new ActionEngine(new ActionLedger(harness, options.now), options.now);
    this.ledger = this.actions.ledger;
    this.actions.register(humanLayerApprovalAdapter({
      ready: (signal) => this.tracked((tracked) => this.readyToSend(tracked), signal),
      resolve: async (approvalId, decision, comment, signal) => {
        await this.tracked((tracked) => this.rpc.call("approvals.resolve", { approvalId, decision, comment }, ResolveApprovalReply, tracked), signal);
      },
      state: (approvalId, signal) => this.approvalState(approvalId, signal),
      refusedOutright: (error) => error instanceof HumanLayerError && error.kind === "refused" ? (error.code === "NOT_FOUND" ? "not_found" : "refused") : undefined,
    }));
    this.actions.watch((record) => this.cardChanged(record));
    this.defaultHost = options.defaultHost ?? hostname();
    this.session = new HumanLayerSession(handoff.section, handoff.session_file, {
      ...(options.workosOrigin === undefined ? {} : { workosOrigin: options.workosOrigin }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }) });
    this.rpc = new HumanLayerRpc(handoff.section.api_origin, this.session, { gate: options.gate,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }) });
    this.projection = new HumanLayerProjection(handoff.section.app_origin);
    const feed = <N extends ShapeName>(name: N) => new ShapeFeed(name, { ...options.feeds, syncOrigin: handoff.section.sync_origin,
      credentials: this.session, rpc: this.rpc, owner: () => this.owner, wake: () => this.nudge.signal, now: () => this.now(),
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
    void this.readHorizon();
    void this.readWaitingCards();
    try {
      if (await this.session.identity() !== undefined) return;
    } catch (error) { this.record(error); }
    await this.signIn();
  }

  /** Reads, or on the first start writes, when this coordinator began following HumanLayer, then announces what is news since. */
  private async readHorizon(): Promise<void> {
    try {
      this.since = await this.ledger.horizon(ANNOUNCER);
      this.announce();
    } catch (error) {
      if (!this.closing.signal.aborted) console.error(`HumanLayer notices are off: the action ledger could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  close(): void { this.closing.abort(new HumanLayerError("unreachable", "The coordinator is stopping")); }

  /** Reads the approval cards HumanLayer may still settle, then settles any it has answered since. */
  private async readWaitingCards(): Promise<void> {
    try {
      const unsettled = new Map<string, UnsettledCard>();
      for (const record of await this.actions.unsettled("humanlayer_approval")) {
        const card = unsettledCard(record);
        if (card !== undefined) unsettled.set(card.approval_id, card);
      }
      // Cards that changed while this read ran are already in the map the watcher keeps.
      for (const [approvalId, card] of this.unsettledCards ?? []) unsettled.set(approvalId, card);
      this.unsettledCards = unsettled;
      this.settleCards();
    } catch (error) {
      if (!this.closing.signal.aborted) console.error(`Approval cards will not follow HumanLayer: the action ledger could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Keeps the unsettled approval cards in step with the engine's changes. */
  private cardChanged(record: LedgerRecord): void {
    const approvalId = record.action?.args.approval_id;
    if (record.action?.kind !== "humanlayer_approval" || typeof approvalId !== "string") return;
    const unsettled = this.unsettledCards ??= new Map();
    const card = unsettledCard(record);
    if (card === undefined) unsettled.delete(approvalId); else unsettled.set(approvalId, card);
  }

  /**
   * HumanLayer's rows settle approval cards, so a card turns without a tap.
   * A waiting card follows an answer given in HumanLayer's own window, by its
   * sweeper, or a row that went away. A failed card, whose answer's outcome
   * was unknown, follows only rows from a read sent after it failed: still
   * pending means the answer never landed, so the card waits for a decision
   * again; answered means it ends to match. A card whose approval the
   * followed rows lack is asked about directly, since a feed degraded to
   * polling reads pending approvals only. Only once the approvals hold a
   * whole snapshot: before that, a missing row is not yet read.
   */
  private settleCards(): void {
    const unsettled = this.unsettledCards;
    if (unsettled === undefined || unsettled.size === 0 || !this.feeds.approvals.seeded) return;
    for (const card of unsettled.values()) {
      if (card.state === "failed" && !(this.feeds.approvals.readSince > card.since)) continue;
      void this.settleCard(card, this.projection.approval(card.approval_id)).catch((error: unknown) => {
        if (!this.closing.signal.aborted) console.error(`An approval card could not follow HumanLayer: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private async settleCard(card: UnsettledCard, row: ApprovalRow | undefined): Promise<void> {
    let now: ApprovalState;
    if (row !== undefined) {
      now = { status: row.status === "pending" ? "pending" : row.status === "approved" ? "approved" : "denied", comment: row.comment ?? null };
    } else {
      if (this.asking.has(card.audit_id)) return;
      this.asking.add(card.audit_id);
      // Sent now, so after the card failed; a failed read leaves the card for the next batch.
      try { now = await this.approvalState(card.approval_id, this.closing.signal); }
      catch { return; }
      finally { this.asking.delete(card.audit_id); }
    }
    if (card.state === "paused") {
      const outcome = settledElsewhere(now.status);
      if (outcome !== undefined) await this.actions.settle(card.audit_id, outcome);
      return;
    }
    const ours = now.comment?.includes(card.audit_id) === true;
    // A pending row is proof only when it carries no answer of this card's.
    if (now.status !== "pending" || !ours) await this.actions.reconcile(card.audit_id, failedCardOutcome(now.status, ours));
  }

  /** What HumanLayer holds for one approval now, read on the call. */
  private async approvalState(approvalId: string, signal: AbortSignal): Promise<ApprovalState> {
    const { rows } = await this.rpc.call("sync.v2.approvals", { where: comparison("id", approvalId), limit: 1 }, ApprovalRows, this.signal(signal), { follow: true });
    const [row] = rows;
    if (row === undefined) return { status: "gone" };
    return { status: row.status === "pending" ? "pending" : row.status === "approved" ? "approved" : "denied", comment: row.comment ?? null };
  }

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

  /** When the signed-in user last had this task open in a visible, focused HumanLayer window; undefined if never, or not read yet. */
  focusedAt(taskId: string): number | undefined { return this.projection.focusedAt(taskId, this.owner); }

  /**
   * Whether a push for this entry would only interrupt the user: it is one of
   * this bridge's notices about a task the user had open and focused in
   * HumanLayer within the last minute. The notice, its card and the task's
   * Active Work row are unaffected; only the push waits on this. A stamp
   * more than a minute ahead of this clock is a broken clock, not focus.
   */
  holdsPush(entry: EntryRecord, now: number): boolean {
    const taskId = noticeTask(entry);
    const focused = taskId === undefined ? undefined : this.focusedAt(taskId);
    return focused !== undefined && Math.abs(now - focused) < FOCUS_HOLD_MS;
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
      const news = this.projection.apply(name, changes, this.scope());
      this.settle();
      this.announce(news);
      if (name === "approvals") this.settleCards();
    }
  }

  /** After any feed moves: fill in what the rows lack, and tell watchers. */
  private settle(): void {
    if (this.ready) { this.readPullRequests(); this.readProjects(); }
    this.changed();
  }

  /** Whose tasks are announced and from when, once the horizon is read and every table the rules read holds a snapshot. */
  private scope(): AnnounceScope | undefined {
    if (this.owner === undefined || this.since === undefined || !ANNOUNCED_SHAPES.every((name) => this.feeds[name].seeded)) return undefined;
    return { owner: this.owner, since: this.since };
  }

  /**
   * Announces each transition once, as a notice in Main, which is what Beep
   * Boop pushes. The ledger's key makes it once across restarts and feeds; a
   * transition whose notice could not be saved stays news and is tried again
   * on the next change. `news` defaults to every transition that holds now.
   */
  private announce(news?: readonly Transition[]): void {
    const scope = this.scope();
    const fresh = (news ?? (scope === undefined ? [] : this.projection.transitions(scope))).filter((transition) => !this.announcing.has(transition.key));
    if (fresh.length === 0) return;
    for (const transition of fresh) this.announcing.add(transition.key);
    const signal = this.closing.signal;
    const failed = (error: unknown) => {
      if (!signal.aborted) console.error(`A HumanLayer notice could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    };
    void (async () => {
      await this.harness.root(BACKGROUND_CONTEXT);
      for (const transition of fresh) {
        if (signal.aborted) return;
        try {
          await this.announceTransition(transition);
          this.projection.settle(transition.key);
        } catch (error) { failed(error); }
      }
    })().catch(failed).finally(() => { for (const transition of fresh) this.announcing.delete(transition.key); });
  }

  /** Writes one transition's notice into Main, inside the ledger's commit; an approval's names its card. */
  private publish(tx: Tx, transition: Transition, auditId?: string): Promise<NoticeRef> {
    return this.writeNotice(tx, ROOT_CONVERSATION_ID, `${ANNOUNCER}:${transition.key}`, this.noticeText(transition), transition.task, auditId);
  }

  /**
   * Shows one transition in Main, once; the ledger records the notice. A
   * pending approval is proposed to the action engine, so its notice carries
   * a card a tap answers.
   */
  private async announceTransition(transition: Transition): Promise<boolean> {
    const key = `${ANNOUNCER}:${transition.key}`;
    if (transition.kind !== "approval_pending") return this.ledger.announceOnce(key, (tx) => this.publish(tx, transition));
    const { approval, task, session } = transition;
    const project = this.projection.projectName(task), host = session === undefined ? undefined : this.projection.hostLabel(session.host_id);
    const args: ApprovalArgs = { approval_id: approval.id, task_id: task.id, task: task.name, session_id: approval.session_id, tool: approval.tool_name,
      command: approvalCommand(approval.tool_input), ...(project === undefined ? {} : { project }), ...(host === undefined ? {} : { host }) };
    return (await this.actions.propose("humanlayer_approval", args, { key, publish: (tx, auditId) => this.publish(tx, transition, auditId) })).opened;
  }

  /**
   * Appends a display notice to a conversation inside the caller's commit,
   * once per request ID, and returns where it is. Main's notices and a side
   * chat's are what Beep Boop pushes.
   */
  private async writeNotice(tx: Tx, conversationId: ConversationId, requestId: string, text: string, task: TaskRow, auditId?: string): Promise<NoticeRef> {
    const prior = await tx.submissionByRequest(conversationId, requestId);
    if (prior?.entry !== undefined) return { entry_id: prior.entry, conversation_id: conversationId.toString() };
    const source = { provider: "humanlayer", account: new URL(this.config.api_origin).host, thread_id: task.id, title: task.name };
    const data: UserNoticeData = { task_id: null, source_conversation_id: "humanlayer", source_entry_id: requestId, text,
      notice_details: { source_conversation_id: "humanlayer", source_entry_id: requestId, sources: [source] },
      ...(auditId === undefined ? {} : { audit_id: auditId }) };
    const entry = await tx.appendEntry(UserNoticeEntry, conversationId, { data });
    await tx.createSubmission({ type: "write", status: "done", conversationId, requestId, entry: entry.id });
    return { entry_id: entry.id, conversation_id: conversationId.toString() };
  }

  /** A transition as the user reads it, with what to do about it; the first 320 characters are the push. */
  private noticeText(transition: Transition): string {
    const project = this.projection.projectName(transition.task);
    const where = `${project === undefined ? "" : `${project} · `}"${transition.task.name}"`;
    const host = (session: SessionRow | undefined) => {
      const name = session === undefined ? undefined : this.projection.hostLabel(session.host_id);
      return name === undefined ? "" : ` on ${name}`;
    };
    const link = this.deepLink(transition.task.id);
    switch (transition.kind) {
      case "approval_pending": {
        const command = approvalCommand(transition.approval.tool_input);
        const shown = command.length <= NOTICE_COMMAND_LIMIT ? command
          : `${command.slice(0, NOTICE_COMMAND_LIMIT)}\n… ${command.length - NOTICE_COMMAND_LIMIT} more characters; read the whole command at ${link}`;
        const fence = "`".repeat(Math.max(3, ...[...shown.matchAll(/`+/g)].map((run) => run[0].length + 1)));
        return `HumanLayer needs your approval: ${transition.approval.tool_name} in ${where}${host(transition.session)}\n${fence}\n${shown}\n${fence}\n` +
          `Say "approve it" or "deny it". Approval ${transition.approval.id}`;
      }
      case "artifact_reviewable": {
        const type = transition.artifact.frontmatter?.type;
        const kind = (typeof type === "string" ? REVIEWABLE_ARTIFACTS[type] : undefined) ?? "A document";
        return `${kind} ready for review in ${where}: ${transition.artifact.file_name}. Ask me to summarize it here, or open ${link}`;
      }
      case "session_failed":
        return `A HumanLayer session failed in ${where}${host(transition.session)}: ${transition.session.error_message ?? "HumanLayer gave no reason"}. Open ${link}`;
      case "session_lost":
        return `HumanLayer lost a session of ${where}${host(transition.session)}: it stopped hearing from the host. Open ${link}`;
      case "task_completed":
        return transition.reason === "pull_request_open" ? `${where} is done in HumanLayer: a pull request is open. ${link}`
          : `${where} is done in HumanLayer: its session${host(transition.session)} is idle with nothing waiting on you. ${link}`;
      default: return transition satisfies never;
    }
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
    })().finally(() => {
      this.readingPullRequests = false;
      // An open pull request completes a structured task, which is news.
      if (!signal.aborted) { this.changed(); this.announce(); }
    });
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

  /**
   * Answers a pending approval as the user, through the action engine that a
   * tap on the approval's card also uses. The user answers what they were
   * shown: the engine takes a turn's answer only when the approval's notice
   * was committed before the message that started the turn, so content read
   * during the turn cannot pick an approval the user never saw. One not shown
   * yet is shown now, and the result asks for the user's next message. Beep
   * Boop, not the model, writes that notice, so any later message of the
   * user's may answer it. HumanLayer's comment carries the stamp: the card's
   * audit ID, the turn's origin and its device. Without an ID it answers the
   * only approval waiting, in `task_id` when named, and asks when several
   * wait; `audit_id` names one by its card. A CarPlay turn must name the
   * approval once two or more wait anywhere, and the engine refuses a driver
   * approving a destructive, publishing or financial command.
   */
  async answerApproval(request: { approval_id?: string | undefined; task_id?: string | undefined; audit_id?: string | undefined; decision: ApprovalDecision;
    reason?: string | undefined }, turn: HumanTurn, caller?: AbortSignal): Promise<ApprovalReport> {
    let approvalId = request.approval_id?.trim();
    const taskId = request.task_id?.trim(), auditId = request.audit_id?.trim();
    if (approvalId !== undefined && !UUID.test(approvalId)) return { status: "not_pending", approval_id: approvalId, reason: "HumanLayer approval IDs are UUIDs" };
    if (taskId !== undefined && !UUID.test(taskId)) return { status: "none_pending", task_id: taskId };
    if (auditId !== undefined) {
      const card = /^aud_[0-9a-f]{32}$/.test(auditId) ? await this.ledger.action(auditId) : undefined;
      const named = card?.action?.kind === "humanlayer_approval" ? card.action.args.approval_id : undefined;
      if (typeof named !== "string") return { status: "not_pending", approval_id: auditId, reason: "No approval card has this audit ID" };
      if (approvalId !== undefined && approvalId !== named) return { status: "not_pending", approval_id: approvalId, reason: "That card is for another approval" };
      approvalId = named;
    }
    return this.tracked(async (signal): Promise<ApprovalReport> => {
      const pending = await this.ownPendingApprovals(await this.identity(), signal);
      const scoped = taskId === undefined ? pending : pending.filter(({ task }) => task.id === taskId);
      const listed = (items: readonly { approval: ApprovalRow; task: TaskRow }[]) => items.map(({ approval, task }) => ({ approval_id: approval.id, task_id: task.id,
        task: task.name, tool: approval.tool_name, command: approvalCommand(approval.tool_input).slice(0, 300) }));
      let target: { approval: ApprovalRow; task: TaskRow } | undefined;
      if (approvalId !== undefined) {
        target = pending.find(({ approval }) => approval.id === approvalId);
        if (target === undefined) return { status: "not_pending", approval_id: approvalId, reason: "No approval of yours with this ID is waiting; it may have been answered already" };
      } else {
        if (scoped.length > 1) return { status: "needs_choice", reason: "several_pending", question: `${scoped.length} approvals are waiting. Which one?`, pending: listed(scoped) };
        if (turn.origin === "carplay" && pending.length > 1) {
          return { status: "needs_choice", reason: "carplay_needs_id", pending: listed(pending),
            question: `${pending.length} approvals are waiting. In the car, name the one to answer.` };
        }
        target = scoped[0];
        if (target === undefined) return { status: "none_pending", ...(taskId === undefined ? {} : { task_id: taskId }) };
      }
      const { approval, task } = target, command = approvalCommand(approval.tool_input);
      const transition: Transition = { key: `approval:${approval.id}`, kind: "approval_pending", approval, task, session: this.projection.session(approval.session_id) };
      const key = `${ANNOUNCER}:${transition.key}`;
      let record = await this.ledger.get(key);
      if (record?.action === undefined) {
        // Not a card yet: show it now. One announced before cards existed becomes one without a second notice.
        await this.harness.root(BACKGROUND_CONTEXT);
        await this.announceTransition(transition);
        this.projection.settle(transition.key);
        record = await this.ledger.get(key);
      }
      if (record?.action === undefined) throw new HumanLayerError("unreachable", "The approval's card could not be recorded");
      const resolution = await this.actions.resolve(record.audit_id, request.decision, { origin: turn.origin, note: request.reason,
        confirmation: { kind: "turn", input_entry_id: turn.input_entry_id, conversation_id: turn.conversation_id, call_id: turn.call_id } }, signal);
      const shown = { approval_id: approval.id, task_id: task.id, task: task.name, tool: approval.tool_name, command };
      if (resolution.status === "refused") {
        switch (resolution.refusal) {
          case "not_shown":
            return { status: "confirm_next_message", ...shown, message: "Nothing was answered: the user was not shown this approval before the message that " +
              "started this turn. Beep Boop shows it to them now; ask them to answer it in their next message." };
          case "voice": return { status: "refused", approval_id: approval.id, tool: approval.tool_name, command, reason: resolution.message };
          case "not_sent": return { status: "not_answered", approval_id: approval.id, reason: resolution.message };
          default: return { status: "not_pending", approval_id: approval.id, reason: resolution.message };
        }
      }
      const action = resolution.record.action;
      if (action?.state === "failed") return { status: "not_answered", approval_id: approval.id, reason: action.error ?? "Its outcome is unknown; check HumanLayer" };
      const receipt = action?.receipt;
      if (receipt?.by !== "beep_boop") return { status: "not_pending", approval_id: approval.id, reason: action?.delivery_status ?? "It was answered elsewhere" };
      return { status: receipt.answered === "approve" ? "approved" : "denied", ...shown, deep_link: this.deepLink(task.id),
        audit_id: record.audit_id, origin: turn.origin, device: deviceOf(turn.origin) };
    }, caller);
  }

  /**
   * Merges a task's open pull request as the user, in two steps. Without a
   * proposal it reads the pull request and its head, shows the user exactly
   * what will merge, and returns a proposal; nothing merges. With one, it
   * merges that pull request at that head by that method, once the user's
   * first message after the proposal confirms it (see `confirmation`). GitHub
   * refuses if the branch moved since. With several open, `number` picks one;
   * the method is the one asked for when the repository allows it, else the
   * repository's default, as HumanLayer's merge box chooses.
   */
  async mergePullRequest(request: { task_id: string; number?: number | undefined; method?: MergeMethod | undefined; proposal_id?: string | undefined },
    turn: HumanTurn, caller?: AbortSignal): Promise<MergeReport> {
    const taskId = request.task_id.trim();
    if (!UUID.test(taskId)) return { status: "not_found", task_id: request.task_id };
    if (turn.origin === "carplay") return { status: "refused", task_id: taskId, reason: CARPLAY_MERGE_REFUSAL };
    if (request.proposal_id !== undefined) return this.confirmMerge(request.proposal_id.trim(), taskId, request.number, turn, caller);
    return this.tracked(async (signal): Promise<MergeReport> => {
      const task = await this.ownTask(taskId, signal);
      if (task === undefined) return { status: "not_found", task_id: taskId };
      const { branches } = await this.rpc.call("integrations.github.pullRequests.listPullRequestBranches", { taskId }, MergeBranchesReply, signal);
      const open = new Map<string, { repository: string; branch: string; pull: MergeablePullRequest }>();
      for (const { repoFullName, branch, pullRequest } of branches) {
        if (pullRequest?.state === "open") open.set(`${repoFullName}#${pullRequest.number}`, { repository: repoFullName, branch, pull: pullRequest });
      }
      const candidates = [...open.values()].filter(({ pull }) => request.number === undefined || pull.number === request.number);
      if (candidates.length > 1) {
        return { status: "needs_choice", task_id: taskId, question: `${candidates.length} pull requests of this task are open. Which one?`,
          pull_requests: candidates.map(({ repository, pull }) => ({ repository, number: pull.number, title: pull.title, url: pull.url })) };
      }
      const [chosen] = candidates;
      if (chosen === undefined) return request.number === undefined ? { status: "no_open_pull_request", task_id: taskId } : { status: "not_found", task_id: taskId, number: request.number };
      const { repository, branch, pull } = chosen;
      const blocked = pull.isDraft ? "It is a draft; mark it ready for review first" : pull.merge === null ? undefined : UNMERGEABLE[pull.merge.mergeStateStatus];
      if (blocked !== undefined) return { status: "refused", task_id: taskId, number: pull.number, url: pull.url, reason: blocked };
      const spec: MergeSpec = { task_id: taskId, task: task.name, repository, branch, number: pull.number, title: pull.title, url: pull.url,
        head_sha: pull.headSha, method: mergeMethod(pull.merge, request.method) };
      const record = await this.propose("merge", spec, turn, task, (id) => mergeProposalText(spec, this.projection.projectName(task), id));
      const { branch: _branch, ...shown } = spec;
      return { status: "confirm_next_message", proposal_id: record.audit_id, expires_at: new Date(record.proposal?.expires_at ?? 0).toISOString(), ...shown,
        message: CONFIRM_NEXT_MESSAGE };
    }, caller);
  }

  /** Merges what a confirmed proposal names, once, without retrying blind: a lost reply is answered by reading the pull request again. */
  private async confirmMerge(proposalId: string, taskId: string, number: number | undefined, turn: HumanTurn, caller?: AbortSignal): Promise<MergeReport> {
    const checked = await this.confirmation(proposalId, "merge", taskId, turn);
    if ("refused" in checked) return { status: "proposal_refused", proposal_id: proposalId, reason: checked.refused };
    const spec = checked.spec as MergeSpec;
    if (number !== undefined && number !== spec.number) {
      return { status: "proposal_refused", proposal_id: proposalId, reason: `That proposal merges #${spec.number}, not #${number}; propose #${number} on its own` };
    }
    const detail = `${spec.repository}#${spec.number} at ${spec.head_sha} by ${spec.method}`;
    const provenance = { audit_id: proposalId, origin: turn.origin, device: deviceOf(turn.origin) };
    return this.tracked(async (signal): Promise<MergeReport> => {
      await this.readyToSend(signal);
      if (!await this.ledger.claim(proposalId, this.humanAct("confirm_merge", turn, detail))) {
        return { status: "proposal_refused", proposal_id: proposalId, reason: "That proposal was already confirmed once; propose it again" };
      }
      let answered: string | undefined, failure: HumanLayerError | undefined;
      try {
        answered = (await this.rpc.call("integrations.github.pullRequests.mutate", { taskId: spec.task_id, repoFullName: spec.repository, branch: spec.branch,
          number: spec.number, mutation: { type: "merge", method: spec.method, expectedHeadSha: spec.head_sha } }, MutatePullRequestReply, signal, { retry: false })).pullRequest.state;
      } catch (error) {
        // A refused sign-in never reached GitHub; anything else may have, so the pull request says what happened.
        if (!(error instanceof HumanLayerError) || error.kind === "auth_expired") throw error;
        failure = error;
      }
      const state = answered === "merged" ? answered : await this.pullRequestState(spec, signal);
      const outcome = mergeOutcome(spec, answered, failure, state);
      await this.act(proposalKey(proposalId), `merge_${outcome.status}`, turn, detail);
      const { task: _task, title: _title, branch: _branch, ...reported } = spec;
      return { ...outcome, ...reported, ...provenance };
    }, caller);
  }

  /**
   * What can fail before a gated write leaves this host, checked before its
   * proposal is spent: the sign-in, refreshed now if it is due, and the owner
   * gate. A confirmation that stops here can be sent again.
   */
  private async readyToSend(signal: AbortSignal): Promise<void> {
    await this.identity();
    await this.session.accessToken(signal);
    await this.options.gate?.fresh(signal);
  }

  /** The state GitHub last reported for the pull request a merge names, or undefined when HumanLayer could not say. */
  private async pullRequestState(spec: MergeSpec, signal: AbortSignal): Promise<string | undefined> {
    try {
      const { branches } = await this.rpc.call("integrations.github.pullRequests.listPullRequestBranches", { taskId: spec.task_id }, MergeBranchesReply, signal);
      return branches.filter((branch) => branch.repoFullName === spec.repository).flatMap((branch) => [branch.pullRequest, ...branch.earlierPullRequests ?? []])
        .find((pull) => pull !== null && pull.number === spec.number)?.state;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof HumanLayerError) return undefined;
      throw error;
    }
  }

  /**
   * Changes a session's permission mode as the user, in two steps, like a
   * merge: without a proposal it shows the user the session, the mode and
   * what the switch approves, and returns a proposal; with a confirmed one it
   * switches. HumanLayer approves the pending approvals the new mode covers
   * (every one, for `bypass`), so a CarPlay turn may not choose `bypass`.
   */
  async setPermissions(request: { task_id: string; session_id?: string | undefined; mode: PermissionsMode; proposal_id?: string | undefined }, turn: HumanTurn,
    caller?: AbortSignal): Promise<PermissionsReport> {
    const taskId = request.task_id.trim(), sessionId = request.session_id?.trim();
    const missing = { status: "not_found" as const, task_id: taskId, ...(sessionId === undefined ? {} : { session_id: sessionId }) };
    if (!UUID.test(taskId) || sessionId !== undefined && !UUID.test(sessionId)) return missing;
    const refusal = turn.origin === "carplay" ? carPlayPermissionsRefusal(request.mode) : undefined;
    if (refusal !== undefined) return { status: "refused", task_id: taskId, mode: request.mode, reason: refusal };
    if (request.proposal_id !== undefined) return this.confirmPermissions(request.proposal_id.trim(), taskId, request.mode, turn, caller);
    return this.tracked(async (signal): Promise<PermissionsReport> => {
      const task = await this.ownTask(taskId, signal);
      if (task === undefined) return missing;
      const sessions = await this.sessionsOf(taskId, signal);
      const session = sessionId === undefined ? sessions[0] : sessions.find((candidate) => candidate.id === sessionId);
      if (session === undefined) return missing;
      const waiting = await this.waitingIn(session.id, signal);
      const spec: PermissionsSpec = { task_id: taskId, task: task.name, session_id: session.id, mode: request.mode, previous_mode: session.permissions_mode };
      const record = await this.propose("set_permissions", spec, turn, task, (id) => permissionsProposalText(spec, waiting, this.projection.projectName(task), id));
      return { status: "confirm_next_message", proposal_id: record.audit_id, expires_at: new Date(record.proposal?.expires_at ?? 0).toISOString(), ...spec,
        pending_approvals: waiting, message: CONFIRM_NEXT_MESSAGE };
    }, caller);
  }

  private async confirmPermissions(proposalId: string, taskId: string, mode: PermissionsMode, turn: HumanTurn, caller?: AbortSignal): Promise<PermissionsReport> {
    const checked = await this.confirmation(proposalId, "set_permissions", taskId, turn);
    if ("refused" in checked) return { status: "proposal_refused", proposal_id: proposalId, reason: checked.refused };
    const spec = checked.spec as PermissionsSpec;
    if (spec.mode !== mode) return { status: "proposal_refused", proposal_id: proposalId, reason: `That proposal switches to ${spec.mode}, not ${mode}; propose ${mode} on its own` };
    const detail = `session ${spec.session_id}: ${spec.previous_mode} to ${spec.mode}`;
    return this.tracked(async (signal): Promise<PermissionsReport> => {
      await this.readyToSend(signal);
      const waiting = await this.waitingIn(spec.session_id, signal);
      if (!await this.ledger.claim(proposalId, this.humanAct("confirm_set_permissions", turn, detail))) {
        return { status: "proposal_refused", proposal_id: proposalId, reason: "That proposal was already confirmed once; propose it again" };
      }
      await this.rpc.call("sessions.update", { sessionId: spec.session_id, permissionsMode: spec.mode }, UpdateSessionReply, signal);
      await this.act(proposalKey(proposalId), "set_permissions", turn, detail);
      return { status: "updated", task_id: spec.task_id, session_id: spec.session_id, mode: spec.mode, previous_mode: spec.previous_mode, pending_approvals: waiting,
        audit_id: proposalId, origin: turn.origin, device: deviceOf(turn.origin) };
    }, caller);
  }

  /** Approvals waiting in one session now. */
  private async waitingIn(sessionId: string, signal: AbortSignal): Promise<number> {
    const { rows } = await this.rpc.call("sync.v2.approvals", { where: { type: "and", conditions: [comparison("session_id", sessionId),
      comparison("status", "pending")] }, limit: PENDING_APPROVAL_LIMIT }, ApprovalRows, signal);
    return rows.length;
  }

  /**
   * Records a proposal and posts its notice in the conversation that made it,
   * where the user's next message must confirm it. The text names the
   * proposal's ID, so a reply that quotes the notice carries it.
   */
  private propose(kind: "merge" | "set_permissions", spec: MergeSpec | PermissionsSpec, turn: HumanTurn, task: TaskRow, text: (id: string) => string): Promise<LedgerRecord> {
    const conversation = nativeConversationId(turn.conversation_id);
    return this.ledger.propose({ kind, conversation_id: turn.conversation_id, expires_at: this.now() + PROPOSAL_TTL_MS, spec: { ...spec } as JsonObject },
      (tx, id) => this.writeNotice(tx, conversation, `${ANNOUNCER}:proposal:${id}`, text(id), task));
  }

  /**
   * Whether the user's message that started this turn confirms a proposal.
   * It must be the user's first message after the proposal's notice, in the
   * conversation that proposed it, within ten minutes; the notice must be
   * committed before it, so the turn that proposes cannot confirm. A
   * proposal confirms once. Returns why not, or what it will do.
   */
  private async confirmation(proposalId: string, kind: string, taskId: string, turn: HumanTurn): Promise<{ spec: JsonObject } | { refused: string }> {
    const record = /^aud_[0-9a-f]{32}$/.test(proposalId) ? await this.ledger.get(proposalKey(proposalId)) : undefined;
    const proposal = record?.proposal;
    if (record?.notice === undefined || proposal === undefined || proposal.kind !== kind) return { refused: "No such proposal for this tool; propose it again" };
    if (proposal.spec.task_id !== taskId) return { refused: "That proposal is for another task" };
    if (record.acts.length > 0) return { refused: "That proposal was already confirmed once; propose it again" };
    if (this.now() > proposal.expires_at) return { refused: "That proposal lapsed; a proposal lasts 10 minutes. Propose it again" };
    if (proposal.conversation_id !== turn.conversation_id) return { refused: "Confirm a proposal in the conversation that made it" };
    if (record.notice.entry_id >= turn.input_entry_id) {
      return { refused: "The user has not answered the proposal yet. Ask them to confirm it in their next message" };
    }
    const first = await firstHumanInputAfter(this.harness, turn.conversation_id, record.notice.entry_id, BACKGROUND_CONTEXT);
    if (first !== turn.input_entry_id) {
      return { refused: "Only the user's first message after a proposal can confirm it, and that message has passed. Propose it again" };
    }
    return { spec: proposal.spec };
  }

  /**
   * The signed-in user's approvals still waiting, oldest first, each with its
   * task. Read from HumanLayer on the call, not from the followed rows, so an
   * answer acts on what HumanLayer holds now.
   */
  private async ownPendingApprovals(identity: Identity, signal: AbortSignal): Promise<{ approval: ApprovalRow; task: TaskRow }[]> {
    const { rows: approvals } = await this.rpc.call("sync.v2.approvals", { where: comparison("status", "pending"), limit: PENDING_APPROVAL_LIMIT }, ApprovalRows, signal);
    if (approvals.length === 0) return [];
    // A row whose task is not filled in names its session, and the session its task.
    const untasked = [...new Set(approvals.flatMap((approval) => approval.task_id === null ? [approval.session_id] : []))];
    const sessionTask = new Map(untasked.length === 0 ? [] : (await this.rpc.call("sync.v2.sessions", { where: comparison("id", untasked, "in"),
      limit: untasked.length }, SessionRows, signal)).rows.map((session) => [session.id, session.task_id]));
    const taskOf = (approval: ApprovalRow) => approval.task_id ?? sessionTask.get(approval.session_id) ?? null;
    const taskIds = [...new Set(approvals.flatMap((approval) => { const task = taskOf(approval); return task === null ? [] : [task]; }))];
    const tasks = new Map(taskIds.length === 0 ? [] : (await this.rpc.call("sync.v2.tasks", { where: comparison("id", taskIds, "in"), limit: taskIds.length },
      TaskRows, signal)).rows.filter((task) => task.resource_owner_user_id === identity.user_id && !task.archived).map((task) => [task.id, task]));
    return approvals.flatMap((approval) => {
      const task = tasks.get(taskOf(approval) ?? "");
      return task === undefined ? [] : [{ approval, task }];
    }).sort((left, right) => BigInt(left.approval.created_at) < BigInt(right.approval.created_at) ? -1 : BigInt(left.approval.created_at) > BigInt(right.approval.created_at) ? 1 : 0);
  }

  /** A task of the signed-in user's, from the followed rows or read on the call. */
  private async ownTask(taskId: string, signal: AbortSignal): Promise<TaskRow | undefined> {
    const identity = await this.identity();
    const task = this.ready ? this.projection.task(taskId)
      : (await this.rpc.call("sync.v2.tasks", { where: comparison("id", taskId), limit: 1 }, TaskRows, signal)).rows[0];
    return task !== undefined && task.resource_owner_user_id === identity.user_id ? task : undefined;
  }

  private humanAct(action: string, turn: HumanTurn, detail: string) {
    return { action, origin: turn.origin, device: deviceOf(turn.origin), conversation_id: turn.conversation_id, call_id: turn.call_id, at: this.now(),
      detail: detail.slice(0, 1_000) };
  }

  /** Records a human act that already happened in HumanLayer. A failure here cannot undo it, so it is logged, not thrown. */
  private async act(key: string, action: string, turn: HumanTurn, detail: string): Promise<void> {
    try {
      await this.ledger.recordAct(key, this.humanAct(action, turn, detail));
    } catch (error) {
      console.error(`HumanLayer ${action} went through, but its audit record was not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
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

/**
 * The HumanLayer task one of this bridge's background notices is about, as
 * `writeNotice` names it in the notice's source. Proposals are Beep Boop's own
 * confirmation prompts in reply to a chat turn, not HumanLayer alerts, so focus
 * in HumanLayer never holds them.
 */
function noticeTask(entry: EntryRecord): string | undefined {
  if (!UserNoticeEntry.is(entry) || entry.data.source_conversation_id !== "humanlayer") return undefined;
  if (entry.data.source_entry_id.startsWith(`${ANNOUNCER}:proposal:`)) return undefined;
  const taskId = entry.data.notice_details?.sources.find((source) => source.provider === "humanlayer")?.thread_id;
  return taskId !== undefined && UUID.test(taskId) ? taskId : undefined;
}

function taskLabel(task: string, project: string | undefined): string { return `${project === undefined ? "" : `${project} · `}"${task}"`; }
const CONFIRM_WITHIN = "Confirm in your next message, within 10 minutes";

/** A merge proposal as the user reads it: exactly which pull request, at which head, how, and how to confirm it. */
function mergeProposalText(spec: MergeSpec, project: string | undefined, proposalId: string): string {
  return `Confirm merge: ${spec.repository}#${spec.number} "${spec.title}" at head ${spec.head_sha}, by ${spec.method.toLowerCase()}, ` +
    `for ${taskLabel(spec.task, project)}.\n${CONFIRM_WITHIN}, to merge it; any other reply cancels it. Proposal ${proposalId}`;
}

/** A permission proposal as the user reads it: the session, both modes, what the switch approves, and how to confirm it. */
function permissionsProposalText(spec: PermissionsSpec, waiting: number, project: string | undefined, proposalId: string): string {
  return `Confirm permission change: session ${spec.session_id} of ${taskLabel(spec.task, project)}, from ${spec.previous_mode} to ${spec.mode}, ` +
    `which ${MODE_EFFECT[spec.mode]}. ${waiting === 1 ? "1 approval waits" : `${waiting} approvals wait`} in that session now.\n` +
    `${CONFIRM_WITHIN}, to switch it; any other reply cancels it. Proposal ${proposalId}`;
}

/** An approval card HumanLayer's rows may still settle: waiting, or failed since `since`. */
type UnsettledCard = { approval_id: string; audit_id: string; state: "paused" | "failed"; since: number };

function unsettledCard(record: LedgerRecord): UnsettledCard | undefined {
  const action = record.action, approvalId = action?.args.approval_id;
  if (action === undefined || typeof approvalId !== "string" || (action.state !== "paused" && action.state !== "failed")) return undefined;
  return { approval_id: approvalId, audit_id: record.audit_id, state: action.state, since: action.updated_at };
}

/**
 * Where a failed approval card ends once a row read after it failed says
 * what HumanLayer holds: pending with no answer from this card means the
 * answer never landed, so it waits for a decision again.
 */
function failedCardOutcome(status: ApprovalState["status"], ours: boolean): { state: "paused" | "completed" | "cancelled"; delivery: string } {
  switch (status) {
    case "pending": return { state: "paused", delivery: "HumanLayer did not take Beep Boop's answer, and still waits on you" };
    case "gone": return { state: "cancelled", delivery: "No longer waiting in HumanLayer" };
    case "approved": return { state: "completed", delivery: ours ? "Approved: HumanLayer took Beep Boop's answer after all" : "Approved in HumanLayer" };
    case "denied": return { state: "cancelled", delivery: ours ? "Denied: HumanLayer took Beep Boop's answer after all" : "Denied in HumanLayer" };
    default: return status satisfies never;
  }
}

/**
 * What a merge did. Merged when GitHub says so, in the reply or read back
 * after. Not merged only when HumanLayer definitely refused the call (a 4xx),
 * so GitHub did nothing. Anything else, a lost reply, a timeout, a 5xx, or a
 * reply that left the pull request open, is unknown: the merge may still
 * finish, so the user checks the pull request before anything is tried again.
 */
function mergeOutcome(spec: MergeSpec, answered: string | undefined, failure: HumanLayerError | undefined, state: string | undefined):
  { status: "merged" | "not_merged" | "unknown"; reason?: string } {
  if (state === "merged") {
    return { status: "merged", ...(failure === undefined ? {} : { reason: `GitHub reports it merged, though the merge call failed: ${failure.message}` }) };
  }
  if (failure?.kind === "refused") return { status: "not_merged", reason: failure.message };
  const sent = failure?.message ?? `HumanLayer answered with the pull request ${answered ?? "in an unknown state"}`;
  const read = state === undefined ? "Beep Boop could not read the pull request afterwards" : `it reads ${state} now`;
  return { status: "unknown", reason: `${sent}, and ${read}. The merge may still finish: check ${spec.url} before trying again.` };
}

const MERGE_METHODS = ["MERGE", "SQUASH", "REBASE"] as const satisfies readonly MergeMethod[];
const ALLOWED_BY = { MERGE: "mergeCommitAllowed", SQUASH: "squashMergeAllowed", REBASE: "rebaseMergeAllowed" } as const;
/** As HumanLayer's merge box: the method asked for if allowed, else the repository's default if allowed, else the first allowed; SQUASH before GitHub was asked. */
function mergeMethod(merge: MergeablePullRequest["merge"], requested: MergeMethod | undefined): MergeMethod {
  if (merge === null) return requested ?? "SQUASH";
  const allowed = MERGE_METHODS.filter((method) => merge[ALLOWED_BY[method]]);
  if (requested !== undefined && allowed.includes(requested)) return requested;
  if (allowed.includes(merge.viewerDefaultMergeMethod)) return merge.viewerDefaultMergeMethod;
  return allowed[0] ?? merge.viewerDefaultMergeMethod;
}

function activeWorkOf(state: TaskState): NonNullable<TaskStatus["active_work"]> {
  switch (state.status) {
    case "no_session": return { status: "no_session" };
    case "done": return { status: "done", detail: state.reason === "idle" ? "Idle with nothing waiting on the owner" : "A pull request is open" };
    default: return { status: state.status, ...(state.detail === undefined ? {} : { detail: state.detail }),
      ...(state.pending_approval_id === undefined ? {} : { pending_approval_id: state.pending_approval_id }) };
  }
}
