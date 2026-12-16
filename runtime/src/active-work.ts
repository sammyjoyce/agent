import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { CodingWork } from "./generated/CodingWork.js";
import type { ActiveWorkChild } from "./generated/ActiveWorkChild.js";
import type { ActiveWorkItem } from "./generated/ActiveWorkItem.js";
import type { ActiveWorkStatus } from "./generated/ActiveWorkStatus.js";
import type { TaskAgentRecord } from "./generated/TaskAgentRecord.js";
import type { TaskGraphActor } from "./generated/TaskGraphActor.js";
import type { TaskGraphBlocked } from "./generated/TaskGraphBlocked.js";
import type { TaskGraphNode } from "./generated/TaskGraphNode.js";
import type { TaskGraphSidechat } from "./generated/TaskGraphSidechat.js";
import type { TaskRecord } from "./generated/TaskRecord.js";
import type { TaskState } from "./generated/TaskState.js";
import type { WorkerState } from "./generated/WorkerState.js";
import { excerpt, firstMeaningfulLine } from "./message-presentation.js";
import { isJobTask, ownerWaitSince } from "./tasks.js";

/** An owner wait this old or older is stale. */
export const OWNER_WAIT_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const DETAIL_SUMMARY_LIMIT = 120;
const TOOLS_PER_ITEM_LIMIT = 6;

function workerHostName(worker: WorkerState): string | undefined {
  switch (worker.state) {
    case "allocating":
    case "bound":
    case "resuming":
    case "resume_uncertain":
    case "uncertain":
      return worker.host.name;
    case "unassigned":
      return undefined;
    default: {
      const unsupported: never = worker;
      return unsupported;
    }
  }
}

function isRunningLiveNode(node: TaskGraphNode): boolean {
  return node.blocked === null && (node.state.status === "running" || node.state.status === "pending");
}

function blockedLabel(blocked: TaskGraphBlocked): string {
  switch (blocked) {
    case "missing_task": return "Worker update required";
    case "task_too_old": return "Task definition updated";
    case "migration_failed": return "Task state migration failed";
    case "restart_limit": return "Restart limit reached";
    default: { const unsupported: never = blocked; return String(unsupported); }
  }
}

function nodeWaitingDetail(nodes: readonly TaskGraphNode[]): string | undefined {
  const blocked = nodes.find((node) => node.blocked !== null)?.blocked;
  if (blocked !== null && blocked !== undefined) return blockedLabel(blocked);
  const wait = nodes.find(node => node.state.status === "waiting_signal" || node.state.status === "sleeping")?.state;
  if (wait?.status !== "waiting_signal" && wait?.status !== "sleeping") return undefined;
  const date = wait.until === undefined ? undefined : new Date(wait.until);
  const deadline = date && Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
  if (wait.status === "waiting_signal") return deadline ? "Waiting for an update or " + deadline : "Waiting for an update";
  return deadline ? "Waiting until " + deadline : "Waiting for the next check";
}

function earliestStartedAt(nodes: readonly TaskGraphNode[]): number | undefined {
  let earliest: number | undefined;
  for (const node of nodes) {
    if (node.started_at === undefined) continue;
    if (earliest === undefined || node.started_at < earliest) earliest = node.started_at;
  }
  return earliest;
}

function formatConversationTools(nodes: readonly TaskGraphNode[]): string[] {
  const toolNodes = nodes.filter((node): node is TaskGraphNode & { kind: { type: "tool"; name: string } } =>
    node.kind.type === "tool" && node.kind.name !== null);
  const hasNonWrapperTool = toolNodes.some((node) => node.kind.name !== "codemode");
  const visible = hasNonWrapperTool ? toolNodes.filter((node) => node.kind.name !== "codemode") : toolNodes;
  const formatted: string[] = [];
  for (const node of visible) {
    const entry = node.argument_summary === undefined ? node.kind.name : `${node.kind.name}: ${node.argument_summary}`;
    if (!formatted.includes(entry)) formatted.push(entry);
    if (formatted.length >= TOOLS_PER_ITEM_LIMIT) break;
  }
  return formatted;
}

function waitDetail(
  taskSummary: string,
  waiting: Extract<TaskState, { state: "waiting" }>,
): string | undefined {
  const summary = firstMeaningfulLine(taskSummary, DETAIL_SUMMARY_LIMIT);
  if (waiting.target === "owner") return summary;
  const actor = waiting.actor.trim() || "external check";
  if (summary === undefined || summary.toLowerCase().includes(actor.toLowerCase())) {
    return excerpt(`Waiting on ${actor}`, DETAIL_SUMMARY_LIMIT);
  }
  return excerpt(`Waiting on ${actor} · ${summary}`, DETAIL_SUMMARY_LIMIT);
}

function conversationRow(
  id: string,
  conversationId: string,
  title: string,
  nodes: readonly TaskGraphNode[],
  sidechatSlug?: string,
): ActiveWorkItem {
  const tools = formatConversationTools(nodes);
  const running = nodes.some(isRunningLiveNode);
  const detail = running ? tools[0] : nodeWaitingDetail(nodes);
  const startedAt = earliestStartedAt(nodes);
  return {
    id,
    conversation_id: conversationId,
    title,
    status: running ? "running" : "waiting_external",
    is_job: false,
    ...(sidechatSlug === undefined ? {} : { sidechat_slug: sidechatSlug }),
    ...(detail === undefined ? {} : { detail }),
    ...(startedAt === undefined ? {} : { started_at: startedAt }),
    ...(tools.length === 0 ? {} : { tools }),
  };
}

function childRow(
  agent: TaskAgentRecord,
  agentNodes: readonly TaskGraphNode[],
  parentHasLiveNodes: boolean,
): ActiveWorkChild | undefined {
  const workerStarting = agent.worker.state === "allocating" || agent.worker.state === "resuming";
  const activeOpen = agent.state.state === "open" && (workerStarting || (parentHasLiveNodes && agent.pending.length > 0));
  if (agentNodes.length === 0 && !activeOpen) return undefined;
  const tools = formatConversationTools(agentNodes);
  const running = agentNodes.some(isRunningLiveNode) || workerStarting;
  const host = workerHostName(agent.worker);
  const detail = tools[0]
    ?? (workerStarting ? "Starting worker" : nodeWaitingDetail(agentNodes))
    ?? excerpt(agent.outcome, DETAIL_SUMMARY_LIMIT);
  return {
    agent_id: agent.id,
    conversation_id: agent.conversation_id,
    title: agent.title,
    status: running ? "running" : "waiting_external",
    ...(host === undefined ? {} : { host }),
    ...(detail === undefined ? {} : { detail }),
    tools,
  };
}

function taskRow(
  task: TaskRecord,
  nodesByConv: ReadonlyMap<string, readonly TaskGraphNode[]>,
  handledConversations: Set<string>,
  now: number,
): ActiveWorkItem | undefined {
  const taskNodes = nodesByConv.get(task.conversation_id) ?? [];
  handledConversations.add(task.conversation_id);

  const children: ActiveWorkChild[] = [];
  for (const agent of task.agents) {
    const agentNodes = nodesByConv.get(agent.conversation_id) ?? [];
    handledConversations.add(agent.conversation_id);
    const child = childRow(agent, agentNodes, taskNodes.length > 0);
    if (child !== undefined) children.push(child);
  }

  const parentStarting = task.worker.state === "allocating" || task.worker.state === "resuming";
  const waitingTask = task.state.state === "waiting";
  if (taskNodes.length === 0 && children.length === 0 && !waitingTask && !parentStarting) return undefined;

  const tools = formatConversationTools(taskNodes);
  const runningChild = children.find((child) => child.status === "running");
  const parentRunning = taskNodes.some(isRunningLiveNode) || parentStarting;

  let status: ActiveWorkStatus;
  let detail: string | undefined;
  if (task.state.state === "waiting" && task.state.target === "owner" && !parentRunning) {
    status = "waiting_owner";
    detail = waitDetail(task.summary, task.state);
  } else if (parentRunning || runningChild !== undefined) {
    status = "running";
    detail = tools[0]
      ?? (runningChild !== undefined ? `${runningChild.title}${runningChild.detail === undefined ? "" : ` · ${runningChild.detail}`}` : undefined)
      ?? (parentStarting ? "Starting worker" : undefined);
  } else if (task.state.state === "waiting") {
    status = "waiting_external";
    detail = waitDetail(task.summary, task.state);
  } else {
    status = "waiting_external";
    detail = taskNodes.length > 0 ? nodeWaitingDetail(taskNodes) : children[0]?.detail;
  }

  const childNodes = task.agents.flatMap((agent) => nodesByConv.get(agent.conversation_id) ?? []);
  const startedAt = earliestStartedAt([...taskNodes, ...childNodes]) ?? task.started_at ?? task.updated_at;
  const host = workerHostName(task.worker);
  const isJob = isJobTask(task) || task.scheduled_run !== undefined;
  const since = status === "waiting_owner" ? ownerWaitSince(task) : undefined;
  return {
    id: `task:${task.id}`,
    task_id: task.id,
    conversation_id: task.conversation_id,
    title: task.title,
    status,
    is_job: isJob,
    ...(host === undefined ? {} : { host }),
    ...(detail === undefined ? {} : { detail }),
    ...(startedAt === undefined ? {} : { started_at: startedAt }),
    ...(tools.length === 0 ? {} : { tools }),
    ...(children.length === 0 ? {} : { children }),
    ...(since === undefined ? {} : { owner_wait: { since, stale: now - since >= OWNER_WAIT_STALE_AFTER_MS } }),
  };
}

const actionLabel: Record<CodingWork["questions"][number]["action"], string> = {
  runChecks: "Run checks?", continueReview: "Continue the review?", useWorkspace: "Use the workspace?",
};

function codingRow(item: CodingWork): ActiveWorkItem {
  const [first] = item.questions;
  const detail: Record<CodingWork["state"], string> = {
    decision: first && item.questions.length === 1 ? actionLabel[first.action] : item.questions.length + " coding decisions need review",
    answerPending: "Answer pending confirmation", answerUnknown: "Answer delivery unknown",
    paused: "Paused", stopping: "Grants stopped. Cleanup unconfirmed.",
    unavailable: "Supervision unavailable", inspecting: "Checking current state", waiting: "Waiting for an update",
  };
  return { id: "coding:" + item.assignmentId, task_id: item.parentId, conversation_id: item.conversationId,
    title: "Coding assignment", is_job: false, detail: detail[item.state],
    status: item.state === "decision" ? "waiting_owner" : item.state === "inspecting" ? "running" : "waiting_external" };
}

export function buildActiveWork(
  nodes: readonly TaskGraphNode[],
  records: readonly TaskRecord[],
  actors: ReadonlyMap<string, TaskGraphActor>,
  sidechats?: ReadonlyMap<string, TaskGraphSidechat>,
  now = Date.now(),
  coding: readonly CodingWork[] = [],
): ActiveWorkItem[] {
  const visibleNodes = nodes.filter((node) => !node.background);
  const nodesByConv = new Map<string, TaskGraphNode[]>();
  for (const node of visibleNodes) {
    const existing = nodesByConv.get(node.conversation_id);
    if (existing === undefined) nodesByConv.set(node.conversation_id, [node]);
    else existing.push(node);
  }

  const items = coding.map(codingRow);
  const questions = new Set(items.filter(row => row.status === "waiting_owner"));
  const handledConversations = new Set<string>();
  const mainId = ROOT_CONVERSATION_ID.toString();
  const mainNodes = nodesByConv.get(mainId) ?? [];
  if (mainNodes.length > 0) {
    handledConversations.add(mainId);
    items.push(conversationRow("main", mainId, "Main", mainNodes));
  }

  for (const task of records) {
    const row = taskRow(task, nodesByConv, handledConversations, now);
    if (row !== undefined) items.push(row);
  }

  for (const [conversationId, convNodes] of nodesByConv) {
    if (handledConversations.has(conversationId)) continue;
    const actor = actors.get(conversationId);
    const sidechat = sidechats?.get(conversationId);
    const title = sidechat !== undefined
      ? sidechat.title
      : actor?.type === "task" || actor?.type === "agent"
        ? actor.title
        : `Conversation ${conversationId}`;
    const sidechatSlug = sidechat?.slug;
    items.push(conversationRow(
      sidechatSlug === undefined ? `conv:${conversationId}` : `sidechat:${conversationId}`,
      conversationId, title, convNodes, sidechatSlug));
  }

  const rank = (status: ActiveWorkStatus): number => status === "running" ? 0 : status === "waiting_owner" ? 1 : 2;
  items.sort((left, right) => {
    if (questions.has(left) !== questions.has(right)) return questions.has(left) ? -1 : 1;
    const byStatus = rank(left.status) - rank(right.status);
    if (byStatus !== 0) return byStatus;
    if (left.owner_wait !== undefined && right.owner_wait !== undefined) {
      return Number(left.owner_wait.stale) - Number(right.owner_wait.stale) ||
        right.owner_wait.since - left.owner_wait.since || left.id.localeCompare(right.id);
    }
    if (left.id === "main" && right.id !== "main") return -1;
    if (right.id === "main" && left.id !== "main") return 1;
    const byStart = (left.started_at ?? Number.MAX_SAFE_INTEGER) - (right.started_at ?? Number.MAX_SAFE_INTEGER);
    if (byStart !== 0) return byStart;
    return left.id.localeCompare(right.id);
  });
  return items;
}
