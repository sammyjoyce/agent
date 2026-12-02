import { setTimeout as sleep } from "node:timers/promises";
import type { AuthorityCommand } from "../generated/AuthorityCommand.js";
import type { AuthorityRecord } from "../generated/AuthorityRecord.js";
import type { AuthorityReply } from "../generated/AuthorityReply.js";
import type { LogPage } from "../generated/LogPage.js";

const FIRST_RETRY_MS = 50;
const RETRY_CAP_MS = 5_000;
export const DEFAULT_RETRY_REPORT_INTERVAL_MS = 30_000;

export interface AuthorityUnreachableOptions extends ErrorOptions {
  readonly status?: number;
}

/** The authority did not answer: a transport failure, a timeout or a server error. Only this rejection is safe to repeat. */
export class AuthorityUnreachable extends Error {
  readonly status: number | undefined;

  constructor(message: string, options?: AuthorityUnreachableOptions) {
    super(message, options);
    this.name = "AuthorityUnreachable";
    this.status = options?.status;
  }
}

export interface AuthorityRetryFailure {
  readonly operation: string;
  readonly attempt: number;
  readonly suppressed: number;
  readonly nextWaitMs: number;
  readonly error: AuthorityUnreachable;
}

export interface RepeatOptions {
  readonly signal?: AbortSignal;
  readonly operation?: string;
  readonly onRetry?: (failure: AuthorityRetryFailure) => void;
  /** Minimum interval between reported retries of one wait. Attempt 1 is always reported. */
  readonly reportIntervalMs?: number;
  readonly now?: () => number;
}

export const AUTHORITY_STORAGE_FULL_MESSAGE = "The failover authority database is full. Run `beep-boop failover checkpoint` to trim the replication log.";

/** The authority database reached its storage limit. Repeating the request will not succeed until a checkpoint trims the log. */
export class AuthorityStorageFull extends Error {
  constructor(message = AUTHORITY_STORAGE_FULL_MESSAGE, options?: ErrorOptions) {
    super(message, options);
    this.name = "AuthorityStorageFull";
  }
}

/**
 * Repeats an exchange until the authority answers, waiting longer after each
 * try. Use it only for an exchange the authority takes twice as once. Any
 * rejection but `AuthorityUnreachable` is final. An abort of `signal` ends the
 * wait with an error.
 */
export async function repeatUntilAnswered<T>(exchange: () => Promise<T>, options?: AbortSignal | RepeatOptions): Promise<T> {
  const { signal, operation = "authority", onRetry, reportIntervalMs = DEFAULT_RETRY_REPORT_INTERVAL_MS, now = () => performance.now() } =
    options instanceof AbortSignal ? { signal: options } : (options ?? {});
  let attempt = 0;
  let suppressed = 0;
  let lastReportedAt: number | undefined;
  for (let wait = FIRST_RETRY_MS; ; wait = Math.min(wait * 2, RETRY_CAP_MS)) {
    try {
      return await exchange();
    } catch (error) {
      if (!(error instanceof AuthorityUnreachable)) throw error;
      if (signal?.aborted) throw new Error("Stopped waiting for the authority, which was unreachable", { cause: error });
      attempt += 1;
      if (onRetry !== undefined) {
        const timestamp = now();
        if (lastReportedAt === undefined || timestamp - lastReportedAt >= reportIntervalMs) {
          try {
            onRetry({ operation, attempt, suppressed, nextWaitMs: wait, error });
          } catch { /* Diagnostics never break retries. */ }
          lastReportedAt = timestamp;
          suppressed = 0;
        } else {
          suppressed += 1;
        }
      }
    }
    await sleep(wait, undefined, signal === undefined ? {} : { signal }).catch((error: unknown) => {
      throw new Error("Stopped waiting for the authority, which was unreachable", { cause: error });
    });
  }
}

/** One coordinator's authority and blob store, as a holder reaches them. */
export interface AuthorityLink {
  /** Runs one command. A refusal is a reply. An authority that did not answer rejects with `AuthorityUnreachable`. */
  command(command: AuthorityCommand): Promise<AuthorityReply>;
  /** The record, or undefined before enrollment. */
  record(): Promise<AuthorityRecord | undefined>;
  /** Entries after `after` in order, at most `limit`. Rejects before enrollment. */
  log(after: number, limit: number): Promise<LogPage>;
  /** Stores bytes under their SHA-256. Storing the same bytes again succeeds. */
  putBlob(sha256: string, bytes: Uint8Array): Promise<void>;
  /** Rejects when the blob store holds no such blob. */
  getBlob(sha256: string): Promise<Uint8Array>;
}
