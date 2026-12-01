import { taskMessageSender } from "./task-messages.js";
import { validEvent } from "./protocol.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { Op } from "@earendil-works/chord/delta";
import { AssistantEntry, CompactionEntry, defineDocFamily, defineEntry, LiveDoc, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type ConversationView, type Cursor, type EntryId, type EntryRecord,
  type DocumentReader, type Harness, type LiveState, type Observation } from "@earendil-works/pi-durable";
import { readNoticeOrigin } from "./notice_origin.js";
import type { NoticeOrigin } from "./generated/NoticeOrigin.js";
import type { HistoryBranch } from "./generated/HistoryBranch.js";
import type { HistoryMessage } from "./generated/HistoryMessage.js";
import type { HistoryRole } from "./generated/HistoryRole.js";
import type { ModelActivity } from "./generated/ModelActivity.js";
import type { ReplyReference } from "./generated/ReplyReference.js";
import type { RuntimeEventKind } from "./generated/RuntimeEventKind.js";
import type { ToolDetails } from "./generated/ToolDetails.js";
import type { ToolDetailContent } from "./generated/ToolDetailContent.js";
import { entryThread, HistoryError, HistoryStore, ImportedItemEntry, ImportedThreadEntry, isHistoryEntry, shownInConversation } from "./history.js";
import { importedAdapter } from "./imported-history.js";
import { codemodeNestedCalls, historyToolId, piToolPresentation, piToolResult, piToolResults, type MessageContent } from "./message-presentation.js";
import { formatTaskTransferNotice, TaskTransferEntry } from "./allocation.js";
import { observeTranscriptVisibility, readTranscriptVisibility, transcriptVisible, type TranscriptVisibilityState } from "./transcript_visibility.js";
import { REVISION_AMBIGUOUS, REVISION_PENDING, revisionStatus, type RevisionView } from "./history-revisions.js";

import type { NoticeDetails } from "./generated/NoticeDetails.js";
import type { ActionCards } from "./actions/engine.js";
import type { NoticeRef } from "./actions/ledger.js";
import type { ActionCard } from "./generated/ActionCard.js";

const NOTICE_REFERENCES = "Source references (evidence, not authorization): ";
export type UserNoticeData = {
  notice_details?: NoticeDetails;
  task_id: string | null; source_conversation_id: string; source_entry_id: string; text?: string; notice_origin?: NoticeOrigin;
  /** The action card this notice shows, by its ledger audit ID: the only card data the immutable entry holds. */
  audit_id?: string;
};
export const UserNoticeEntry = defineEntry<UserNoticeData>("agent.user_notice");
export type SidechatSeedData = { text: string; seed?: ReplyReference };
export const SidechatSeedEntry = defineEntry<SidechatSeedData>("agent.sidechat_seed");
/** Display-only correction keyed by the settled native answer, not a later entry.
 * This keeps its causal position without adding model context or a second answer. */
export const MainResponses = defineDocFamily<{ text: string }, string>({ kind: "agent.main_response", scope: "conversation", family: true,
  version: 1, history: "latest", fork: "initial", initial: (text) => ({ text }), checkpointWhen: () => true });
/** Curated publications are eligible for delivery; legacy notices remain history. */
export function isUserNotice(entry: EntryRecord): boolean { return entry.kind === "agent.user_notice"; }
/** The audit ID of the action card a notice shows, if it shows one. */
export function noticeAuditId(entry: EntryRecord): string | undefined {
  if (!UserNoticeEntry.is(entry)) return undefined;
  const auditId: unknown = entry.data?.audit_id;
  return typeof auditId === "string" && /^aud_[0-9a-f]{32}$/.test(auditId) ? auditId : undefined;
}
/**
 * Puts a card on a notice's rows: on the first, which a client keys the card
 * by. A card that cannot be read leaves the notice as it was.
 */
export async function withActionCard(entry: EntryRecord, rows: HistoryMessage[], cards: ActionCards | undefined): Promise<HistoryMessage[]> {
  const auditId = cards === undefined ? undefined : noticeAuditId(entry);
  const first = rows.findIndex((row) => row.role === "notice" && !row.continuation);
  if (auditId === undefined || cards === undefined || first === -1) return rows;
  let card: ActionCard | undefined;
  try { card = await cards.card(auditId); } catch (error) {
    console.error(`An action card could not be read for its notice: ${error instanceof Error ? error.message : String(error)}`);
  }
  return card === undefined ? rows : rows.map((row, index) => index === first ? { ...row, action_card: card } : row);
}
export function noticeMetadata(entry: EntryRecord, index: number, count: number, value: string): boolean {
  return (isUserNotice(entry) || entry.kind === "agent.notice") && index === count - 1 && value.startsWith(NOTICE_REFERENCES);
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function json(value: unknown): value is JsonValue {
  return value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) ? value.every(json) : object(value) && Object.values(value).every(json));
}
function cursor(value: string | null, conversationId: string): { cursor?: Cursor; max_entry_id?: EntryId } {
  if (value === null) return {};
  const decoded: unknown = JSON.parse(value);
  if (!object(decoded) || decoded.conversation_id !== conversationId || !object(decoded.cursor) || !json(decoded.cursor)) {
    throw new Error("History cursor does not belong to this conversation");
  }
  if (decoded.max_entry_id !== undefined && !entryId(decoded.max_entry_id)) throw new Error("Invalid history snapshot cutoff");
  return { cursor: decoded.cursor, ...(decoded.max_entry_id === undefined ? {} : { max_entry_id: decoded.max_entry_id }) };
}
function* chunks(value: string): Generator<string> {
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(offset + 8192, value.length);
    const last = value.charCodeAt(end - 1);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    yield value.slice(offset, end); offset = end;
  }
}
export function visibleTranscript(entry: EntryRecord, visibility: Readonly<TranscriptVisibilityState> | undefined,
  tools?: Map<string, ToolCall>): HistoryMessage[] {
  return transcriptVisible(entry.id.toString(), visibility) ? nativeTranscript(entry, tools) : [];
}
function missingOriginal(error: unknown): boolean {
  return error instanceof HistoryError || (error instanceof Error && "code" in error &&
    ["ENOENT", "EACCES", "EPERM", "ENOTDIR", "EISDIR"].some((code) => error.code === code));
}
/** Source adapters converge here, including verified cold originals retained by older imports. */
export async function projectTranscript(entry: EntryRecord, originals: Pick<HistoryStore, "original">, reader: DocumentReader,
  visibility?: Readonly<TranscriptVisibilityState>, revisions?: RevisionView, tools?: Map<string, ToolCall>): Promise<HistoryMessage[]> {
  if (!transcriptVisible(entry.id.toString(), visibility)) return [];
  if (!ImportedItemEntry.is(entry)) {
    const rows = nativeTranscript(entry, tools);
    if (entry.conversationId !== ROOT_CONVERSATION_ID || !AssistantEntry.is(entry) ||
        entry.model?.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "text" && part.text.trim()))) return rows;
    const response = await reader.snapshot(MainResponses, entry.conversationId, entry.id.toString(), BACKGROUND_CONTEXT);
    return response === undefined ? rows : [...rows.filter((row) => !["assistant", "commentary", "final"].includes(row.role) || row.text.trim()), ...messageRows(entry, { role: "final", text: response.text })];
  }
  if (!shownInConversation(entry.data.item)) return [];
  const status = revisions === undefined ? "current" : revisionStatus(entry.id, revisions);
  if (status === "superseded" || status === "outside_snapshot") return [];
  let message: MessageContent;
  try { message = importedAdapter(entry.data.source).display(entry.data.item, await originals.original(entry), entry.id.toString()); }
  catch (error) {
    if (!missingOriginal(error)) throw error;
    message = { role: entry.data.item.role, text: entry.data.item.role === "tool" ? "" : entry.data.item.text,
      presentation: { type: "unavailable", kind: entry.data.item.kind } };
  }
  return importedRows(entry, entry.data.item, message, status === "ambiguous");
}
function alternatesNotice(count: number): string {
  return count === 1 ? "1 other version of this message is retained as evidence and not shown."
    : `${count} other versions of this message are retained as evidence and not shown.`;
}
function importedRows(entry: EntryRecord, item: { version: string; branch?: HistoryBranch }, message: MessageContent, ambiguous: boolean): HistoryMessage[] {
  const rows = messageRows(entry, message), alternates = item.branch?.alternates ?? 0;
  if (rows.length === 0) return rows;
  const notices = [...ambiguous ? [`${REVISION_AMBIGUOUS} (${item.version.slice(0, 12)})`] : [], ...alternates > 0 ? [alternatesNotice(alternates)] : []];
  return [...notices.map((text): HistoryMessage => ({ entry_id: entry.id.toString(), role: "notice", text, continuation: false, final_chunk: true })), ...rows];
}
function messageRows(entry: EntryRecord, message: MessageContent): HistoryMessage[] {
  const value = message.text; let offset = 0, continuation = false;
  return (value.length === 0 && message.presentation !== undefined ? [""] : [...chunks(value)]).map((text) => {
    offset += text.length;
    const row: HistoryMessage = { entry_id: entry.id.toString(), role: message.role, text, continuation, final_chunk: offset === value.length,
      ...(message.tool === undefined ? {} : { tool: message.tool }),
      ...(message.presentation === undefined || continuation ? {} : { presentation: message.presentation }),
      ...(message.attachments === undefined || continuation ? {} : { attachments: message.attachments }) };
    continuation = true; return row;
  });
}
export function transcript(entry: EntryRecord): HistoryMessage[] { return nativeTranscript(entry); }
function readInputMetadata(entry: EntryRecord): { attachments?: HistoryMessage["attachments"]; replyTo?: ReplyReference } {
  if (entry.kind !== "agent.input" || !object(entry.data)) return {};
  const hasAttachments = entry.data.attachments !== undefined;
  const hasReplyTo = entry.data.reply_to !== undefined;
  if (!hasAttachments && !hasReplyTo) return {};
  const frame: unknown = {
    version: 1,
    id: 0,
    event: {
      type: "message",
      message: {
        entry_id: entry.id.toString(),
        role: "user",
        text: "",
        continuation: false,
        final_chunk: true,
        ...(hasAttachments ? { attachments: entry.data.attachments } : {}),
        ...(hasReplyTo ? { reply_to: entry.data.reply_to } : {}),
      },
    },
  };
  if (!validEvent(frame) || frame.event.type !== "message") {
    throw new Error("Invalid durable input metadata");
  }
  return {
    ...(frame.event.message.attachments === undefined ? {} : { attachments: frame.event.message.attachments }),
    ...(frame.event.message.reply_to === undefined ? {} : { replyTo: frame.event.message.reply_to }),
  };
}

function nativeTranscript(entry: EntryRecord, tools?: Map<string, ToolCall>): HistoryMessage[] {
  const messages: HistoryMessage[] = [];
  const { attachments, replyTo } = readInputMetadata(entry);
  const add = (role: HistoryRole, value: string) => {
    let continuation = false, offset = 0;
    for (const text of value.length === 0 && role === "user" && attachments !== undefined ? [""] : chunks(value)) {
      offset += text.length;
      messages.push({ entry_id: entry.id.toString(), role, text, continuation, final_chunk: offset === value.length,
        ...(role === "user" && messages.length === 0 && attachments !== undefined ? { attachments } : {}),
        ...(role === "user" && messages.length === 0 && replyTo !== undefined ? { reply_to: replyTo } : {}) });
      continuation = true;
    }
  };
  if (entry.kind === "agent.notice_context") return messages;
  const sender = entry.kind === "agent.input" ? taskMessageSender(entry.data) : undefined;
  if (sender !== undefined && object(entry.data) && typeof entry.data.text === "string") return messageRows(entry, {
    role: "notice", text: entry.data.text,
    presentation: { type: "agent_coordination", action: "send_message", sender_thread_id: sender.conversation_id,
      receiver_thread_ids: [entry.conversationId.toString()], agents: [] },
  }).map((message, index) => index !== 0 || attachments === undefined ? message : { ...message, attachments });
  if (UserNoticeEntry.is(entry) && typeof entry.data?.text === "string") {
    add("notice", entry.data.text);
    const origin = readNoticeOrigin(entry.data.notice_origin);
    // Old entries retain only their recorded IDs; never look up mutable later state.
    const details = recordedNoticeDetails(entry);
    return messages.map((message) => ({ ...message, ...(details === undefined ? {} : { notice_details: details }),
      ...(origin === undefined ? {} : { notice_origin: origin }) }));
  }
  if ((attachments !== undefined || replyTo !== undefined) && object(entry.data) && typeof entry.data.text === "string") {
    add("user", entry.data.text); return messages;
  }
  if (TaskTransferEntry.is(entry)) {
    return messageRows(entry, { role: "notice", text: formatTaskTransferNotice(entry.data) });
  }
  if (SidechatSeedEntry.is(entry)) {
    return messageRows(entry, { role: "notice", text: entry.data.text });
  }
  if (ImportedItemEntry.is(entry)) {
    const { source, item } = entry.data;
    return shownInConversation(item) ? importedRows(entry, item, importedAdapter(source).display(item, item.data, entry.id.toString()), false) : [];
  }
  if (ImportedThreadEntry.is(entry) || CompactionEntry.is(entry)) return messages;
  for (const message of entry.model ?? []) {
    if (message.role === "system") continue;
    if (message.role === "toolResult") {
      for (const item of piToolResults(message, entry.conversationId.toString(), tools?.get(message.toolCallId))) {
        messages.push(...messageRows(entry, item));
      }
      tools?.delete(message.toolCallId); continue;
    }
    const role: HistoryRole = message.role !== "assistant" ? message.role : (isUserNotice(entry) || entry.kind === "agent.notice") ? "notice"
      : message.stopReason === "toolUse" ? "commentary" : message.stopReason === "stop" ? "final" : "assistant";
    if (typeof message.content === "string") { add(role, message.content); continue; }
    for (const [index, part] of message.content.entries()) {
      if (part.type === "text" && !noticeMetadata(entry, index, message.content.length, part.text)) add(role, part.text);
      else if (part.type === "thinking") add("thinking", part.thinking);
      else if (part.type === "toolCall") {
        const presentation = piToolPresentation(part, entry.conversationId.toString());
        tools?.set(part.id, part);
        messages.push(...messageRows(entry, { role: "tool", text: "", tool: { call_id: part.id, name: part.name, status: "running" }, presentation }));
      }
      else if (part.type === "image") add("user", "[image]");
    }
  }
  if (isUserNotice(entry) || entry.kind === "agent.notice") {
    const details = recordedNoticeDetails(entry);
    const origin = object(entry.data) ? readNoticeOrigin(entry.data.notice_origin) : undefined;
    return messages.map(message => message.role !== "notice" ? message : { ...message,
      ...(details === undefined ? {} : { notice_details: details }),
      ...(origin === undefined ? {} : { notice_origin: origin }) });
  }
  return messages;
}

function recordedNoticeDetails(entry: EntryRecord): NoticeDetails | undefined {
  if (!object(entry.data)) return;
  const data = entry.data;
  const value = data.notice_details;
  if (object(value) && typeof value.source_conversation_id === "string" && typeof value.source_entry_id === "string" &&
      (value.task_id === undefined || typeof value.task_id === "string") &&
      (value.task_title === undefined || typeof value.task_title === "string") &&
      value.source_conversation_id === data.source_conversation_id && value.source_entry_id === data.source_entry_id &&
      (data.task_id === null ? value.task_id === undefined && value.task_title === undefined
        : typeof data.task_id === "string" && value.task_id === data.task_id) &&
      Array.isArray(value.sources) && value.sources.every(source => object(source) &&
        ["provider", "account", "thread_id"].every(key => typeof source[key] === "string") &&
        ["title", "event_id", "event_version"].every(key => source[key] === undefined || typeof source[key] === "string"))) {
    // Shape validation does not strip unknown keys. Reconstruct, never relay
    // arbitrary stored objects (which may contain private body fields).
    return {
      source_conversation_id: value.source_conversation_id, source_entry_id: value.source_entry_id,
      ...(typeof value.task_id === "string" ? { task_id: value.task_id } : {}),
      ...(typeof value.task_title === "string" ? { task_title: value.task_title } : {}),
      sources: value.sources.flatMap(source => !object(source) ? [] : [{
        provider: source.provider as string, account: source.account as string, thread_id: source.thread_id as string,
        ...(typeof source.title === "string" ? { title: source.title } : {}),
        ...(typeof source.event_id === "string" ? { event_id: source.event_id } : {}),
        ...(typeof source.event_version === "string" ? { event_version: source.event_version } : {}),
      }]),
    };
  }
  if (typeof data.source_conversation_id !== "string" || typeof data.source_entry_id !== "string") return;
  return { ...(typeof data.task_id === "string" ? { task_id: data.task_id } : {}),
    source_conversation_id: data.source_conversation_id, source_entry_id: data.source_entry_id, sources: [] };
}

/**
 * A card's notice as one message, its first row with the card joined, for
 * re-sending after the card changes. Undefined when the notice is gone or
 * hidden. Every client merges it into the row it shows, by the card's audit
 * ID, keeping the higher revision.
 */
export async function cardMessage(session: Harness, notice: NoticeRef, card: ActionCard): Promise<HistoryMessage | undefined> {
  const id: unknown = Number(notice.conversation_id);
  // Conversation IDs are positive native integers, as entry IDs are.
  if (!entryId(id) || id.toString() !== notice.conversation_id) return undefined;
  const conversation = await session.conversation(id as number as ConversationId, BACKGROUND_CONTEXT);
  if (conversation === undefined) return undefined;
  if (!entryId(notice.entry_id)) return undefined;
  const entry = (await conversation.entries({ minEntryId: notice.entry_id, maxEntryId: notice.entry_id }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
  if (entry === undefined || noticeAuditId(entry) !== card.audit_id) return undefined;
  const rows = visibleTranscript(entry, await readTranscriptVisibility(session, conversation.id));
  const first = rows.find((row) => row.role === "notice" && !row.continuation);
  return first === undefined ? undefined : { ...first, action_card: card };
}

/** Native fork-aware pages, rendered without loading history back into model input. */
export async function history(conversation: Conversation, value: string | null,
  originals: Pick<HistoryStore, "session" | "original" | "revisionView">, cards?: ActionCards): Promise<Extract<RuntimeEventKind, { type: "history" }>[]> {
  const id = conversation.id.toString(), reader = originals.session;
  const visibility = await readTranscriptVisibility(reader, conversation.id);
  const revisions = new Map<string, RevisionView>();
  const pending = new Set<string>();
  const saved = cursor(value, id);
  const maximum = value === null ? (await conversation.entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT)).items[0]?.id : saved.max_entry_id;
  let next = saved.cursor; let projected: HistoryMessage[];
  // Native pages count entries, including hidden compaction and import metadata.
  // Keep following their cursors until this page has something to show or ends.
  do {
    const page = await conversation.entries({ order: "descending", ...(maximum === undefined ? {} : { maxEntryId: maximum }) }, 20, next, BACKGROUND_CONTEXT);
    projected = [];
    const tools = new Map<string, ToolCall>();
    for (const entry of [...page.items].reverse()) {
      let view: RevisionView | undefined;
      if (ImportedItemEntry.is(entry)) {
        view = revisions.get(entry.data.thread_id);
        if (view === undefined) {
          view = await originals.revisionView(entryThread(entry));
          if (maximum !== undefined && view.watermark !== null && view.watermark > maximum) view = { ...view, ready: false };
          revisions.set(entry.data.thread_id, view);
        }
      }
      const rows = await withActionCard(entry, await projectTranscript(entry, originals, reader, visibility, view, tools), cards);
      if (rows.length > 0 && view !== undefined && !view.ready && ImportedItemEntry.is(entry) && !pending.has(entry.data.thread_id)) {
        projected.push({ entry_id: entry.id.toString(), role: "notice", text: REVISION_PENDING, continuation: false, final_chunk: true }); pending.add(entry.data.thread_id);
      }
      projected.push(...rows);
    }
    next = page.next;
    // The client pages history in the background. A superseded source tail
    // must not turn its first bounded request into a full ledger scan.
    if (projected.length === 0 && page.items.some(isHistoryEntry)) break;
  } while (projected.length === 0 && next !== undefined);
  const next_cursor = next === undefined ? null : JSON.stringify({ conversation_id: id, cursor: next,
    ...(maximum === undefined ? {} : { max_entry_id: maximum }) });
  const frames: Extract<RuntimeEventKind, { type: "history" }>[] = [];
  let messages: HistoryMessage[] = []; let size = 0;
  for (const message of projected) {
    if (size + message.text.length > 65_536) {
      frames.push({ type: "history", conversation_id: id, messages, next_cursor: null, page_complete: false }); messages = []; size = 0;
    }
    messages.push(message); size += message.text.length;
  }
  frames.push({ type: "history", conversation_id: id, messages, next_cursor, page_complete: true });
  return frames;
}

const TOOL_DETAIL_BYTES = 32_768;
const TOOL_DETAIL_ENTRIES = 128;
const IMPORTED_PAIR_ENTRIES = 8;
function entryId(value: unknown): value is EntryId { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function detailText(text: string): ToolDetailContent {
  const bytes = Buffer.from(text, "utf8");
  let end = Math.min(bytes.length, TOOL_DETAIL_BYTES);
  // A bounded transport frame must also end on a complete UTF-8 code point.
  while (end < bytes.length && end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { type: "text", text: bytes.subarray(0, end).toString("utf8"), truncated: end < bytes.length };
}
function toolParts(entry: EntryRecord, callId: string): { call?: ToolCall; result?: ToolResultMessage } {
  let call: ToolCall | undefined, result: ToolResultMessage | undefined;
  for (const message of entry.model ?? []) {
    if (message.role === "toolResult" && message.toolCallId === callId) result = message;
    else if (message.role === "assistant") for (const part of message.content) {
      if (part.type === "toolCall" && part.id === callId) call = part;
    }
  }
  return { ...(call === undefined ? {} : { call }), ...(result === undefined ? {} : { result }) };
}

/** Read only the selected durable tool, with a bounded fork-aware search for its other half. */
export async function toolDetails(conversation: Conversation, value: string, callId: string, originals: Pick<HistoryStore, "original">): Promise<ToolDetails> {
  const id: unknown = Number(value);
  if (!entryId(id) || id.toString() !== value) throw new Error("Invalid native entry ID");
  if (callId.length === 0 || Buffer.byteLength(callId, "utf8") > 1024) throw new Error("Invalid tool call ID");
  const selected = (await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
  if (selected === undefined) return { type: "unavailable", call_id: callId };
  if (ImportedItemEntry.is(selected)) {
    if (historyToolId(selected.id.toString()) !== callId) return { type: "unavailable", call_id: callId };
    const adapter = importedAdapter(selected.data.source), item = selected.data.item;
    const next = async () => {
      const page = await conversation.entries({ minEntryId: id, order: "ascending" }, IMPORTED_PAIR_ENTRIES, undefined, BACKGROUND_CONTEXT);
      const following = page.items.find((entry) => entry.id !== id && ImportedItemEntry.is(entry));
      return following === undefined || !ImportedItemEntry.is(following) ? undefined : { item: following.data.item, data: await originals.original(following) };
    };
    let canonical: MessageContent, detail;
    try {
      const original = await originals.original(selected);
      canonical = adapter.message(item, original, selected.id.toString());
      if (canonical.tool === undefined) return { type: "unavailable", call_id: callId };
      detail = await adapter.toolDetail(item, original, next);
    } catch (error) { if (missingOriginal(error)) return { type: "unavailable", call_id: callId }; throw error; }
    const output: ToolDetailContent = detail.output === null ? { type: "unavailable", reason: "not_recorded" } : detailText(detail.output);
    if (detail.truncated && output.type === "text") output.truncated = true;
    return { type: "available", call_id: callId, name: canonical.tool.name, status: canonical.tool.status,
      input: detail.input === null ? { type: "unavailable", reason: "not_recorded" } : detailText(detail.input), output };
  }
  const nestedMatch = /^(.+)\/c(\d+)$/u.exec(callId);
  if (nestedMatch !== null) {
    const [, parentId, indexText] = nestedMatch;
    const nestedId = Number(indexText);
    if (parentId === undefined || !Number.isSafeInteger(nestedId)) return { type: "unavailable", call_id: callId };
    let parentResult = toolParts(selected, parentId).result;
    if (parentResult === undefined) {
      const page = await conversation.entries({ minEntryId: id, order: "ascending" }, TOOL_DETAIL_ENTRIES, undefined, BACKGROUND_CONTEXT);
      for (const entry of page.items) { parentResult = toolParts(entry, parentId).result; if (parentResult !== undefined) break; }
    }
    const nested = parentResult?.toolName === "codemode"
      ? codemodeNestedCalls(parentResult.details).find((item) => item.id === nestedId)
      : undefined;
    if (nested === undefined) return { type: "unavailable", call_id: callId };
    let formattedInput = nested.args;
    try { formattedInput = JSON.stringify(JSON.parse(nested.args), null, 2); } catch {}
    return {
      type: "available",
      call_id: callId,
      name: nested.name,
      status: nested.status === "ok" ? "finished" : nested.status === "running" ? "running" : "failed",
      input: detailText(formattedInput),
      output: nested.error !== undefined ? detailText(nested.error)
        : { type: "unavailable", reason: nested.status === "running" ? "pending" : "not_recorded" },
    };
  }
  let { call, result } = toolParts(selected, callId);
  if (call === undefined && result === undefined) return { type: "unavailable", call_id: callId };
  let input: ToolDetailContent = { type: "unavailable", reason: "not_recorded" };
  let output: ToolDetailContent = { type: "unavailable", reason: "pending" };
  if (call === undefined) {
    const page = await conversation.entries({ maxEntryId: id, order: "descending" }, TOOL_DETAIL_ENTRIES, undefined, BACKGROUND_CONTEXT);
    for (const entry of page.items) { call = toolParts(entry, callId).call; if (call !== undefined) break; }
    if (call === undefined && page.next !== undefined) input = { type: "unavailable", reason: "lookup_limit" };
  }
  if (result === undefined) {
    const page = await conversation.entries({ minEntryId: id, order: "ascending" }, TOOL_DETAIL_ENTRIES, undefined, BACKGROUND_CONTEXT);
    for (const entry of page.items) { result = toolParts(entry, callId).result; if (result !== undefined) break; }
    if (result === undefined && page.next !== undefined) output = { type: "unavailable", reason: "lookup_limit" };
  }
  if (call !== undefined) input = detailText(JSON.stringify(call.arguments, null, 2));
  if (result !== undefined) {
    const text = result.content.flatMap((part) => part.type === "text" ? [part.text] : []);
    output = text.length === 0 && result.content.length > 0 ? { type: "unavailable", reason: "unsupported" }
      : detailText(text.join("\n"));
  }
  return { type: "available", call_id: callId, name: call?.name ?? result?.toolName ?? "",
    status: result === undefined ? "running" : result.isError ? "failed" : "finished", input, output };
}

/** Activity reads no history: a view of one entry is the least Pi loads. */
const ACTIVITY_WINDOW = { min: 1, max: 1 };
/** Pi's view keeps LiveDoc's value under its kind. */
function liveState(view: ConversationView): Readonly<LiveState> | null {
  return (view.docs[LiveDoc.definition.kind] as Readonly<LiveState> | undefined) ?? null;
}
function isEntryRecord(value: unknown): value is EntryRecord {
  return object(value) && entryId(value.id) && typeof value.conversationId === "number" && typeof value.kind === "string";
}
/**
 * The entries one commit appended. Pi's view adds them to `entries` in one
 * splice before it trims its window, so the window's size loses none.
 */
function appendedEntries(ops: readonly Op[]): EntryRecord[] {
  return ops.flatMap((op) => op[0] === "p" && op[1].length === 1 && op[1][0] === "entries" && op[3] === 0 ? op[4].map((value) => {
    if (!isEntryRecord(value)) throw new Error("Pi's conversation view appended something other than an entry");
    return value;
  }) : []);
}

/** Forward live state and new native entries without mounting historical model context. */
export async function activity(session: Harness, conversation: Conversation, emit: (event: ModelActivity) => void,
  message?: (message: HistoryMessage) => void, text?: (delta: string) => void,
  observer?: { includeFinal: true; working(value: boolean): void }): Promise<() => Promise<void>> {
  const visibility = await observeTranscriptVisibility(session, conversation.id);
  const thinking = new Map<number, string>(), responding = new Map<number, string>();
  // Retain only typed headings while their native calls are pending, never arguments.
  const tools = new Map<string, ToolCall>();
  let previous: Readonly<LiveState> | null = null, initialized = false, assistantOpen = false;
  let compacting = false;
  const compaction = (active: boolean, failed = false) => {
    if (active !== compacting || failed) { compacting = active; emit({ type: "compaction", active, failed }); }
  };
  const update = (parts: Map<number, string>, index: number, value: string, deliver: (value: string) => void) => {
    const before = parts.get(index) ?? "";
    const append = value.startsWith(before) ? value.slice(before.length) : "\n" + value;
    parts.set(index, value);
    for (const chunk of chunks(append)) deliver(chunk);
  };
  const partial = (content: AssistantMessage["content"]) => {
    if (!assistantOpen) { thinking.clear(); responding.clear(); assistantOpen = true; }
    content.forEach((part, index) => {
      if (part.type === "thinking") update(thinking, index, part.thinking, (value) => emit({ type: "thinking", text: value }));
      else if (part.type === "text") update(responding, index, part.text, (value) => text?.(value));
    });
  };
  const committed = (entry: EntryRecord) => {
    const notice = isUserNotice(entry) || entry.kind === "agent.notice" || entry.kind === "agent.notice_context";
    if (!notice && transcriptVisible(entry.id.toString(), visibility.state())) for (const value of entry.model ?? []) {
      if (value.role !== "assistant") continue;
      if (!assistantOpen) { thinking.clear(); responding.clear(); }
      value.content.forEach((part, index) => {
        if (part.type === "thinking") update(thinking, index, part.thinking, (value) => emit({ type: "thinking", text: value }));
        else if (part.type === "text") {
          update(responding, index, part.text, (value) => text?.(value));
        }
      });
    }
    for (const item of visibleTranscript(entry, visibility.state(), tools)) if (item.role === "user" || item.role === "commentary" || item.tool !== undefined
      || (observer?.includeFinal && item.role !== "thinking")) message?.(item);
    if (!notice && entry.model?.some((value) => value.role === "assistant")) assistantOpen = false;
  };
  const live = (value: Readonly<LiveState> | null) => {
    if (value === null) assistantOpen = false;
    const idle = initialized && previous?.run !== undefined && value?.run === undefined;
    if (!initialized || (previous?.run === undefined && value?.run !== undefined)) observer?.working(value?.run !== undefined);
    const before = [...previous?.tools ?? [], ...previous?.nestedTools ?? []];
    const next = [...value?.tools ?? [], ...value?.nestedTools ?? []];
    if (initialized) {
      for (const slot of next) if (slot.status === "running" && before.find((old) => old.callId === slot.callId)?.status !== "running") {
        emit({ type: "tool_started", call_id: slot.callId, name: slot.name });
      }
      for (const slot of [...before].reverse()) if (slot.status !== "done" && (next.find((item) => item.callId === slot.callId)?.status ?? "done") === "done") {
        emit({ type: "tool_finished", call_id: slot.callId, name: slot.name });
      }
      for (const slot of next) if (slot.status === "done" && !before.some((old) => old.callId === slot.callId)) {
        emit({ type: "tool_finished", call_id: slot.callId, name: slot.name });
      }
    }
    const failure = value?.compactionFailure?.taskId;
    compaction((value?.compactions?.length ?? 0) > 0, initialized && failure !== undefined && failure !== previous?.compactionFailure?.taskId);
    if (value?.generation?.message !== undefined) partial(value.generation.message.content);
    previous = value; initialized = true;
    return idle;
  };

  let stopped = false, ready = false, scheduled = false, failure: unknown;
  let observation: Observation<ConversationView> | undefined, unsubscribeClose = () => {};
  const pending: { live: Readonly<LiveState> | null; ops: readonly Op[] }[] = [];
  const close = async () => {
    if (stopped) return;
    stopped = true; observation?.detach(); unsubscribeClose(); visibility.close(); pending.length = 0; tools.clear();
    compaction(false);
  };
  const failed = (error: unknown) => { failure = error; void close(); };
  // Pi calls views as it publishes a commit, and commit observers such as
  // input receipts a microtask later. Applying each commit in a later
  // microtask keeps an input's placement ahead of its canonical entry.
  const apply = () => {
    scheduled = false;
    if (!ready || stopped) return;
    try {
      for (const commit of pending.splice(0)) {
        const idle = commit.live !== previous && live(commit.live);
        for (const entry of appendedEntries(commit.ops)) committed(entry);
        // Pi's answer and endRun share a commit. Canonical identity must reach
        // the renderer before idle releases its unbound reasoning preview.
        if (idle) observer?.working(false);
      }
    } catch (error) { failed(error); }
  };
  unsubscribeClose = session.subscribeClose(() => { void close(); });
  try {
    observation = await session.observeConversation(conversation.id, {
      advance(call) {
        if (stopped || call.kind !== "value") return;
        if (pending.length >= 512) { failed(new Error("Activity observation fell behind; reconnect to recover saved history.")); return; }
        pending.push({ live: liveState(call.value), ops: call.ops });
        if (!scheduled) { scheduled = true; queueMicrotask(apply); }
      },
      end(ended) { if (ended.kind === "listener_error") failed(ended.error); else void close(); },
    }, BACKGROUND_CONTEXT, ACTIVITY_WINDOW);
    if (stopped) observation.detach();
    else { live(liveState(observation.value)); ready = true; apply(); }
    if (failure !== undefined) throw failure;
  } catch (error) { await close(); throw error; }
  return async () => { await close(); if (failure !== undefined) throw failure; };
}
