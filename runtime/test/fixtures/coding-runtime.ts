import { join } from "node:path";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openConversationDatabase } from "../../src/conversation-database.js";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, type Storage, type TaskInspection } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { admitCoding } from "../../src/coding/admission.js";
import { codingAssignments, codingKind, parseCoding, piTaskId } from "../../src/coding/records.js";
import { CodingAuthority } from "../../src/coding/authority.js";
import type { CounterAccess } from "../../src/coding/counter.js";
import type { TaskStore } from "../../src/tasks.js";
import type { CodingPolicy } from "../../src/generated/CodingPolicy.js";
import type { CodingRequest } from "../../src/generated/CodingRequest.js";
import type { CodingSpec } from "../../src/generated/CodingSpec.js";
import { ConversationModels } from "../../src/models.js";
import { FakeClock, pump } from "./background-runtime.js";

function table(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(table).join(", ") + "]";
  if (value !== null && typeof value === "object") return "{ " + Object.entries(value).map(([key, child]) => key + " = " + table(child)).join(", ") + " }";
  return JSON.stringify(value);
}

export function intakeConfig(policy: CodingPolicy) { return "coding_intake = " + table(policy) + "\n"; }

export const producer = { id: "fixture.snapshot", attempt: "first", incarnation: "link-alpha" };
export function spec(slot: string): CodingSpec {
  return { slot, role: "writer", briefRef: "private-brief", subject: "test-subject", predicate: "clean-check",
    scopes: [{ type: "repository", forge: "example.invalid", repositoryId: slot, branch: "feature", pulls: [12], paths: ["src/lib"] }],
    producers: [producer], prerequisites: [] };
}
export function request(requestId = "request-1", ...slots: string[]): CodingRequest {
  return { cause: { coordinator: "fixture", principal: "fixture-owner", origin: "chat:alpha", requestId },
    mode: "codingOnly", isolation: "private", destination: "1", grantRef: "private-grant", budgetRef: "private-budget",
    attachmentRefs: [], title: "Test task", outcome: "Inspect the fixture", assignments: (slots.length ? slots : ["first"]).map(spec) };
}
export function fact(assignmentId: string, sequence: number) {
  return { assignmentId, sequence, producer, evidenceRef: "evidence-" + sequence, writerGeneration: 1 };
}

export async function openCoding(directory: string, clock = new FakeClock(), ready?: (signal: AbortSignal) => Promise<void>, registry = createRegistry(),
  counter?: (tasks: TaskStore) => CounterAccess, source?: Storage | ((local: SqliteStorage) => SqliteStorage)) {
  const faux = fauxProvider({ provider: "openai", models: [{ id: "fixture" }], tokensPerSecond: 1_000_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const reports: unknown[] = [];
  async function localStorage() {
    const storage = await SqliteStorage.open(await openConversationDatabase(join(directory, "session.sqlite")));
    return typeof source === "function" ? source(storage) : storage;
  }
  const storage = typeof source === "object" ? source : await localStorage();
  const { harness: session, tasks, authority } = await CodingAuthority.open(directory, storage, {
    models, registry, identity: { attribution: null }, now: clock.now, setTimer: clock.setTimer,
    onReport: ({ error }) => { reports.push(error); },
  }, new ConversationModels(models), ready ?? (async () => {}), counter);
  async function parent(id: string) {
    const value = await session.commit(async tx => JSON.stringify((await tasks.codingIn(tx, id))?.parent), context);
    assert.ok(value);
    return parseCoding("parent", JSON.parse(value));
  }
  async function assignment(id: string) {
    return parseCoding("assignment", await codingAssignments.get(session, id));
  }
  async function parked(id: string, generation = 1, ordinal = 1) {
    let record: TaskInspection["record"] | undefined;
    await pump(async () => {
      if (reports.length) throw reports[0];
      const saved = await assignment(id);
      if (saved.route.type !== "current" || saved.supervisorGeneration !== generation || saved.route.ordinal < ordinal || !saved.route.arm) return false;
      record = await session.getTask(piTaskId(saved.route.taskId), context);
      return record?.state.status === "sleeping";
    });
    assert.ok(record && record.state.status === "sleeping");
    return { ...record, state: record.state };
  }
  const live = async () => (await session.inspect(context)).tasks.map(item => item.record).filter(task => task.kind === codingKind);
  return { tasks, session, authority, clock, reports, faux, parent, assignment, parked, live,
    admit: (input: CodingRequest) => admitCoding(tasks, authority, input), close: () => session.close(context) };
}
