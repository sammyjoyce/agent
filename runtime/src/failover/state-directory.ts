import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FileRecord } from "../generated/FileRecord.js";
import type { AuthorityLink } from "./authority-link.js";
import { FIRST_STAMPED_READER, LEGACY_READER, MINIMUM_READER_PREFIX, READER_VERSION } from "../generated/failover-operator.js";
import { REPLICATED_FILE_ROOTS } from "../generated/replicated-file-roots.js";
import { isLowercaseUuid } from "./authority-wire.js";
import { readCheckpointManifest } from "./checkpoint-store.js";
import { versions } from "./log-entry.js";
import { batchJson, replicatedFilePath, verifyLogEntry } from "./standby.js";

/** Where a backup archive, and so a checkpoint, keeps the state directory's files. */
const ARCHIVE_DATA = "data/";
const LOG_PAGE_ENTRIES = 64;

const coordinatorIdPath = (state: string) => join(state, "coordinator-id");

async function readCoordinatorIdFile(state: string) {
  const text = await readFile(coordinatorIdPath(state), "utf8");
  const [id, floor, ...extra] = text.split(MINIMUM_READER_PREFIX);
  if (!id || !isLowercaseUuid(id) || extra.length) throw new Error(`Invalid coordinator ID in ${state}`);
  if (floor === undefined) return { id, minimumReader: LEGACY_READER };
  const minimumReader = Number(floor);
  if (!/^[1-9]\d*$/.test(floor) || minimumReader < FIRST_STAMPED_READER || minimumReader > READER_VERSION) {
    throw new Error(`${state} requires reader ${floor}, this build supports ${READER_VERSION}`);
  }
  return { id, minimumReader };
}

export async function readCoordinatorId(state: string): Promise<string> {
  return (await readCoordinatorIdFile(state)).id;
}

export async function assertCoordinatorIdUpgraded(state: string): Promise<void> {
  if (!existsSync(coordinatorIdPath(state))) return;
  const { minimumReader } = await readCoordinatorIdFile(state);
  if (minimumReader !== READER_VERSION) {
    throw new Error(`The coordinator did not upgrade ${state} to reader ${READER_VERSION}. Install the matching executable`);
  }
}

export const sessionDatabasePath = (state: string) => join(state, "session.sqlite");

/**
 * How long a read waits for a lock. SQLite locks the file for an instant when
 * another process opens or closes it, and a read with no wait is then refused
 * as locked: `failover status` beside a running `failover follow`, or the reverse.
 */
const BUSY_TIMEOUT_MS = 5_000;

export function readOnly(state: string): DatabaseSync {
  const path = sessionDatabasePath(state);
  if (!existsSync(path)) throw new Error(`${state} has no session.sqlite, so it is not a coordinator's state directory`);
  return new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
}

const hasTable = (database: DatabaseSync, name: string) =>
  database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined;

function position(database: DatabaseSync): number | undefined {
  if (!hasTable(database, "beep_boop_failover")) return undefined;
  const value = database.prepare("SELECT position FROM beep_boop_failover WHERE singleton = 1").get()?.position;
  return typeof value === "number" ? value : undefined;
}

function piSequence(database: DatabaseSync): number {
  if (!hasTable(database, "durable_metadata")) return 0;
  const next = database.prepare("SELECT next_seq FROM durable_metadata WHERE singleton = 1").get()?.next_seq;
  if (typeof next !== "number") throw new Error("The session database names no next Pi sequence");
  return next - 1;
}

/** The sequence of the last Pi commit a state directory holds, or 0 when Pi committed nothing there. */
export function lastPiSequence(state: string): number {
  const database = readOnly(state);
  try { return piSequence(database); } finally { database.close(); }
}

/** The log position a state directory holds, or undefined when it has no session database or was never stamped. */
export function appliedPosition(state: string): number | undefined {
  if (!existsSync(sessionDatabasePath(state))) return undefined;
  const database = readOnly(state);
  try { return position(database); } finally { database.close(); }
}

async function hashFile(path: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) { hash.update(chunk); size += chunk.byteLength; }
  return { sha256: hash.digest("hex"), size };
}

/**
 * Checks a state directory that must hold the whole log before it takes
 * ownership: the database's integrity, the coordinator id against the
 * checkpoint's, and the bytes of every replicated file that the checkpoint or
 * a later log entry names and no later entry removed. The latest record of a
 * path is the one that counts. It also checks Pi's sequence against the last
 * batch the log holds, or against the checkpoint when no batch follows it: a
 * directory that committed outside the log is at a later sequence, and no
 * other copy could apply what it logs as the owner.
 */
export async function verifyStandby(link: AuthorityLink, state: string): Promise<{ applied: number; files: number; pi_seq: number }> {
  const record = await link.record();
  if (record === undefined) throw new Error("This coordinator is not enrolled with the authority");
  const { state: { head }, checkpoint } = record;
  const database = readOnly(state);
  let applied: number | undefined, sequence: number;
  try {
    applied = position(database);
    sequence = piSequence(database);
    const integrity = database.prepare("PRAGMA integrity_check").all().map((row) => String(row.integrity_check));
    if (integrity.length !== 1 || integrity[0] !== "ok") throw new Error(`The session database of ${state} failed its integrity check: ${integrity.join("; ")}`);
  } finally { database.close(); }
  if (applied !== head) throw new Error(`${state} holds the log through position ${applied ?? "none"}, and the log head is ${head}`);

  const manifest = await readCheckpointManifest(link, checkpoint.manifest);
  if (manifest.through !== checkpoint.through || checkpoint.through > head) {
    throw new Error("The checkpoint manifest and authority disagree on the log position");
  }
  const installed = await versions();
  const coordinatorId = await readCoordinatorId(state);
  if (coordinatorId !== manifest.coordinator_id) throw new Error(`${state} belongs to coordinator ${coordinatorId}, and the checkpoint to coordinator ${manifest.coordinator_id}`);

  const expected = new Map<string, FileRecord>();
  let logged = { sequence: manifest.pi_seq, source: "its checkpoint" };
  for (const { path, sha256, size } of manifest.files) {
    const local = path.startsWith(ARCHIVE_DATA) ? path.slice(ARCHIVE_DATA.length) : undefined;
    if (local !== undefined && REPLICATED_FILE_ROOTS.some((root) => local.startsWith(`${root}/`))) expected.set(local, { path: local, sha256, size });
  }
  for (let after = checkpoint.through; after < head;) {
    const page = await link.log(after, LOG_PAGE_ENTRIES);
    if (page.record.state.head !== head || page.record.checkpoint.manifest !== checkpoint.manifest || page.record.checkpoint.through !== checkpoint.through) {
      throw new Error("The checkpoint or log head changed during promotion verification");
    }
    if (!page.entries.length) throw new Error(`The log returned no entry after position ${after}, and its head is ${head}`);
    for (const entry of page.entries) {
      if (entry.at !== after + 1 || entry.at > head) throw new Error(`Incomplete promotion log: expected position ${after + 1}`);
      verifyLogEntry(installed, entry);
      if (entry.batch !== null) {
        if (entry.batch.pi_seq !== logged.sequence + 1) throw new Error(`Missing Pi history at log position ${entry.at}`);
        if (entry.batch.body.kind === "blob") await batchJson(link, entry.at, entry.batch.body);
        logged = { sequence: entry.batch.pi_seq, source: `entry ${entry.at}` };
      }
      after = entry.at;
      for (const file of entry.files) expected.set(file.path, file);
      for (const removed of entry.removed) {
        for (const path of expected.keys()) if (path === removed || path.startsWith(`${removed}/`)) expected.delete(path);
      }
    }
  }
  if (sequence !== logged.sequence) {
    throw new Error(`The session database of ${state} is at Pi sequence ${sequence}, and the log is at Pi sequence ${logged.sequence}, which ${logged.source} records. `
      + "The directory holds a commit that the log lacks, or lacks one the log holds, so it cannot take ownership. Rebuild it with `beep-boop failover join --replace`");
  }
  for (const file of expected.values()) {
    const found = await hashFile(replicatedFilePath(state, file)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error(`${file.path} is missing from ${state}, and the log names it`);
      throw error;
    });
    if (found.sha256 !== file.sha256 || found.size !== file.size) throw new Error(`${file.path} in ${state} does not match the record the log holds for it`);
  }
  return { applied, files: expected.size, pi_seq: sequence };
}
