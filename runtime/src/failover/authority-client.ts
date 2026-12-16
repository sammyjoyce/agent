import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { AuthorityStorageFull, AuthorityUnreachable, type AuthorityLink } from "./authority-link.js";
export { AuthorityStorageFull } from "./authority-link.js";
import { authorityPath, parseAuthorityRecord, parseAuthorityReply, parseLogPage } from "./authority-wire.js";
import { READER_VERSION } from "../generated/failover-operator.js";
import type { AuthorityCommand } from "../generated/AuthorityCommand.js";
import type { AuthorityRecord } from "../generated/AuthorityRecord.js";
import type { AuthorityReply } from "../generated/AuthorityReply.js";
import type { LogPage } from "../generated/LogPage.js";

/** The authority refused the credential: 401 for an unknown token, 403 for one that may not do this. */
export class AuthorityDenied extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The authority refused the request itself, such as a malformed command, an oversized body, or a blob it does not hold (404). */
export class AuthorityRejected extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/**
 * The authority answered with a body that is not the answer the request
 * expects, so something else answered at its address or it runs another
 * version. Repeating the request does not help.
 */
export class AuthorityProtocolError extends Error {}

export interface AuthorityClientOptions {
  readonly url: string;
  readonly coordinatorId: string;
  readonly token: string;
  /** Bounds each request, its body included. */
  readonly timeoutMs?: number;
  /** An abort cuts every request in flight, which then rejects as `AuthorityUnreachable`. */
  readonly signal?: AbortSignal;
}

/**
 * The authority Worker over HTTP. It never retries: only the caller knows
 * whether repeating a request is safe.
 */
export class AuthorityClient implements AuthorityLink {
  private readonly base: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly signal: AbortSignal | undefined;

  constructor({ url, coordinatorId, token, timeoutMs = 30_000, signal }: AuthorityClientOptions) {
    this.base = `${url.replace(/\/+$/, "")}${authorityPath(READER_VERSION, coordinatorId)}`;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.signal = signal;
  }

  command(command: AuthorityCommand): Promise<AuthorityReply> {
    return this.answer("POST", "commands", parseAuthorityReply, JSON.stringify(command));
  }

  async record(): Promise<AuthorityRecord | undefined> {
    try {
      return await this.answer("GET", "record", parseAuthorityRecord);
    } catch (error) {
      if (error instanceof AuthorityRejected && error.status === 404) return undefined;
      throw error;
    }
  }

  log(after: number, limit: number): Promise<LogPage> {
    return this.answer("GET", `log?after=${after}&limit=${limit}`, parseLogPage);
  }

  async putBlob(sha256: string, bytes: Uint8Array): Promise<void> {
    await this.exchange("PUT", `blobs/${sha256}`, bytes);
  }

  async getBlob(sha256: string): Promise<Uint8Array> {
    return this.exchange("GET", `blobs/${sha256}`);
  }

  private async answer<T>(method: string, path: string, parse: (value: unknown) => T, body: string | null = null): Promise<T> {
    const bytes = await this.exchange(method, path, body);
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      throw new AuthorityProtocolError(`The authority answered ${requestName(method, path)} with a body that is not JSON, so something else answered at its address.`, { cause: error });
    }
    try {
      return parse(value);
    } catch (error) {
      throw new AuthorityProtocolError(`The authority answered ${requestName(method, path)} with a body this client does not understand. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private async exchange(method: string, path: string, body: string | Uint8Array | null = null): Promise<Uint8Array> {
    const request = requestName(method, path);
    const url = new URL(`${this.base}/${path}`);
    const signal = this.signal === undefined
      ? AbortSignal.timeout(this.timeoutMs)
      : AbortSignal.any([this.signal, AbortSignal.timeout(this.timeoutMs)]);
    const payload = body === null ? undefined
      : typeof body === "string" ? Buffer.from(body, "utf8")
        : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (payload !== undefined) headers["content-length"] = String(payload.byteLength);
    let status: number, bytes: Uint8Array;
    try {
      // Pin to HTTP/1.1 via node:http(s): Node 26's bundled undici 8 enables HTTP/2 by default,
      // and concurrent 16 MiB checkpoint PUTs over one h2 connection trigger Cloudflare NGHTTP2_ENHANCE_YOUR_CALM resets.
      ({ status, bytes } = await sendHttp1(url, method, headers, payload, signal));
    } catch (error) {
      throw new AuthorityUnreachable(`The authority did not answer ${request}: ${describeTransportError(error)}.`, { cause: error });
    }
    if (status >= 200 && status < 300) return bytes;
    const sentence = errorSentence(bytes) ?? `The authority answered ${request} with HTTP ${status}.`;
    if (status >= 300 && status < 400) throw new AuthorityUnreachable(`The authority redirected ${request} (HTTP ${status}).`, { status });
    if (status === 507) throw new AuthorityStorageFull(sentence);
    if (status >= 500 || status < 200) throw new AuthorityUnreachable(sentence, { status });
    if (status === 401 || status === 403) throw new AuthorityDenied(status, sentence);
    throw new AuthorityRejected(status, sentence);
  }
}

function sendHttp1(
  url: URL,
  method: string,
  headers: Readonly<Record<string, string>>,
  payload: Buffer | undefined,
  signal: AbortSignal,
): Promise<{ readonly status: number; readonly bytes: Uint8Array }> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeResponse: IncomingMessage | undefined;
    const settle = (outcome: { readonly ok: true; readonly status: number; readonly bytes: Uint8Array } | { readonly ok: false; readonly error: unknown }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (outcome.ok) {
        resolve({ status: outcome.status, bytes: outcome.bytes });
      } else {
        activeResponse?.destroy();
        req.destroy();
        reject(outcome.error);
      }
    };
    const onAbort = () => settle({ ok: false, error: abortError(signal) });
    const req = transport(url, { method, headers }, (res) => {
      activeResponse = res;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", (error) => settle({ ok: false, error }));
      res.on("end", () => {
        if (!res.complete) {
          settle({ ok: false, error: new Error("The authority closed the connection before finishing the response") });
          return;
        }
        settle({ ok: true, status: res.statusCode ?? 0, bytes: Buffer.concat(chunks) });
      });
      res.on("close", () => {
        if (!settled) settle({ ok: false, error: new Error("The authority closed the connection before finishing the response") });
      });
    });
    req.on("error", (error) => settle({ ok: false, error }));
    req.on("close", () => {
      if (!settled && activeResponse === undefined) {
        settle({ ok: false, error: new Error("The authority closed the connection before answering") });
      }
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (payload === undefined) req.end();
    else req.end(payload);
  });
}

function describeTransportError(error: unknown, seen: Set<unknown> = new Set(), depth = 0): string {
  if (depth >= 4) return "";
  if (error !== null && typeof error === "object") {
    if (seen.has(error)) return "";
    seen.add(error);
  }
  if (error instanceof AggregateError) {
    const inner = error.errors
      .map((item) => describeTransportError(item, seen, depth + 1))
      .filter((part) => part.length > 0);
    if (inner.length > 0) return [...new Set(inner)].join("; ");
  }
  if (error instanceof Error) {
    if (error.message.trim().length > 0) return error.message.trim();
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
    return error.name;
  }
  return String(error);
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("The request to the authority was aborted");
}

const requestName = (method: string, path: string) => `${method} ${path.split("?")[0]}`;

function errorSentence(bytes: Uint8Array): string | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && "error" in value && typeof value.error === "string" ? value.error : undefined;
  } catch {
    return undefined;
  }
}
