import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { HumanLayerHandoff } from "../src/generated/HumanLayerHandoff.js";

/**
 * An in-process stand-in for WorkOS's device sign-in, HumanLayer's
 * `/rpc/api/v1` and its Electric sync proxy, speaking the wire format each
 * uses: JSON bodies, form bodies for WorkOS, oRPC's refusal shape, bigint
 * columns as strings, and Electric's text-encoded rows with an
 * `electric-schema` header, handles, offsets and long-polls. All data is
 * invented.
 */

export const USER_ID = "user_01EXAMPLEOWNER";
export const OTHER_USER_ID = "user_01EXAMPLEOTHER";
export const ORGANIZATION_ID = "org_01EXAMPLE";
export const CLIENT_ID = "client_01EXAMPLE";
export const DESKTOP_HOST_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const LAPTOP_HOST_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_DESKTOP_HOST_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
export const USER_CODE = "WXYZ-1234";

function repository(owner: string, name: string, isDefault: boolean) {
  return { remoteUrl: `https://github.example.invalid/${owner}/${name}`, repositoryIdentity: `github.example.invalid/${owner}/${name}`,
    defaultBranch: "main", default: isDefault, autoPushBranch: false, copyGlobs: [".env"] };
}
function project(id: string, name: string, repositories: ReturnType<typeof repository>[], archived = false) {
  return { id, organizationId: "01a00000-0000-7000-8000-000000000001", name, description: null, private: false, createdBy: USER_ID,
    resourceOwnerUserId: USER_ID, repositories, archived, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000 };
}
export const PROJECTS = [
  project("01a00000-0000-7000-8000-00000000000a", "web-app", [repository("example", "web-app", true)]),
  project("01a00000-0000-7000-8000-00000000000b", "workspace", [repository("example", "agent", false), repository("example", "server", false),
    repository("example", "web-app", true)]),
  project("01a00000-0000-7000-8000-00000000000c", "chat-bot", [repository("example", "agent", true)]),
  project("01a00000-0000-7000-8000-00000000000d", "retired", [repository("example", "retired", true)], true),
];

/** `at` is when the mock received it. */
export type MockRequest = { path: string; authorization: string | undefined; body: Record<string, unknown>; at: number };
type Reply = { status: number; body: unknown; headers?: Record<string, string> };
type Row = Record<string, unknown>;
/** The tables the bridge follows, by their Electric path. */
export type MockTable = "tasks" | "sessions" | "approvals" | "artifacts" | "task_user_settings";
const SHAPE_PATHS: Record<string, MockTable | "hosts"> = { "/v2/tasks": "tasks", "/v2/sessions": "sessions", "/v2/approvals": "approvals",
  "/v2/artifacts/metadata": "artifacts", "/v2/task-user-settings": "task_user_settings", "/v3/hosts": "hosts" };
/** Each column's Postgres type, as Electric's `electric-schema` header names it; the mock's tables share column names. */
const COLUMN_TYPES: Record<string, string> = Object.fromEntries([
  ...["created_at", "updated_at", "last_seen", "last_updated_at", "responded_at", "file_size_bytes", "last_focused_at"].map((column) => [column, "int8"]),
  ...["archived", "is_draft", "slack_notifications_muted", "is_deleted"].map((column) => [column, "bool"]),
  ...["tool_input", "frontmatter", "capabilities"].map((column) => [column, "jsonb"]),
  ["num_events", "int4"],
]);
type LogEntry = { operation: "insert" | "update" | "delete"; key: string; value: Row };
type Shape = { handle: string; log: LogEntry[] };
/** Statuses `sessions.v2.continue` queues behind instead of resuming. */
const ACTIVE_SESSION = new Set(["launching", "running", "needs_approval", "waiting_for_usage_limit", "resuming"]);
type Route = (request: MockRequest) => Reply | undefined;

export function accessToken(expiresAt: number): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ exp: Math.floor(expiresAt / 1000), jti: randomUUID() })}.invented`;
}

function refusal(status: number, code: string, message: string): Reply {
  return { status, body: { defined: true, code, status, message } };
}

export class HumanLayerMock {
  readonly requests: MockRequest[] = [];
  /** Access tokens HumanLayer still accepts, and the identity each refresh token belongs to. */
  readonly accessTokens = new Set<string>();
  readonly refreshTokens = new Map<string, { organization_id: string }>();
  readonly tasks = new Map<string, Row>();
  readonly sessions = new Map<string, Row>();
  readonly approvals = new Map<string, Row>();
  readonly artifacts = new Map<string, Row>();
  readonly task_user_settings = new Map<string, Row>();
  /** Artifact text by `<task id>/<file name>`; a name in `objectStorage` answers with a download link instead. */
  readonly artifactContent = new Map<string, string>();
  readonly objectStorage = new Set<string>();
  /**
   * `queued_messages`: words waiting for a session's turn to end, or, flagged
   * `deliver_on_interrupt`, for its interrupt to land. `daemonReports` drains
   * them as `daemon.sessions.update` does.
   */
  readonly queuedMessages: { session_id: string; content: string; deliver_on_interrupt: boolean; status: "pending" | "delivered" }[] = [];
  /** Seconds a device sign-in code stays valid. */
  deviceCodeSeconds = 300;
  /** `listPullRequestBranches` replies by task ID; a task without one has no branches. A merge changes the pull request in place. */
  readonly pullRequests = new Map<string, unknown>();
  /** Merges `pullRequests.mutate` performed. */
  readonly merges: { taskId: string; number: number; method: string }[] = [];
  /** Set, the next merge loses its reply: it answers 502 after merging, or after doing nothing when `merged` is false. */
  mergeFault: { merged: boolean } | undefined;
  /** `listPullRequestBranches` answers 503 while set. */
  pullRequestsDown = false;
  /** Electric answers every shape request with 503 while set. */
  electricDown = false;
  /** The `sync.v2.*` procedures answer 503 while set. */
  syncDown = false;
  /** How long a live shape request waits for a change before it answers up-to-date. */
  liveWaitMs = 50;
  /** Optional gate per shape: its initial snapshot (`offset=-1`) waits on this promise before replying. */
  readonly shapeGates = new Map<MockTable | "hosts", Promise<void>>();
  private readonly shapes = new Map<string, Shape>();
  private readonly waiting = new Set<() => void>();
  private closed = false;
  projects: unknown[] = PROJECTS;
  /** `seen_ago_ms` becomes `last_seen` when the hosts are read, as a live heartbeat would. */
  hosts: { host_id: string; user_id: string; host_name: string | null; status: string; seen_ago_ms: number }[] = [
    { host_id: DESKTOP_HOST_ID, user_id: USER_ID, host_name: "desktop", status: "online", seen_ago_ms: 1_000 },
    { host_id: OTHER_DESKTOP_HOST_ID, user_id: OTHER_USER_ID, host_name: "desktop", status: "online", seen_ago_ms: 0 },
    { host_id: LAPTOP_HOST_ID, user_id: USER_ID, host_name: "laptop", status: "offline", seen_ago_ms: 600_000 },
  ];
  /** Saved repository sources per host. The desktop already holds a checkout of web-app; nothing else is placed anywhere. */
  readonly repositorySources = new Map<string, Record<string, Record<string, unknown>>>([
    [DESKTOP_HOST_ID, { "github.example.invalid/example/web-app": { kind: "filesystem", path: "~/code/web-app" } }]]);
  organizations = [{ organizationId: ORGANIZATION_ID, organizationName: "Example" }];
  activeOrganizationId: string | null = ORGANIZATION_ID;
  refreshRefused = false;
  /** Device polls answered `authorization_pending` before the code is confirmed. */
  pendingPolls = 1;
  /** Per path: replies served before the route itself, one per request. */
  readonly queued = new Map<string, Reply[]>();
  private constructor(private readonly server: Server, readonly origin: string) {}

  static async start(): Promise<HumanLayerMock> {
    let mock: HumanLayerMock | undefined;
    const server = createServer((request, response) => { void mock?.handle(request, response); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address !== "object") throw new Error("The mock did not bind");
    mock = new HumanLayerMock(server, `http://127.0.0.1:${address.port}`);
    return mock;
  }

  handoff(sessionFile: string): HumanLayerHandoff {
    return { section: { api_origin: this.origin, sync_origin: this.origin, app_origin: "https://humanlayer.example.invalid", workos_client_id: CLIENT_ID },
      session_file: sessionFile };
  }

  /** A refresh token HumanLayer accepts and a fresh access token for it. */
  issue(expiresAt = Date.now() + 300_000): { access_token: string; refresh_token: string } {
    const access = accessToken(expiresAt), refresh = "refresh-" + randomUUID();
    this.accessTokens.add(access); this.refreshTokens.set(refresh, { organization_id: ORGANIZATION_ID });
    return { access_token: access, refresh_token: refresh };
  }

  /** What the bridge saves after a sign-in, for a test that starts signed in. */
  sessionFile(options: { obtainedAt?: number; expiresAt?: number } = {}) {
    const expiresAt = options.expiresAt ?? Date.now() + 300_000;
    const tokens = this.issue(expiresAt);
    return { ...tokens, expires_at: expiresAt, obtained_at: options.obtainedAt ?? expiresAt - 300_000, user_id: USER_ID,
      organization_id: ORGANIZATION_ID, api_origin: this.origin, workos_client_id: CLIENT_ID };
  }

  called(path: string): MockRequest[] { return this.requests.filter((request) => request.path === path); }

  close(): Promise<void> {
    this.closed = true;
    for (const wake of this.waiting) wake();
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Inserts or replaces a whole row, and logs it for Electric as an insert or an update. */
  put(table: MockTable, row: Row): void {
    const rows = this[table], key = String(row.id), known = rows.has(key);
    rows.set(key, row);
    this.log(table, { operation: known ? "update" : "insert", key, value: row });
  }

  /** Changes some columns of a row, logged as Electric does: the primary key and the changed columns only. */
  patch(table: MockTable, id: string, changes: Row): void {
    const row = this[table].get(id);
    if (row === undefined) throw new Error(`The mock has no ${table} row ${id}`);
    this[table].set(id, { ...row, ...changes });
    this.log(table, { operation: "update", key: id, value: { id, ...changes } });
  }

  remove(table: MockTable, id: string): void {
    if (!this[table].delete(id)) return;
    this.log(table, { operation: "delete", key: id, value: { id } });
  }

  /**
   * The session's daemon reporting a status, as `daemon.sessions.update`
   * does: `interrupted` delivers the messages flagged to deliver on an
   * interrupt, `ready_for_input` the first one waiting, and either resumes
   * the session with them as its prompt. Otherwise the status stands.
   */
  daemonReports(sessionId: string, status: string): void {
    const mode = status === "interrupted" ? "interrupt" : status === "ready_for_input" ? "completion" : undefined;
    const pending = mode === undefined ? [] : this.queuedMessages.filter((message) => message.session_id === sessionId && message.status === "pending"
      && (mode === "completion" || message.deliver_on_interrupt)).slice(0, mode === "completion" ? 1 : undefined);
    for (const message of pending) message.status = "delivered";
    this.patch("sessions", sessionId, pending.length === 0 ? { status } : { status: "resuming", prompt: pending.map((message) => message.content).join("\n\n") });
  }

  /** Changes a shape's handle, as Electric does when it rotates one; a reader with the old handle gets a 409. */
  rotate(table: MockTable): void { this.shape(table).handle = `handle-${randomUUID()}`; }

  /** Removes a row without telling Electric's log, as a row that went away while a shape was rotated. */
  forget(table: MockTable, id: string): void { this[table].delete(id); }

  private shape(name: MockTable | "hosts"): Shape {
    let shape = this.shapes.get(name);
    if (shape === undefined) this.shapes.set(name, shape = { handle: `handle-${randomUUID()}`, log: [] });
    return shape;
  }

  private log(table: MockTable, entry: LogEntry): void {
    this.shape(table).log.push(entry);
    for (const wake of this.waiting) wake();
  }

  private hostRows(): Row[] {
    return this.hosts.map(({ seen_ago_ms, ...host }) => ({ ...host, last_seen: String(Date.now() - seen_ago_ms), organization_id: ORGANIZATION_ID,
      daemon_version: "0.0.0", capabilities: [], distribution: "cli" }));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const form = request.headers["content-type"] === "application/x-www-form-urlencoded";
    const body = text.length === 0 ? {} : form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text) as Record<string, unknown>;
    const url = new URL(request.url ?? "/", this.origin);
    const recorded: MockRequest = { path: request.method === "GET" ? url.pathname + url.search : url.pathname, authorization: request.headers.authorization, body,
      at: Date.now() };
    this.requests.push(recorded);
    const shape = request.method === "GET" ? SHAPE_PATHS[url.pathname] : undefined;
    const reply = this.queued.get(url.pathname)?.shift() ?? (shape === undefined ? this.route(recorded) : await this.serveShape(shape, url, recorded.authorization));
    response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
    response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  }

  /** Requests to one shape, by its Electric path. */
  shapeRequests(path: string): MockRequest[] { return this.requests.filter((request) => request.path.startsWith(path + "?")); }

  /**
   * Electric's shape protocol as HumanLayer's proxy serves it: `offset=-1` is
   * a snapshot; the offset it returns reads the log after it; `live=true`
   * waits for a change; a stale handle is a 409 that names the new one.
   */
  private async serveShape(name: MockTable | "hosts", url: URL, authorization: string | undefined): Promise<Reply> {
    if (this.electricDown) return { status: 503, body: { error: "Unable to connect to Electric" } };
    const token = authorization?.replace(/^Bearer /, "");
    if (token === undefined || !this.accessTokens.has(token)) return { status: 401, body: { error: "Unauthorized" } };
    const shape = this.shape(name), handle = url.searchParams.get("handle"), offset = url.searchParams.get("offset") ?? "-1";
    if (handle !== null && handle !== shape.handle) return { status: 409, headers: { "electric-handle": shape.handle }, body: [{ headers: { control: "must-refetch" } }] };
    if (offset === "-1") {
      const gate = this.shapeGates.get(name);
      if (gate !== undefined) await gate;
      const rows = name === "hosts" ? this.hostRows() : [...this[name].values()];
      return { status: 200, headers: { "electric-handle": shape.handle, "electric-offset": `snap_${shape.log.length}`, "electric-schema": JSON.stringify(SCHEMA) },
        body: [...rows.map((row) => ({ key: `"public"."${name}"/"${String(row.id ?? row.host_id)}"`, value: encoded(row), headers: { operation: "insert" } })),
          { headers: { control: "snapshot-end" } }] };
    }
    const from = Number(offset.replace(/^(snap|log)_/, ""));
    if (url.searchParams.get("live") === "true" && shape.log.length <= from && !this.closed) {
      await new Promise<void>((resolve) => {
        const wake = () => { this.waiting.delete(wake); clearTimeout(timer); resolve(); };
        const timer = setTimeout(wake, this.liveWaitMs);
        this.waiting.add(wake);
      });
    }
    const entries = shape.log.slice(from);
    return { status: 200, headers: { "electric-handle": shape.handle, "electric-offset": `log_${shape.log.length}`, "electric-cursor": String(shape.log.length) },
      body: [...entries.map((entry) => ({ key: `"public"."${name}"/"${entry.key}"`, value: encoded(entry.value), headers: { operation: entry.operation } })),
        { headers: { control: "up-to-date" } }] };
  }

  private route(request: MockRequest): Reply {
    const unauthenticated: Record<string, Route> = {
      "/user_management/authorize/device": () => ({ status: 200, body: { device_code: "device-" + randomUUID(), user_code: USER_CODE,
        verification_uri: "https://auth.example.invalid/activate", verification_uri_complete: `https://auth.example.invalid/activate?user_code=${USER_CODE}`,
        interval: 0, expires_in: this.deviceCodeSeconds } }),
      "/user_management/authenticate": () => {
        if (this.pendingPolls > 0) { this.pendingPolls -= 1; return { status: 400, body: { error: "authorization_pending" } }; }
        const tokens = this.issue();
        return { status: 200, body: { ...tokens, user: { id: USER_ID, email: "owner@example.invalid" }, organization_id: ORGANIZATION_ID } };
      },
      "/rpc/api/v1/auth/token/refresh": ({ body }) => {
        const known = typeof body.refreshToken === "string" ? this.refreshTokens.get(body.refreshToken) : undefined;
        if (this.refreshRefused || known === undefined) return { status: 400, body: { defined: true, code: "BAD_REQUEST", status: 400,
          message: "Bad Request", data: { message: "Failed to refresh token" } } };
        this.refreshTokens.delete(body.refreshToken as string);
        return { status: 200, body: (({ access_token, refresh_token }) => ({ accessToken: access_token, refreshToken: refresh_token }))(this.issue()) };
      },
    };
    const open = unauthenticated[request.path];
    if (open !== undefined) return open(request) ?? refusal(500, "INTERNAL", "unrouted");
    const token = request.authorization?.replace(/^Bearer /, "");
    if (token === undefined || !this.accessTokens.has(token)) return refusal(401, "UNAUTHORIZED", "Unauthorized");
    const authenticated: Record<string, Route> = {
      "/rpc/api/v1/auth/user/organizations/list": () => ({ status: 200, body: { organizations: this.organizations.map((organization) => ({
        ...organization, role: "admin", signInUrl: "https://auth.example.invalid/sign-in", domains: [] })), activeOrganizationId: this.activeOrganizationId } }),
      "/rpc/api/v1/projects/v2/list": () => ({ status: 200, body: { projects: this.projects } }),
      "/rpc/api/v1/sync/v2/onlineHosts": () => this.syncDown ? refusal(503, "SERVICE_UNAVAILABLE", "Unavailable") : { status: 200, body: { rows: this.hostRows() } },
      "/rpc/api/v1/projects/v2/repositorySources/get": ({ body }) => this.sources(body, false),
      "/rpc/api/v1/projects/v2/repositorySources/upsert": ({ body }) => this.sources(body, true),
      "/rpc/api/v1/tasks/v2/create": ({ body }) => this.createTask(body),
      "/rpc/api/v1/tasks/update": ({ body }) => {
        const task = this.tasks.get(String(body.taskId));
        if (task === undefined) return refusal(404, "NOT_FOUND", "Task not found");
        if (typeof body.slackNotificationsMuted === "boolean") this.patch("tasks", String(body.taskId), { slack_notifications_muted: body.slackNotificationsMuted });
        return { status: 200, body: { transactionId: "tx-" + randomUUID(), success: true } };
      },
      "/rpc/api/v1/sync/v2/tasks": ({ body }) => this.sync(this.tasks, body),
      "/rpc/api/v1/sync/v2/sessions": ({ body }) => this.sync(this.sessions, body),
      "/rpc/api/v1/sync/v2/approvals": ({ body }) => this.sync(this.approvals, body),
      "/rpc/api/v1/sync/v2/artifactsMetadata": ({ body }) => this.sync(this.artifacts, body),
      "/rpc/api/v1/sync/v2/taskUserSettings": ({ body }) => this.sync(this.task_user_settings, body),
      "/rpc/api/v1/sessions/v2/continue": ({ body }) => {
        const sessionId = String(body.sessionId), session = this.sessions.get(sessionId);
        if (session === undefined) return { status: 200, body: { kind: "rejected", reason: "not_found" } };
        const transactionId = "tx-" + randomUUID(), active = ACTIVE_SESSION.has(String(session.status)), content = String(body.text);
        if (body.intent !== "interrupt_and_send" && active) {
          this.queuedMessages.push({ session_id: sessionId, content, deliver_on_interrupt: false, status: "pending" });
          return { status: 200, body: { kind: "queued", transactionId } };
        }
        if (active) this.queuedMessages.push({ session_id: sessionId, content, deliver_on_interrupt: true, status: "pending" });
        // v2/continue.ts counts the user's message as an event of the session.
        this.patch("sessions", sessionId, active ? { status: "interrupt_requested" }
          : { status: "resuming", prompt: content, num_events: Number(session.num_events ?? 0) + 1 });
        return { status: 200, body: { kind: "continued", transactionId } };
      },
      // sessions/interrupt.ts: only an active session, and a `message` is queued to deliver once the interrupt lands.
      "/rpc/api/v1/sessions/interrupt": ({ body }) => {
        const sessionId = String(body.sessionId), session = this.sessions.get(sessionId);
        if (session === undefined) return refusal(404, "NOT_FOUND", "Session not found");
        if (!ACTIVE_SESSION.has(String(session.status))) return refusal(400, "BAD_REQUEST", "Bad Request");
        if (typeof body.message === "string") this.queuedMessages.push({ session_id: sessionId, content: body.message, deliver_on_interrupt: true, status: "pending" });
        this.patch("sessions", sessionId, { status: "interrupt_requested" });
        return { status: 200, body: { transactionId: "tx-" + randomUUID(), success: true } };
      },
      "/rpc/api/v1/artifacts/get": ({ body }) => {
        const key = `${String(body.taskId)}/${String(body.fileName)}`, content = this.artifactContent.get(key);
        if (content === undefined) return refusal(404, "NOT_FOUND", "Artifact not found");
        return { status: 200, body: this.objectStorage.has(key) ? { storageType: "s3", contentHash: "hash", downloadUrl: "https://s3.example.invalid/object" }
          : { storageType: "postgres", content, contentHash: "hash" } };
      },
      "/rpc/api/v1/artifacts/upsert": ({ body }) => {
        const taskId = String(body.taskId), fileName = String(body.fileName), key = `${taskId}/${fileName}`;
        const existing = [...this.artifacts.values()].find((row) => row.task_id === taskId && row.file_name === fileName);
        const id = String(existing?.id ?? body.id ?? randomUUID());
        this.artifactContent.set(key, String(body.content));
        this.put("artifacts", { id, task_id: taskId, file_name: fileName, content_hash: "hash", frontmatter: {}, is_deleted: false,
          last_updated_at: String(Date.now()), organization_id: ORGANIZATION_ID });
        return { status: 200, body: { artifactId: id, transactionId: "tx-" + randomUUID(), created: existing === undefined } };
      },
      "/rpc/api/v1/integrations/github/pullRequests/listPullRequestBranches": ({ body }) => this.pullRequestsDown ? refusal(503, "SERVICE_UNAVAILABLE", "Unavailable")
        : { status: 200, body: this.pullRequests.get(String(body.taskId)) ?? { branches: [] } },
      // approvals/resolve.effect.ts: idempotent once answered; a denial's comment becomes the agent's feedback; a session with none left runs again.
      "/rpc/api/v1/approvals/resolve": ({ body }) => {
        const approvalId = String(body.approvalId), approval = this.approvals.get(approvalId);
        if (approval === undefined) return refusal(404, "NOT_FOUND", "Not found");
        const reply = { status: 200, body: { success: true, transactionId: "tx-" + randomUUID() } };
        if (approval.status !== "pending") return reply;
        const comment = typeof body.comment === "string" ? body.comment : null;
        this.patch("approvals", approvalId, { status: body.decision === "approve" ? "approved" : "denied", responded_at: String(Date.now()),
          comment: body.decision === "deny" && comment !== null ? `The user denied this tool call with feedback: ${comment}` : comment });
        const sessionId = String(approval.session_id);
        const waiting = [...this.approvals.values()].some((row) => row.session_id === sessionId && row.status === "pending");
        if (!waiting && this.sessions.get(sessionId)?.status === "needs_approval") this.patch("sessions", sessionId, { status: "running" });
        return reply;
      },
      // sessions/update.ts: a new mode approves the pending approvals it covers.
      "/rpc/api/v1/sessions/update": ({ body }) => {
        const sessionId = String(body.sessionId);
        if (!this.sessions.has(sessionId)) return refusal(404, "NOT_FOUND", "Not found");
        if (typeof body.permissionsMode === "string") {
          const mode = body.permissionsMode;
          this.patch("sessions", sessionId, { permissions_mode: mode });
          for (const approval of [...this.approvals.values()]) {
            if (approval.session_id !== sessionId || approval.status !== "pending") continue;
            if (mode === "bypass" || (mode === "accept_edits" && ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(String(approval.tool_name)))) {
              this.patch("approvals", String(approval.id), { status: "approved", comment: `Auto-approved: permissions mode changed to ${mode}` });
            }
          }
        }
        return { status: 200, body: { success: true, transactionId: "tx-" + randomUUID() } };
      },
      // pull-requests/mutate.effect.ts: GitHub refuses a merge whose expected head is not the branch's.
      "/rpc/api/v1/integrations/github/pullRequests/mutate": ({ body }) => {
        const listed = this.pullRequests.get(String(body.taskId)) as { branches: { repoFullName: string; branch: string; pullRequest: Row | null }[] } | undefined;
        const found = listed?.branches.find((branch) => branch.repoFullName === body.repoFullName && branch.branch === body.branch
          && branch.pullRequest?.number === body.number);
        if (found?.pullRequest === undefined || found.pullRequest === null) return refusal(404, "NOT_FOUND", "Not found");
        const mutation = body.mutation as Record<string, unknown>;
        if (mutation.type !== "merge") return refusal(400, "BAD_REQUEST", "The mock merges only");
        // GitHub refuses a pull request that is no longer open, as it would a second merge.
        if (found.pullRequest.state !== "open") return refusal(400, "BAD_REQUEST", "Pull Request is not mergeable");
        if (mutation.expectedHeadSha !== found.pullRequest.headSha) return refusal(400, "BAD_REQUEST", "Head branch was modified. Review and try the merge again.");
        const fault = this.mergeFault; this.mergeFault = undefined;
        if (fault?.merged !== false) {
          found.pullRequest = { ...found.pullRequest, state: "merged" };
          this.merges.push({ taskId: String(body.taskId), number: Number(body.number), method: String(mutation.method) });
        }
        // A proxy that lost GitHub's answer replies 502, whether or not the merge happened.
        if (fault !== undefined) return { status: 502, body: { error: "Bad Gateway" } };
        return { status: 200, body: { pullRequest: found.pullRequest } };
      },
    };
    return authenticated[request.path]?.(request) ?? refusal(404, "NOT_FOUND", "Not found");
  }

  /** Postgres casts an ID filter to uuid, so a malformed one is a 500, as on the real server. */
  private sync(rows: Map<string, Row>, body: Record<string, unknown>): Reply {
    if (this.syncDown) return refusal(503, "SERVICE_UNAVAILABLE", "Unavailable");
    if (!uuidFilters(body.where)) return refusal(500, "INTERNAL_SERVER_ERROR", "Internal server error");
    const offset = typeof body.offset === "number" ? body.offset : 0, limit = typeof body.limit === "number" ? body.limit : 1000;
    return { status: 200, body: { rows: [...rows.values()].filter((row) => matches(row, body.where)).slice(offset, offset + limit) } };
  }

  /** `projects.v2.repositorySources.get` and `.upsert`: every repository of the project, `unknown` where the host saved none. */
  private sources(body: Record<string, unknown>, upsert: boolean): Reply {
    const found = (this.projects as typeof PROJECTS).find((candidate) => candidate.id === body.projectId);
    if (found === undefined) return refusal(404, "PROJECT_NOT_FOUND", "Project not found");
    const hostId = String(body.hostId), saved = this.repositorySources.get(hostId) ?? {};
    if (upsert) {
      for (const [identity, source] of Object.entries(body.sources as Record<string, Record<string, unknown>>)) {
        if (source.kind !== "unknown") saved[identity] = source;
      }
      this.repositorySources.set(hostId, saved);
    }
    return { status: 200, body: { projectId: found.id, hostId, sources: Object.fromEntries(found.repositories.map(({ repositoryIdentity }) =>
      [repositoryIdentity, saved[repositoryIdentity] ?? { kind: "unknown" }])) } };
  }

  private createTask(body: Record<string, unknown>): Reply {
    const taskId = String(body.taskId), first = body.firstSession as Record<string, unknown>;
    const existing = this.tasks.get(taskId);
    if (existing !== undefined) {
      return { status: 200, body: { result: "already-exists", transactionId: "tx-" + randomUUID(), taskId, workspaceId: taskId, sessionId: String(first.id) } };
    }
    if (!this.projects.some((candidate) => (candidate as { id: string }).id === body.projectId)) {
      return { status: 404, body: { defined: true, code: "PROJECT_NOT_FOUND", status: 404, message: "Project not found", data: { projectId: body.projectId } } };
    }
    // workspace-placement.ts: a host must know where each repository comes from before it places one.
    const saved = this.repositorySources.get(String(first.hostId)) ?? {};
    const missing = (body.repositories as { repositoryIdentity: string }[]).map(({ repositoryIdentity }) => repositoryIdentity)
      .filter((identity) => saved[identity] === undefined);
    if (missing.length > 0) {
      return { status: 409, body: { defined: true, code: "REPOSITORY_SOURCES_REQUIRED", status: 409, message: "Repository sources are required",
        data: { projectId: body.projectId, workspaceId: body.workspaceId, hostId: first.hostId, missingRepositoryIdentities: missing } } };
    }
    const now = String(Date.now());
    this.put("tasks", { id: taskId, name: body.name, slug: body.slug, project_id: body.projectId, workspace_id: body.workspaceId,
      workflow_type: body.workflowType, archived: false, is_draft: false, resource_owner_user_id: USER_ID, slack_notifications_muted: false,
      organization_id: ORGANIZATION_ID, created_at: now, updated_at: now });
    this.put("sessions", { id: first.id, task_id: taskId, host_id: first.hostId, status: "ready_for_launch", title: first.title,
      permissions_mode: first.permissionsMode, error_message: null, coding_agent: first.codingAgent, archived: false, num_events: 1, created_at: now, updated_at: now });
    return { status: 200, body: { result: "created", transactionId: "tx-" + randomUUID(), taskId, workspaceId: String(body.workspaceId), sessionId: String(first.id) } };
  }
}

/** Electric sends every value as text: booleans as `true`/`false`, numbers in decimal, JSON as its text. */
function encoded(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([column, value]) => [column, value === null ? null
    : typeof value === "object" ? JSON.stringify(value) : String(value)]));
}
/** Every column not named in `COLUMN_TYPES` is text. */
const SCHEMA = Object.fromEntries(Object.entries(COLUMN_TYPES).map(([column, type]) => [column, { type }]));

type Where = { type: "comparison"; field: string[]; operator: string; value: unknown } | { type: "and"; conditions: Where[] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidFilters(where: unknown): boolean {
  if (where === undefined) return true;
  const node = where as Where;
  if (node.type === "and") return node.conditions.every(uuidFilters);
  if (!["id", "task_id"].includes(node.field[0] ?? "")) return true;
  return (Array.isArray(node.value) ? node.value : [node.value]).every((value) => typeof value === "string" && UUID.test(value));
}
/** The subset of HumanLayer's sync filters the bridge sends. */
function matches(row: Record<string, unknown>, where: unknown): boolean {
  if (where === undefined) return true;
  const node = where as Where;
  if (node.type === "and") return node.conditions.every((condition) => matches(row, condition));
  const value = row[node.field[0] ?? ""];
  if (node.operator === "eq") return value === node.value;
  if (node.operator === "in") return Array.isArray(node.value) && node.value.includes(value);
  throw new Error(`The mock has no ${node.operator} filter`);
}
