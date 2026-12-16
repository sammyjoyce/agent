import { decide, type AuthorityWrite } from "./authority-core.js";
import { COMMAND_BODY_LIMIT_BYTES, commandBlobs, commandHolder, isBatchJson, isLowercaseUuid, isSha256Hex, logEntryCanonical, parseAuthorityCommand, parseAuthorityCredentials,
  parseAuthorityPath, type AuthorityCredential, type AuthorityPath } from "./authority-wire.js";
import { LEGACY_READER } from "../generated/failover-operator.js";
import type { AuthorityCommand } from "../generated/AuthorityCommand.js";
import type { AuthorityRecord } from "../generated/AuthorityRecord.js";
import type { AuthorityReply } from "../generated/AuthorityReply.js";
import type { LogEntry } from "../generated/LogEntry.js";

type SqlValue = string | number | null;
interface SqlCursor extends Iterable<Record<string, SqlValue>> {
  toArray(): Record<string, SqlValue>[];
}
interface DurableObjectState {
  readonly storage: {
    readonly sql: {
      exec(query: string, ...bindings: SqlValue[]): SqlCursor;
      readonly databaseSize?: number;
    };
    transactionSync<T>(closure: () => T): T;
    setAlarm?(scheduledTime: number | Date): Promise<void>;
  };
}
interface DurableObjectId {
  toString(): string;
}
interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): { fetch(request: Request): Promise<Response> };
}
interface R2Object {
  readonly size: number;
}
interface AppendOnlyBucket {
  head(key: string): Promise<R2Object | null>;
  get(key: string): Promise<(R2Object & { readonly body: ReadableStream }) | null>;
  put(key: string, value: ArrayBuffer, options: { readonly sha256: string }): Promise<R2Object | null>;
}

export interface AuthorityEnv {
  readonly AUTHORITY: DurableObjectNamespace;
  readonly BLOBS: AppendOnlyBucket;
  /** A JSON array that `parseAuthorityCredentials` accepts. */
  readonly AUTHORITY_CREDENTIALS: string;
  readonly AUTHORITY_MAX_DATABASE_BYTES?: string;
  readonly AUTHORITY_TRIM_BATCH_ROWS?: string;
}

const PAGE_ENTRIES = 64;
const PAGE_ENTRY_JSON = 4 * 1024 * 1024;
const DEFAULT_TRIM_BATCH_ROWS = 1_000;
const TRIM_ALARM_DELAY_MS = 10;
const APPEND_TRIM_CATCHUP_BATCHES = 4;
const STORAGE_FULL_MESSAGE = "The failover authority database is full. Run `beep-boop failover checkpoint` to trim the replication log.";
const TRIMMING_IN_PROGRESS_MESSAGE = "The failover authority is still trimming checkpointed log entries; retry shortly.";
const DATABASE_FULL_PATTERN = /exceeded the maximum database size|sqlite_full|database or disk is full/i;

function isDatabaseFullError(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let depth = 0, current: unknown = error; depth < 6 && current !== null && typeof current === "object" && !seen.has(current); depth += 1) {
    seen.add(current);
    const record = current as { readonly message?: unknown; readonly errcode?: unknown; readonly cause?: unknown };
    if (typeof record.errcode === "number" && Number.isInteger(record.errcode) && (record.errcode & 0xff) === 13) return true;
    if (typeof record.message === "string" && DATABASE_FULL_PATTERN.test(record.message)) return true;
    current = record.cause;
  }
  return typeof error === "string" && DATABASE_FULL_PATTERN.test(error);
}

type Endpoint =
  | { readonly name: "command"; readonly reader: number }
  | { readonly name: "record" }
  | { readonly name: "log"; readonly after: number; readonly limit: number }
  | { readonly name: "put_blob" | "get_blob" | "head_blob"; readonly sha256: string };

type AuthorizedObjectRequest =
  | Extract<Endpoint, { readonly name: "record" | "log" }>
  | { readonly name: "command"; readonly coordinator: string; readonly command: AuthorityCommand; readonly reader: number };

class Refusal extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const failure = (status: number, sentence: string) => Response.json({ error: sentence }, { status });
const jsonResponse = (json: string) => new Response(json, { headers: { "content-type": "application/json" } });
const notEnrolled = () => failure(404, "This coordinator is not enrolled.");
const blobKey = (coordinator: string, sha256: string) => `${coordinator}/${sha256}`;

function parseEndpoint(request: Request): { readonly coordinator: string; readonly endpoint: Endpoint } {
  const url = new URL(request.url);
  const path = parseAuthorityPath(url.pathname);
  if (!path) throw new Refusal(400, "The path is not one the authority serves.");
  const { coordinator, resource, sha256 } = path;
  if (!isLowercaseUuid(coordinator)) throw new Refusal(400, "The coordinator id in the path is not a lowercase UUID.");
  if (sha256 !== undefined && !isSha256Hex(sha256)) throw new Refusal(400, "The blob name in the path is not 64 lowercase hexadecimal characters.");
  if (resource !== "log" && url.search !== "") throw new Refusal(400, "This path takes no query.");
  const endpoint = route(request.method, path, url.searchParams);
  if (endpoint === undefined) throw new Refusal(405, `The authority does not answer ${request.method} on this path.`);
  return { coordinator, endpoint };
}

function route(method: string, { reader, resource, sha256 }: AuthorityPath, query: URLSearchParams): Endpoint | undefined {
  if (sha256 !== undefined) {
    switch (method) {
      case "PUT": return { name: "put_blob", sha256 };
      case "GET": return { name: "get_blob", sha256 };
      case "HEAD": return { name: "head_blob", sha256 };
      default: return undefined;
    }
  }
  switch (`${method} ${resource}`) {
    case "POST commands": return { name: "command", reader };
    case "GET record": return { name: "record" };
    case "GET log": return { name: "log", ...logQuery(query) };
    default: return undefined;
  }
}

function logQuery(query: URLSearchParams): { after: number; limit: number } {
  for (const name of query.keys()) {
    if (name !== "after" && name !== "limit") throw new Refusal(400, `The log takes no query parameter ${name}.`);
  }
  const whole = (name: string, least: number) => {
    const values = query.getAll(name);
    const value = values.length === 1 && /^\d{1,16}$/.test(values[0] ?? "") ? Number(values[0]) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < least) throw new Refusal(400, `The log needs one whole number of at least ${least} as ${name}.`);
    return value;
  };
  return { after: whole("after", 0), limit: whole("limit", 1) };
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sameDigest(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

async function authenticate(request: Request, env: AuthorityEnv, coordinator: string): Promise<AuthorityCredential> {
  const token = /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (token === undefined) throw new Refusal(401, "The request carries no bearer token.");
  const digest = await sha256Hex(new TextEncoder().encode(token));
  let found: AuthorityCredential | undefined;
  for (const credential of parseAuthorityCredentials(JSON.parse(env.AUTHORITY_CREDENTIALS))) {
    if (sameDigest(credential.token_sha256, digest) && credential.coordinator === coordinator) found = credential;
  }
  if (found === undefined) throw new Refusal(401, "The bearer token is not a credential for this coordinator.");
  return found;
}

async function readCommand(request: Request): Promise<AuthorityCommand> {
  const tooLarge = new Refusal(413, `A command body may hold at most ${COMMAND_BODY_LIMIT_BYTES} bytes. Store a large batch as a blob.`);
  if (Number(request.headers.get("content-length") ?? 0) > COMMAND_BODY_LIMIT_BYTES) throw tooLarge;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > COMMAND_BODY_LIMIT_BYTES) throw tooLarge;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Refusal(400, "The command body is not UTF-8 JSON.");
  }
  let command: AuthorityCommand;
  try {
    command = parseAuthorityCommand(value);
  } catch (error) {
    throw new Refusal(400, error instanceof Error ? error.message : String(error));
  }
  if (command.op === "append") await refuseUnappliable(command.entry);
  return command;
}

/**
 * A standby checks an entry's digest and parses its inline batch before it
 * applies it. An entry that fails either check could never be applied, and no
 * promotion could then reach the head, so the log never takes one. A batch in
 * the blob store is checked only by its hash, when it is stored.
 */
async function refuseUnappliable(entry: LogEntry): Promise<void> {
  if (await sha256Hex(new TextEncoder().encode(logEntryCanonical(entry))) !== entry.digest) {
    throw new Refusal(422, "The digest of the log entry does not match its fields.");
  }
  if (entry.batch?.body.kind === "inline" && !isBatchJson(entry.batch.body.json)) {
    throw new Refusal(422, "The inline batch of the log entry is not a JSON list of writes.");
  }
}

function ask(env: AuthorityEnv, coordinator: string, message: AuthorizedObjectRequest): Promise<Response> {
  const authority = env.AUTHORITY.get(env.AUTHORITY.idFromName(coordinator));
  return authority.fetch(new Request("https://authority.internal/", { method: "POST", body: JSON.stringify(message) }));
}

async function serve(request: Request, env: AuthorityEnv): Promise<Response> {
  const { coordinator, endpoint } = parseEndpoint(request);
  const credential = await authenticate(request, env, coordinator);
  if (credential.holder === null && endpoint.name !== "record") throw new Refusal(403, "A read-only credential may only read the record.");
  switch (endpoint.name) {
    case "record":
    case "log":
      return ask(env, coordinator, endpoint);
    case "command": {
      const command = await readCommand(request);
      if (commandHolder(command) !== credential.holder) throw new Refusal(403, "A credential may only run commands for its own holder.");
      return ask(env, coordinator, { ...endpoint, coordinator, command });
    }
    case "put_blob": {
      const bytes = await request.arrayBuffer();
      if (await sha256Hex(bytes) !== endpoint.sha256) throw new Refusal(422, "The bytes do not match the SHA-256 in the path.");
      await env.BLOBS.put(blobKey(coordinator, endpoint.sha256), bytes, { sha256: endpoint.sha256 });
      return new Response(null, { status: 204 });
    }
    case "get_blob": {
      const blob = await env.BLOBS.get(blobKey(coordinator, endpoint.sha256));
      if (blob === null) throw new Refusal(404, "The blob store holds no such blob for this coordinator.");
      return new Response(blob.body, { headers: { "content-type": "application/octet-stream" } });
    }
    case "head_blob":
      return new Response(null, { status: await env.BLOBS.head(blobKey(coordinator, endpoint.sha256)) === null ? 404 : 200 });
    default:
      return endpoint satisfies never;
  }
}

export default {
  async fetch(request: Request, env: AuthorityEnv): Promise<Response> {
    try {
      return await serve(request, env);
    } catch (error) {
      if (error instanceof Refusal) return failure(error.status, error.message);
      console.error(error);
      return failure(500, "The authority failed to handle the request.");
    }
  },
};

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const value = /^\d{1,16}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive whole number, not ${raw}.`);
  return value;
}

export class CoordinatorAuthority {
  private readonly storage: DurableObjectState["storage"];
  private readonly blobs: AppendOnlyBucket;
  private readonly maxDatabaseBytes: number | undefined;
  private readonly trimBatchRows: number;

  constructor(ctx: DurableObjectState, env: AuthorityEnv) {
    this.storage = ctx.storage;
    this.blobs = env.BLOBS;
    this.maxDatabaseBytes = parsePositiveInt(env.AUTHORITY_MAX_DATABASE_BYTES, "AUTHORITY_MAX_DATABASE_BYTES");
    this.trimBatchRows = parsePositiveInt(env.AUTHORITY_TRIM_BATCH_ROWS, "AUTHORITY_TRIM_BATCH_ROWS") ?? DEFAULT_TRIM_BATCH_ROWS;
    this.rows("CREATE TABLE IF NOT EXISTS record (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), json TEXT NOT NULL)");
    this.rows("CREATE TABLE IF NOT EXISTS log (at INTEGER PRIMARY KEY, digest TEXT NOT NULL, entry TEXT NOT NULL)");
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const message = await request.json() as AuthorizedObjectRequest;
      switch (message.name) {
        case "command":
          return Response.json(await this.command(message));
        case "record": {
          const record = this.recordJson();
          return record === undefined ? notEnrolled() : jsonResponse(record);
        }
        case "log":
          return this.log(message.after, message.limit);
        default:
          return message satisfies never;
      }
    } catch (error) {
      if (error instanceof Refusal) return failure(error.status, error.message);
      if (isDatabaseFullError(error)) return failure(507, STORAGE_FULL_MESSAGE);
      throw error;
    }
  }

  async alarm(): Promise<void> {
    let more = false;
    this.storage.transactionSync(() => {
      const stored = this.recordJson();
      if (stored === undefined) return;
      const { checkpoint } = JSON.parse(stored) as AuthorityRecord;
      more = this.trimLogBatch(checkpoint.through);
    });
    if (more) await this.storage.setAlarm?.(Date.now() + TRIM_ALARM_DELAY_MS);
  }

  private rows(query: string, ...bindings: SqlValue[]): SqlCursor {
    return this.storage.sql.exec(query, ...bindings);
  }

  private recordJson(): string | undefined {
    const [row] = this.rows("SELECT json FROM record WHERE singleton = 1").toArray();
    return typeof row?.json === "string" ? row.json : undefined;
  }

  private async scheduleTrimAlarm(): Promise<void> {
    try {
      await this.storage.setAlarm?.(Date.now() + TRIM_ALARM_DELAY_MS);
    } catch (error) {
      console.error(error);
    }
  }

  private async command(request: Extract<AuthorizedObjectRequest, { name: "command" }>): Promise<AuthorityReply> {
    const { coordinator, command, reader = LEGACY_READER } = request;
    if (await this.lacksBlob(coordinator, commandBlobs(command))) {
      const record = this.recordJson();
      return { result: "refused", reason: "missing_blob", state: record === undefined ? null : (JSON.parse(record) as AuthorityRecord).state };
    }
    let outcome: { readonly reply: AuthorityReply; readonly moreToTrim: boolean };
    try {
      outcome = this.executeCommand(command, reader);
    } catch (error) {
      if (command.op !== "append" || !isDatabaseFullError(error)) throw error;
      const reclaimed = this.reclaimStaleLogBeforeAppend();
      if (!reclaimed.trimmed) throw error;
      if (reclaimed.moreToTrim) await this.scheduleTrimAlarm();
      try {
        outcome = this.executeCommand(command, reader);
      } catch (retryError) {
        if (reclaimed.moreToTrim && isDatabaseFullError(retryError)) {
          throw new Refusal(503, TRIMMING_IN_PROGRESS_MESSAGE);
        }
        throw retryError;
      }
    }
    if (outcome.moreToTrim) await this.scheduleTrimAlarm();
    return outcome.reply;
  }

  private executeCommand(command: AuthorityCommand, reader: number): { readonly reply: AuthorityReply; readonly moreToTrim: boolean } {
    return this.storage.transactionSync(() => {
      const stored = this.recordJson();
      const parsed = stored === undefined ? undefined : JSON.parse(stored) as AuthorityRecord;
      const through = parsed?.checkpoint.through ?? 0;
      const decision = decide(parsed, command, (at) => {
        if (at <= through) return undefined;
        const [row] = this.rows("SELECT digest FROM log WHERE at = ?", at).toArray();
        return typeof row?.digest === "string" ? row.digest : undefined;
      }, reader);
      // Free log pages before updating `record` so checkpoint recovery succeeds on a full SQLite database.
      let moreToTrim = decision.write?.type === "checkpoint" ? this.apply(decision.write) : false;
      const next = decision.record === undefined ? undefined : JSON.stringify(decision.record);
      if (next !== undefined && next !== stored) {
        this.rows("INSERT INTO record (singleton, json) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET json = excluded.json", next).toArray();
      }
      if (decision.write !== undefined && decision.write.type !== "checkpoint") {
        moreToTrim = this.apply(decision.write);
      }
      return { reply: decision.reply, moreToTrim };
    });
  }

  private reclaimStaleLogBeforeAppend(): { readonly trimmed: boolean; readonly moreToTrim: boolean } {
    return this.storage.transactionSync(() => {
      const stored = this.recordJson();
      if (stored === undefined) return { trimmed: false, moreToTrim: false };
      const { checkpoint } = JSON.parse(stored) as AuthorityRecord;
      if (!this.hasStaleLogRows(checkpoint.through)) return { trimmed: false, moreToTrim: false };
      let moreToTrim = true;
      for (let batch = 0; batch < APPEND_TRIM_CATCHUP_BATCHES && moreToTrim; batch += 1) {
        moreToTrim = this.trimLogBatch(checkpoint.through);
      }
      return { trimmed: true, moreToTrim };
    });
  }

  private async lacksBlob(coordinator: string, named: readonly string[]): Promise<boolean> {
    const found = await Promise.all([...new Set(named)].map((sha256) => this.blobs.head(blobKey(coordinator, sha256))));
    return found.includes(null);
  }

  private apply(write: AuthorityWrite): boolean {
    switch (write.type) {
      case "append":
        this.rows("INSERT INTO log (at, digest, entry) VALUES (?, ?, ?)", write.entry.at, write.entry.digest, JSON.stringify(write.entry)).toArray();
        if (this.maxDatabaseBytes !== undefined && (this.storage.sql.databaseSize ?? 0) > this.maxDatabaseBytes) {
          throw new Error("Exceeded the maximum database size.");
        }
        return false;
      case "checkpoint":
        return this.trimLogBatch(write.record.through);
      default:
        return write satisfies never;
    }
  }

  private trimLogBatch(through: number): boolean {
    this.rows("DELETE FROM log WHERE at IN (SELECT at FROM log WHERE at <= ? ORDER BY at LIMIT ?)", through, this.trimBatchRows).toArray();
    return this.hasStaleLogRows(through);
  }

  private hasStaleLogRows(through: number): boolean {
    return this.rows("SELECT 1 FROM log WHERE at <= ? LIMIT 1", through).toArray().length > 0;
  }

  private log(after: number, limit: number): Response {
    const record = this.recordJson();
    if (record === undefined) return notEnrolled();
    const parsed = JSON.parse(record) as AuthorityRecord;
    const floor = Math.max(after, parsed.checkpoint.through);
    const entries: string[] = [];
    let size = 0;
    const rows = this.rows("SELECT entry, length(CAST(entry AS BLOB)) AS bytes FROM log WHERE at > ? ORDER BY at LIMIT ?", floor, Math.min(limit, PAGE_ENTRIES));
    for (const row of rows) {
      size += Number(row.bytes);
      if (entries.length > 0 && size > PAGE_ENTRY_JSON) break;
      entries.push(String(row.entry));
    }
    return jsonResponse(`{"record":${record},"entries":[${entries.join(",")}]}`);
  }
}
