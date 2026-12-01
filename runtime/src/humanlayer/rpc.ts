import { setTimeout as sleep } from "node:timers/promises";
import type { Static, TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import type { OwnerGate } from "../failover/owner-gate.js";
import { ApiRefusal } from "./rows.js";
import type { Credentials } from "./session.js";

/** The `/rpc/api/v1` procedures this bridge calls, by their contract-router path. */
export type Procedure =
  | "approvals.resolve"
  | "artifacts.get"
  | "artifacts.list"
  | "artifacts.upsert"
  | "auth.user.organizations.list"
  | "integrations.github.pullRequests.listPullRequestBranches"
  | "integrations.github.pullRequests.mutate"
  | "projects.v2.list"
  | "projects.v2.repositorySources.get"
  | "projects.v2.repositorySources.upsert"
  | "sessions.interrupt"
  | "sessions.update"
  | "sessions.v2.continue"
  | "sync.v2.approvals"
  | "sync.v2.artifactsMetadata"
  | "sync.v2.onlineHosts"
  | "sync.v2.sessions"
  | "sync.v2.taskUserSettings"
  | "sync.v2.tasks"
  | "tasks.update"
  | "tasks.v2.create";

/**
 * `auth_expired`: a person must sign in again. `contract_mismatch`: a reply no
 * longer matches `rows.ts`. `unreachable`: HumanLayer did not answer after the
 * retries. `refused`: HumanLayer answered and declined this one request.
 */
export type HumanLayerErrorKind = "auth_expired" | "contract_mismatch" | "unreachable" | "refused";
export class HumanLayerError extends Error {
  constructor(readonly kind: HumanLayerErrorKind, message: string, readonly code?: string) {
    super(message);
    this.name = "HumanLayerError";
  }
}

export type Fetch = typeof fetch;
export type HttpReply = { status: number; body: unknown };
const REPLY_LIMIT_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

/** One POST. A transport failure or timeout is `unreachable`; every HTTP status is returned. */
export async function post(url: string, body: { json: unknown } | { form: Record<string, string> },
  headers: Record<string, string>, signal: AbortSignal, options: { fetch?: Fetch; timeoutMs?: number } = {}): Promise<HttpReply> {
  const encoded = "json" in body
    ? { type: "application/json", text: JSON.stringify(body.json ?? {}) }
    : { type: "application/x-www-form-urlencoded", text: new URLSearchParams(body.form).toString() };
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, { method: "POST", body: encoded.text,
      headers: { ...headers, "content-type": encoded.type, accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)]) });
  } catch (error) {
    signal.throwIfAborted();
    throw new HumanLayerError("unreachable", `${new URL(url).origin} did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  let text: string;
  try { text = await response.text(); }
  catch {
    signal.throwIfAborted();
    throw new HumanLayerError("unreachable", `${new URL(url).origin} stopped answering mid-reply`);
  }
  if (Buffer.byteLength(text) > REPLY_LIMIT_BYTES) throw new HumanLayerError("contract_mismatch", `${new URL(url).pathname} replied with more than 16 MiB`);
  let parsed: unknown;
  try { parsed = text.length === 0 ? undefined : JSON.parse(text); }
  catch { parsed = undefined; }
  return { status: response.status, body: parsed };
}

export function transientStatus(status: number): boolean { return status === 408 || status === 429 || status >= 500; }

/** `auth.token.refresh` needs no bearer token, so the session calls it directly rather than through `call()`. */
export function procedurePath(procedure: Procedure | "auth.token.refresh"): string { return "/rpc/api/v1/" + procedure.split(".").join("/"); }

/** Names what a reply got wrong without echoing its values, which may be private. */
export function mismatch(schema: TSchema, value: unknown): string {
  return Errors(schema, value).slice(0, 3).map((error) => `${error.instancePath || "/"} ${error.message}`).join("; ");
}

/** What `call()` needs from the sign-in. */
export interface CredentialSource {
  accessToken(signal: AbortSignal): Promise<Credentials>;
  /** Refreshes even when the saved token has not reached its refresh time. */
  refreshNow(signal: AbortSignal): Promise<void>;
}

export const RPC_RETRIES = 3;
export type RpcOptions = {
  /** The owner gate of a replicated coordinator. Each attempt waits there before it leaves this host. */
  gate?: OwnerGate | undefined;
  fetch?: Fetch;
  /** Delay before retry `attempt` (0-based); the default backs off 250 ms, 500 ms, 1 s. */
  retryDelayMs?: (attempt: number) => number;
  timeoutMs?: number;
};

/**
 * Calls HumanLayer's API the way its own CLI does: `POST /rpc/api/v1/<path>`
 * with the WorkOS bearer token. Network failures, 408, 429 and 5xx are retried
 * three times; a 401 refreshes the sign-in once; a reply is checked against
 * its schema before anything reads it.
 */
export class HumanLayerRpc {
  constructor(private readonly apiOrigin: string, private readonly credentials: CredentialSource, private readonly options: RpcOptions = {}) {}

  /**
   * `follow` marks a read that only follows HumanLayer's rows, as a polling
   * feed does every few seconds. It changes nothing there, so it does not
   * wait at the owner gate, which would cost the authority a round per poll.
   * `retry: false` sends a write that is not safe to send twice once: a lost
   * reply or a 5xx is `unreachable` at once, and the caller reads what
   * happened. A 401 is still refreshed and sent again, as HumanLayer refused
   * it before doing anything.
   */
  async call<S extends TSchema>(procedure: Procedure, input: unknown, output: S, signal: AbortSignal,
    options: { follow?: boolean; retry?: boolean } = {}): Promise<Static<S>> {
    const url = this.apiOrigin + procedurePath(procedure);
    const retryable = options.retry === false ? 0 : RPC_RETRIES;
    let refreshed = false;
    for (let retries = 0; ;) {
      if (options.follow === true) signal.throwIfAborted(); else await this.admitted(signal);
      const { token } = await this.credentials.accessToken(signal);
      let reply: HttpReply;
      try {
        reply = await post(url, { json: input }, { authorization: `Bearer ${token}` }, signal,
          { ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }), ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }) });
      } catch (error) {
        if (error instanceof HumanLayerError && error.kind === "unreachable" && retries < retryable) { await this.pause(retries++, signal); continue; }
        throw error;
      }
      if (reply.status === 401) {
        if (refreshed) throw new HumanLayerError("auth_expired", `HumanLayer refused this coordinator's sign-in for ${procedure}; sign in again`, "UNAUTHORIZED");
        refreshed = true;
        await this.credentials.refreshNow(signal);
        continue;
      }
      if (transientStatus(reply.status)) {
        if (retries < retryable) { await this.pause(retries++, signal); continue; }
        throw new HumanLayerError("unreachable", `HumanLayer answered ${procedure} with HTTP ${reply.status} after ${retries} retries`);
      }
      if (reply.status < 200 || reply.status > 299) {
        const refusal = Check(ApiRefusal, reply.body) ? reply.body : undefined;
        throw new HumanLayerError("refused", `HumanLayer refused ${procedure}: ${refusal?.message ?? `HTTP ${reply.status}`}`, refusal?.code);
      }
      if (!Check(output, reply.body)) {
        throw new HumanLayerError("contract_mismatch", `HumanLayer's reply to ${procedure} does not match what Beep Boop reads: ${mismatch(output, reply.body)}`);
      }
      return reply.body;
    }
  }

  private async admitted(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // A refusal has already ended the process where the gate read it.
    await this.options.gate?.fresh(signal);
  }

  private async pause(attempt: number, signal: AbortSignal): Promise<void> {
    await sleep((this.options.retryDelayMs ?? ((index) => 250 * 2 ** index))(attempt), undefined, { signal });
  }
}
