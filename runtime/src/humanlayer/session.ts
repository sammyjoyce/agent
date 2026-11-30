import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Check } from "typebox/value";
import type { HumanLayerConfig } from "../generated/HumanLayerConfig.js";
import { DeviceCodeReply, DeviceTokenRefusal, DeviceTokenReply, OrganizationsReply, SessionFile, TokenRefreshReply } from "./rows.js";
import { HumanLayerError, mismatch, post, procedurePath, transientStatus, type CredentialSource, type Fetch } from "./rpc.js";

export const WORKOS_ORIGIN = "https://api.workos.com";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** HumanLayer's CLI refreshes at most 5 minutes early, and 1/12 of a shorter token's life. */
const MAX_REFRESH_LEAD_MS = 5 * 60_000;
const REFRESH_LEAD_FRACTION = MAX_REFRESH_LEAD_MS / 3_600_000;
/** WorkOS access tokens last five minutes; assume that when a token carries no `exp`. */
const ASSUMED_TOKEN_LIFETIME_MS = 5 * 60_000;
const SESSION_FILE_LIMIT_BYTES = 64 * 1024;
/**
 * `auth.token.refresh` answers every failure with 400, a WorkOS outage
 * included, so a refusal is tried this many more times before it means the
 * sign-in is spent.
 */
export const REFRESH_RETRIES = 3;
/** After a failed round, a still-valid token is used without another round for this long. */
const REFRESH_COOLDOWN_MS = 30_000;

export type Credentials = { token: string; user_id: string; organization_id: string };
export type Identity = Pick<Credentials, "user_id" | "organization_id">;
/** A device sign-in waiting for a person. `completed` settles when the session file is written or the code is spent. */
export type DeviceSignIn = { url: string; verification_uri: string; code: string; expires_at: number; completed: Promise<void> };
export type SessionOptions = { workosOrigin?: string; fetch?: Fetch; now?: () => number; timeoutMs?: number;
  /** Delay before refresh retry `attempt` (0-based); the default waits 0.5 s, 1 s, 2 s. */
  retryDelayMs?: (attempt: number) => number };

export function refreshDue(session: SessionFile, now: number): boolean {
  const lifetime = Math.max(0, session.expires_at - session.obtained_at);
  return now >= session.expires_at - Math.min(MAX_REFRESH_LEAD_MS, lifetime * REFRESH_LEAD_FRACTION);
}

function tokenExpiry(token: string, obtainedAt: number): number {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    if (payload !== null && typeof payload === "object" && "exp" in payload && typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch { /* An opaque token keeps the assumed lifetime. */ }
  return obtainedAt + ASSUMED_TOKEN_LIFETIME_MS;
}

function signInNeeded(detail = "Beep Boop is not signed in to HumanLayer"): HumanLayerError {
  return new HumanLayerError("auth_expired", detail);
}

/**
 * This coordinator's own WorkOS session, kept apart from the `humanlayer`
 * CLI's files so the two never race on a refresh. The file is the truth: it is
 * read on each use, refreshed shortly before its token expires, and replaced
 * atomically with mode 0600.
 */
export class HumanLayerSession implements CredentialSource {
  private refreshing: Promise<SessionFile> | undefined;
  /** The refresh token whose last round failed, and until when its access token is used as it is. */
  private refreshFailed: { refresh_token: string; until: number } | undefined;
  private requesting: Promise<DeviceSignIn> | undefined;
  private waiting: DeviceSignIn | undefined;
  constructor(private readonly config: HumanLayerConfig, readonly file: string, private readonly options: SessionOptions = {}) {}

  private now(): number { return (this.options.now ?? Date.now)(); }
  private request(url: string, body: Parameters<typeof post>[1], headers: Record<string, string>, signal: AbortSignal) {
    return post(url, body, headers, signal, { ...(this.options.fetch === undefined ? {} : { fetch: this.options.fetch }),
      ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }) });
  }

  /** Who this coordinator is signed in as, from the file alone. */
  async identity(): Promise<Identity | undefined> {
    const saved = await this.load();
    return saved === undefined ? undefined : { user_id: saved.user_id, organization_id: saved.organization_id };
  }

  async accessToken(signal: AbortSignal): Promise<Credentials> {
    const saved = await this.load();
    if (saved === undefined) throw signInNeeded();
    let current = saved;
    const cooling = this.refreshFailed?.refresh_token === saved.refresh_token && this.now() < this.refreshFailed.until;
    if (refreshDue(saved, this.now()) && !cooling) {
      try { current = await this.refreshOnce(saved, signal); }
      catch (error) {
        // As the CLI does: a token that has not expired still works while it cannot be refreshed.
        if (!(error instanceof HumanLayerError) || saved.expires_at <= this.now()) throw error;
        this.refreshFailed = { refresh_token: saved.refresh_token, until: Math.min(this.now() + REFRESH_COOLDOWN_MS, saved.expires_at) };
      }
    }
    return { token: current.access_token, user_id: current.user_id, organization_id: current.organization_id };
  }

  /** After HumanLayer refused the token, so a failed refresh has nothing to fall back to. */
  async refreshNow(signal: AbortSignal): Promise<void> {
    const saved = await this.load();
    if (saved === undefined) throw signInNeeded();
    await this.refreshOnce(saved, signal);
  }

  private refreshOnce(saved: SessionFile, signal: AbortSignal): Promise<SessionFile> {
    // WorkOS rotates the refresh token, so concurrent callers share one refresh.
    this.refreshing ??= this.refresh(saved, signal).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async refresh(saved: SessionFile, signal: AbortSignal): Promise<SessionFile> {
    let failure: HumanLayerError | undefined;
    for (let attempt = 0; attempt <= REFRESH_RETRIES; attempt += 1) {
      if (attempt > 0) await sleep((this.options.retryDelayMs ?? ((index) => 500 * 2 ** index))(attempt - 1), undefined, { signal });
      let reply;
      try {
        reply = await this.request(this.config.api_origin + procedurePath("auth.token.refresh"), { json: { refreshToken: saved.refresh_token } }, {}, signal);
      } catch (error) {
        if (!(error instanceof HumanLayerError) || error.kind !== "unreachable") throw error;
        failure = error;
        continue;
      }
      if (reply.status >= 200 && reply.status <= 299) {
        if (!Check(TokenRefreshReply, reply.body)) throw new HumanLayerError("contract_mismatch", `HumanLayer's reply to auth.token.refresh does not match what Beep Boop reads: ${mismatch(TokenRefreshReply, reply.body)}`);
        const next = this.sessionFrom(reply.body.accessToken, reply.body.refreshToken, saved);
        await this.save(next);
        return next;
      }
      failure = transientStatus(reply.status) ? new HumanLayerError("unreachable", `HumanLayer answered auth.token.refresh with HTTP ${reply.status}`)
        : signInNeeded(`HumanLayer refused to refresh Beep Boop's sign-in ${REFRESH_RETRIES + 1} times; sign in again`);
    }
    throw failure ?? signInNeeded();
  }

  /**
   * Starts a WorkOS device sign-in, or returns the one still waiting. The
   * sign-in picks the account's active organization, or its only one, and
   * writes the session file when a person confirms the code.
   */
  beginDeviceSignIn(signal: AbortSignal): Promise<DeviceSignIn> {
    if (this.waiting !== undefined && this.waiting.expires_at > this.now()) return Promise.resolve(this.waiting);
    // Callers that ask while the code is being requested share it.
    this.requesting ??= this.requestDeviceSignIn(signal).finally(() => { this.requesting = undefined; });
    return this.requesting;
  }

  private async requestDeviceSignIn(signal: AbortSignal): Promise<DeviceSignIn> {
    const workos = this.options.workosOrigin ?? WORKOS_ORIGIN;
    const reply = await this.request(workos + "/user_management/authorize/device", { form: { client_id: this.config.workos_client_id } }, {}, signal);
    if (transientStatus(reply.status)) throw new HumanLayerError("unreachable", `WorkOS answered the device sign-in with HTTP ${reply.status}`);
    if (reply.status < 200 || reply.status > 299) throw new HumanLayerError("refused", `WorkOS refused a device sign-in for ${this.config.workos_client_id} (HTTP ${reply.status})`);
    if (!Check(DeviceCodeReply, reply.body)) throw new HumanLayerError("contract_mismatch", `WorkOS's device sign-in reply does not match what Beep Boop reads: ${mismatch(DeviceCodeReply, reply.body)}`);
    const codes = reply.body, expires_at = this.now() + codes.expires_in * 1000;
    const completed = this.complete(codes, expires_at, signal);
    const signIn: DeviceSignIn = { url: codes.verification_uri_complete, verification_uri: codes.verification_uri, code: codes.user_code, expires_at, completed };
    this.waiting = signIn;
    void completed.then(() => {}, () => {}).finally(() => { if (this.waiting === signIn) this.waiting = undefined; });
    return signIn;
  }

  private async complete(codes: DeviceCodeReply, expiresAt: number, signal: AbortSignal): Promise<void> {
    const workos = this.options.workosOrigin ?? WORKOS_ORIGIN;
    let interval = Math.max(250, codes.interval * 1000);
    for (;;) {
      await sleep(interval, undefined, { signal });
      if (this.now() >= expiresAt) throw signInNeeded("The HumanLayer sign-in code expired before it was confirmed");
      let reply;
      try {
        reply = await this.request(workos + "/user_management/authenticate",
          { form: { grant_type: DEVICE_GRANT, device_code: codes.device_code, client_id: this.config.workos_client_id } }, {}, signal);
      } catch (error) {
        if (error instanceof HumanLayerError && error.kind === "unreachable") continue;
        throw error;
      }
      if (reply.status >= 200 && reply.status <= 299) {
        if (!Check(DeviceTokenReply, reply.body)) throw new HumanLayerError("contract_mismatch", `WorkOS's sign-in reply does not match what Beep Boop reads: ${mismatch(DeviceTokenReply, reply.body)}`);
        await this.signedIn(reply.body.access_token, reply.body.refresh_token, reply.body.user.id, signal);
        return;
      }
      const refusal = Check(DeviceTokenRefusal, reply.body) ? reply.body.error : undefined;
      if (refusal === "authorization_pending" || transientStatus(reply.status)) continue;
      if (refusal === "slow_down") { interval += 5_000; continue; }
      if (refusal === "expired_token") throw signInNeeded("The HumanLayer sign-in code expired before it was confirmed");
      throw signInNeeded(`WorkOS refused the HumanLayer sign-in: ${refusal ?? `HTTP ${reply.status}`}`);
    }
  }

  /** As `humanlayer login`: keep the token's organization when it has one, else take the account's only organization. */
  private async signedIn(accessToken: string, refreshToken: string, userId: string, signal: AbortSignal): Promise<void> {
    const listed = await this.request(this.config.api_origin + procedurePath("auth.user.organizations.list"), { json: {} },
      { authorization: `Bearer ${accessToken}` }, signal);
    if (listed.status < 200 || listed.status > 299) {
      throw new HumanLayerError(transientStatus(listed.status) ? "unreachable" : "auth_expired", `HumanLayer answered auth.user.organizations.list with HTTP ${listed.status}`);
    }
    if (!Check(OrganizationsReply, listed.body)) throw new HumanLayerError("contract_mismatch", `HumanLayer's reply to auth.user.organizations.list does not match what Beep Boop reads: ${mismatch(OrganizationsReply, listed.body)}`);
    const { organizations, activeOrganizationId } = listed.body;
    const active = organizations.find((organization) => organization.organizationId === activeOrganizationId);
    const only = organizations.length === 1 ? organizations[0] : undefined;
    const chosen = active ?? only;
    if (chosen === undefined) {
      throw signInNeeded(organizations.length === 0 ? "This HumanLayer account belongs to no organization"
        : "This HumanLayer account has several organizations; choose one on the WorkOS page while signing in");
    }
    const identity = { user_id: userId, organization_id: chosen.organizationId };
    if (active !== undefined) { await this.save(this.sessionFrom(accessToken, refreshToken, identity)); return; }
    // Scope the token to the account's only organization, as the CLI does.
    const scoped = await this.request(this.config.api_origin + procedurePath("auth.token.refresh"),
      { json: { refreshToken, organizationId: chosen.organizationId } }, {}, signal);
    if (scoped.status < 200 || scoped.status > 299) throw signInNeeded(`HumanLayer refused to scope the sign-in to ${chosen.organizationName} (HTTP ${scoped.status})`);
    if (!Check(TokenRefreshReply, scoped.body)) throw new HumanLayerError("contract_mismatch", `HumanLayer's reply to auth.token.refresh does not match what Beep Boop reads: ${mismatch(TokenRefreshReply, scoped.body)}`);
    await this.save(this.sessionFrom(scoped.body.accessToken, scoped.body.refreshToken, identity));
  }

  private sessionFrom(accessToken: string, refreshToken: string, identity: Identity): SessionFile {
    const obtained = this.now();
    return { access_token: accessToken, refresh_token: refreshToken, expires_at: tokenExpiry(accessToken, obtained), obtained_at: obtained,
      user_id: identity.user_id, organization_id: identity.organization_id, api_origin: this.config.api_origin, workos_client_id: this.config.workos_client_id };
  }

  private async load(): Promise<SessionFile | undefined> {
    let file;
    try { file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw signInNeeded(`${this.file} must be a private regular file; remove it and sign in again`);
    }
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
        throw signInNeeded(`${this.file} must be a regular file only its owner can read; remove it and sign in again`);
      }
      if (stat.size > SESSION_FILE_LIMIT_BYTES) return undefined;
      let value: unknown;
      try { value = JSON.parse(await file.readFile("utf8")); } catch { return undefined; }
      // A session another HumanLayer server or WorkOS client issued is no sign-in here.
      if (!Check(SessionFile, value) || value.api_origin !== this.config.api_origin || value.workos_client_id !== this.config.workos_client_id) return undefined;
      return value;
    } finally { await file.close(); }
  }

  private async save(session: SessionFile): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const partial = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(partial, JSON.stringify(session, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(partial, this.file);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }
}
