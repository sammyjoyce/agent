import { chmod, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import type { AuthorityRetryFailure } from "./authority-link.js";

const MAX_BYTES = 64 * 1024;
const MAX_TEXT = 512;

export interface FailoverRetryRecord {
  readonly version: 1;
  readonly time_ms: number;
  readonly kind: "authority_retry";
  readonly operation: string;
  readonly attempt: number;
  readonly suppressed: number;
  readonly next_wait_ms: number;
  readonly status?: number;
  readonly error: string;
  readonly cause?: string;
}

function sanitize(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);
}

function describeSingleError(error: unknown, seen: Set<unknown> = new Set(), depth = 0): string | undefined {
  if (depth >= 4) return undefined;
  if (typeof error === "string") return error.trim().length > 0 ? error.trim() : undefined;
  if (error === null || typeof error !== "object" || seen.has(error)) return undefined;
  seen.add(error);
  const record = error as { readonly code?: unknown; readonly message?: unknown; readonly errors?: unknown };
  const code = typeof record.code === "string" && record.code.length > 0 ? record.code : undefined;
  const message = typeof record.message === "string" && record.message.trim().length > 0 ? record.message.trim() : undefined;
  if (code !== undefined && message !== undefined && !message.includes(code)) return `${code}: ${message}`;
  if (message !== undefined) return message;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    const inner = record.errors
      .map((item) => describeSingleError(item, seen, depth + 1))
      .filter((part): part is string => part !== undefined);
    if (inner.length > 0) {
      const joined = [...new Set(inner)].join("; ");
      return code !== undefined && !joined.includes(code) ? `${code}: ${joined}` : joined;
    }
  }
  return code;
}

function describeCause(error: unknown): string | undefined {
  try {
    const parts: string[] = [];
    const seen = new Set<unknown>();
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current !== undefined && current !== null && !seen.has(current); depth += 1) {
      const described = describeSingleError(current, seen, 0);
      if (described !== undefined) parts.push(described);
      if (typeof current === "object") {
        seen.add(current);
        current = (current as { readonly cause?: unknown }).cause;
      } else {
        break;
      }
    }
    if (parts.length === 0) return undefined;
    return sanitize(parts.join(" -> "));
  } catch {
    return undefined;
  }
}

/** Private bounded failover retry log under `<state>/diagnostics/failover.jsonl`. Diagnostics never block retries. */
export class FailoverDiagnostics {
  private writing = Promise.resolve();

  constructor(private readonly state: string) {}

  recordRetry(failure: AuthorityRetryFailure): Promise<void> {
    const timeMs = Date.now();
    const writing = this.writing.then(async () => {
      const cause = describeCause(failure.error.cause);
      const record: FailoverRetryRecord = {
        version: 1,
        time_ms: timeMs,
        kind: "authority_retry",
        operation: failure.operation,
        attempt: failure.attempt,
        suppressed: failure.suppressed,
        next_wait_ms: failure.nextWaitMs,
        ...(failure.error.status === undefined ? {} : { status: failure.error.status }),
        error: sanitize(failure.error.message),
        ...(cause === undefined ? {} : { cause }),
      };
      const directory = join(this.state, "diagnostics");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
      const file = await open(join(directory, "failover.jsonl"), "a", 0o600);
      try {
        await file.chmod(0o600);
        const line = JSON.stringify(record) + "\n";
        if ((await file.stat()).size + Buffer.byteLength(line) > MAX_BYTES) await file.truncate(0);
        await file.writeFile(line);
      } finally {
        await file.close();
      }
    }).catch(() => {});
    return this.writing = writing;
  }
}
