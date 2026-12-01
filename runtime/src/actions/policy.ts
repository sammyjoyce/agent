import { setImmediate } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import { CompactionEntry, type Cursor, type EntryId, type EntryRecord, type Harness, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { InputOrigin } from "../generated/InputOrigin.js";
import { nativeConversationId, TaskError } from "../tasks.js";
import { taskMessageSender } from "../task-messages.js";

/** Every origin a client sends is a person at that client; anything else, including none, is not. */
const HUMAN_ORIGINS: Readonly<Record<InputOrigin, string>> = {
  cli: "the beep-boop command line",
  ios: "the iPhone or iPad app",
  siri: "Siri on the iPhone",
  carplay: "CarPlay",
};

/** The interface a human turn came from, as an audit record or a HumanLayer comment names it. */
export function deviceOf(origin: InputOrigin): string { return HUMAN_ORIGINS[origin]; }

function humanOrigin(value: unknown): InputOrigin | null {
  return typeof value === "string" && Object.hasOwn(HUMAN_ORIGINS, value) ? value as InputOrigin : null;
}

/** A nested call's ID is `<caller's call ID>/<key>`; only the outermost call is in the transcript. */
function lineage(callId: string): string[] {
  const ids = [callId];
  for (let end = callId.lastIndexOf("/"); end > 0; end = callId.lastIndexOf("/", end - 1)) ids.push(callId.slice(0, end));
  return ids;
}

function callsTool(entry: EntryRecord, ids: readonly string[]): boolean {
  return entry.model?.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && ids.includes(part.id))) ?? false;
}

/** The origin of an input a person sent from a client: an `agent.input` with a known origin and no task as its sender; null for anything else. */
function humanInput(entry: EntryRecord): InputOrigin | null {
  if (entry.kind !== "agent.input") return null;
  let sender;
  try { sender = taskMessageSender(entry.data); } catch { return null; }
  if (sender !== undefined) return null;
  const data = entry.data;
  return data !== null && typeof data === "object" && !Array.isArray(data) ? humanOrigin(data.origin) : null;
}

/** The person's input a turn answers: where they sent it from, and its entry. */
export type HumanInput = { origin: InputOrigin; input_entry_id: number };

/**
 * The input the tool call answers: the newest user message before the
 * assistant message that made the call. Only an `agent.input` a client sent
 * with a known origin, and no task as its sender, is a person's. A task's
 * message, a reset's handoff, a source update and an input without an origin
 * are not. A compaction summary is skipped: it restates earlier context and
 * is not a new input.
 */
export async function turnOrigin(harness: Harness, api: Pick<ToolExecutionApi, "conversationId" | "callId">, context: Context): Promise<HumanInput | null> {
  const conversation = await harness.conversation(api.conversationId, context);
  if (conversation === undefined) return null;
  const ids = lineage(api.callId);
  let found = false, cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "descending" }, 64, cursor, context);
    for (const entry of page.items) {
      if (!found) { found = callsTool(entry, ids); continue; }
      if (CompactionEntry.is(entry) || !(entry.model?.some((message) => message.role === "user") ?? false)) continue;
      const origin = humanInput(entry);
      return origin === null ? null : { origin, input_entry_id: entry.id };
    }
    cursor = page.next;
    await setImmediate();
  } while (cursor !== undefined);
  return null;
}

/**
 * Approve, merge and permission changes act as the user in HumanLayer, so
 * they run only in a turn the user started from a client: never in a task,
 * triage, a job, or a turn without an origin. Throws otherwise. The origin
 * says who started the turn, not that the user asked for this act: content
 * the assistant read in the turn may ask too, so each gated act is also bound
 * to something the user was shown before this input.
 */
export async function requireHumanOrigin(harness: Harness, api: Pick<ToolExecutionApi, "conversationId" | "callId">, context: Context): Promise<HumanInput> {
  const input = await turnOrigin(harness, api, context);
  if (input === null) {
    throw new TaskError("Only the user's own message can approve, merge or change permissions in HumanLayer; " +
      "this turn did not start from the user at a client. Tell the user what is waiting and let them answer.");
  }
  return input;
}

/** The first input a person sent in `conversationId` after entry `after`, or undefined when none has arrived. */
export async function firstHumanInputAfter(harness: Harness, conversationId: string, after: number, context: Context): Promise<number | undefined> {
  const conversation = await harness.conversation(nativeConversationId(conversationId), context);
  if (conversation === undefined) return undefined;
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "ascending", minEntryId: (after + 1) as EntryId }, 64, cursor, context);
    for (const entry of page.items) if (entry.id > after && humanInput(entry) !== null) return entry.id;
    cursor = page.next;
    await setImmediate();
  } while (cursor !== undefined);
  return undefined;
}

/** Shell commands that destroy data, rewrite history, publish or change a machine, which a driver should not approve by voice. */
const DESTRUCTIVE_COMMANDS: readonly RegExp[] = [
  /\brm\s+(?:-\w*[rRf]|--recursive|--force)/,
  // Any push, whatever git's own options come first: on a repository whose main branch deploys, a push is a release.
  /\bgit(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--?[\w-]+(?:=\S+)?))*\s+push\b/,
  /\bgh\s+pr\s+merge\b/,
  /\bgit\s+(?:reset\s+--hard|clean\s+-\w*f|branch\s+-D|filter-branch|filter-repo|stash\s+(?:drop|clear))\b/,
  /\bgit\s+(?:checkout|restore)\s+(?:--\s+)?\.(?:\s|$)/,
  /\b(?:mkfs(?:\.\w+)?|dd|shred|wipefs|fdisk|parted|diskutil|shutdown|reboot|poweroff|halt|sudo|doas|nixos-rebuild|darwin-rebuild|nix-collect-garbage)\b/,
  /\bnix\s+store\s+(?:gc|delete)\b/,
  /\b(?:drop|truncate)\s+(?:table|database|schema)\b/i,
  /\bdelete\s+from\b/i,
  /\bkill(?:all)?\s+-(?:9|KILL)\b/,
  /\bch(?:mod|own)\s+-\w*R/,
  /\bfind\b[^\n]*\s-delete\b/,
  /\b(?:terraform|tofu)\s+(?:apply|destroy)\b/,
  /\bpulumi\s+(?:up|destroy)\b/,
  /\bkubectl\s+delete\b/,
  /\bgh\s+(?:repo|release)\s+delete\b/,
  /\b(?:docker|podman)\s+(?:system\s+prune|volume\s+rm|rmi?)\b/,
  /\bincus\s+(?:delete|rm)\b/,
  /\bsystemctl\s+(?:stop|disable|mask|restart|kill)\b/,
  /\b(?:curl|wget)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/,
];
/** Words that make an approval a payment or a money movement. */
const FINANCIAL = /\b(?:payments?|pay|purchase|checkout|invoice|refund|charge|payout|transfer\s+funds|wire\s+transfer|stripe|paypal|billing)\b/i;
/** A tool whose own name says it deletes or destroys. */
const DESTRUCTIVE_TOOL = /(?:^|[_.-])(?:delete|destroy|drop|remove|purge|wipe)(?:$|[_.-])/i;

/** The command an approval would run: a shell tool's `command`, else its whole input as text. */
export function approvalCommand(toolInput: unknown): string {
  if (toolInput !== null && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const command = (toolInput as Record<string, unknown>).command;
    if (typeof command === "string") return command;
  }
  return typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput ?? null);
}

/**
 * The CarPlay rule for one approval: a driver may not approve a destructive
 * or financial tool call by voice. Returns why, or undefined when it may.
 */
export function carPlayRefusal(approval: { tool_name: string; tool_input: unknown }): string | undefined {
  const command = approvalCommand(approval.tool_input);
  if (DESTRUCTIVE_TOOL.test(approval.tool_name) || DESTRUCTIVE_COMMANDS.some((pattern) => pattern.test(command))) {
    return "This approval runs a destructive or publishing command. Approve it on a screen: the iPhone or iPad app, or HumanLayer.";
  }
  if (FINANCIAL.test(command)) return "This approval moves money. Approve it on a screen: the iPhone or iPad app, or HumanLayer.";
  return undefined;
}

/** The CarPlay rule for a merge, proposed or confirmed: a merge publishes, as a push does. */
export const CARPLAY_MERGE_REFUSAL = "A merge publishes, and on a repository that deploys from main it releases. Merge it on a screen: the iPhone or iPad app, or HumanLayer.";

/** The CarPlay rule for a permission change: `bypass` approves every pending approval unseen. */
export function carPlayPermissionsRefusal(mode: string): string | undefined {
  return mode === "bypass" ? "Switching a session to bypass approves everything it waits on, unseen. Do that on a screen." : undefined;
}
