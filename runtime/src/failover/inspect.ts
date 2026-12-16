import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, type DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Cursor, JsonObject, Storage, StoredDocument } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { inspectCoding } from "../coding/recovery.js";
import { openConversationDatabase } from "../conversation-database.js";
import type { InspectionReport } from "../generated/InspectionReport.js";
import type { UnfinishedDelivery } from "../generated/UnfinishedDelivery.js";
import type { UnfinishedToolCall } from "../generated/UnfinishedToolCall.js";
import { versions } from "./log-entry.js";
import { READER_VERSION } from "../generated/failover-operator.js";
import { appliedPosition, lastPiSequence, readOnly, sessionDatabasePath } from "./state-directory.js";

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const identifier = (value: unknown): string | undefined => typeof value === "string" || typeof value === "number" ? String(value) : undefined;
const parsed = (text: unknown): unknown => { try { return JSON.parse(String(text)); } catch { return undefined; } };

/**
 * A tool task Pi has not finished. Pi commits the intent of a call before it
 * runs the tool, as the checkpoint phase `execute`, so that phase without a
 * terminal status is a call that started and has no result. A task still in
 * the phase `call` ran nothing.
 */
function startedToolCall(database: DatabaseSync, text: unknown): UnfinishedToolCall | "not-started" | undefined {
  const task = parsed(text);
  if (!object(task) || !object(task.state) || !object(task.state.checkpoint) || !object(task.input)) return undefined;
  const { phase, replay } = task.state.checkpoint, { input } = task;
  if (phase === "call") return "not-started";
  const conversation_id = identifier(task.conversationId);
  if (phase !== "execute" || conversation_id === undefined) return undefined;
  const replay_safe = replay === "safe";
  if (input.kind === "nested") {
    if (!object(input.call) || typeof input.call.id !== "string" || typeof input.call.name !== "string") return undefined;
    return { conversation_id, tool: input.call.name, call_id: input.call.id, replay_safe };
  }
  const { callId: call_id } = input;
  if (typeof call_id !== "string" || typeof input.assistant !== "number") return undefined;
  const entry = parsed(database.prepare("SELECT record FROM entries WHERE id = ?").get(input.assistant)?.record);
  const messages: unknown[] = object(entry) && Array.isArray(entry.model) ? entry.model : [];
  for (const message of messages) {
    const blocks: unknown[] = object(message) && Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (object(block) && block.type === "toolCall" && block.id === call_id && typeof block.name === "string") return { conversation_id, tool: block.name, call_id, replay_safe };
    }
  }
  return undefined;
}

function attemptingDelivery(value: JsonObject): UnfinishedDelivery | "settled" | undefined {
  const { delivery } = value;
  if (delivery === null) return "settled";
  if (!object(delivery) || typeof delivery.state !== "string") return undefined;
  if (delivery.state !== "attempting") return "settled";
  const { conversation_id, entry_id, installation_id, apns_id } = delivery;
  if (typeof conversation_id !== "string" || typeof entry_id !== "string" || typeof installation_id !== "string" || typeof apns_id !== "string") return undefined;
  return { conversation_id, entry_id, installation_id, apns_id };
}

async function* sessionDocuments(storage: Storage, kind: string): AsyncGenerator<StoredDocument> {
  let cursor: Cursor | undefined;
  do {
    const page = await storage.scanDocuments({ scope: { kind: "session" }, kind, at: "current" }, 128, cursor, BACKGROUND_CONTEXT);
    for (const record of page.items) {
      const doc = await storage.document(record.id, "current", BACKGROUND_CONTEXT);
      if (doc === undefined || doc.record.kind !== kind || doc.version !== 1) {
        throw new Error(`Incompatible ${kind} document ${record.id}`);
      }
      yield doc;
    }
    cursor = page.next;
  } while (cursor !== undefined);
}

async function inspectCopy(directory: string) {
  const storage = await SqliteStorage.open(await openConversationDatabase(sessionDatabasePath(directory)));
  const tools: UnfinishedToolCall[] = [], deliveries: UnfinishedDelivery[] = [], unreadable: string[] = [];
  const rex: number[] = [];
  try {
    const database = readOnly(directory);
    try {
      for (const row of database.prepare("SELECT id, record FROM tasks WHERE kind = 'pi.tool' AND status != 'terminal' ORDER BY id").iterate()) {
        const call = startedToolCall(database, row.record);
        if (call === undefined) unreadable.push(`Tool task ${String(row.id)} is unfinished, and its stored record could not be read.`);
        else if (call !== "not-started") tools.push(call);
      }
    } finally { database.close(); }
    for await (const doc of sessionDocuments(storage, "agent.notification-delivery")) {
      const delivery = attemptingDelivery(doc.value);
      if (delivery === undefined) unreadable.push(`Notification delivery document ${doc.record.id} could not be read.`);
      else if (delivery !== "settled") deliveries.push(delivery);
    }
    for await (const doc of sessionDocuments(storage, "agent.rex.owned")) {
      if (doc.value.uncertain !== null || !Array.isArray(doc.value.pending) || doc.value.pending.length > 0) rex.push(doc.record.id);
    }
    const recovery = { reader_version: READER_VERSION, versions: await versions(), applied: appliedPosition(directory) ?? null, pi_seq: lastPiSequence(directory), uncertain_rex_documents: rex,
      coding: await inspectCoding(storage) };
    return { tools, deliveries, unreadable, recovery };
  } finally { await storage.close(BACKGROUND_CONTEXT); }
}

/** Pi may migrate a store on open. Only its private copy may change; never run a Harness here. */
export async function unfinishedEffects(state: string): Promise<InspectionReport> {
  const directory = await mkdtemp(join(tmpdir(), "agent-preflight-"));
  try {
    const source = readOnly(state);
    try { await backup(source, sessionDatabasePath(directory)); } finally { source.close(); }
    return await inspectCopy(directory);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

if (import.meta.main) {
  try {
    const argument = process.argv[2];
    const state: unknown = argument && JSON.parse(argument);
    if (typeof state !== "string" || !state) throw new Error("State inspection needs a directory");
    process.stdout.write(JSON.stringify(await unfinishedEffects(state)) + "\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
