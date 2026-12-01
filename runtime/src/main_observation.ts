import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, ROOT_CONVERSATION_ID, type Conversation, type Harness, type Session, type TaskId, type TaskInspection } from "@earendil-works/pi-durable";
import type { InputWorkState } from "./generated/InputWorkState.js";
import type { RuntimeEventKind } from "./generated/RuntimeEventKind.js";
import type { ActionCards } from "./actions/engine.js";
import { isUserNotice, MainResponses, noticeAuditId, visibleTranscript, withActionCard } from "./transcript.js";
import { mainResponse } from "./main_response.js";
import { observeTranscriptVisibility } from "./transcript_visibility.js";
import { inputReceipts } from "./input_delivery.js";

export type MainWorkState = { type: "idle" } | { type: "running" } | Extract<InputWorkState, { type: "blocked" }>;

/** Inspect the active run and its owned work without enabling scheduling. */
export async function inspectMainWork(session: Harness, root: Conversation): Promise<MainWorkState> {
  const run = (await session.snapshot(LiveDoc, root.id, BACKGROUND_CONTEXT))?.run;
  if (run === undefined) return { type: "idle" };
  const tasks = (await session.inspect(BACKGROUND_CONTEXT)).tasks;
  const byId = new Map<TaskId, TaskInspection>(tasks.map((task) => [task.record.id, task]));
  const blocked = tasks.find((task) => {
    if (task.state.kind !== "blocked") return false;
    let owner: TaskInspection | undefined = task;
    while (owner !== undefined && !owner.record.background) {
      if (owner.record.id === run.taskId) return true;
      owner = owner.record.owner === undefined ? undefined : byId.get(owner.record.owner);
    }
    return false;
  });
  if (blocked?.state.kind !== "blocked") return { type: "running" };
  return { type: "blocked", reason: blocked.state.reason };
}

/** Admission retries and reconnect must agree about terminal Pi submissions. */
export async function reconcileMainInput(root: Conversation, input_id: string, session: Harness, snapshot?: MainWorkState): Promise<RuntimeEventKind[] | undefined> {
  const saved = await root.commit((tx) => tx.submissionByRequest(root.id, input_id), BACKGROUND_CONTEXT);
  if (saved === undefined) return undefined;
  let work: InputWorkState | undefined;
  if (saved.status === "queued" || saved.status === "placed") {
    const current = snapshot ?? await inspectMainWork(session, root);
    work = current.type === "blocked" ? { type: "blocked", reason: current.reason }
      : { type: saved.status === "queued" ? "queued" : "running" };
  }
  const events = inputReceipts(saved, input_id, work);
  if (root.id === ROOT_CONVERSATION_ID && saved.type === "input" && saved.status === "done" && saved.entry !== undefined) {
    const response = await mainResponse(session, root, saved.entry, saved.answer);
    if (response.text.trim() && await session.snapshot(MainResponses, root.id, saved.answer.toString(), BACKGROUND_CONTEXT) !== undefined) {
      events.push({ type: "answer", conversation_id: root.id.toString(), ...response });
    }
  }
  return events;
}

/** Main notices can be published by a worker while the root has no execution.
 * Observe the durable entry, not its anonymous execution-local notification.
 * This never claims execution or forwards effects, tool arguments or references.
 * A notice that shows an action card carries the card as it is now; notices
 * pass one at a time, in commit order, while a card is read.
 */
export async function watchMainNotices(session: Session, root: Conversation, emit: (event: RuntimeEventKind) => void, cards?: ActionCards): Promise<() => void> {
  let closed = false, chain = Promise.resolve(), joining = 0;
  const observation = await observeTranscriptVisibility(session, root.id, (entry, visibility) => {
    if (!isUserNotice(entry) && entry.kind !== "agent.notice") return;
    const notices = visibleTranscript(entry, visibility).filter((message) => message.role === "notice");
    if (notices.length === 0) return;
    // A notice without a card goes out as it commits, unless a card read ahead of it still runs.
    if (joining === 0 && (cards === undefined || noticeAuditId(entry) === undefined)) {
      for (const message of notices) emit({ type: "message", message });
      return;
    }
    joining += 1;
    chain = chain.then(async () => {
      const joined = await withActionCard(entry, notices, cards);
      if (!closed) for (const message of joined) emit({ type: "message", message });
    }).catch((error: unknown) => { console.error(`A notice could not be delivered: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { joining -= 1; });
  });
  return () => { closed = true; observation.close(); };
}

export interface WorkingWatch {
  close(): void;
  isRunning(): boolean;
}

function hasActiveRun(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && "run" in value && value.run !== undefined && value.run !== null;
}

/** Observe Pi's LiveDoc.run transitions on a conversation so observers learn when
 *  a turn starts or finishes (including background wakes with no client turn owner). */
export async function watchConversationWorking(
  session: Harness,
  conversation: Conversation,
  hasLiveTurn: () => boolean,
  emit: (event: RuntimeEventKind) => void,
): Promise<WorkingWatch> {
  let running = false;
  let observed = false;
  const commits = session.observeCommits({
    advance(publication) {
      for (const change of publication.changes) {
        if (change.type !== "document" || change.conversationId !== conversation.id
          || change.record.kind !== LiveDoc.definition.kind) continue;
        const next = change.kind === "change" && hasActiveRun(change.value);
        if (!observed) {
          observed = true;
          running = next;
          if (next) emit({ type: "conversation_state", working: true });
          continue;
        }
        if (next === running) continue;
        running = next;
        if (next) emit({ type: "conversation_state", working: true });
        else if (!hasLiveTurn()) emit({ type: "conversation_state", working: false });
      }
    },
    end() {},
  });
  try {
    const initial = (await session.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT))?.run !== undefined;
    if (!observed) {
      observed = true;
      running = initial;
    }
    return {
      close: () => commits.detach(),
      isRunning: () => running,
    };
  } catch (error) {
    commits.detach();
    throw error;
  }
}
