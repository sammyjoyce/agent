import type { Identity } from "./session.js";
import type { HumanLayerRpc } from "./rpc.js";
import { CreateTaskReply, HostRows, ProjectsReply, RepositorySourcesReply, UpdateTaskReply, type HostRow, type Project, type RepositorySource } from "./rows.js";

export type LaunchWorkflow = "freeform" | "outline_only";
/** `host` is a HumanLayer host's name, as its daemon reports the machine's hostname, or its host ID. */
export type LaunchRequest = { project: string; request: string; workflow: LaunchWorkflow; host: string };
/** UUIDv7s chosen before the first attempt, so a retried or replayed launch finds its own task. */
export type LaunchIds = { task_id: string; session_id: string; event_id: string };

/**
 * The direct-request rows of the launch table. The user asked for the work, so
 * the session runs in `auto`, and nothing advances to the next stage alone:
 * a clear fix starts implementing; larger work starts with research.
 */
export const DIRECT_REQUEST_LAUNCHES = {
  freeform: { workflowType: "freeform", intent: "implementation", permissionsMode: "auto" },
  outline_only: { workflowType: "outline_only", intent: "research", permissionsMode: "auto" },
} as const satisfies Record<LaunchWorkflow, { workflowType: LaunchWorkflow; intent: string; permissionsMode: string }>;
const NO_AUTO_ADVANCE = { autoAdvanceQuestionsToResearch: false, autoAdvanceResearchToDesign: false, autoAdvancePlanToWorktree: false,
  autoAdvanceWorktreeToImplementation: false, autoAdvanceImplementationToPr: false } as const;
/** HumanLayer's own defaults for a first session. */
const CODING_AGENT = { codingAgent: "claude", provider: "anthropic", model: "opus" } as const;

export type ProjectMatch =
  | { kind: "found"; project: Project }
  | { kind: "ambiguous"; candidates: Project[] }
  | { kind: "missing"; available: Project[] };

function key(value: string): string { return value.normalize("NFKC").trim().toLocaleLowerCase(); }

/**
 * Finds the project a request names: by ID, then by project name, then by a
 * repository's `owner/name` or `name`. Several matches, or none, are a
 * question for the user; this never creates a project.
 */
export function matchProject(projects: readonly Project[], wanted: string): ProjectMatch {
  const open = projects.filter((project) => !project.archived), name = key(wanted);
  const decide = (matches: Project[]): ProjectMatch | undefined => matches.length === 0 ? undefined
    : matches.length === 1 && matches[0] !== undefined ? { kind: "found", project: matches[0] } : { kind: "ambiguous", candidates: matches };
  return decide(open.filter((project) => project.id === wanted.trim()))
    ?? decide(open.filter((project) => key(project.name) === name))
    ?? decide(open.filter((project) => project.repositories.some(({ repositoryIdentity }) => {
      const path = repositoryIdentity.split("/").slice(1);
      return [path.join("/"), path.at(-1) ?? ""].some((candidate) => key(candidate) === name);
    })))
    ?? { kind: "missing", available: open };
}

/**
 * HumanLayer's own rule (riptide-ui `host-status.ts`): a host is online only
 * while its last heartbeat is under 30 seconds old. The sweeper marks a silent
 * host offline only after 120 seconds, so `status` alone overstates it.
 */
export const HOST_STALE_AFTER_MS = 30_000;
export function hostOnline(row: HostRow, now: number): boolean {
  return row.status === "online" && BigInt(now) - BigInt(row.last_seen) < BigInt(HOST_STALE_AFTER_MS);
}

/** How a host reads to a person: its name, or its ID when it reported none. */
export function hostLabel(row: Pick<HostRow, "host_id" | "host_name">): string { return row.host_name ?? row.host_id; }

/** This account's live hosts; HumanLayer only launches on the caller's own hosts. */
function ownLiveHosts(rows: readonly HostRow[], identity: Identity, now: number): HostRow[] {
  return rows.filter((row) => row.user_id === identity.user_id && hostOnline(row, now));
}

/** The newest live row of `host`, by name or ID. A row without a name matches only by ID. */
export function onlineHost(rows: readonly HostRow[], host: string, identity: Identity, now: number): HostRow | undefined {
  return ownLiveHosts(rows, identity, now).filter((row) => row.host_id === host.trim() || (row.host_name !== null && key(row.host_name) === key(host)))
    .sort((left, right) => BigInt(right.last_seen) > BigInt(left.last_seen) ? 1 : BigInt(right.last_seen) < BigInt(left.last_seen) ? -1 : 0)[0];
}

/**
 * As HumanLayer's launcher (riptide-ui `ensureRepositorySources`): a host that
 * has never placed one of the project's repositories must be told where it
 * comes from, or `tasks.v2.create` refuses with REPOSITORY_SOURCES_REQUIRED.
 * Each `unknown` source becomes a managed clone; saved checkouts and clones
 * stay as they are. Returns the repositories it chose for.
 */
export async function ensureRepositorySources(rpc: HumanLayerRpc, projectId: string, hostId: string, signal: AbortSignal): Promise<string[]> {
  const saved = await rpc.call("projects.v2.repositorySources.get", { projectId, hostId }, RepositorySourcesReply, signal);
  const unknown = Object.entries(saved.sources).flatMap(([identity, source]) => source.kind === "unknown" ? [identity] : []);
  if (unknown.length === 0) return [];
  const managed: RepositorySource = { kind: "managed_clone" };
  const sources = Object.fromEntries(Object.entries(saved.sources).map(([identity, source]) => [identity, source.kind === "unknown" ? managed : source]));
  await rpc.call("projects.v2.repositorySources.upsert", { projectId, hostId, sources }, RepositorySourcesReply, signal);
  return unknown;
}

/** The request's first line, at most 80 characters. */
export function taskName(request: string): string {
  const line = request.split("\n").map((value) => value.replace(/\s+/g, " ").trim()).find((value) => value.length > 0) ?? "Coding task";
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80), space = cut.lastIndexOf(" ");
  return (space > 40 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/** As HumanLayer's launcher: a readable stem and the task ID's last four characters, safe as a branch and a folder. */
export function taskSlug(name: string, taskId: string): string {
  const stem = name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  return `${stem.length === 0 ? "task" : stem}-${taskId.replaceAll("-", "").slice(-4)}`;
}

/** The `tasks.v2.create` input for a direct request; `repositories` are the project's own, each on the task's branch. */
export function createTaskInput({ request, project, hostId, ids }: { request: LaunchRequest; project: Project; hostId: string; ids: LaunchIds }) {
  const row = DIRECT_REQUEST_LAUNCHES[request.workflow];
  const name = taskName(request.request), slug = taskSlug(name, ids.task_id);
  // RPI sessions read the request from the task's task.md, as the launcher's do.
  const first = request.workflow === "freeform" ? { title: name, text: request.request }
    : { title: `research: ${name}`, text: `use the rpi:create-research skill for .humanlayer/tasks/${slug}` };
  return {
    taskId: ids.task_id, workspaceId: ids.task_id, sessionId: ids.session_id, eventId: ids.event_id,
    projectId: project.id, name, slug,
    repositories: project.repositories.map((repository) => ({ ...repository, branch: slug })),
    taskContent: request.request, ticketDescription: request.request,
    workflowType: row.workflowType, ...NO_AUTO_ADVANCE,
    firstSession: { id: ids.session_id, eventId: ids.event_id, title: first.title, text: first.text, hostId,
      ...CODING_AGENT, permissionsMode: row.permissionsMode, intent: row.intent },
  };
}

export type LaunchOutcome =
  | { status: "launched"; task_id: string; session_id: string; project: string; host: string; workflow: LaunchWorkflow; deep_link: string;
    slack_notifications_muted: boolean; new_managed_clones?: string[]; warning?: string }
  | { status: "needs_choice"; reason: "ambiguous_project" | "unknown_project"; question: string; projects: { name: string; repositories: string[] }[] }
  | { status: "host_offline"; host: string; question: string; online_hosts: string[] };

function described(project: Project) { return { name: project.name, repositories: project.repositories.map((repository) => repository.repositoryIdentity) }; }

/**
 * Resolves the project and host, creates the task with its first session, and
 * mutes HumanLayer's Slack notices for it, since Beep Boop announces it.
 */
export async function launchCodingTask(rpc: HumanLayerRpc, identity: Identity, request: LaunchRequest, ids: LaunchIds,
  appOrigin: string, now: number, signal: AbortSignal): Promise<LaunchOutcome> {
  const { projects } = await rpc.call("projects.v2.list", { archived: false }, ProjectsReply, signal);
  const match = matchProject(projects, request.project);
  if (match.kind === "ambiguous") return { status: "needs_choice", reason: "ambiguous_project", projects: match.candidates.map(described),
    question: `Several HumanLayer projects match "${request.project}". Which one should the task use?` };
  if (match.kind === "missing") return { status: "needs_choice", reason: "unknown_project", projects: match.available.map(described),
    question: `HumanLayer has no project named "${request.project}". Which project should the task use? Beep Boop does not create projects.` };
  const { rows } = await rpc.call("sync.v2.onlineHosts", { limit: 1000 }, HostRows, signal);
  const host = onlineHost(rows, request.host, identity, now);
  if (host === undefined) {
    const online = [...new Set(ownLiveHosts(rows, identity, now).map(hostLabel))].sort();
    return { status: "host_offline", host: request.host, online_hosts: online,
      question: `${request.host} is not online in HumanLayer. Launch on another host, or wait until ${request.host} is back?` };
  }
  const cloned = await ensureRepositorySources(rpc, match.project.id, host.host_id, signal);
  const created = await rpc.call("tasks.v2.create", createTaskInput({ request, project: match.project, hostId: host.host_id, ids }), CreateTaskReply, signal);
  const launched = { status: "launched" as const, task_id: created.taskId, session_id: created.sessionId, project: match.project.name,
    host: hostLabel(host), workflow: request.workflow, deep_link: `${appOrigin}/tasks/${created.taskId}`,
    ...(cloned.length === 0 ? {} : { new_managed_clones: cloned }) };
  try {
    await rpc.call("tasks.update", { taskId: created.taskId, slackNotificationsMuted: true }, UpdateTaskReply, signal);
    return { ...launched, slack_notifications_muted: true };
  } catch (error) {
    signal.throwIfAborted();
    return { ...launched, slack_notifications_muted: false,
      warning: `The task runs, but HumanLayer may also post it to Slack: ${error instanceof Error ? error.message : String(error)}` };
  }
}
