import { Type, type Static, type TSchema } from "typebox";

/**
 * The parts of HumanLayer's replies this bridge relies on. Each schema names
 * only the fields the bridge reads, so HumanLayer may add columns freely, and a
 * reply that changes one of these fails where it enters (`contract_mismatch`)
 * instead of turning into a wrong value later.
 */

const Text = Type.String({ minLength: 1 });
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
/** HumanLayer encodes bigint columns as decimal strings. */
const BigIntColumn = Type.Union([Type.String({ pattern: "^-?[0-9]+$" }), Type.Integer()]);

/** This coordinator's own sign-in, `~/.config/agent/humanlayer-session.json`. */
export const SessionFile = Type.Object({
  access_token: Text,
  refresh_token: Text,
  /** Unix milliseconds. */
  expires_at: Type.Integer(),
  obtained_at: Type.Integer(),
  user_id: Text,
  organization_id: Text,
  api_origin: Text,
  workos_client_id: Text,
});
export type SessionFile = Static<typeof SessionFile>;

/** `auth.token.refresh` */
export const TokenRefreshReply = Type.Object({ accessToken: Text, refreshToken: Text });

/** WorkOS `POST /user_management/authorize/device` */
export const DeviceCodeReply = Type.Object({
  device_code: Text,
  user_code: Text,
  verification_uri: Text,
  verification_uri_complete: Text,
  /** Seconds between polls. */
  interval: Type.Number({ minimum: 0 }),
  /** Seconds the code stays valid. */
  expires_in: Type.Number({ exclusiveMinimum: 0 }),
});
export type DeviceCodeReply = Static<typeof DeviceCodeReply>;

/** WorkOS `POST /user_management/authenticate`, device-code grant. */
export const DeviceTokenReply = Type.Object({
  access_token: Text,
  refresh_token: Text,
  user: Type.Object({ id: Text }),
  organization_id: Type.Optional(Text),
});
export const DeviceTokenRefusal = Type.Object({ error: Text });

/** `auth.user.organizations.list` */
export const OrganizationsReply = Type.Object({
  organizations: Type.Array(Type.Object({ organizationId: Text, organizationName: Type.String() })),
  activeOrganizationId: Nullable(Type.String()),
});

/** One repository of a project, sent back unchanged (plus `branch`) when a task is created. */
export const ProjectRepository = Type.Object({
  remoteUrl: Text,
  repositoryIdentity: Text,
  defaultBranch: Text,
  default: Type.Boolean(),
  autoPushBranch: Type.Boolean(),
  copyGlobs: Type.Array(Type.String()),
  description: Type.Optional(Text),
  setupCommand: Type.Optional(Type.String()),
});
export type ProjectRepository = Static<typeof ProjectRepository>;
export const Project = Type.Object({
  id: Text,
  name: Type.String(),
  archived: Type.Boolean(),
  repositories: Type.Array(ProjectRepository, { minItems: 1 }),
});
export type Project = Static<typeof Project>;
/** `projects.v2.list` */
export const ProjectsReply = Type.Object({ projects: Type.Array(Project) });

/**
 * Where one repository of a project comes from on one host. `unknown` means
 * the host has never placed it, and a task there is refused until it is chosen.
 */
export const RepositorySource = Type.Union([
  Type.Object({ kind: Type.Literal("unknown") }),
  Type.Object({ kind: Type.Literal("filesystem"), path: Text }),
  Type.Object({ kind: Type.Literal("managed_clone") }),
]);
export type RepositorySource = Static<typeof RepositorySource>;
/** `projects.v2.repositorySources.get` and `.upsert`, keyed by repository identity. */
export const RepositorySourcesReply = Type.Object({ projectId: Text, hostId: Text, sources: Type.Record(Type.String(), RepositorySource) });

/** `sync.v2.onlineHosts` and `/v3/hosts`. The shape is organization-wide, and a host may have no name. */
export const HostRow = Type.Object({ host_id: Text, host_name: Nullable(Type.String()), user_id: Text, status: Type.String(), last_seen: BigIntColumn });
export type HostRow = Static<typeof HostRow>;
export const HostRows = Type.Object({ rows: Type.Array(HostRow) });

/** `tasks.v2.create`: `already-exists` answers a retry that reused the task ID. */
export const CreateTaskReply = Type.Object({
  result: Type.Union([Type.Literal("created"), Type.Literal("already-exists")]),
  transactionId: Type.String(),
  taskId: Text,
  workspaceId: Text,
  sessionId: Text,
});

/** `tasks.update` */
export const UpdateTaskReply = Type.Object({ transactionId: Type.String(), success: Type.Boolean() });

/** `sync.v2.tasks` and `/v2/tasks` */
export const TaskRow = Type.Object({
  id: Text,
  name: Type.String(),
  slug: Nullable(Type.String()),
  project_id: Nullable(Type.String()),
  workflow_type: Type.String(),
  archived: Type.Boolean(),
  is_draft: Type.Boolean(),
  resource_owner_user_id: Type.String(),
  slack_notifications_muted: Type.Boolean(),
  created_at: BigIntColumn,
  updated_at: BigIntColumn,
});
export type TaskRow = Static<typeof TaskRow>;
export const TaskRows = Type.Object({ rows: Type.Array(TaskRow) });

/** `sync.v2.sessions` and `/v2/sessions` */
export const SessionRow = Type.Object({
  id: Text,
  task_id: Nullable(Type.String()),
  host_id: Nullable(Type.String()),
  status: Text,
  title: Nullable(Type.String()),
  permissions_mode: Type.String(),
  error_message: Nullable(Type.String()),
  archived: Type.Boolean(),
  /**
   * Events and queued messages the session holds. Every run adds some and
   * nothing after a run ends does, so a status and this count name one run.
   */
  num_events: Type.Integer({ minimum: 0 }),
  created_at: BigIntColumn,
  updated_at: BigIntColumn,
});
export type SessionRow = Static<typeof SessionRow>;
export const SessionRows = Type.Object({ rows: Type.Array(SessionRow) });

/** `sync.v2.approvals` and `/v2/approvals`: a tool call waiting on a person, or how one was answered. */
export const ApprovalRow = Type.Object({
  id: Text,
  session_id: Text,
  task_id: Nullable(Type.String()),
  status: Text,
  tool_name: Type.String(),
  /** The tool's own arguments; a shell tool carries `command`. */
  tool_input: Type.Unknown(),
  /** What the answer left: Beep Boop's audit stamp when Beep Boop answered. */
  comment: Type.Optional(Nullable(Type.String())),
  created_at: BigIntColumn,
});
export type ApprovalRow = Static<typeof ApprovalRow>;
export const ApprovalRows = Type.Object({ rows: Type.Array(ApprovalRow) });

/** `sync.v2.artifactsMetadata` and `/v2/artifacts/metadata`: every artifact column but its content. */
export const ArtifactRow = Type.Object({
  id: Text,
  task_id: Text,
  file_name: Type.String(),
  content_hash: Type.String(),
  /** The artifact's YAML frontmatter; RPI documents name their kind in `type`. */
  frontmatter: Nullable(Type.Record(Type.String(), Type.Unknown())),
  is_deleted: Type.Boolean(),
  last_updated_at: BigIntColumn,
});
export type ArtifactRow = Static<typeof ArtifactRow>;
export const ArtifactRows = Type.Object({ rows: Type.Array(ArtifactRow) });

/** `sync.v2.taskUserSettings` and `/v2/task-user-settings`: one member's settings for one task. */
export const TaskUserSettingsRow = Type.Object({
  id: Text,
  task_id: Text,
  user_id: Text,
  /**
   * When the member last had the task open in a visible, focused HumanLayer
   * window, in Unix milliseconds. Absent from a HumanLayer older than the column.
   */
  last_focused_at: Type.Optional(Nullable(BigIntColumn)),
});
export type TaskUserSettingsRow = Static<typeof TaskUserSettingsRow>;
export const TaskUserSettingsRows = Type.Object({ rows: Type.Array(TaskUserSettingsRow) });

/** `sessions.v2.continue` */
export const ContinueReply = Type.Union([
  Type.Object({ kind: Type.Union([Type.Literal("queued"), Type.Literal("continued")]), transactionId: Type.String() }),
  Type.Object({ kind: Type.Literal("rejected"), reason: Type.String() }),
]);

/** `sessions.interrupt` */
export const InterruptReply = Type.Object({ transactionId: Type.String(), success: Type.Boolean() });

/** `artifacts.list` */
export const ArtifactListReply = Type.Object({ artifacts: Type.Array(Type.Object({
  fileName: Type.String(), contentHash: Type.String(), storageType: Type.String(), fileSizeBytes: Nullable(Type.Number()) })) });

/** `artifacts.get`: inline text, or a download link for a file kept in object storage. */
export const ArtifactReply = Type.Union([
  Type.Object({ storageType: Type.Literal("postgres"), content: Type.String(), contentHash: Type.String() }),
  Type.Object({ storageType: Type.Literal("s3"), contentHash: Type.String(), downloadUrl: Type.String() }),
]);

/** `artifacts.upsert` */
export const ArtifactUpsertReply = Type.Object({ artifactId: Text, transactionId: Type.String(), created: Type.Boolean() });

/** One recorded pull request, as `integrations.github.pullRequests.listPullRequestBranches` reports it. */
const PullRequest = Type.Object({ number: Type.Integer(), url: Type.String(), state: Type.String() });
/** `integrations.github.pullRequests.listPullRequestBranches` */
export const PullRequestBranchesReply = Type.Object({ branches: Type.Array(Type.Object({
  repoFullName: Type.String(),
  branch: Type.String(),
  pullRequest: Nullable(PullRequest),
  earlierPullRequests: Type.Optional(Type.Array(PullRequest)),
})) });
export type PullRequestBranchesReply = Static<typeof PullRequestBranchesReply>;

const MergeMethod = Type.Union([Type.Literal("MERGE"), Type.Literal("SQUASH"), Type.Literal("REBASE")]);
export type MergeMethod = Static<typeof MergeMethod>;
/** How GitHub would merge a pull request, as HumanLayer's merge box reads it; null until HumanLayer has asked GitHub. */
const MergeState = Type.Object({
  mergeStateStatus: Type.String(),
  mergeCommitAllowed: Type.Boolean(),
  squashMergeAllowed: Type.Boolean(),
  rebaseMergeAllowed: Type.Boolean(),
  viewerDefaultMergeMethod: MergeMethod,
});
/** A pull request as a merge needs it: the head the user's merge must still find, and whether it can merge. */
const MergeablePullRequest = Type.Object({
  number: Type.Integer(),
  title: Type.String(),
  url: Type.String(),
  state: Type.String(),
  isDraft: Type.Boolean(),
  headSha: Text,
  merge: Nullable(MergeState),
});
export type MergeablePullRequest = Static<typeof MergeablePullRequest>;
/** `integrations.github.pullRequests.listPullRequestBranches`, read for a merge. */
export const MergeBranchesReply = Type.Object({ branches: Type.Array(Type.Object({
  repoFullName: Type.String(),
  branch: Type.String(),
  pullRequest: Nullable(MergeablePullRequest),
  earlierPullRequests: Type.Optional(Type.Array(MergeablePullRequest)),
})) });
/** `integrations.github.pullRequests.mutate`: the pull request as GitHub reports it right after the write. */
export const MutatePullRequestReply = Type.Object({ pullRequest: Type.Object({ number: Type.Integer(), url: Type.String(), state: Type.String() }) });

/** `approvals.resolve`: idempotent, so an approval answered already also succeeds. */
export const ResolveApprovalReply = Type.Object({ success: Type.Boolean(), transactionId: Type.String() });

/** `sessions.update` */
export const UpdateSessionReply = Type.Object({ success: Type.Boolean(), transactionId: Type.String() });

/** Every refusal from `/rpc/api/v1`, as oRPC's OpenAPI handler writes it. */
export const ApiRefusal = Type.Object({ code: Type.String(), message: Type.String() });
