import type { ActiveWorkItem } from "../generated/ActiveWorkItem.js";
import type { ActiveWorkStatus } from "../generated/ActiveWorkStatus.js";
import type { PullRequestBranchesReply } from "./rows.js";
import type { ShapeChange, ShapeName, ShapeRow } from "./shapes.js";

type TaskRow = ShapeRow<"tasks">;
type SessionRow = ShapeRow<"sessions">;
type ApprovalRow = ShapeRow<"approvals">;
type ArtifactRow = ShapeRow<"artifacts">;

/**
 * HumanLayer's own split (`STRUCTURED_TASK_WORKFLOW_TYPES`): these walk RPI
 * stages a person reviews, and are done once a pull request is open. Every
 * other workflow, `freeform` and `oneshot`, is done when its session is idle.
 */
export const STRUCTURED_WORKFLOWS: ReadonlySet<string> = new Set(["outline_only", "prd_tdd", "rpi"]);

/** The RPI documents a person reviews, by their frontmatter `type`, as HumanLayer labels them. */
export const REVIEWABLE_ARTIFACTS: Readonly<Record<string, string>> = {
  "research": "Research",
  "design-discussion": "Design discussion",
  "design-prd": "PRD",
  "design-tdd": "TDD",
  "structure-outline": "Structure outline",
  "plan": "Plan",
};

/** A session in one of these is still turning; `ready_for_launch` and `waiting_for_workspace` wait for its host. */
const STARTING: Readonly<Record<string, string>> = {
  ready_for_launch: "Starting", waiting_for_workspace: "Preparing its workspace", launching: "Starting",
  resuming: "Resuming", interrupt_requested: "Stopping",
};
const IDLE = new Set(["ready_for_input", "interrupted"]);
/** A session never launched; it is not work yet. */
const DRAFT = "draft";

/** A structured task's pull request state is read again after this long while none is open. */
export const PULL_REQUEST_RECHECK_MS = 15 * 60_000;

const DETAIL_LIMIT = 120;
function excerpt(text: string, limit = DETAIL_LIMIT): string {
  const line = text.split("\n").map((value) => value.trim()).find((value) => value.length > 0) ?? "";
  return line.length <= limit ? line : line.slice(0, limit - 1).trimEnd() + "…";
}
function newest<T>(rows: readonly T[], at: (row: T) => string | number): T | undefined {
  return rows.reduce<T | undefined>((best, row) => best === undefined || BigInt(at(row)) > BigInt(at(best)) ? row : best, undefined);
}
function epochMs(value: string | number): number { return Number(value); }

/** What a task's row says, or that it has left Active Work. */
export type TaskState =
  | { status: ActiveWorkStatus; detail: string | undefined; session: SessionRow; pending_approval_id?: string }
  | { status: "done"; reason: "idle" | "pull_request_open"; session: SessionRow }
  | { status: "no_session" };

/** Whether a structured task has an open pull request, as last read for its idle session. */
type PullRequestState = { key: string; opened: boolean; checked_at: number } | { key: string; failed_at: number };
export type PullRequestLookup = { task_id: string; key: string };

/** What a pull request listing says: any recorded pull request on any branch that is or was open. */
export function pullRequestOpened(reply: PullRequestBranchesReply): boolean {
  return reply.branches.some((branch) => [branch.pullRequest, ...branch.earlierPullRequests ?? []]
    .some((pull) => pull !== null && (pull.state === "open" || pull.state === "merged")));
}

/** Approval detail: the tool and what it would run or touch, never more than one line. */
function approvalDetail(approval: ApprovalRow): string {
  const input = approval.tool_input;
  const target = input !== null && typeof input === "object"
    ? ["command", "file_path", "path", "url"].map((field) => (input as Record<string, unknown>)[field]).find((value) => typeof value === "string")
    : undefined;
  return excerpt(`Approval pending: ${approval.tool_name}${typeof target === "string" ? `: ${target}` : ""}`);
}

/**
 * HumanLayer's rows, in memory, and what they mean for Active Work. Pure: it
 * reads nothing and writes nothing. The bridge feeds it the shapes' changes,
 * the project names and each pull request listing it asked for.
 */
export class HumanLayerProjection {
  private readonly tasks = new Map<string, TaskRow>();
  private readonly sessions = new Map<string, SessionRow>();
  private readonly approvals = new Map<string, ApprovalRow>();
  private readonly artifacts = new Map<string, ArtifactRow>();
  private readonly settings = new Map<string, ShapeRow<"task_user_settings">>();
  private readonly hosts = new Map<string, ShapeRow<"hosts">>();
  private readonly projects = new Map<string, string>();
  private readonly pullRequests = new Map<string, PullRequestState>();
  /**
   * Each idle session's spell: a number given when the session entered an idle
   * status. HumanLayer writes an idle session again (its next-step extraction
   * lands after `ready_for_input`, and `updated_at` moves on every write), so a
   * spell, not the row's timestamp, is what a pull request answer belongs to.
   */
  private readonly idleSpells = new Map<string, number>();
  private spells = 0;
  /** Sessions, approvals and artifacts by task, built on first read after a change. */
  private byTask: { sessions: Map<string, SessionRow[]>; approvals: Map<string, ApprovalRow[]>; artifacts: Map<string, ArtifactRow[]> } | undefined;

  constructor(private readonly appOrigin: string) {}

  apply<N extends ShapeName>(shape: N, changes: readonly ShapeChange<ShapeRow<N>>[]): void {
    if (changes.length === 0) return;
    const rows = this.table(shape) as Map<string, ShapeRow<N>>;
    for (const change of changes) {
      if (change.type === "delete") rows.delete(change.key);
      else rows.set(change.key, change.value);
      if (shape === "sessions") this.trackIdle(change as ShapeChange<SessionRow>);
    }
    this.byTask = undefined;
  }

  /** A session that goes idle starts a spell; one that stays idle keeps it; one that leaves idle or goes away ends it. */
  private trackIdle(change: ShapeChange<SessionRow>): void {
    const id = change.value.id;
    if (change.type === "delete" || !IDLE.has(change.value.status)) { this.idleSpells.delete(id); return; }
    if (!this.idleSpells.has(id)) this.idleSpells.set(id, this.spells += 1);
  }

  /** The key a pull request answer is kept under: the idle session and its spell. */
  private idleKey(session: SessionRow): string | undefined {
    const spell = this.idleSpells.get(session.id);
    return spell === undefined ? undefined : `${session.id}:${spell}`;
  }

  private grouped() {
    if (this.byTask !== undefined) return this.byTask;
    const group = <T>(rows: Iterable<T>, task: (row: T) => string | null) => {
      const groups = new Map<string, T[]>();
      for (const row of rows) {
        const key = task(row);
        if (key === null) continue;
        const list = groups.get(key);
        if (list === undefined) groups.set(key, [row]); else list.push(row);
      }
      return groups;
    };
    const taskOfSession = new Map([...this.sessions.values()].map((session) => [session.id, session.task_id]));
    return this.byTask = {
      sessions: group(this.sessions.values(), (session) => session.task_id),
      approvals: group(this.approvals.values(), (approval) => approval.task_id ?? taskOfSession.get(approval.session_id) ?? null),
      artifacts: group(this.artifacts.values(), (artifact) => artifact.task_id),
    };
  }

  private table(shape: ShapeName): Map<string, unknown> {
    switch (shape) {
      case "tasks": return this.tasks;
      case "sessions": return this.sessions;
      case "approvals": return this.approvals;
      case "artifacts": return this.artifacts;
      case "task_user_settings": return this.settings;
      case "hosts": return this.hosts;
      default: return shape satisfies never;
    }
  }

  setProjects(projects: readonly { id: string; name: string }[]): void {
    for (const project of projects) this.projects.set(project.id, project.name);
  }

  /** Projects a shown task belongs to whose names this projection lacks. */
  missingProjects(owner: string | undefined): string[] {
    return [...new Set(this.ownTasks(owner).flatMap((task) => task.project_id !== null && !this.projects.has(task.project_id) ? [task.project_id] : []))];
  }

  recordPullRequests(lookup: PullRequestLookup, outcome: { opened: boolean } | "failed", now: number): void {
    this.pullRequests.set(lookup.task_id, outcome === "failed" ? { key: lookup.key, failed_at: now } : { key: lookup.key, opened: outcome.opened, checked_at: now });
  }

  /**
   * Structured tasks whose session went idle and whose pull request state is
   * unknown for that idle spell, or stale. A failed read waits a minute.
   */
  pullRequestLookups(owner: string | undefined, now: number): PullRequestLookup[] {
    const lookups: PullRequestLookup[] = [];
    for (const task of this.ownTasks(owner)) {
      if (!STRUCTURED_WORKFLOWS.has(task.workflow_type)) continue;
      const state = this.state(task, () => undefined);
      if (state.status !== "waiting_external" && state.status !== "waiting_owner" || !IDLE.has(state.session.status)) continue;
      const key = this.idleKey(state.session);
      if (key === undefined) continue;
      const known = this.pullRequests.get(task.id);
      const due = known === undefined || known.key !== key
        || ("failed_at" in known ? now - known.failed_at >= 60_000 : !known.opened && now - known.checked_at >= PULL_REQUEST_RECHECK_MS);
      if (due) lookups.push({ task_id: task.id, key });
    }
    return lookups;
  }

  /** The signed-in user's tasks that could be work: not archived and not drafts. */
  ownTasks(owner: string | undefined): TaskRow[] {
    if (owner === undefined) return [];
    return [...this.tasks.values()].filter((task) => task.resource_owner_user_id === owner && !task.archived && !task.is_draft);
  }

  task(taskId: string): TaskRow | undefined { return this.tasks.get(taskId); }

  /** A task's sessions that ran or will run, newest first. */
  sessionsOf(taskId: string): SessionRow[] {
    return (this.grouped().sessions.get(taskId) ?? []).filter((session) => !session.archived && session.status !== DRAFT)
      .sort((left, right) => BigInt(right.created_at) > BigInt(left.created_at) ? 1 : BigInt(right.created_at) < BigInt(left.created_at) ? -1 : 0);
  }

  /** A task's artifacts, newest first. */
  artifactsOf(taskId: string): ArtifactRow[] {
    return (this.grouped().artifacts.get(taskId) ?? []).filter((artifact) => !artifact.is_deleted)
      .sort((left, right) => BigInt(right.last_updated_at) > BigInt(left.last_updated_at) ? 1 : BigInt(right.last_updated_at) < BigInt(left.last_updated_at) ? -1 : 0);
  }

  /** A host as a person reads it: its name, or its ID when it reported none. */
  hostLabel(hostId: string | null): string | undefined {
    if (hostId === null) return undefined;
    for (const host of this.hosts.values()) if (host.host_id === hostId) return host.host_name ?? host.host_id;
    return hostId;
  }

  projectName(task: TaskRow): string | undefined { return task.project_id === null ? undefined : this.projects.get(task.project_id); }

  /**
   * The only place that decides what a task means. In order: an approval
   * waiting on the owner; a session still turning; a session waiting on a
   * usage limit; a failed or lost newest session; then, idle, a freeform task
   * is done, and a structured one is done once a pull request is open, needs
   * the owner when its idle session left a reviewable artifact, and otherwise
   * waits.
   */
  state(task: TaskRow, pullRequestOpen: (task: TaskRow, session: SessionRow) => boolean | undefined = (row, session) => this.pullRequestOpen(row, session)): TaskState {
    const sessions = this.sessionsOf(task.id);
    const latest = sessions[0];
    if (latest === undefined) return { status: "no_session" };
    const pending = newest((this.grouped().approvals.get(task.id) ?? []).filter((approval) => approval.status === "pending"),
      (approval) => approval.created_at);
    if (pending !== undefined) {
      const session = this.sessions.get(pending.session_id) ?? latest;
      return { status: "waiting_owner", detail: approvalDetail(pending), session, pending_approval_id: pending.id };
    }
    const asking = sessions.find((session) => session.status === "needs_approval");
    if (asking !== undefined) return { status: "waiting_owner", detail: "Approval pending", session: asking };
    const turning = sessions.find((session) => !IDLE.has(session.status) && !["failed", "lost", "waiting_for_usage_limit", "needs_approval"].includes(session.status));
    if (turning !== undefined) {
      const named = turning.title !== null && turning.title !== task.name ? excerpt(turning.title) : undefined;
      return { status: "running", detail: STARTING[turning.status] ?? named, session: turning };
    }
    const limited = sessions.find((session) => session.status === "waiting_for_usage_limit");
    if (limited !== undefined) return { status: "waiting_external", detail: "Waiting for the coding agent's usage limit to reset", session: limited };
    if (latest.status === "failed") {
      return { status: "waiting_owner", detail: excerpt(`Session failed${latest.error_message === null ? "" : `: ${latest.error_message}`}`), session: latest };
    }
    if (latest.status === "lost") return { status: "waiting_owner", detail: "Session lost: HumanLayer stopped hearing from its host", session: latest };
    if (!STRUCTURED_WORKFLOWS.has(task.workflow_type)) return { status: "done", reason: "idle", session: latest };
    if (pullRequestOpen(task, latest) === true) return { status: "done", reason: "pull_request_open", session: latest };
    const review = this.artifactsOf(task.id).find((artifact) => {
      const type = artifact.frontmatter?.type;
      return typeof type === "string" && REVIEWABLE_ARTIFACTS[type] !== undefined && BigInt(artifact.last_updated_at) >= BigInt(latest.created_at);
    });
    if (review !== undefined) {
      return { status: "waiting_owner", detail: `${REVIEWABLE_ARTIFACTS[String(review.frontmatter?.type)] ?? review.file_name} ready for review`, session: latest };
    }
    return { status: "waiting_external", detail: "Idle, no pull request yet", session: latest };
  }

  private pullRequestOpen(task: TaskRow, session: SessionRow): boolean | undefined {
    const known = this.pullRequests.get(task.id);
    const key = this.idleKey(session);
    return known !== undefined && "opened" in known && key !== undefined && known.key === key ? known.opened : undefined;
  }

  /** The signed-in user's HumanLayer tasks that are still work, as Active Work rows. */
  activeWork(owner: string | undefined): ActiveWorkItem[] {
    const items: ActiveWorkItem[] = [];
    for (const task of this.ownTasks(owner)) {
      const state = this.state(task);
      if (state.status === "done" || state.status === "no_session") continue;
      const host = this.hostLabel(state.session.host_id);
      const project = this.projectName(task);
      items.push({
        id: `humanlayer:${task.id}`, conversation_id: `humanlayer:${task.id}`, title: task.name, status: state.status, is_job: false,
        ...(host === undefined ? {} : { host }),
        ...(state.detail === undefined ? {} : { detail: state.detail }),
        started_at: epochMs(state.session.created_at),
        source: { type: "humanlayer", task_id: task.id, deep_link: `${this.appOrigin}/tasks/${task.id}`, workflow: task.workflow_type,
          ...(project === undefined ? {} : { project_name: project }),
          ...(state.pending_approval_id === undefined ? {} : { pending_approval_id: state.pending_approval_id }) },
      });
    }
    return items;
  }
}
