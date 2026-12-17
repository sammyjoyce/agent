import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { MAX_ATTACHMENTS } from "./generated/attachment-limits.js";
import { DREAMS_HOST_TIMEOUT_MS } from "./generated/dreams-limits.js";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { defineExtension, defineTool, GenerationTask, hook, ROOT_CONVERSATION_ID, type Extension, type Harness, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { DEFAULT_MODEL } from "./models.js";
import { agentPresentation, commandPresentation, excerpt, outputPreview, type MessageContent } from "./message-presentation.js";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { TaskRecord } from "./generated/TaskRecord.js";
import type { TaskAgentRecord } from "./generated/TaskAgentRecord.js";
import { recordDelegation } from "./delegation.js";
import type { ModelSelection } from "./generated/ModelSelection.js";
import type { HostCommand } from "./generated/HostCommand.js";
import type { HostResult } from "./generated/HostResult.js";
import type { WorkerHost } from "./generated/WorkerHost.js";
import type { SearchMode } from "./generated/SearchMode.js";
import type { DelegationDecision } from "./generated/DelegationDecision.js";
import type { InputMode } from "./generated/InputMode.js";
import type { TaskWaitTarget } from "./generated/TaskWaitTarget.js";
import type { TaskMessageSender } from "./generated/TaskMessageSender.js";
import { OWNER_WAIT_DISMISSAL_REASON_LIMIT, TaskError, TaskStore, type HostCall, type SearchQuery } from "./tasks.js";
import { readOwnerWaits } from "./task-graph.js";
import { importedSummary } from "./history.js";
import type { BackgroundScheduler } from "./background.js";
import { hostOutput, output } from "./host-output.js";
import { imageInput, readImageFile, type ReadFileCommand } from "./images.js";
import type { OwnerGate } from "./failover/owner-gate.js";

export const MAX_FILE_READ_BYTES = 262_144;
export type Execution = { model?: ModelSelection; cwd: string; hosts: WorkerHost[]; default_host?: WorkerHost | null; call: HostCall; role?: "worker" | "triage" | "sidechat";
  origin_host_id?: string | null; connectedHosts?: () => Promise<WorkerHost[]>;
  search?: SearchQuery;
  project?: () => Promise<HostResult>;
  notify?: (task: string | null, text: string) => void };
export function resolveHostPath(execution: Execution, path: string): string {
  return resolve(execution.default_host?.cwd ?? execution.cwd, path);
}
export class Executions {
  private readonly attached = new Map<string, Execution>();
  private readonly recovering = new Map<string, { ready: Promise<void>; attached(): void }>();
  /** Reserve live native inputs before any API can resume the reopened Harness. */
  async prepareRecovery(session: Harness): Promise<void> {
    const inspection = await session.inspect(BACKGROUND_CONTEXT);
    for (const submission of inspection.submissions) {
      if (submission.type === "input" && (submission.status === "queued" || submission.status === "placed")) {
        this.expect(submission.conversationId.toString());
      }
    }
  }
  expect(id: string): void {
    if (this.attached.has(id) || this.recovering.has(id)) return;
    let attached = () => {};
    const ready = new Promise<void>((resolve) => { attached = resolve; });
    this.recovering.set(id, { ready, attached });
  }
  async ready(id: string, context: Context): Promise<Execution> {
    const recovering = this.recovering.get(id);
    if (recovering !== undefined) await awaitWithContext(recovering.ready, context);
    return this.get(id);
  }
  bind(id: string, execution: Execution): () => void {
    if (this.attached.has(id)) throw new TaskError("This conversation already has an execution client");
    this.attached.set(id, execution);
    const recovering = this.recovering.get(id);
    this.recovering.delete(id); recovering?.attached();
    return () => { if (this.attached.get(id) === execution) this.attached.delete(id); };
  }
  get(id: string): Execution {
    const execution = this.attached.get(id);
    if (execution === undefined) throw new TaskError("The execution client is disconnected; attach the task to continue");
    return execution;
  }
  isCoordinator(id: string): boolean {
    const execution = this.get(id);
    return id === ROOT_CONVERSATION_ID.toString() || execution.role === "triage" || execution.role === "sidechat";
  }
  isOwnerChat(id: string): boolean {
    return id === ROOT_CONVERSATION_ID.toString() || this.get(id).role === "sidechat";
  }
  assertOwnerChat(id: string): void {
    if (!this.isOwnerChat(id)) {
      throw new TaskError("The owner's requests are managed from the main conversation or a side chat");
    }
  }
  assertBudgetDecision(id: string, taskId: string | undefined): void {
    if (taskId === undefined || (id !== ROOT_CONVERSATION_ID.toString() && this.get(id).role !== "triage")) {
      throw new TaskError("Only the main coordinator can decide an existing task's budget");
    }
  }
  async sender(tasks: TaskStore, id: string): Promise<TaskMessageSender> {
    // Source triage and standing side chats are coordinator-owned, each with its own native conversation.
    return this.isCoordinator(id) ? { type: "coordinator", conversation_id: id } : tasks.messageSender(id);
  }
  async hosts(id: string): Promise<WorkerHost[]> {
    const execution = this.get(id);
    execution.hosts = await execution.connectedHosts?.() ?? execution.hosts;
    return execution.hosts;
  }
  search(id: string): SearchQuery | undefined { return this.attached.get(id)?.search; }
  model(id: string): ModelSelection | undefined { return this.attached.get(id)?.model; }
  setModel(id: string, model: ModelSelection): void {
    const execution = this.attached.get(id);
    if (execution !== undefined) execution.model = { ...model };
  }
}

function waitAge(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000)), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  const [count, unit] = days > 0 ? [days, "day"] : hours > 0 ? [hours, "hour"] : [minutes, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function agentOutput(name: string, args: ToolCall["arguments"], sender: string, value: TaskRecord | TaskAgentRecord[], targetAgentId?: string): ToolExecutionResult {
  const details: MessageContent = { role: "tool", text: "", presentation: agentPresentation({ name, arguments: args }, sender, value, targetAgentId) };
  return { ...output(value), details };
}
const source = Type.Object({ provider: Type.String(), account: Type.String(), thread_id: Type.String() });
const attachmentIds = Type.Optional(Type.Array(Type.String(), { maxItems: MAX_ATTACHMENTS }));
const inputModes = { steer: "steer", follow_up: "follow_up" } satisfies Record<InputMode, InputMode>;
const taskWaitTargets = { owner: "owner", external: "external" } satisfies Record<TaskWaitTarget, TaskWaitTarget>;
const budgetSlice = Type.Optional(Type.Integer({ minimum: 0, description: "Only for a current task budget decision. Copy budget.slice exactly; this decision consumes it." }));
const taskState = Type.Union([
  Type.Object({ state: Type.Literal("open") }),
  Type.Object({ state: Type.Literal("waiting"), actor: Type.String({ minLength: 1 }),
    next_check: Type.Union([Type.String(), Type.Null()]),
    target: Type.Enum(taskWaitTargets,
      { description: "Who must act next: 'owner' only when the user must reply or decide before the task can continue; 'external' when waiting on someone or something else, including this task's own unfinished agents. A task that is finished or superseded records state 'resolved' instead of waiting on the owner." }) }),
  Type.Object({ state: Type.Literal("resolved"), evidence: Type.String({ minLength: 1 }) }),
]);

export class HostRequests {
  private readonly cancelled = new Set<number>();
  private readonly pending = new Map<string, {
    request: number; resolve: (value: HostResult) => void; reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>; cancelled: boolean; cancelReason?: string; dispose(): void;
  }>();
  private readonly gateWaitAbortsByRequest = new Map<AbortController, number>();
  /**
   * `gate` is the owner gate of a replicated coordinator. A call waits there
   * before its frame is emitted. Without one, the frame is emitted at once.
   */
  constructor(private readonly emit: (request: number, call: string, command: HostCommand) => void,
    private readonly cancel: (request: number, call: string) => void = () => {}, private readonly gate?: OwnerGate) {}
  async call(request: number, command: HostCommand, signal?: AbortSignal, beforeEmit?: () => void): Promise<HostResult> {
    this.admit(request, signal);
    let operation = command;
    while (operation.type === "on_node") operation = operation.command;
    if ((operation.type === "prepare" || operation.type === "apply" || operation.type === "inspect_effect") &&
        (!beforeEmit || command.type !== "on_node" || command.command !== operation)) {
      throw new TaskError("Counter dispatch requires a supervisor and one registered node");
    }
    if (this.gate !== undefined) {
      await this.approved(this.gate, request, signal);
      this.admit(request, signal);
    }
    beforeEmit?.();
    return this.dispatch(request, command, operation, signal);
  }
  private admit(request: number, signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new TaskError("This actor stopped before the host operation started");
    if (this.cancelled.has(request)) throw new TaskError("This turn was interrupted before the host operation started");
    if (this.pending.size + this.gateWaitAbortsByRequest.size >= 128) throw new TaskError("Too many pending host operations");
  }
  private async approved(gate: OwnerGate, request: number, signal: AbortSignal | undefined): Promise<void> {
    const ended = new AbortController();
    this.gateWaitAbortsByRequest.set(ended, request);
    try {
      await gate.fresh(signal === undefined ? ended.signal : AbortSignal.any([signal, ended.signal]));
    } catch (error) {
      if (signal?.aborted) throw new TaskError("This actor stopped before the host operation started");
      throw ended.signal.aborted ? ended.signal.reason : error;
    } finally { this.gateWaitAbortsByRequest.delete(ended); }
  }
  private endGated(request: number, reason: TaskError): void {
    for (const [ended, owner] of this.gateWaitAbortsByRequest) if (owner === request) ended.abort(reason);
  }
  /** The timeout and the pending entry start here, when the frame is emitted, and not while the call waits at the gate. */
  private dispatch(request: number, command: HostCommand, operation: HostCommand, signal: AbortSignal | undefined): Promise<HostResult> {
    const call = randomUUID();
    return new Promise<HostResult>((resolve, reject) => {
      const aborted = () => this.cancelCall(call);
      const dispose = () => signal?.removeEventListener("abort", aborted);
      const timeout = operation.type === "exec" ? operation.timeout_seconds * 1000 + 10_000
        : operation.type === "observe" && operation.cursor !== null ? 610_000
        : operation.type === "browser" ? 170_000
        : operation.type === "background" && operation.request.type === "poll_sources" ? 930_000
        : operation.type === "history" ? 930_000 : operation.type === "embed" ? 330_000
        : operation.type === "dreams" ? DREAMS_HOST_TIMEOUT_MS
        : operation.type.startsWith("resource_") ? 310_000 : 30_000;
      const timer = setTimeout(() => {
        this.pending.delete(call); dispose();
        reject(new TaskError("The execution client did not confirm the operation; inspect its state before retrying"));
      }, timeout);
      const cancelReason = operation.type === "observe" || operation.type === "read_anomaly" || operation.type === "describe" ||
        operation.type === "prepare" || operation.type === "inspect_effect" ? "Coding observation was interrupted"
        : operation.type === "embed" ? "History embedding was interrupted"
        : operation.type === "read_file" ? "File read was interrupted" : undefined;
      this.pending.set(call, { request, resolve, reject, timer, cancelled: false, ...(cancelReason === undefined ? {} : { cancelReason }), dispose });
      signal?.addEventListener("abort", aborted, { once: true });
      try { this.emit(request, call, command); }
      catch {
        clearTimeout(timer);
        this.pending.delete(call); dispose();
        reject(new TaskError("The execution client could not be reached"));
      }
    });
  }
  reply(request: number, call: string, result: HostResult): boolean {
    const pending = this.pending.get(call);
    if (pending === undefined || pending.request !== request) return false;
    clearTimeout(pending.timer);
    this.pending.delete(call); pending.dispose();
    pending.resolve(result);
    return true;
  }
  cancelRequest(request: number): void {
    this.cancelled.add(request);
    this.endGated(request, new TaskError("This turn was interrupted before the host operation started"));
    for (const [call, pending] of this.pending) {
      if (pending.request === request) this.cancelCall(call);
    }
  }
  private cancelCall(call: string): void {
    const pending = this.pending.get(call);
    if (pending === undefined || pending.cancelled) return;
    pending.cancelled = true;
    this.cancel(pending.request, call);
    // External effects retain their pending receipt until the host drains them.
    // Embedding and file reads are read-only and can release callers immediately.
    if (pending.cancelReason !== undefined) {
      clearTimeout(pending.timer); this.pending.delete(call); pending.dispose();
      pending.reject(new TaskError(pending.cancelReason));
    }
  }
  resumeRequest(request: number): void { this.cancelled.delete(request); }
  finish(request: number): void {
    this.cancelled.delete(request);
    this.endGated(request, new TaskError("The execution request ended before the host operation completed"));
    for (const [call, pending] of this.pending) {
      if (pending.request !== request) continue;
      clearTimeout(pending.timer);
      this.pending.delete(call); pending.dispose();
      pending.reject(new TaskError("The execution request ended before the host operation completed"));
    }
  }
}

/** Job definitions stay in the scheduler; tools only expose its typed control API. */
export function createJobTools(jobs: BackgroundScheduler, executions: Executions): Extension {
  function control(id: string): void {
    if (!executions.isCoordinator(id)) {
      throw new TaskError("Job control belongs to the main conversation, standing side chats, or coordinator triage");
    }
  }
  return defineExtension({ name: "job-control", tools: [
    defineTool({ name: "list_jobs", replay: "safe", description: "List configured jobs by readable ID, schedule IDs, next times and errors. Read one job for its full instructions.",
      parameters: Type.Object({}), async execute(_args, api) {
        control(api.conversationId.toString());
        return output((await jobs.listJobs()).map(({ job, schedules }) => ({ id: job.id, title: job.title,
          schedules: schedules.map((schedule) => ({ id: schedule.schedule_id, next_at: schedule.next_at, error: schedule.error })) })));
      } }),
    defineTool({ name: "read_job", replay: "safe", description: "Read one configured job's full instructions, model, schedules and current timing.",
      parameters: Type.Object({ job_id: Type.String({ minLength: 1 }) }), async execute(args, api) {
        control(api.conversationId.toString()); return output(await jobs.getJob(args.job_id));
      } }),
    defineTool({ name: "run_job", replay: "safe", description: "Admit one immediate run of a configured job and return its durable task ID. Choose a schedule when the job has several. Read the task to follow progress; admission is not completion.",
      parameters: Type.Object({ job_id: Type.String({ minLength: 1 }), schedule_id: Type.Optional(Type.String({ minLength: 1 })) }),
      async execute(args, api, context) {
        control(api.conversationId.toString());
        const request_id = await api.memo("job_run_request", randomUUID(), context);
        return output(await jobs.runJob({ type: "run_job", job_id: args.job_id, schedule_id: args.schedule_id ?? null, request_id }));
      } }),
  ] });
}

export function createAppTools(tasks: TaskStore, executions: Executions): {
  host: Extension; main: Extension; ownerWaits: Extension; worker: Extension; agent: Extension; legacy: Extension;
} {
  const host = defineExtension({ name: "host-tools", tools: [
    defineTool({ name: "read_attachment", description: "Read a user attachment by its stable attachment ID. Images use native image content; original files are materialized privately on this actor's execution host. Pass attachment IDs with delegation when another agent needs the files.",
      parameters: Type.Object({ id: Type.String() }), async execute(args, api, context) {
        const input = await imageInput(api, context);
        const prepared = await tasks.openAttachment(args.id, executions.get(api.conversationId.toString()).call, input.limits);
        const hasImage = Array.isArray(prepared.content) && prepared.content.some((part) => part.type === "image");
        return { output: typeof prepared.content === "string" ? [{ type: "text", text: prepared.content }] : prepared.content,
          ...(!input.vision && hasImage ? { diagnostics: [{ severity: "info", code: "image", message: "The current model does not support images; it sees a placeholder instead." }] } : {}) };
      } }),
    defineTool({ name: "exec", description: "Run a program and literal arguments. Main defaults to the coordinator; workers default to their owning host. Name a connected host for another machine.",
      parameters: Type.Object({ program: Type.String({ minLength: 1 }), args: Type.Array(Type.String()),
        cwd: Type.Optional(Type.String()), host: Type.Optional(Type.String()), timeout_seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })) }),
      async execute(args, api) {
        const execution = executions.get(api.conversationId.toString());
        const hosts = await executions.hosts(api.conversationId.toString());
        const chosen = args.host === undefined ? undefined : hosts.find((host) => host.host_id === args.host || host.name === args.host);
        if (args.host !== undefined && chosen === undefined) throw new TaskError("Choose a connected worker host.");
        const command: HostCommand = { type: "exec", program: args.program, args: args.args,
          sender_conversation_id: api.conversationId.toString(),
          cwd: args.cwd ?? chosen?.cwd ?? execution.default_host?.cwd ?? execution.cwd, timeout_seconds: args.timeout_seconds ?? 900 };
        const result = await execution.call(chosen?.host_id === null || chosen?.host_id === undefined ? command
          : { type: "on_node", host_id: chosen.host_id, command });
        const body = result.type === "process" ? [result.stdout, result.stderr, ...(result.truncated ? ["[Output truncated by host]"] : [])]
          .filter((part) => part.length > 0).join("\n") : result.type === "failed" ? result.message : "";
        // Pi bounds model output before persisting it. UI details keep a safe,
        // self-contained preview even when that truncates the legacy JSON.
        const details: MessageContent = { role: "tool", text: outputPreview(body),
          presentation: { ...commandPresentation(args.program, args.args), exit_code: result.type === "process" ? result.exit_code : null } };
        return { ...hostOutput(result), details };
      } }),
    defineTool({ name: "read_context", replay: "safe", description: "Read a bounded file from a named shared context repository on the coordinator.",
      parameters: Type.Object({ repository_id: Type.String(), path: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 0xffff_ffff })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_FILE_READ_BYTES })) }),
      async execute(args, api) {
        const execution = executions.get(api.conversationId.toString()); await tasks.context(args.repository_id);
        return hostOutput(await execution.call({ type: "read_context", repository_id: args.repository_id, path: args.path,
          offset: args.offset ?? 0, limit: args.limit ?? 64_000 }));
      } }),
    defineTool({ name: "search_context", replay: "safe", description: "Search a named shared context repository on the coordinator; returns bounded file paths and matching lines.",
      parameters: Type.Object({ repository_id: Type.String(), query: Type.String({ minLength: 1 }),
        path: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
      async execute(args, api) {
        const execution = executions.get(api.conversationId.toString()); await tasks.context(args.repository_id);
        return hostOutput(await execution.call({ type: "search_context", repository_id: args.repository_id, path: args.path ?? null,
          query: args.query, limit: args.limit ?? 20 }));
      } }),
    defineTool({ name: "read_file", description: "Read a bounded part of a file on the attached host; offset and limit are bytes. A PNG, JPEG, GIF, WebP or BMP file, recognized by its content, comes back whole as an image scaled to the model's limits.",
      replay: "safe", parameters: Type.Object({ path: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 0xffff_ffff })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_FILE_READ_BYTES })) }),
      async execute(args, api, context) {
        const execution = executions.get(api.conversationId.toString());
        const command: ReadFileCommand = { type: "read_file", path: resolveHostPath(execution, args.path),
          offset: args.offset ?? 0, limit: args.limit ?? 64_000, image: { type: "start" } };
        const result = await execution.call(command);
        return result.type === "image_chunk" ? readImageFile(execution.call, command, result, await imageInput(api, context)) : hostOutput(result);
      } }),
    defineTool({ name: "write_file", description: "Write a UTF-8 file on the attached host.",
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      async execute(args, api) {
        const execution = executions.get(api.conversationId.toString());
        return hostOutput(await execution.call({ type: "write_file", ...args, path: resolveHostPath(execution, args.path) }));
      } }),
    defineTool({ name: "edit_file", description: "Replace one exact occurrence in a UTF-8 file on the attached host.",
      parameters: Type.Object({ path: Type.String(), old: Type.String({ minLength: 1 }), new: Type.String() }),
      async execute(args, api) {
        const execution = executions.get(api.conversationId.toString());
        return hostOutput(await execution.call({ type: "edit_file", ...args, path: resolveHostPath(execution, args.path) }));
      } }),
  ] });
  const record = defineTool({ name: "record_task", description: "Save verified progress and the next actor/check or concrete resolution evidence.",
    parameters: Type.Object({ task_id: Type.Optional(Type.String()), budget_slice: budgetSlice, summary: Type.String(), state: taskState,
      sources: Type.Optional(Type.Array(source)),
      remove_sources: Type.Optional(Type.Array(source, { description: "Remove only exact source references verified stale. Other references and history stay intact. First relink or dismiss every event/version still linked to this task; never add and remove the same reference." })),
      reconciles_input: Type.Optional(Type.String({ minLength: 1,
        description: "Exact unanswered input request ID reconciled by this recovery turn. Verify prior effects first; this does not resolve ongoing work." })) }),
    async execute(args, api) {
      const callerId = api.conversationId.toString();
      const coordinator = executions.isCoordinator(callerId);
      if (args.budget_slice !== undefined) executions.assertBudgetDecision(callerId, args.task_id);
      const task = args.task_id === undefined
        ? (await tasks.list()).find((task) => task.conversation_id === callerId)
        : await tasks.get(args.task_id);
      if (task === undefined) throw new TaskError("No task owns this conversation");
      if (task.conversation_id !== callerId && !coordinator) {
        throw new TaskError("A worker can update only its own task");
      }
      if (args.state.state === "waiting" && args.state.next_check !== null && !Number.isFinite(Date.parse(args.state.next_check))) {
        throw new TaskError("The next check must be an ISO timestamp or null");
      }
      const recorded = await tasks.record(task.id, args, { conversation_id: callerId,
        call_id: api.callId, native_task_id: api.taskId,
        settled: coordinator });
      return output({ id: recorded.id, conversation_id: recorded.conversation_id, state: recorded.state,
        updated_at: recorded.updated_at } satisfies Pick<TaskRecord, "id" | "conversation_id" | "state" | "updated_at">);
    } });
  const searchModes = { semantic: "semantic", keyword: "keyword" } satisfies Record<SearchMode, SearchMode>;
  const searchTask = defineTool({ name: "search_tasks", description: "Find related tasks and imported conversations before starting new work. Semantic search is the default; use keyword for literal identifiers, paths or errors. Read matching originals before continuing them.",
      replay: "safe", parameters: Type.Object({ query: Type.String(), sources: Type.Optional(Type.Array(source)), mode: Type.Optional(Type.Enum(searchModes)) }),
      async execute(args, api) { return output(await tasks.find(args.query, args.sources ?? [], 8, executions.search(api.conversationId.toString()), args.mode)); } });
  const readTaskParameters = Type.Object({ task_id: Type.Optional(Type.String()), conversation_id: Type.Optional(Type.String()), agent_id: Type.Optional(Type.String()),
    include_history: Type.Boolean({ description: "False for task or conversation status; true to include history or exact entry evidence." }),
    entry_ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 16 })), offset: Type.Optional(Type.Integer({ minimum: 0 })) });
  const readTask = defineTool({ name: "read_task", description: "Read task or conversation state. Set include_history:false for status checks; true for original turns or exact entry_ids before acting on their evidence.",
      replay: "safe", parameters: readTaskParameters,
      prepareArguments(value) {
        // Saved calls predate the explicit history choice and requested history.
        const prepared = typeof value === "object" && value !== null && !Array.isArray(value) && !("include_history" in value)
          ? { ...value, include_history: true } : value;
        if (!Check(readTaskParameters, prepared)) throw new TaskError("Invalid task read arguments");
        return prepared;
      },
      async execute(args, api, context) {
        if ((args.task_id === undefined) === (args.conversation_id === undefined)) throw new TaskError("Choose a task_id or conversation_id");
        await api.commit(tx => tasks.assertDelegationIn(tx, args.conversation_id ?? api.conversationId.toString(), [], args.task_id), context);
        // An already checkpointed call resumes without prepareArguments.
        const includeHistory = args.include_history !== false;
        if (args.conversation_id !== undefined) {
          if (args.agent_id !== undefined) throw new TaskError("A conversation already identifies its exact history");
          const imported = await tasks.saved(args.conversation_id);
          return output({ conversation_id: args.conversation_id, imported: imported === undefined ? null : importedSummary(imported),
            history: includeHistory && args.entry_ids === undefined ? await tasks.readConversation(args.conversation_id) : undefined,
            originals: includeHistory && args.entry_ids !== undefined ? await tasks.originals(args.conversation_id, args.entry_ids, args.offset) : undefined });
        }
        if (args.task_id === undefined) throw new TaskError("Choose a task");
        return output({ task: await tasks.get(args.task_id), history: includeHistory ? await tasks.history(args.task_id, 120_000, args.agent_id) : undefined });
      } });
  const main = defineExtension({ name: "task-main", tools: [searchTask, readTask,
    defineTool({ name: "revoke_allocation", description: "Cancel one exact unresolved new allocation. A task's allocation must have no known Rex session; a known session must be reconciled. A task agent's allocation, selected with agent_id, can be cancelled with a known session, because its task keeps that session. Preserves input and history.",
      parameters: Type.Object({ task_id: Type.String(), allocation_id: Type.String(), agent_id: Type.Optional(Type.String()) }),
      async execute(args) { return output(await tasks.revokeAllocation(args.task_id, args.allocation_id, args.agent_id)); } }),
    defineTool({ name: "transfer_task", description: "Transfer an offline host's task to another connected worker host while preserving conversation and resource lineage.",
      parameters: Type.Object({ task_id: Type.String({ minLength: 1 }), host: Type.String({ minLength: 1 }), cwd: Type.Optional(Type.String({ minLength: 1 })) }),
      async execute(args, api) {
        const execution = executions.get(api.conversationId.toString());
        return output(await tasks.transferTask(args.task_id, args.host, execution.call, args.cwd));
      } }),
    defineTool({ name: "delegate_task", description: "Continue existing work by task_id or conversation_id. Steers active work by default; use mode:follow_up for an independent later turn. A separate outcome needs new_task:true and new_task_reason when related work exists.",
      parameters: Type.Object({ task_id: Type.Optional(Type.String()), conversation_id: Type.Optional(Type.String()), input: Type.String({ maxLength: 65536 }), attachments: attachmentIds, budget_slice: budgetSlice,
        mode: Type.Optional(Type.Enum(inputModes)),
        title: Type.Optional(Type.String()), outcome: Type.Optional(Type.String()), host: Type.Optional(Type.String()),
        cwd: Type.Optional(Type.String({ minLength: 1 })), new_task: Type.Optional(Type.Boolean()),
        new_task_reason: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })), sources: Type.Optional(Type.Array(source)) }),
      async execute(args, api, context) {
        const callerId = api.conversationId.toString();
        const execution = executions.get(callerId);
        if (args.budget_slice !== undefined) executions.assertBudgetDecision(callerId, args.task_id);
        await api.commit(tx => tasks.assertDelegationIn(tx, callerId, args.sources ?? [], args.task_id), context);
        // Resolve sender ownership before committing any new task so invalid callers never strand orphan tasks.
        const sender = await executions.sender(tasks, callerId);
        let query: string | null = null;
        let related: Awaited<ReturnType<TaskStore["find"]>> = { matches: [], gaps: [] };
        let action: "reuse" | "create" | "adopt" = "reuse";
        const reason = args.new_task_reason?.trim() || null;
        const mode = args.mode ?? "steer";
        const record = (selection: DelegationDecision["selection"]) => api.commit((tx) => recordDelegation(tx, api.conversationId, {
          actor_conversation_id: callerId, tool_call_id: api.callId, query,
          candidates: related.matches.map((match) => ({ conversation_id: match.conversation_id, task_id: match.task_id, score: match.score })),
          gaps: related.gaps, selection, input_mode: mode,
        }), context);
        let task;
        const deliveryConversationId = execution.role === "sidechat" ? callerId : undefined;
        if (args.task_id !== undefined && args.conversation_id !== undefined) throw new TaskError("Choose a task_id or conversation_id");
        if (args.conversation_id !== undefined) {
          const saved = await tasks.saved(args.conversation_id);
          if (saved === undefined) throw new TaskError("Choose an imported conversation or existing task");
          if (saved.adopted_task_id !== null) task = await tasks.get(saved.adopted_task_id);
          else {
            const configured = args.host === undefined ? execution.default_host === undefined ? execution.hosts[0] : execution.default_host
              : execution.hosts.find((host) => host.name === args.host || host.host_id === args.host);
            if (configured === undefined || configured === null) throw new TaskError("Choose a connected worker host");
            const model = configured.launch?.model ?? execution.model ?? DEFAULT_MODEL;
            await tasks.inference.preflight(model);
            const id = await api.memo("task_id", randomUUID(), context);
            query = args.input; related = await tasks.find(query, args.sources ?? [], 8, execution.search, "semantic", { includeSidechats: false });
            const evidence = related.matches.find((match) => match.conversation_id === args.conversation_id)?.excerpt ?? await tasks.readConversation(args.conversation_id, 24_000);
            task = await tasks.adopt(args.conversation_id, { id, ...(args.title === undefined ? {} : { title: args.title }),
              outcome: args.outcome ?? args.input, evidence, model, ...(args.sources === undefined ? {} : { sources: args.sources }),
              ...(deliveryConversationId === undefined ? {} : { delivery_conversation_id: deliveryConversationId }) });
            action = "adopt";
          }
        } else if (args.task_id === undefined) {
          query = args.input + " " + (args.title ?? ""); related = await tasks.find(query, args.sources ?? [], 8, execution.search, "semantic", { includeSidechats: false });
          if (related.matches.length > 0 && (args.new_task !== true || reason === null)) {
            await record({ kind: "considered" });
            return output({ related_conversations: related.matches, gaps: related.gaps,
              instruction: "Read and continue matching work. For a separate outcome, retry with new_task:true and a concise new_task_reason." });
          }
          if (args.title === undefined || args.outcome === undefined) throw new TaskError("A new task needs a concise title and outcome");
          const configured = args.host === undefined ? execution.default_host === undefined ? execution.hosts[0] : execution.default_host
            : execution.hosts.find((host) => host.name === args.host || host.host_id === args.host);
          if (configured === undefined || configured === null) throw new TaskError("Choose a connected worker host");
          const model = configured.launch?.model ?? execution.model ?? DEFAULT_MODEL;
          await tasks.inference.preflight(model);
          const id = await api.memo("task_id", randomUUID(), context);
          task = await tasks.create({
            id,
            title: args.title,
            outcome: args.outcome,
            sources: args.sources ?? [],
            model,
            ...(deliveryConversationId === undefined ? {} : { delivery_conversation_id: deliveryConversationId }),
          });
          action = "create";
        } else task = await tasks.get(args.task_id, "native");
        if (task.model === null) { await tasks.selection(task.id, execution.model ?? DEFAULT_MODEL); task = await tasks.get(task.id); }
        const known = task.worker.state === "bound" || task.worker.state === "resuming" || task.worker.state === "resume_uncertain" ? task.worker : undefined;
        if (known !== undefined && args.cwd !== undefined && args.cwd !== known.host.cwd) {
          throw new TaskError("Continue this task in its existing working directory");
        }
        const configured = args.host === undefined && known !== undefined ? await tasks.workerHost(task.id)
          : args.host === undefined ? execution.default_host === undefined ? execution.hosts[0] : execution.default_host
          : execution.hosts.find((host) => host.name === args.host || host.host_id === args.host);
        if (configured === undefined || configured === null) throw new TaskError("Choose a connected worker host");
        if (known !== undefined && (configured.host_id === null || configured.host_id === undefined
          ? known.host.name !== configured.name : known.binding.host_id !== configured.host_id)) {
          throw new TaskError("Continue this task on its owning host");
        }
        const host = known !== undefined ? await tasks.workerHost(task.id)
          : args.cwd === undefined ? configured : { ...configured, cwd: args.cwd };
        await record(action === "create" ? { kind: "create", task_id: task.id, conversation_id: task.conversation_id, reason }
          : { kind: action, task_id: task.id, conversation_id: task.conversation_id });
        const inputId = await api.memo("input_id", randomUUID(), context);
        const admission = args.budget_slice !== undefined ? { slice: args.budget_slice }
          : executions.isOwnerChat(callerId) ? "relay" : "autonomous";
        await tasks.enqueue(task.id, args.input, inputId, admission, mode, await tasks.attachmentRefs(args.attachments), undefined, sender);
        return agentOutput("delegate_task", args, callerId, await tasks.dispatch(task.id, host, execution.call));
      } }),
    record,
  ] });
  const observedWait = Type.Object({ task_id: Type.String({ minLength: 1 }), since: Type.Integer({ minimum: 0 }) });
  const ownerWaits = defineExtension({ name: "owner-waits", tools: [
    defineTool({ name: "list_owner_waits", replay: "safe",
      description: "List the requests shown to the owner under \"Needs you\": each task's ID, title, summary, since (when the wait began, for dismiss_owner_waits), age, and stale (unanswered for 7 days or more). Pass next as after until next is null to see all requests, newest first.",
      parameters: Type.Object({ after: Type.Optional(observedWait) }),
      async execute({ after }, api) {
        executions.assertOwnerChat(api.conversationId.toString());
        const requests = await readOwnerWaits(tasks);
        const now = Date.now();
        const waits: (typeof requests[number] & { age: string })[] = [];
        // Keep the JSON intact below Pi's 50 KiB limit, even for multi-byte summaries.
        let remaining = 32 * 1024;
        for (const wait of requests) {
          if (after !== undefined && (wait.since > after.since ||
              (wait.since === after.since && wait.task_id.localeCompare(after.task_id) <= 0))) continue;
          const row = { ...wait, title: excerpt(wait.title, 180) ?? "Untitled", age: waitAge(now - wait.since) };
          remaining -= Buffer.byteLength(JSON.stringify(row)) + 1;
          const last = waits.at(-1);
          if (remaining < 0 && last !== undefined) return output({ waits, next: { task_id: last.task_id, since: last.since } });
          waits.push(row);
        }
        return output({ waits, next: null });
      } }),
    defineTool({ name: "dismiss_owner_waits",
      description: "Close \"Needs you\" requests without an answer. Each task resolves with your reason on record, and a later message reopens it. Use it when the owner asks you to, or after you read the task and verify the request is resolved, superseded, or no longer relevant. Age alone is not enough. Never dismiss a request that still needs the owner's decision, such as an unpaid invoice or an approval. Pass each since from list_owner_waits so a newer request on the same task stays open. Each result is dismissed, not_waiting, changed (a newer request is waiting) or busy (the task is working).",
      parameters: Type.Object({
        waits: Type.Array(observedWait, { minItems: 1, maxItems: 64 }),
        reason: Type.String({ minLength: 1, maxLength: OWNER_WAIT_DISMISSAL_REASON_LIMIT, description: "Why these requests no longer need the owner, in one sentence the owner can read." }) }),
      async execute(args, api) {
        const conversation_id = api.conversationId.toString();
        executions.assertOwnerChat(conversation_id);
        return output(await tasks.dismissOwnerWaits(args.waits, { type: "agent", conversation_id }, args.reason));
      } }),
  ] });
  const messageTask = defineTool({ name: "message_task", description: "Send relevant context to an existing task. Steer when needed now; follow_up queues it. The recipient retains its owning outcome.",
    parameters: Type.Object({ task_id: Type.String({ minLength: 1 }), input: Type.String({ maxLength: 16000 }),
      attachments: attachmentIds, mode: Type.Optional(Type.Enum(inputModes)) }),
    async execute(args, api, context) {
      const execution = executions.get(api.conversationId.toString());
      const sender = await executions.sender(tasks, api.conversationId.toString());
      const task = await tasks.get(args.task_id, "native");
      if (sender.type === "task" && sender.task_id === task.id) throw new TaskError("Use this task's existing child-agent tools");
      const inputId = await api.memo("input_id", randomUUID(), context);
      await tasks.enqueue(task.id, args.input, inputId, executions.isOwnerChat(sender.conversation_id) ? "relay" : "autonomous", args.mode ?? "steer",
        await tasks.attachmentRefs(args.attachments), undefined, sender);
      await tasks.dispatch(task.id, await tasks.workerHost(task.id), execution.call);
      return { ...output({ task_id: task.id, conversation_id: task.conversation_id, input_id: inputId }), details: {
        role: "tool", text: "", presentation: agentPresentation({ name: "message_task", arguments: args }, sender.conversation_id, task),
      } satisfies MessageContent };
    } });
  const continueAgent = defineTool({ name: "continue_agent", description: "Steer an existing agent with corrections or current context. Use mode:follow_up for an independent later turn. Reuses its conversation and owning execution.",
      parameters: Type.Object({ agent_id: Type.String({ minLength: 1 }), input: Type.String({ maxLength: 16000 }), attachments: attachmentIds,
        mode: Type.Optional(Type.Enum(inputModes)) }),
      async execute(args, api, context) {
        const execution = executions.get(api.conversationId.toString());
        const owner = await tasks.owner(api.conversationId.toString());
        if (owner.agent !== undefined) throw new TaskError("Only the parent worker may continue task agents");
        const inputId = await api.memo("agent_input_id", randomUUID(), context);
        return agentOutput("continue_agent", args, api.conversationId.toString(), await tasks.continueAgent(owner.task.id, args.agent_id, args.input, inputId, execution.call, args.mode ?? "steer", undefined, await tasks.attachmentRefs(args.attachments)));
      } });
  const spawnAgent = defineTool({ name: "spawn_agent", description: "Give a bounded assignment to an agent in this task. The parent retains the overall outcome.",
      parameters: Type.Object({ title: Type.String({ minLength: 1, maxLength: 80 }),
        outcome: Type.String({ minLength: 1, maxLength: 4000 }), input: Type.String({ maxLength: 16000 }), attachments: attachmentIds }),
      async execute(args, api, context) {
        const execution = executions.get(api.conversationId.toString());
        const owner = await tasks.owner(api.conversationId.toString());
        if (owner.agent !== undefined) throw new TaskError("Only the parent worker may spawn task agents");
        const id = await api.memo("agent_id", randomUUID(), context);
        const inputId = await api.memo("agent_input_id", randomUUID(), context);
        await tasks.createAgent(owner.task.id, { ...args, id, inputId, attachments: await tasks.attachmentRefs(args.attachments) });
        return agentOutput("spawn_agent", args, api.conversationId.toString(), await tasks.dispatchAgent(owner.task.id, id, execution.call), id);
      } });
  const readAgents = defineTool({ name: "read_agents", description: "Read this task's agent progress and results.", replay: "safe",
      parameters: Type.Object({}), async execute(_args, api) {
        executions.get(api.conversationId.toString());
        return agentOutput("read_agents", {}, api.conversationId.toString(), (await tasks.owner(api.conversationId.toString())).task.agents);
      } });
  const waitAgents = defineTool({ name: "wait_agents", description: "Wait briefly for this task's agents, then read their progress and results.", replay: "safe",
      parameters: Type.Object({ timeout_seconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 60 })) }),
      async execute(args, api) {
        executions.get(api.conversationId.toString());
        const owner = await tasks.owner(api.conversationId.toString());
        if (owner.agent !== undefined) throw new TaskError("The parent worker waits for task agents");
        return agentOutput("wait_agents", args, api.conversationId.toString(), await tasks.waitAgents(owner.task.id, (args.timeout_seconds ?? 30) * 1000));
      } });
  const reportResult = defineTool({ name: "report_result", description: "Finish this agent's bounded assignment with evidence or a concrete failure. The parent still owns task resolution.",
      parameters: Type.Object({ summary: Type.String({ minLength: 1, maxLength: 4000 }), failure: Type.Optional(Type.String({ minLength: 1 })) }),
      async execute(args, api) {
        executions.get(api.conversationId.toString());
        const owner = await tasks.owner(api.conversationId.toString());
        if (owner.agent === undefined) throw new TaskError("Only a task agent can report an agent result");
        return agentOutput("report_result", args, api.conversationId.toString(), await tasks.reportAgent(owner.task.id, owner.agent.id, args.summary, args.failure,
          { conversation_id: api.conversationId.toString(), call_id: api.callId }));
      } });
  const workerOwnerWaitHook = hook(GenerationTask, {
    async onYield(_answer, api) {
      await tasks.flushWorkerOwnerWait(api.conversationId);
      return undefined;
    },
  });
  const worker = defineExtension({ name: "task-parent",
    namespace: { name: "tasks", description: "Search, inspect, record, and coordinate tasks and child agents." },
    hooks: [workerOwnerWaitHook],
    tools: [record, searchTask, readTask, messageTask, continueAgent, spawnAgent, readAgents, waitAgents] });
  const agent = defineExtension({ name: "task-agent", tools: [searchTask, readTask, messageTask, readAgents, reportResult] });
  // Pending actors may recover before their next configuration refresh.
  const legacy = defineExtension({ name: "task-worker", hooks: [workerOwnerWaitHook], tools: [record, searchTask, readTask, messageTask, continueAgent, spawnAgent, readAgents, waitAgents, reportResult] });
  return { host, main, ownerWaits, worker, agent, legacy };
}
