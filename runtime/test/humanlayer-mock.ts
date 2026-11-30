import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { HumanLayerHandoff } from "../src/generated/HumanLayerHandoff.js";

/**
 * An in-process stand-in for WorkOS's device sign-in and HumanLayer's
 * `/rpc/api/v1`, speaking the wire format both use: JSON bodies, form bodies
 * for WorkOS, oRPC's refusal shape, and bigint columns as strings. All data is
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

export type MockRequest = { path: string; authorization: string | undefined; body: Record<string, unknown> };
type Reply = { status: number; body: unknown };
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
  readonly tasks = new Map<string, Record<string, unknown>>();
  readonly sessions = new Map<string, Record<string, unknown>>();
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
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const form = request.headers["content-type"] === "application/x-www-form-urlencoded";
    const body = text.length === 0 ? {} : form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text) as Record<string, unknown>;
    const recorded: MockRequest = { path: request.url ?? "", authorization: request.headers.authorization, body };
    this.requests.push(recorded);
    const reply = this.queued.get(recorded.path)?.shift() ?? this.route(recorded);
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  }

  private route(request: MockRequest): Reply {
    const unauthenticated: Record<string, Route> = {
      "/user_management/authorize/device": () => ({ status: 200, body: { device_code: "device-" + randomUUID(), user_code: USER_CODE,
        verification_uri: "https://auth.example.invalid/activate", verification_uri_complete: `https://auth.example.invalid/activate?user_code=${USER_CODE}`,
        interval: 0, expires_in: 300 } }),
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
      "/rpc/api/v1/sync/v2/onlineHosts": () => ({ status: 200, body: { rows: this.hosts.map(({ seen_ago_ms, ...host }) => ({ ...host,
        last_seen: String(Date.now() - seen_ago_ms), organization_id: ORGANIZATION_ID, daemon_version: "0.0.0", capabilities: [], distribution: "cli" })) } }),
      "/rpc/api/v1/projects/v2/repositorySources/get": ({ body }) => this.sources(body, false),
      "/rpc/api/v1/projects/v2/repositorySources/upsert": ({ body }) => this.sources(body, true),
      "/rpc/api/v1/tasks/v2/create": ({ body }) => this.createTask(body),
      "/rpc/api/v1/tasks/update": ({ body }) => {
        const task = this.tasks.get(String(body.taskId));
        if (task === undefined) return refusal(404, "NOT_FOUND", "Task not found");
        if (typeof body.slackNotificationsMuted === "boolean") task.slack_notifications_muted = body.slackNotificationsMuted;
        return { status: 200, body: { transactionId: "tx-" + randomUUID(), success: true } };
      },
      "/rpc/api/v1/sync/v2/tasks": ({ body }) => this.sync(this.tasks, body.where),
      "/rpc/api/v1/sync/v2/sessions": ({ body }) => this.sync(this.sessions, body.where),
    };
    return authenticated[request.path]?.(request) ?? refusal(404, "NOT_FOUND", "Not found");
  }

  /** Postgres casts an ID filter to uuid, so a malformed one is a 500, as on the real server. */
  private sync(rows: Map<string, Record<string, unknown>>, where: unknown): Reply {
    if (!uuidFilters(where)) return refusal(500, "INTERNAL_SERVER_ERROR", "Internal server error");
    return { status: 200, body: { rows: [...rows.values()].filter((row) => matches(row, where)) } };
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
    this.tasks.set(taskId, { id: taskId, name: body.name, slug: body.slug, project_id: body.projectId, workspace_id: body.workspaceId,
      workflow_type: body.workflowType, archived: false, is_draft: false, resource_owner_user_id: USER_ID, slack_notifications_muted: false,
      organization_id: ORGANIZATION_ID, created_at: now, updated_at: now });
    this.sessions.set(String(first.id), { id: first.id, task_id: taskId, host_id: first.hostId, status: "ready_for_launch", title: first.title,
      permissions_mode: first.permissionsMode, error_message: null, coding_agent: first.codingAgent, updated_at: now });
    return { status: 200, body: { result: "created", transactionId: "tx-" + randomUUID(), taskId, workspaceId: String(body.workspaceId), sessionId: String(first.id) } };
  }
}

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
