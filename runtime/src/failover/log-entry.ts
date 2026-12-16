import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import type { Seq, Storage, StorageWrite } from "@earendil-works/pi-durable";
import { APPLICATION_VERSION } from "../generated/failover-operator.js";
import type { LogEntry } from "../generated/LogEntry.js";
import type { Versions } from "../generated/Versions.js";
import { COMMAND_BODY_LIMIT_BYTES, logEntryCanonical } from "./authority-wire.js";

/**
 * A Pi batch whose JSON is longer than this goes to the blob store, and its
 * log entry names it by hash. An inline batch is a JSON string inside the
 * entry, where escaping can double it, and the entry must fit in one command
 * body.
 */
export const INLINE_BATCH_LIMIT_BYTES = COMMAND_BODY_LIMIT_BYTES / 4;

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** SHA-256 over every field of a log entry but its digest. */
export function logEntryDigest(entry: Omit<LogEntry, "digest">): string {
  return sha256Hex(logEntryCanonical(entry));
}

export function parseBatch(json: string, at: number): StorageWrite[] {
  const writes: unknown = JSON.parse(json);
  if (!Array.isArray(writes)) throw new Error(`The batch of log entry ${at} is not a list of writes`);
  return writes as StorageWrite[];
}

export type BatchOutcome = { readonly kind: "stored"; readonly seq: Seq } | { readonly kind: "refused"; readonly reason: unknown };

/**
 * Commits one batch through Pi's storage as a commit of its own, the way every
 * log entry is applied. A failure of the database rejects.
 */
export async function commitBatch(storage: Storage, writes: readonly StorageWrite[], context: Context): Promise<BatchOutcome> {
  let stored: Seq | undefined;
  const result = await storage.commit([writes], (_index, seq) => { stored = seq; }, context);
  if (result.kind === "refused") return { kind: "refused", reason: result.refused };
  if (stored === undefined) throw new Error("Pi Durable reported a stored batch without assigning a sequence");
  return { kind: "stored", seq: stored };
}

/** Commits the batch of the log entry at `at`, which Pi must store. */
export async function commitLoggedBatch(storage: Storage, writes: readonly StorageWrite[], at: number, context: Context): Promise<Seq> {
  const outcome = await commitBatch(storage, writes, context);
  switch (outcome.kind) {
    case "stored": return outcome.seq;
    case "refused": throw new Error(`Pi Durable refused the batch of log entry ${at}`, { cause: outcome.reason });
    default: return outcome satisfies never;
  }
}

type PiVersions = Pick<Versions, "pi_durable" | "chord">;

/**
 * Older Pi Durable and Chord releases whose log entries a release replays.
 * Replay must match the writer's tables after migration, not its original bytes.
 * Pi Durable 1.8.0 changed indexed strings from JSON literals to plain text.
 */
const REPLAYED_WRITERS: readonly { readonly reader: PiVersions; readonly writer: PiVersions }[] = [
  { reader: { pi_durable: "1.5.2", chord: "1.5.2" }, writer: { pi_durable: "1.4.0", chord: "1.4.0" } },
  { reader: { pi_durable: "1.6.0", chord: "1.6.0" }, writer: { pi_durable: "1.4.0", chord: "1.4.0" } },
  { reader: { pi_durable: "1.6.0", chord: "1.6.0" }, writer: { pi_durable: "1.5.2", chord: "1.5.2" } },
  { reader: { pi_durable: "1.7.0", chord: "1.7.0" }, writer: { pi_durable: "1.4.0", chord: "1.4.0" } },
  { reader: { pi_durable: "1.7.0", chord: "1.7.0" }, writer: { pi_durable: "1.5.2", chord: "1.5.2" } },
  { reader: { pi_durable: "1.7.0", chord: "1.7.0" }, writer: { pi_durable: "1.6.0", chord: "1.6.0" } },
  { reader: { pi_durable: "1.10.0", chord: "1.10.0" }, writer: { pi_durable: "1.4.0", chord: "1.4.0" } },
  { reader: { pi_durable: "1.10.0", chord: "1.10.0" }, writer: { pi_durable: "1.5.2", chord: "1.5.2" } },
  { reader: { pi_durable: "1.10.0", chord: "1.10.0" }, writer: { pi_durable: "1.6.0", chord: "1.6.0" } },
  { reader: { pi_durable: "1.10.0", chord: "1.10.0" }, writer: { pi_durable: "1.7.0", chord: "1.7.0" } },
];

const samePi = (left: PiVersions, right: PiVersions) => left.pi_durable === right.pi_durable && left.chord === right.chord;

/** Whether a host running `installed` can replay the batch of an entry that `written` logged. */
export function replays(installed: Versions, written: Versions): boolean {
  return samePi(installed, written) || REPLAYED_WRITERS.some(({ reader, writer }) => samePi(reader, installed) && samePi(writer, written));
}

let installed: Promise<Versions> | undefined;

/** The application, Pi Durable and Chord versions this process runs, which stamp every log entry it writes. */
export function versions(): Promise<Versions> {
  installed ??= Promise.all([
    manifestVersion(new URL("../../../package.json", import.meta.url)),
    manifestVersion(new URL(import.meta.resolve("@earendil-works/pi-durable/package.json"))),
    manifestVersion(new URL(import.meta.resolve("@earendil-works/chord/package.json"))),
  ]).then(([application, pi_durable, chord]) => {
    if (application !== APPLICATION_VERSION) throw new Error(`Incompatible application package ${application}, expected ${APPLICATION_VERSION}`);
    return { application, pi_durable, chord };
  });
  return installed;
}

async function manifestVersion(manifest: URL): Promise<string> {
  const value: unknown = JSON.parse(await readFile(manifest, "utf8"));
  if (value === null || typeof value !== "object" || !("version" in value) || typeof value.version !== "string") {
    throw new Error(`The package manifest ${manifest.pathname} has no version`);
  }
  return value.version;
}
