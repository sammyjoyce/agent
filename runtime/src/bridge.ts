import { join } from "node:path";
import { AttachmentStore, AttachmentError, validateInput } from "./attachments.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, Harness, LiveDoc, ROOT_CONVERSATION_ID, type Conversation, type Storage, type Submission } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { RuntimeRequest } from "./generated/RuntimeRequest.js";
import type { RuntimeEvent } from "./generated/RuntimeEvent.js";
import type { RuntimeEventKind } from "./generated/RuntimeEventKind.js";
import type { ErrorCode } from "./generated/ErrorCode.js";
import type { AttachmentRef } from "./generated/AttachmentRef.js";
import type { InputMode } from "./generated/InputMode.js";
import type { InputOrigin } from "./generated/InputOrigin.js";
import type { ReplyReference } from "./generated/ReplyReference.js";
import { CoordinatorEnvironment, EnvironmentError } from "./environment.js";
import { ConversationModels, ModelError, modelFailureMessage } from "./models.js";
import { ChatGptAuth } from "./auth.js";
import { validRequest, validEvent, validApnsConfig, validHumanLayerHandoff, errorEvent, invalidHostReply, protocolLines, ModelTurnError } from "./protocol.js";
import { nativeConversationId, TaskError, TaskStore, type ActorExecution, type HostCall } from "./tasks.js";
import { TaskBudgetController } from "./task_budget.js";
import { readTaskGraph, watchTaskGraph } from "./task-graph.js";
import { HistoryStore } from "./history.js";
import { HistoryImports } from "./importer.js";
import { ConversationCatalog } from "./catalog.js";
import { ConversationViews } from "./conversation-views.js";
import { Observation } from "./observation.js";
import { Retrieval } from "./retrieval.js";
import { FeedbackStore } from "./feedback.js";
import { LocalFiles, ReplicatedFiles, type RetainedFiles } from "./failover/retained-files.js";
import { FeedbackDispatcher } from "./feedback-dispatch.js";
import { createGuidance } from "./guidance.js";
import { createDreamsTools, createDreamsToolset, isDreamsTask } from "./dreams.js";
import { createAppTools, createJobTools, Executions, HostRequests } from "./tools.js";
import { createGoalTools, GoalStore } from "./goals.js";
import { applyToolSurfaces, createToolDiscovery, createToolsets, TOOL_SURFACES, withActorPolicies, type ToolDiscovery, type Toolsets } from "./toolsets.js";
import { createSourceTools, SourceJournal } from "./sources.js";
import { createResourceTools, ResourceStore } from "./resources.js";
import { createSidechatTools, sidechatInstructions, SidechatStore } from "./sidechats.js";
import { BrowserStore, createBrowserTools } from "./browser.js";
import { createRexTools, rexServerFromEnv, taskRexActors, type RexTools } from "./rex.js";
import { activity, cardMessage, history, toolDetails } from "./transcript.js";
import type { SearchMode } from "./generated/SearchMode.js";
import type { SidechatSummary } from "./generated/SidechatSummary.js";
import type { RuntimeCommand } from "./generated/RuntimeCommand.js";
import { conversationSettings } from "./settings.js";
import { createInputOrigins, INPUT_ORIGIN_CAPABILITIES } from "./input_origin.js";
import { watchInputDelivery } from "./input_delivery.js";
import { inspectMainWork, reconcileMainInput, watchConversationWorking, watchMainNotices, type WorkingWatch } from "./main_observation.js";
import { createMainResponsePolicy, MAIN_RESPONSE_INSTRUCTIONS, mainResponse } from "./main_response.js";
import { BackgroundScheduler } from "./background.js";
import { openJobActor, runScheduled } from "./scheduled.js";
import type { SourcePollCursor } from "./generated/SourcePollCursor.js";
import { Notifications, NotificationError } from "./notifications.js";
import type { ApnsConfig } from "./generated/ApnsConfig.js";
import { annotateTranscript, TranscriptAnnotationError } from "./transcript_visibility.js";
import { DiagnosticsTelemetry } from "./telemetry.js";
import { conversationUsage } from "./usage.js";
import { StartupDiagnostics } from "./startup-diagnostics.js";
import { openConversationDatabase } from "./conversation-database.js";
import { effectGate, exitFenced, openReplicatedOwnership, type Ownership } from "./failover/ownership.js";
import type { HumanLayerHandoff } from "./generated/HumanLayerHandoff.js";
import type { Profile } from "./generated/Profile.js";
import { HumanLayerBridge } from "./humanlayer/bridge.js";
import { createHumanLayerTools } from "./humanlayer/tools.js";
import { HumanLayerError } from "./humanlayer/rpc.js";
import { actionCard, ActionEngine } from "./actions/engine.js";
import { ActionLedger, type LedgerRecord } from "./actions/ledger.js";
import type { HistoryMessage } from "./generated/HistoryMessage.js";

// Defense-in-depth: never let the runtime or any child it spawns (MCP servers,
// browser scripts, codemode workers) inherit a terminal's OSC 7577 token.
delete process.env.OSC7577_TOKEN;

function notificationConfig(): ApnsConfig | undefined {
  const saved = process.env.AGENT_APNS_CONFIG;
  if (saved === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(saved); }
  catch { throw new Error("The private notification configuration is invalid"); }
  if (!validApnsConfig(value)) throw new Error("The private notification configuration is invalid");
  return value;
}
/** Rust names the profile; a runtime it did not start runs `full`. */
function runtimeProfile(): Profile {
  const saved = process.env.AGENT_PROFILE;
  if (saved === undefined || saved === "full") return "full";
  if (saved === "assistant") return "assistant";
  throw new Error("The coordinator profile must be full or assistant");
}
/** Only an assistant coordinator with a `[humanlayer]` section reaches HumanLayer. */
function humanLayerHandoff(profile: Profile): HumanLayerHandoff | undefined {
  const saved = process.env.AGENT_HUMANLAYER_CONFIG;
  if (saved === undefined || profile !== "assistant") return undefined;
  let value: unknown;
  try { value = JSON.parse(saved); }
  catch { throw new Error("The private HumanLayer configuration is invalid"); }
  if (!validHumanLayerHandoff(value)) throw new Error("The private HumanLayer configuration is invalid");
  return value;
}
const profile = runtimeProfile();
const humanlayerHandoff = humanLayerHandoff(profile);

const VERSION = 1;
// Rust's FrameReader applies this limit to the complete UTF-8 frame, including LF.
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
function stateDirectory(): string {
  const directory = process.argv[2];
  if (directory === undefined) throw new Error("State directory is required");
  return directory;
}
const state = stateDirectory();
const startup = new StartupDiagnostics(state);
/** Aborted once the bridge has closed, so nothing that waits for the authority keeps the process alive. */
const closed = new AbortController();
const failoverSession = process.env.AGENT_FAILOVER;
// A replicated owner catches up with the log here, before it reads a frame
// and before Pi opens. A fenced one never gets past this line.
const ownership: Ownership = failoverSession === undefined ? { kind: "local" }
  : await startup.run("storage_open", () => openReplicatedOwnership({ session: failoverSession, stateDirectory: state, onFenced: exitFenced, signal: closed.signal }));
function openStorage(): Promise<Storage> {
  switch (ownership.kind) {
    case "local": return startup.run("storage_open", async () => SqliteStorage.open(await openConversationDatabase(join(state, "session.sqlite"))));
    case "replicated": return Promise.resolve(ownership.storage);
    default: return ownership satisfies never;
  }
}
function retainedFiles(): RetainedFiles {
  switch (ownership.kind) {
    case "local": return new LocalFiles(state);
    case "replicated": return new ReplicatedFiles(ownership.log, { link: ownership.link, stateDirectory: state, signal: closed.signal, onRetry: ownership.onRetry });
    default: return ownership satisfies never;
  }
}
const auth = new ChatGptAuth(state);
let activeLoginRequestId: number | undefined;
// Admission bounds initialization, not the lifetime of an attached worker or
// observer. Ready streams remain in `pending` for owned shutdown and controls.
const admissions = new Set<number>();
function emit(id: number, event: RuntimeEventKind): void {
  if (event.type !== "done") {
    const observer = mainObservers.get(id);
    if (observer !== undefined) { observer.publish(event); return; }
    const sidechatObserver = sidechatObservers.get(id);
    if (sidechatObserver !== undefined) { sidechatObserver.observation.publish(event); return; }
    if (conversationViews.publish(id, event)) return;
  }
  writeEvent(id, event);
}
function encodeEvent(id: number, event: RuntimeEventKind): { event: RuntimeEventKind; wire: string } {
  const frame: RuntimeEvent = { version: VERSION, id, event };
  if (!validEvent(frame)) throw new Error("Invalid runtime event");
  const wire = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(wire) <= MAX_FRAME_BYTES) return { event, wire };
  const failure: RuntimeEventKind = { type: "failure", code: "invalid_request",
    message: "The response exceeds the protocol size limit. Saved state is retained." };
  return { event: failure, wire: JSON.stringify({ version: VERSION, id, event: failure } satisfies RuntimeEvent) + "\n" };
}
function publishToObservers(conversationId: string, event: RuntimeEventKind): void {
  if (conversationId === ROOT_CONVERSATION_ID.toString()) {
    for (const observer of mainObservers.values()) observer.publish(event);
  } else {
    for (const observer of sidechatObservers.values()) {
      if (observer.conversationId === conversationId) observer.observation.publish(event);
    }
  }
}
/**
 * Observers and attached terminals that asked for card updates. A client
 * that merges by audit ID gets a card's notice again on each change; one
 * that does not would show each copy as another notice, so it gets the
 * notice once, as it always did.
 */
const cardSubscribers = new Set<number>();
/** A card's re-sent notice, to every view of its conversation that asked for card updates. */
function publishCardMessage(conversationId: string, message: HistoryMessage): void {
  const event = { type: "message", message } satisfies RuntimeEventKind;
  if (conversationId === ROOT_CONVERSATION_ID.toString()) {
    for (const [request, observer] of mainObservers) if (cardSubscribers.has(request)) observer.publish(event);
  }
  for (const [request, conversation] of activeConversations) {
    if (conversation.id.toString() === conversationId && cardSubscribers.has(request) && !ending.has(request)) conversationViews.publish(request, event);
  }
}
/** Re-sends a changed card's notice with the card as committed. */
async function publishCard(harness: Harness, record: LedgerRecord): Promise<void> {
  const card = actionCard(record), notice = record.notice;
  if (card === undefined || notice === undefined) return;
  try {
    const message = await cardMessage(harness, notice, card);
    if (message !== undefined) publishCardMessage(notice.conversation_id, message);
  } catch (error) {
    console.error(`An action card update could not be sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function writeEvent(id: number, event: RuntimeEventKind): void {
  const write = event.type !== "text_delta" || mainObservers.has(id) || sidechatObservers.has(id);
  const encoded = encodeEvent(id, event);
  if (encoded.event !== event) {
    // End only the view that cannot receive its snapshot; model execution and
    // durable inputs retain their existing owner.
    mainObservers.get(id)?.close(); taskGraphObservers.get(id)?.close(); sidechatObservers.get(id)?.observation.close(); conversationViews.detach(id); mainViews.get(id)?.finish();
  }
  event = encoded.event;
  if (event.type === "main_ready" || event.type === "sidechat_ready" || event.type === "task_ready" || event.type === "conversation_ready" || event.type === "worker_ready" || event.type === "done") admissions.delete(id);
  // Text deltas are an ObserveMain/ObserveSidechat opt-in. Existing Chat clients
  // deserialize a closed event enum and must keep receiving their original canonical wire.
  if (write) process.stdout.write(encoded.wire);
  const turn = activeTurns.get(id);
  if (turn !== undefined) {
    const update = event.type === "done" ? { type: "worker_idle" } satisfies RuntimeEventKind : event;
    if (update.type === "worker_idle" && liveTurnFor(turn.conversationId) !== undefined) {
      // Another live turn is already running or queued on this conversation; let it own idle.
    } else if (["main_ready", "sidechat_ready", "text_delta", "activity", "message", "answer", "input_accepted", "input_placed", "input_rejected", "interrupted", "failure", "conversation_settings", "worker_idle"].includes(update.type)) {
      publishToObservers(turn.conversationId, update);
    }
  }
  for (const [viewId, view] of mainViews) {
    if (view.owner !== id) continue;
    if (event.type === "done") view.finish();
    else if (view.live && ["activity", "message", "answer", "input_accepted", "input_placed", "input_rejected", "interrupted", "failure", "conversation_settings"].includes(event.type)) {
      // Views observe the existing execution. Native effects and notices keep
      // their original owner so reconnecting never executes a tool twice.
      const mirrored = encodeEvent(viewId, event);
      process.stdout.write(mirrored.wire);
      if (mirrored.event !== event) view.finish();
    }
  }
}
function failure(id: number, code: ErrorCode, message: string): void { emit(id, { type: "failure", code, message }); }
const hostRequests = new HostRequests((id, call_id, command) => emit(id, { type: "host_call", call_id, command }),
  (id, call_id) => emit(id, { type: "host_cancel", call_id }), effectGate(ownership));
const inference = new ConversationModels(undefined, auth);
const models = inference.models;
let backgroundOwner: number | undefined;
let backgroundSources = false;
let backgroundAvailable = false;
let stopBackground: (() => void) | undefined;
const backgroundWaiters = new Set<() => void>();
/** Notification recovery resumes Pi before Rust attaches. Keep background
 * callbacks waiting for their receipt owner, with the native invocation's lifetime. */
function waitForBackground(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (backgroundAvailable) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const dispose = () => { backgroundWaiters.delete(ready); signal.removeEventListener("abort", aborted); };
    const ready = () => { dispose(); resolve(); };
    const aborted = () => { dispose(); reject(signal.reason); };
    backgroundWaiters.add(ready); signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}
function backgroundCall(command: import("./generated/HostCommand.js").HostCommand, signal: AbortSignal) {
  if (backgroundOwner === undefined) throw new TaskError("The coordinator background transport is unavailable");
  return hostRequests.call(backgroundOwner, command, signal);
}

type Application = TriageApplication & { stopInputDelivery(): void; harness: Harness; tasks: TaskStore; taskBudget: TaskBudgetController; sidechats: SidechatStore; resources: ResourceStore; notifications: Notifications;
  histories: HistoryStore; catalog: ConversationCatalog; attachments: AttachmentStore; feedback: FeedbackStore; repairs: FeedbackDispatcher; background: BackgroundScheduler;
  telemetry: DiagnosticsTelemetry; startup: StartupDiagnostics; discovery: ToolDiscovery; serviceExecution: ActorExecution; goals: GoalStore; rexTools: RexTools | undefined;
  humanlayer: HumanLayerBridge | undefined; actions: ActionEngine };
async function openApplication(): Promise<Application> {
  const storage = await openStorage();
  const registry = createRegistry();
  inference.register(registry);
  const telemetry = await DiagnosticsTelemetry.open(state);
  let harness: Harness;
  try {
    harness = await startup.run("harness_recovery", () => Harness.open(storage, { models, registry, identity: { attribution: null }, telemetry: telemetry.context,
      settings: { steeringMode: "all", followUpMode: "one-at-a-time" } }, BACKGROUND_CONTEXT));
  } catch (error) { await telemetry.close(); throw error; }
  const discovery = createToolDiscovery();
  try { return await startup.run("application_recovery", async () => {
  const sidechats = new SidechatStore(harness);
  const notifications = new Notifications(harness, registry, notificationConfig(), undefined, effectGate(ownership), sidechats);
  // One engine runs every action card, from a tap or a chat tool alike; a start fails what it finds mid-effect.
  const actions = new ActionEngine(new ActionLedger(harness));
  await actions.recover();
  actions.watch((record) => { void publishCard(harness, record); });
  const humanlayer = humanlayerHandoff === undefined ? undefined : new HumanLayerBridge(harness, humanlayerHandoff, { gate: effectGate(ownership), actions });
  // A HumanLayer notice about a task the user has open in HumanLayer is not pushed; it still shows, with its card and Active Work row.
  if (humanlayer !== undefined) notifications.useHold((entry, now) => humanlayer.holdsPush(entry, now));
  const tasks = new TaskStore(harness, inference);
  const taskBudget = new TaskBudgetController(harness, tasks);
  tasks.useTaskBudget(taskBudget);
  const taskBudgetExtension = taskBudget.extension();
  registry.install(taskBudgetExtension);
  tasks.useSidechats(sidechats);
  await startup.run("task_migration", () => tasks.prepare());
  const files = retainedFiles();
  const attachments = new AttachmentStore(files); tasks.useAttachments(attachments);
  const environment = new CoordinatorEnvironment(harness); environment.useLiveGuidance(); tasks.useEnvironment(environment);
  const assets = join(state, "history", "assets");
  const histories = new HistoryStore(harness, assets); tasks.useHistory(histories);
  const catalog = new ConversationCatalog(harness, histories, tasks, sidechats);
  const imports = new HistoryImports(harness, histories, files);
  const retrieval = new Retrieval(harness, histories, tasks, join(state, "search.sqlite"), sidechats);
  const feedback = new FeedbackStore(files, tasks);
  const repairs = new FeedbackDispatcher(feedback, tasks, environment);
  const executions = new Executions();
  await executions.prepareRecovery(harness);
  const sources = new SourceJournal(harness, tasks, executions);
  sources.useSidechats(sidechats);
  await startup.run("source_migration", () => sources.prepare());
  const tools = createAppTools(tasks, executions);
  const sidechatTools = createSidechatTools(sidechats, tasks, harness, executions);
  const guidance = createGuidance(executions); registry.install(guidance);
  const inputOrigins = createInputOrigins(harness); registry.install(inputOrigins);
  const sourceTools = createSourceTools(sources, executions);
  const resources = new ResourceStore(harness, tasks);
  tasks.guardResources(resources);
  const resourceTools = createResourceTools(resources, tasks, executions);
  const browserTools = createBrowserTools(new BrowserStore(harness), executions, attachments);
  registry.install(tools.host);
  registry.install(tools.main);
  registry.install(tools.legacy);
  registry.install(tools.worker);
  registry.install(tools.agent);
  registry.install(sidechatTools);
  registry.install(sourceTools.main);
  registry.install(sourceTools.worker);
  registry.install(resourceTools.main);
  registry.install(resourceTools.worker);
  registry.install(browserTools);
  // Rust names the coordinator's own Rex server; without one, actors get no Rex tools.
  const rexServer = rexServerFromEnv();
  const rexTools = rexServer === undefined ? undefined : createRexTools({ harness, actors: taskRexActors(tasks, executions), gate: effectGate(ownership), server: rexServer });
  if (rexTools !== undefined) registry.install(rexTools);
  const stopInputDelivery = watchInputDelivery(harness, (conversationId, event) => {
    let mirroredToObservers = false;
    for (const [id, conversation] of activeConversations) {
      if (conversation.id.toString() !== conversationId || ending.has(id)) continue;
      emit(id, event);
      const turn = activeTurns.get(id);
      mirroredToObservers ||= turn !== undefined && turn.conversationId === conversationId;
    }
    // A recovered generation can outlive its transport owner. Native observers
    // still need its terminal receipts, exactly once per commit.
    if (!mirroredToObservers) publishToObservers(conversationId, event);
  });
  const core = { stopInputDelivery, harness, tasks, taskBudget, sidechats, environment, executions, sources, resources, histories, catalog, imports, retrieval, attachments, feedback, repairs, notifications, telemetry };
  const background = new BackgroundScheduler(harness, registry, tasks, {
    ready: waitForBackground,
    async plan(cadence, after, now, signal) {
      const result = await backgroundCall({ type: "background", request: { type: "plan", cadence, after, now } }, signal);
      signal.throwIfAborted();
      if (result.type !== "background" || result.response.type !== "plan") throw new TaskError("The Rust background planner is unavailable");
      return result.response.plan;
    },
    async refreshSources(signal) {
      signal.throwIfAborted();
      if (!backgroundSources) return;
      const settings = (await environment.environment()).settings;
      let cursor: SourcePollCursor | null = null;
      do {
        signal.throwIfAborted();
        const result = await backgroundCall({ type: "background", request: { type: "poll_sources", sources: settings.sources, states: await sources.states(), cursor } }, signal);
        signal.throwIfAborted();
        if (result.type !== "background" || result.response.type !== "sources") throw new TaskError("Background source coverage could not be read");
        for (const read of result.response.reads) {
          signal.throwIfAborted(); await sources.admit(read.batch, read.expected_checkpoint);
        }
        signal.throwIfAborted(); await sources.retire(result.response.retired);
        cursor = result.response.cursor;
      } while (cursor !== null);
    },
    async triageSources(signal) {
      signal.throwIfAborted();
      if (!backgroundSources) return;
      const settings = (await environment.environment()).settings;
      if (backgroundOwner !== undefined) await triageSources(await app(), backgroundOwner, { type: "triage_sources", instructions: "", model: settings.model, cwd: "/", hosts: [] }, signal);
    },
    async collectResources(signal) {
      signal.throwIfAborted();
      const available = await environment.environment();
      const host = await environment.defaultHost(await environment.hosts("/", null, []));
      if (host?.host_id !== null && host?.host_id !== undefined && available.online_host_ids.includes(host.host_id)) {
        await resources.collect(host.host_id, (command) => backgroundCall(command, signal), signal);
      }
    },
    async indexHistory(signal) {
      signal.throwIfAborted(); await retrieval.sync((command) => backgroundCall(command, signal), false, signal);
    },
    jobActor: (job) => openJobActor(job, tasks),
    async runJob(occurrence, signal, actor) { await runScheduled(occurrence, signal, { session: harness, tasks, sources, sidechats }, actor); },
  });
  const jobTools = createJobTools(background, executions); registry.install(jobTools);
  const goals = new GoalStore(harness, tasks, environment);
  const goalTools = createGoalTools(goals, executions); registry.install(goalTools);
  const responsePolicy = createMainResponsePolicy(harness); registry.install(responsePolicy);
  // Registered on every coordinator so a recovered call resolves; offered only under the assistant profile.
  const humanlayerTools = createHumanLayerTools(humanlayer, executions); registry.install(humanlayerTools);
  const { toolsets, installed } = applyToolSurfaces(withActorPolicies(createToolsets({ guidance, tools, sidechatTools, sourceTools, resourceTools, browserTools, jobTools, goalTools, rexTools,
    profile, humanlayerTools: humanlayer === undefined ? undefined : humanlayerTools }), { responsePolicy, inputOrigins, taskBudget: taskBudgetExtension }), TOOL_SURFACES, discovery);
  for (const extension of installed) registry.install(extension);
  const dreams = createDreamsTools(harness, tasks, executions); registry.install(dreams);
  const dreamsToolset = createDreamsToolset({ guidance, inputOrigins, dreams });
  tasks.useConfinement((task) => isDreamsTask(task) ? dreamsToolset : undefined);
  const serviceExecution: ActorExecution = {
    available: () => backgroundAvailable,
    extensions: (agentId) => agentId === undefined ? toolsets.worker : toolsets.agent,
    call: (operation, host, signal) => backgroundCall(environment.route(operation, host), signal),
    prepare: (selected) => inference.preflight(selected),
    bind: (conversation, host, model, scope) => executions.bind(conversation.id.toString(), {
      model, cwd: host.cwd, hosts: [host], default_host: host, origin_host_id: host.host_id,
      connectedHosts: () => environment.hosts(host.cwd, host.host_id, [host]), role: "worker",
      project: () => backgroundCall(host.host_id === null ? { type: "project_guidance", cwd: host.cwd }
        : { type: "on_node", host_id: host.host_id, command: { type: "project_guidance", cwd: host.cwd } }, scope()),
      search: (query, refs, limit, mode = "semantic") => retrieval.search(query, refs, limit,
        (operation) => backgroundCall(operation, scope()), imports.isRunning(), mode),
      call: (operation) => backgroundCall(environment.route(operation, host), scope()),
    }),
  };
  tasks.useActorExecution(serviceExecution);
  if (await notifications.start()) harness.resume();
  // A missing sign-in starts a device sign-in and posts its code in Main; nothing waits for it.
  void humanlayer?.start().catch(() => console.error("The HumanLayer bridge could not start; its tools report why when used."));
  return { ...core, background, toolsets, startup, discovery, serviceExecution, goals, rexTools, humanlayer, actions };
  }); } catch (error) {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {}); await discovery.close().catch(() => {}); await telemetry.close(); throw error;
  }
}
let application: ReturnType<typeof openApplication> | undefined;
function app(): ReturnType<typeof openApplication> { return application ??= openApplication(); }
const MAIN_CAPABILITIES = {
  ...INPUT_ORIGIN_CAPABILITIES,
  conversation_settings: true,
  active_work: true,
  sidechats: true,
} as const;
const conversationQueues = new Map<string, Promise<void>>();
function enqueueConversationTurn<T>(conversationId: string, action: () => Promise<T>): Promise<T> {
  const prior = conversationQueues.get(conversationId) ?? Promise.resolve();
  const next = prior.then(action);
  const tail = next.then(() => {}, () => {});
  conversationQueues.set(conversationId, tail);
  void tail.finally(() => { if (conversationQueues.get(conversationId) === tail) conversationQueues.delete(conversationId); });
  return next;
}
const activeConversations = new Map<number, import("@earendil-works/pi-durable").Conversation>();
const conversationViews = new ConversationViews(async () => ({ ...await app(), inference }),
  (request, conversation) => {
    activeConversations.set(request, conversation);
    return () => { if (activeConversations.get(request) === conversation) activeConversations.delete(request); };
  });
const activeCommands = new Set<number>();
const interrupted = new Set<number>();
const interrupts = new Map<number, Promise<void>>();
const workers = new Map<number, { command: Extract<RuntimeCommand, { type: "run_task" }>; controller: AbortController }>();
type TurnInput = {
  input_id: string;
  input: string;
  mode: InputMode;
  origin?: InputOrigin;
  attachments?: AttachmentRef[];
  reply_to?: ReplyReference;
};
type ConversationTurn = { conversationId: string; kind: "main" | "sidechat"; conversation?: Conversation; accepting: boolean; admissions: number; wake?: () => void;
  info?: Extract<RuntimeEventKind, { type: "main_ready" }>;
  ready: Promise<boolean>; start(ready: boolean): void; inputs: { input_id?: string; submission: Submission }[] };
function conversationTurn(conversationId: string, kind: "main" | "sidechat"): ConversationTurn {
  let start = (_ready: boolean) => {};
  const ready = new Promise<boolean>((resolve) => { start = resolve; });
  return { conversationId, kind, ready, start, accepting: true, admissions: 0, inputs: [] };
}
function trackTurnInput(turn: ConversationTurn, input: ConversationTurn["inputs"][number]): void {
  if (!turn.inputs.some((owned) => owned.submission.id === input.submission.id)) turn.inputs.push(input);
}
/** Reclaim native handles without changing their queued modes or placement.
 * A commit can precede its admitting sender's registration, so deduplicate by ID.
 */
async function retainTurnInputs(harness: Harness, conversation: Conversation, turn: ConversationTurn): Promise<void> {
  for (const saved of (await harness.inspect(BACKGROUND_CONTEXT)).submissions) {
    if (saved.conversationId !== conversation.id || saved.type !== "input" || saved.status !== "queued" && saved.status !== "placed" ||
        turn.inputs.some((owned) => owned.submission.id === saved.id)) continue;
    const submission = await harness.submission(saved.id, BACKGROUND_CONTEXT);
    if (submission === undefined) throw new TaskError("An unfinished saved input could not be recovered; its original is retained");
    trackTurnInput(turn, { submission, ...(saved.requestId === undefined ? {} : { input_id: saved.requestId }) });
  }
}
const activeTurns = new Map<number, ConversationTurn>();
function acceptingTurnFor(conversationId: string): number | undefined {
  return [...activeTurns].find(([owner, turn]) => turn.conversationId === conversationId && turn.accepting && !ending.has(owner))?.[0];
}
function liveTurnFor(conversationId: string): [number, ConversationTurn] | undefined {
  return [...activeTurns].find(([owner, turn]) => turn.conversationId === conversationId && !ending.has(owner));
}
const mainViews = new Map<number, { owner: number; live: boolean; finish(): void }>();
const mainObservers = new Map<number, Observation>();
const taskGraphObservers = new Map<number, Observation>();
const sidechatObservers = new Map<number, { conversationId: string; observation: Observation }>();
const inputControls = new Map<number, Set<Promise<void>>>();
const ending = new Set<number>();

function searchFor(application: Awaited<ReturnType<typeof openApplication>>, id: number) {
  return (query: string, refs: string[], limit: number, mode: SearchMode = "semantic") => application.retrieval.search(query, refs, limit,
    (command) => hostRequests.call(id, command), application.imports.isRunning(), mode);
}
type TriageApplication = { sources: SourceJournal; environment: CoordinatorEnvironment; executions: Executions;
  toolsets: Toolsets; retrieval: Retrieval; imports: HistoryImports };
async function triageSources(application: TriageApplication, id: number, command: Extract<RuntimeCommand, { type: "triage_sources" }>, signal?: AbortSignal): Promise<void> {
  const { sources, environment, executions, toolsets } = application;
  signal?.throwIfAborted();
  if (!await sources.hasWork()) return;
  const hosts = await environment.hosts(command.cwd, null, command.hosts);
  const default_host = await environment.defaultHost(hosts);
  const search = (query: string, refs: string[], limit: number, mode: SearchMode = "semantic") => application.retrieval.search(query, refs, limit,
    (operation) => hostRequests.call(id, operation, signal), application.imports.isRunning(), mode);
  await sources.triage({ ...command, hosts }, (conversation, model) => executions.bind(conversation.id.toString(), {
    model, cwd: command.cwd, hosts, default_host, connectedHosts: () => environment.hosts(command.cwd, null, command.hosts),
    role: "triage", search, call: (operation) => hostRequests.call(id, environment.route(operation, default_host), signal),
    notify: (task_id, text) => emit(id, { type: "notice", task_id, text }),
  }), toolsets.triage, signal);
}
async function interrupt(id: number): Promise<void> {
  interrupted.add(id);
  if (interrupts.has(id)) return interrupts.get(id);
  hostRequests.cancelRequest(id);
  const conversation = activeConversations.get(id);
  if (conversation === undefined) return;
  const operation = (async () => { await conversation.abort(BACKGROUND_CONTEXT); emit(id, { type: "interrupted" }); })();
  interrupts.set(id, operation); await operation;
}
function observeTaskGraph(
  id: number,
  observer: Observation,
  application: Pick<Application, "tasks" | "sidechats" | "humanlayer">,
  errorMessage: string,
): Promise<() => Promise<void>> {
  return watchTaskGraph(
    application.tasks,
    (graph) => observer.publish({ type: "task_graph", graph }),
    () => failure(id, "internal", errorMessage),
    application.sidechats,
    application.humanlayer,
  );
}

function submitInput(id: number, input: TurnInput, responseId = id): Promise<void> {
  if (!activeCommands.has(id) || ending.has(id)) {
    emit(responseId, { type: "input_rejected", input_id: input.input_id, message: "The turn ended before admission; retry this input." });
    return Promise.resolve();
  }
  const worker = workers.get(id), turn = activeTurns.get(id);
  if (turn !== undefined) turn.admissions += 1;
  const operations = inputControls.get(id) ?? new Set<Promise<void>>(); inputControls.set(id, operations);
  const operation = (async () => {
    validateInput(input.input, input.attachments);
    if (turn !== undefined && !await turn.ready) throw new TaskError("The turn could not start; this input was not accepted");
    const stopping = interrupts.get(id); await stopping;
    if (worker !== undefined) {
      if (worker.controller.signal.aborted) throw new TaskError("This worker is detaching");
      await (await app()).tasks.input(worker.command, input.input, input.input_id, input.mode, input.attachments, input.origin);
    } else {
      if (turn === undefined || !turn.accepting || turn.conversation === undefined) throw new TaskError("The turn has finished; this input was not accepted");
      if (interrupts.get(id) === stopping) {
        interrupts.delete(id); interrupted.delete(id); hostRequests.resumeRequest(id);
      }
      const application = await app();
      const prepared = await application.attachments.input({
        text: input.input,
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
        call: application.executions.get(turn.conversation.id.toString()).call,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        limits: application.tasks.inference.imageLimits(application.executions.model(turn.conversation.id.toString())),
        ...(input.reply_to === undefined ? {} : { replyTo: input.reply_to }),
      });
      const conversation = turn.conversation;
      const submission = await application.attachments.admit(input.attachments, () => {
        if (!turn.accepting || interrupted.has(id) || interrupts.get(id) !== undefined) return undefined;
        return conversation.submit({ type: "input", ...prepared, requestId: input.input_id,
          whenBusy: input.mode === "steer" ? "steer" : "followUp" }, BACKGROUND_CONTEXT);
      });
      if (submission === undefined) throw new TaskError("The turn stopped while attachments were being prepared; this input was not accepted");
      if (!turn.accepting) {
        await turn.conversation.abort(BACKGROUND_CONTEXT);
        throw new TaskError("The turn ended while this input was being saved; its original is retained");
      }
      trackTurnInput(turn, { input_id: input.input_id, submission });
    }
    if (responseId !== id) emit(id, { type: "input_accepted", input_id: input.input_id });
    emit(responseId, { type: "input_accepted", input_id: input.input_id });
  })().catch((error: unknown) => {
    emit(responseId, { type: "input_rejected", input_id: input.input_id,
      message: error instanceof TaskError ? error.message : "Input could not be saved; its draft is retained" });
  }).finally(() => {
    if (turn !== undefined) { turn.admissions -= 1; turn.wake?.(); }
    operations.delete(operation);
  });
  operations.add(operation);
  return operation;
}
async function runConversationTurn(options: {
  id: number;
  kind: "main" | "sidechat";
  conversationId: string;
  sidechat?: SidechatSummary;
  command: Extract<RuntimeCommand, { type: "chat" }>;
  inputMode?: import("./generated/InputMode.js").InputMode;
  reclaimedInput?: Submission;
}): Promise<void> {
  const { id, kind, conversationId, sidechat, command, inputMode, reclaimedInput } = options;
  let submissionAttempted = reclaimedInput !== undefined;
  const turnPromise = enqueueConversationTurn(conversationId, async () => {
    if (interrupted.has(id)) { emit(id, { type: "interrupted" }); return; }
    publishToObservers(conversationId, { type: "conversation_state", working: true });
    if (command.model !== null) await inference.preflight(command.model);
    const application = await app();
    const { harness, tasks, sidechats, environment, executions, toolsets } = application;
    const conversation = kind === "main"
      ? await harness.root(BACKGROUND_CONTEXT)
      : await tasks.conversation(conversationId);
    if (command.model !== null) await inference.configure(conversation, command.model, {});
    let selected = await inference.legacy(conversation, await environment.model(null));
    await inference.preflight(selected);
    const hosts = await environment.hosts(command.cwd, command.origin_host_id, command.hosts);
    const default_host = await environment.defaultHost(hosts);
    activeConversations.set(id, conversation);
    if (interrupted.has(id)) { emit(id, { type: "interrupted" }); return; }
    // Recovered Pi guidance/tools need this owner before they can run.
    // New input joins that work through Pi's steer/follow-up admission;
    // waiting for idle here would make recovery depend on itself.
    const release = executions.bind(conversation.id.toString(), {
      model: selected, cwd: command.cwd, hosts, default_host, origin_host_id: command.origin_host_id,
      ...(kind === "sidechat" ? { role: "sidechat" as const } : {}),
      connectedHosts: () => environment.hosts(command.cwd, command.origin_host_id, command.hosts), search: searchFor(application, id),
      project: () => hostRequests.call(id, command.origin_host_id === null
        ? { type: "project_guidance", cwd: command.cwd }
        : { type: "on_node", host_id: command.origin_host_id, command: { type: "project_guidance", cwd: command.cwd } }),
      call: (operation) => hostRequests.call(id, environment.route(operation, default_host)),
      notify: (task_id, text) => emit(id, { type: "notice", task_id, text }),
    });
    const stop = await activity(harness, conversation, (activity) => emit(id, { type: "activity", activity }),
      (message) => emit(id, { type: "message", message }), (text) => emit(id, { type: "text_delta", text }));
    const turn = activeTurns.get(id);
    try {
      const latestSidechat = kind === "sidechat" ? (await sidechats.get(conversationId)) ?? sidechat : undefined;
      const skipRelated = reclaimedInput !== undefined || latestSidechat?.isolated === true;
      const related = skipRelated ? { matches: [], gaps: [] } : await tasks.find(command.input, [], 8,
        (query, refs, limit) => application.retrieval.snapshot(query, refs, limit), "semantic",
        { includeSidechats: true, excludeConversationId: conversation.id.toString() });
      if (interrupted.has(id)) { await interrupts.get(id); return; }
      const relatedContext = related.matches.length === 0 && related.gaps.length === 0 ? "" : "\n\nRelated saved conversations and retrieval coverage (read and reuse matching work):\n" +
        JSON.stringify(related);
      const baseInstructions = await environment.instructions(command.instructions);
      const roleInstructions = kind === "main"
        ? MAIN_RESPONSE_INSTRUCTIONS
        : latestSidechat === undefined ? "" : sidechatInstructions(latestSidechat);
      selected = await inference.configureCurrent(conversation, selected, {
        instructions: baseInstructions + (roleInstructions.length === 0 ? "" : "\n\n" + roleInstructions) + relatedContext,
        cwd: command.cwd,
        extensions: kind === "main" ? toolsets.main : toolsets.sidechat,
      });
      executions.setModel(conversation.id.toString(), selected);
      if (interrupted.has(id)) { await interrupts.get(id); return; }
      if (turn === undefined) throw new TaskError("The conversation execution owner is unavailable");
      turn.conversation = conversation;
      if (kind === "main") {
        turn.info = { type: "main_ready", ...MAIN_CAPABILITIES, conversation_id: conversation.id.toString(), model: selected, cwd: command.cwd };
      }
      // One owner must retain every saved input for this conversation. Completing
      // the selected input can hand Pi directly to an older queued follow-up.
      await retainTurnInputs(harness, conversation, turn);
      let submission = reclaimedInput;
      if (submission === undefined) {
        const prepared = await application.attachments.input({
          text: command.input,
          ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
          call: executions.get(conversation.id.toString()).call,
          ...(command.origin === undefined ? {} : { origin: command.origin }),
          limits: application.tasks.inference.imageLimits(selected),
          ...(command.reply_to === undefined ? {} : { replyTo: command.reply_to }),
        });
        submission = await application.attachments.admit(command.attachments, () => {
          if (interrupted.has(id)) return undefined;
          submissionAttempted = true;
          return conversation.submit({ type: "input", ...prepared, whenBusy: inputMode === "steer" ? "steer" : "followUp",
            ...(command.input_id === undefined ? {} : { requestId: command.input_id }) }, BACKGROUND_CONTEXT);
        });
      }
      if (submission === undefined) { await interrupts.get(id); return; }
      if (command.input_id !== undefined) {
        if (reclaimedInput === undefined) emit(id, { type: "input_accepted", input_id: command.input_id });
        else for (const event of await reconcileMainInput(conversation, command.input_id, harness) ?? []) emit(id, event);
      }
      trackTurnInput(turn, { submission, ...(command.input_id === undefined ? {} : { input_id: command.input_id }) });
      turn.inputs.sort((left, right) => left.submission.id < right.submission.id ? -1 : left.submission.id > right.submission.id ? 1 : 0);
      turn.start(true);
      const answers = new Set<string>(); let next = 0;
      for (;;) {
        const input = turn.inputs[next];
        if (input === undefined) {
          await retainTurnInputs(harness, conversation, turn);
          if (turn.inputs[next] !== undefined) continue;
          if (turn.admissions === 0) { turn.accepting = false; break; }
          const active = turn;
          await new Promise<void>((resolve) => { active.wake = resolve; }); delete turn.wake; continue;
        }
        next += 1;
        const settled = await input.submission.wait(BACKGROUND_CONTEXT);
        if (settled.type === "input" && settled.status === "unanswered" && settled.reason === "aborted") {
          // The native settlement commit already published its terminal
          // receipt to this owner and every connected observer.
          continue;
        }
        if (settled.type !== "input" || settled.status !== "done") throw new ModelTurnError(await modelFailureMessage(conversation, "The model turn did not complete; its state is retained", harness, settled));
        if (kind === "main") {
          const response = await mainResponse(harness, conversation, settled.entry, settled.answer);
          if (!response.text.trim() || answers.has(response.entry_id)) continue;
          answers.add(response.entry_id);
          emit(id, { type: "answer", conversation_id: conversation.id.toString(), ...response });
        } else {
          const entry = await conversation.commit((tx) => tx.entry(AssistantEntry, settled.answer), BACKGROUND_CONTEXT);
          const text = entry?.model?.flatMap((message) => message.role !== "assistant" ? []
            : message.content.flatMap((part) => part.type === "text" ? [part.text] : [])).join("\n") ?? "";
          await sidechats.touchUpdatedAt(conversationId);
          const entryId = settled.answer.toString();
          if (!text.trim() || answers.has(entryId)) continue;
          answers.add(entryId);
          emit(id, { type: "answer", conversation_id: conversationId, entry_id: entryId, text });
        }
      }
    } catch (error) {
      if (turn !== undefined) {
        turn.accepting = false; await conversation.abort(BACKGROUND_CONTEXT);
      }
      throw error;
    } finally {
      if (turn !== undefined) { turn.accepting = false; turn.start(false); }
      await Promise.allSettled([...(inputControls.get(id) ?? [])]);
      await stop(); release();
    }
  });
  try { await turnPromise; }
  finally {
    // Preflight/attachment failures cannot have submitted this input.
    // Once native submission starts, preserve uncertain outcomes instead
    // of restoring a draft that may already be committed.
    if (!submissionAttempted && command.input_id !== undefined) emit(id, { type: "input_rejected",
      input_id: command.input_id, message: "Input was not submitted; its draft is restored." });
  }
}

async function admitConversationInput(
  id: number,
  application: Application,
  kind: "main" | "sidechat",
  conversation: Conversation,
  input: {
    origin?: InputOrigin;
    input_id: string;
    input: string;
    mode: InputMode;
    context?: import("./generated/MainInputContext.js").MainInputContext;
    attachments?: AttachmentRef[];
    reply_to?: ReplyReference;
  },
  onAccepted?: () => Promise<void>,
): Promise<{ chat?: Extract<RuntimeCommand, { type: "chat" }>; reclaimedInput?: Submission }> {
  const conversationId = conversation.id.toString();
  let reclaimedInput: Submission | undefined;
  const reconciled = await reconcileMainInput(conversation, input.input_id, application.harness);
  if (reconciled !== undefined) {
    for (const event of reconciled) emit(id, event);
    const saved = await conversation.commit((tx) => tx.submissionByRequest(conversation.id, input.input_id), BACKGROUND_CONTEXT);
    if (saved === undefined || saved.type !== "input" || saved.status === "done" || saved.status === "unanswered") return {};
    reclaimedInput = await application.harness.submission(saved.id, BACKGROUND_CONTEXT);
    if (reclaimedInput === undefined) throw new TaskError("The saved input could not be recovered; its original is retained");
  }
  const turnInput: TurnInput = {
    input_id: input.input_id,
    input: input.input,
    mode: input.mode,
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    ...(input.reply_to === undefined ? {} : { reply_to: input.reply_to }),
  };
  const owner = acceptingTurnFor(conversationId);
  if (owner !== undefined) {
    if (reclaimedInput !== undefined) return {};
    await onAccepted?.();
    await submitInput(owner, turnInput, id);
    return {};
  }
  const context = input.context;
  const hosts = await application.environment.hosts(context?.cwd ?? "/", context?.origin_host_id ?? null, context?.hosts ?? []);
  const host = await application.environment.defaultHost(hosts);
  if (host === null) throw new TaskError("The coordinator execution host is offline");
  const admittedOwner = acceptingTurnFor(conversationId);
  if (admittedOwner !== undefined) {
    if (reclaimedInput !== undefined) return {};
    await onAccepted?.();
    await submitInput(admittedOwner, turnInput, id);
    return {};
  }
  await onAccepted?.();
  activeCommands.add(id);
  activeTurns.set(id, conversationTurn(conversationId, kind));
  return {
    chat: {
      type: "chat",
      ...(input.origin === undefined ? {} : { origin: input.origin }),
      input: input.input,
      input_id: input.input_id,
      instructions: context?.instructions ?? "",
      model: null,
      origin_host_id: context?.origin_host_id ?? host.host_id ?? null,
      cwd: context?.cwd ?? host.cwd,
      hosts,
      ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      ...(input.reply_to === undefined ? {} : { reply_to: input.reply_to }),
    },
    ...(reclaimedInput === undefined ? {} : { reclaimedInput }),
  };
}

async function handle(request: RuntimeRequest): Promise<void> {
  const { id } = request;
  let effective = request.command;
  let reclaimedInput: Submission | undefined;
  let sidechatTarget: SidechatSummary | undefined;
  const initial = request.command;
  const inputMode = initial.type === "main_input" || initial.type === "sidechat_input" || initial.type === "conversation_input" ? initial.mode : undefined;
  if (initial.type === "chat" || initial.type === "run_task" || initial.type === "attach_main" || initial.type === "attach_conversation") activeCommands.add(id);
  if (initial.type === "chat") activeTurns.set(id, conversationTurn(ROOT_CONVERSATION_ID.toString(), "main"));
  if (initial.type === "run_task") workers.set(id, { command: initial, controller: new AbortController() });
  try {
    if (effective.type === "conversation_input") {
      if (effective.conversation_id === ROOT_CONVERSATION_ID.toString()) {
        effective = { type: "main_input", ...(effective.origin === undefined ? {} : { origin: effective.origin }), input_id: effective.input_id, input: effective.input, mode: effective.mode,
          ...(effective.context === undefined ? {} : { context: effective.context }), ...(effective.attachments === undefined ? {} : { attachments: effective.attachments }),
          ...(effective.reply_to === undefined ? {} : { reply_to: effective.reply_to }) };
      } else if (await (await app()).sidechats.get(effective.conversation_id) !== undefined) {
        effective = { type: "sidechat_input", ...(effective.origin === undefined ? {} : { origin: effective.origin }), conversation_id: effective.conversation_id, input_id: effective.input_id, input: effective.input, mode: effective.mode,
          ...(effective.context === undefined ? {} : { context: effective.context }), ...(effective.attachments === undefined ? {} : { attachments: effective.attachments }),
          ...(effective.reply_to === undefined ? {} : { reply_to: effective.reply_to }) };
      }
    }
    if (effective.type === "main_input") {
      validateInput(effective.input, effective.attachments);
      const application = await app();
      const root = await application.harness.root(BACKGROUND_CONTEXT);
      const admitted = await admitConversationInput(id, application, "main", root, effective);
      if (admitted.chat === undefined) return;
      effective = admitted.chat;
      reclaimedInput = admitted.reclaimedInput;
    }
    if (effective.type === "sidechat_input") {
      validateInput(effective.input, effective.attachments);
      const application = await app();
      const target = await application.sidechats.require(effective.conversation_id);
      const conversation = await application.tasks.conversation(target.conversation_id);
      const admitted = await admitConversationInput(id, application, "sidechat", conversation, effective, async () => {
        sidechatTarget = (await application.sidechats.unarchiveIfNeeded(target.conversation_id)) ?? target;
        await application.sidechats.touchUpdatedAt(sidechatTarget.conversation_id);
      });
      if (admitted.chat === undefined) return;
      sidechatTarget ??= target;
      effective = admitted.chat;
      reclaimedInput = admitted.reclaimedInput;
    }
    const command = effective;
    switch (command.type) {
      case "attachment": emit(id, { type: "attachment", response: await (await app()).attachments.request(command.request) }); break;
      case "run_background": {
        if (backgroundOwner !== undefined) throw new TaskError("The coordinator already owns background execution");
        backgroundOwner = id;
        backgroundAvailable = true;
        backgroundSources = command.settings.sources;
        for (const ready of backgroundWaiters) ready();
        const stopped = new Promise<void>((resolve) => { stopBackground = resolve; });
        try {
          const application = await app();
          await application.tasks.resumeActors();
          await application.background.start(command.settings);
          admissions.delete(id);
          await stopped;
        } finally {
          backgroundAvailable = false;
          void (await app()).tasks.detachActors();
          backgroundOwner = undefined; stopBackground = undefined;
        }
        break;
      }
      case "sync_jobs": emit(id, { type: "jobs_synced", report: await (await app()).background.syncJobs(command.jobs) }); break;
      case "job_status": emit(id, { type: "job_status", status: await (await app()).background.status() }); break;
      case "list_jobs": emit(id, { type: "scheduled_jobs", jobs: await (await app()).background.listJobs() }); break;
      case "read_job": emit(id, { type: "scheduled_job", job: await (await app()).background.getJob(command.job_id) }); break;
      case "retry_job": emit(id, { type: "scheduled_job", job: await (await app()).background.retryJob(command.job_id) }); break;
      case "run_job": emit(id, { type: "job_run", run: await (await app()).background.runJob(command) }); break;
      case "configure_coordinator": {
        const application = await app();
        application.taskBudget.configure(command.bootstrap.task_budget);
        await application.startup.run("environment_configure", () => application.environment.configure(command.bootstrap));
        const releaseAfter = command.bootstrap.observer_release_after_seconds;
        if (releaseAfter !== undefined) application.tasks.useObserverReleaseAfter(releaseAfter * 1000);
        emit(id, { type: "configured" }); break;
      }
      case "register_node": {
        const application = await app();
        await application.startup.run("node_registration", () => application.environment.register(command.node));
        emit(id, { type: "node_registered", host_id: command.node.host_id }); break;
      }
      case "set_connected_nodes": {
        const { environment, tasks } = await app();
        const arrived = new Set(command.host_ids.filter((hostId) => !environment.isConnected(hostId)));
        environment.setConnected(command.host_ids); emit(id, { type: "configured" });
        if (arrived.size > 0) void tasks.resumeActors(arrived).catch(() => {});
        break;
      }
      case "environment": emit(id, await (await app()).environment.environment(command.telemetry ? (operation) => hostRequests.call(id, operation) : undefined)); break;
      case "login": {
        try {
          emit(id, { type: "auth_status", status: await auth.login((url) => {
            activeLoginRequestId = id;
            emit(id, { type: "authorization_url", url });
          }, AbortSignal.timeout(180_000)) });
        } finally { if (activeLoginRequestId === id) activeLoginRequestId = undefined; }
        break;
      }
      case "status": emit(id, { type: "auth_status", status: await auth.status() }); break;
      case "conversation_usage": {
        const application = await app();
        emit(id, { type: "conversation_usage", usage: await conversationUsage(application.harness,
          command.conversation_id, await application.telemetry.status()) });
        break;
      }
      case "compact_conversation": {
        const application = await app();
        const native = nativeConversationId(command.conversation_id);
        const conversation = await application.harness.conversation(native, BACKGROUND_CONTEXT);
        if (conversation === undefined) throw new TaskError("The saved conversation is unavailable");
        const taskId = await conversation.compact(command.instructions ?? undefined, BACKGROUND_CONTEXT);
        const settled = await application.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
        if (settled.state.outcome.status !== "completed") {
          throw new TaskError("Context compaction did not complete; saved history is retained");
        }
        let entryId = settled.state.outcome.result.entryId?.toString();
        const submissionId = settled.state.outcome.result.submissionId;
        if (entryId === undefined && submissionId !== undefined) {
          const submission = await application.harness.submission(submissionId, BACKGROUND_CONTEXT);
          if (submission !== undefined) {
            // An aborted/failed run leaves queued writes waiting until the next boundary.
            while (true) {
              const status = await submission.status(BACKGROUND_CONTEXT);
              if (status.status !== "queued") break;
              const run = (await application.harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT))?.run;
              if (run !== undefined) await application.harness.waitForTask(run.taskId, BACKGROUND_CONTEXT);
              else await conversation.submit({ type: "write", entry: { kind: "agent.inbox_boundary", model: [] } }, BACKGROUND_CONTEXT);
            }
            const placed = await submission.wait(BACKGROUND_CONTEXT);
            if (placed.status === "unanswered") {
              throw new TaskError(`Context compaction could not be placed (${placed.reason}); saved history is retained`);
            }
            if (placed.status === "done" && placed.entry !== undefined) entryId = placed.entry.toString();
          }
        }
        emit(id, {
          type: "conversation_compacted",
          conversation_id: command.conversation_id,
          compacted: entryId !== undefined,
          ...(entryId === undefined ? {} : { entry_id: entryId }),
        });
        break;
      }
      case "usage": {
        if (command.provider !== "openai") {
          emit(id, { type: "usage", usage: { state: "unavailable", reason: "unsupported_provider" } }); break;
        }
        try {
          const status = await auth.status();
          if (status.state === "signed_out") {
            emit(id, { type: "usage", usage: { state: "unavailable", reason: "not_signed_in" } }); break;
          }
          const email = status.account?.email;
          if (email === undefined || email === null || email.trim().length === 0) {
            emit(id, { type: "usage", usage: { state: "unavailable", reason: "identity_unavailable" } }); break;
          }
          const result = await hostRequests.call(id, { type: "read_usage", expected_email: email });
          emit(id, { type: "usage", usage: result.type === "usage" ? result.usage : { state: "unavailable", reason: "read_failed" } });
        } catch { emit(id, { type: "usage", usage: { state: "unavailable", reason: "read_failed" } }); }
        break;
      }
      case "conversation_settings": {
        const application = await app();
        const settings = await conversationSettings(application.tasks, application.environment, command, application.sidechats);
        if (command.change !== null) {
          application.executions.setModel(settings.conversation_id, settings.model);
          const update = { type: "conversation_settings", settings: { ...settings, catalog: [] } } satisfies RuntimeEventKind;
          let ownerPublished = false;
          for (const [request, conversation] of activeConversations) {
            if (conversation.id.toString() === settings.conversation_id && !ending.has(request)) {
              emit(request, update);
              const turn = activeTurns.get(request);
              ownerPublished ||= turn !== undefined && turn.conversationId === settings.conversation_id;
            }
          }
          // A CLI can change settings while phones only observe the idle conversation.
          // The active turn owner already mirrors to them; never publish twice.
          if (!ownerPublished) publishToObservers(settings.conversation_id, update);
        }
        emit(id, { type: "conversation_settings", settings }); break;
      }
      case "goal": {
        const { goals } = await app();
        emit(id, { type: "goal", status: await goals.handle(command, (operation) => hostRequests.call(id, operation)) });
        break;
      }
      case "logout":
        await auth.logout();
        emit(id, { type: "auth_status", status: await auth.status() });
        break;
      case "feedback": {
        const application = await app();
        const root = await application.harness.root(BACKGROUND_CONTEXT);
        const context = { ...command.context, model: command.context.model ?? application.executions.model(root.id.toString()) ??
          await application.environment.model(null) };
        const refs = await application.attachments.resolve(command.context.attachments);
        const bundle = await application.feedback.capture(command.description, { ...context, attachments: refs }, command.input_id);
        await application.attachments.retain(bundle.context.attachments);
        if (command.input_id !== undefined) emit(id, { type: "input_accepted", input_id: command.input_id });
        const receipt = await application.repairs.dispatch(bundle, (operation) => hostRequests.call(id, operation));
        emit(id, { type: "feedback_ready", receipt, ...(command.input_id === undefined ? {} : { input_id: command.input_id }) }); break;
      }
      case "read_feedback": emit(id, { type: "feedback", bundle: await (await app()).feedback.read(command.id) }); break;
      case "import_codex": {
        const application = await app(); const available = await application.environment.environment();
        const selected = command.embedding_host?.normalize("NFKC").trim().toLocaleLowerCase();
        const embeddingHost = selected === undefined ? undefined : available.nodes.find((node) =>
          node.host_id.toLocaleLowerCase() === selected || node.name.normalize("NFKC").trim().toLocaleLowerCase() === selected);
        if (selected !== undefined && embeddingHost === undefined) throw new EnvironmentError("Choose a registered embedding host by name or ID.");
        const call: HostCall = (operation) => hostRequests.call(id, operation);
        const indexCall: HostCall = async (operation) => {
          if (operation.type !== "embed" || embeddingHost === undefined || !application.environment.isConnected(embeddingHost.host_id)) return call(operation);
          const result = await call({ type: "on_node", host_id: embeddingHost.host_id, command: operation });
          // Embedding is pure compute. A failed worker reply can be retried
          // locally; returned vectors still undergo normal index validation.
          return result.type === "failed" ? call(operation) : result;
        };
        await application.imports.codex(available.nodes, available.online_host_ids, command.hosts,
          call, (progress) => emit(id, { type: "import_progress", progress }),
          () => application.retrieval.sync(indexCall, true));
        break;
      }
      case "import_chatgpt": {
        const application = await app();
        const call: HostCall = (operation) => hostRequests.call(id, operation);
        await application.imports.chatgpt(command.package, call, (progress) => emit(id, { type: "import_progress", progress }),
          () => application.retrieval.sync(call, true));
        break;
      }
      case "import_status":
        for (const progress of await (await app()).imports.statuses()) emit(id, { type: "import_progress", progress });
        break;
      case "retry_history_index": emit(id, { type: "job_status", status: await (await app()).background.retryHistoryIndex() }); break;
      case "notifications": emit(id, { type: "notifications", status: await (await app()).notifications.request(command.request) }); break;
      case "task_input": {
        const application = await app();
        const task = await application.tasks.get(command.task_id);
        await conversationViews.input({ type: "conversation_input", conversation_id: task.conversation_id,
          input_id: command.input_id, input: command.input, mode: command.mode, ...(command.origin === undefined ? {} : { origin: command.origin }) },
        (operation) => hostRequests.call(id, operation), (event) => emit(id, event),
        command.sender_conversation_id === undefined ? undefined : await application.executions.sender(application.tasks, command.sender_conversation_id));
        break;
      }
      case "annotate_transcript": {
        const application = await app();
        const conversation = await application.tasks.conversation(command.conversation_id);
        const entries = await annotateTranscript(application.harness, conversation, command.entries);
        emit(id, { type: "transcript_annotated", conversation_id: command.conversation_id, entries });
        break;
      }
      case "search_history": {
        const application = await app();
        const result = await application.tasks.find(command.query, [], command.limit, searchFor(application, id), command.mode);
        emit(id, { type: "saved_matches", ...result }); break;
      }
      case "read_conversation": {
        const application = await app();
        for (const frame of await history(await application.tasks.conversation(command.conversation_id), command.cursor, application.histories, application.actions)) emit(id, frame);
        break;
      }
      case "list_conversations": {
        emit(id, { type: "conversations", ...await (await app()).catalog.list(command.query, command.cursor, command.limit) }); break;
      }
      case "list_sidechats": {
        emit(id, { type: "sidechats", items: await (await app()).sidechats.list(command.include_archived) }); break;
      }
      case "create_sidechat": {
        emit(id, { type: "sidechat", sidechat: await (await app()).sidechats.create(command) }); break;
      }
      case "update_sidechat": {
        emit(id, { type: "sidechat", sidechat: await (await app()).sidechats.update(command) }); break;
      }
      case "observe_sidechat": {
        const observation = new Observation((event) => writeEvent(id, event));
        const observerEntry = { conversationId: command.conversation_id, observation };
        sidechatObservers.set(id, observerEntry);
        let stopNotices: (() => void) | undefined;
        let workingWatch: WorkingWatch | undefined;
        try {
          const application = await app();
          if (observation.closed) break;
          const summary = await application.sidechats.require(command.conversation_id);
          observerEntry.conversationId = summary.conversation_id;
          if (observation.closed) break;
          const conversation = await application.tasks.conversation(summary.conversation_id);
          if (observation.closed) break;
          stopNotices = await watchMainNotices(application.harness, conversation, (event) => observation.publish(event), application.actions);
          workingWatch = await watchConversationWorking(
            application.harness,
            conversation,
            () => liveTurnFor(summary.conversation_id) !== undefined,
            (event) => observation.publish(event),
          );
          const initialWork = await inspectMainWork(application.harness, conversation);
          const working = initialWork.type !== "idle" || liveTurnFor(summary.conversation_id) !== undefined;
          observation.snapshot({
            type: "sidechat_ready",
            ...INPUT_ORIGIN_CAPABILITIES,
            conversation_settings: true,
            conversation_id: summary.conversation_id,
            sidechat: summary,
            model: await inference.legacy(conversation, await application.environment.model(null)),
            cwd: "",
            working,
          });
          const receiptWork = command.input_ids.length === 0 ? undefined : initialWork;
          for (const input_id of command.input_ids) {
            if (observation.closed) break;
            for (const event of await reconcileMainInput(conversation, input_id, application.harness, receiptWork) ?? []) observation.snapshot(event);
          }
          if (observation.closed) break;
          for (const frame of await history(conversation, null, application.histories, application.actions)) observation.snapshot(frame);
          if (!observation.open()) break;
          const work = await inspectMainWork(application.harness, conversation);
          if (work.type === "blocked") failure(id, "invalid_request", "Side chat paused. Worker/runtime update required before it can resume.");
          else if (work.type === "idle" && !workingWatch.isRunning() && liveTurnFor(summary.conversation_id) === undefined) emit(id, { type: "worker_idle" });
          await observation.finished;
        } finally {
          observation.close();
          try { workingWatch?.close(); }
          finally {
            try { stopNotices?.(); }
            finally { sidechatObservers.delete(id); }
          }
        }
        break;
      }
      case "attach_conversation": {
        if (command.action_cards === true) cardSubscribers.add(id);
        try { await conversationViews.attach(id, command.conversation_id, (event) => writeEvent(id, event), command.input_ids ?? []); }
        finally { cardSubscribers.delete(id); }
        break;
      }
      case "conversation_input": {
        await conversationViews.input(command, (operation) => hostRequests.call(id, operation), (event) => emit(id, event)); break;
      }
      case "conversation_interrupt": {
        const { tasks, sidechats } = await app();
        const resolvedSidechat = await sidechats.resolve(command.conversation_id);
        const resolvedId = resolvedSidechat?.conversation_id ?? command.conversation_id;
        const conversation = await tasks.conversation(resolvedId);
        const actor = await tasks.findOwner(resolvedId);
        if (actor !== undefined && await tasks.stop({ task_id: actor.task.id, ...(actor.agent === undefined ? {} : { agent_id: actor.agent.id }) })) {
          emit(id, { type: "interrupted" }); break;
        }
        const owner = liveTurnFor(resolvedId)?.[0];
        if (owner === undefined) await conversation.abort(BACKGROUND_CONTEXT);
        else await interrupt(owner);
        emit(id, { type: "interrupted" }); break;
      }
      case "open_conversation": {
        const application = await app(); const { tasks, environment } = application;
        const imported = await tasks.saved(command.conversation_id);
        let task = (await tasks.list()).find((task) => task.conversation_id === command.conversation_id);
        if (task === undefined && imported !== undefined) task = await tasks.adopt(command.conversation_id, {
          id: randomUUID(), outcome: "Continue this historical conversation", evidence: await tasks.readConversation(command.conversation_id, 24_000), model: await environment.model(null),
        });
        if (task === undefined) throw new TaskError("This conversation has no task; run beep-boop chat for the main conversation");
        const hosts = await environment.hosts("/", null, []);
        const host = "binding" in task.worker ? await tasks.workerHost(task.id)
          : command.host === null ? await environment.defaultHost(hosts)
          : hosts.find((host) => host.name === command.host || host.host_id === command.host);
        if (host === null || host === undefined) throw new TaskError("Choose an online execution host");
        const opened = await tasks.dispatch(task.id, host, (operation) => hostRequests.call(id, operation));
        if (!tasks.isBackgroundTask(opened) && opened.worker.state !== "bound") throw new TaskError("Rex session allocation is unconfirmed; saved history is retained");
        emit(id, { type: "notice", task_id: task.id, text: `Opened ${task.title}` }); break;
      }
      case "list_tasks": emit(id, { type: "tasks", tasks: await (await app()).tasks.list() }); break;
      case "read_task_graph": {
        const application = await app();
        emit(id, { type: "task_graph", graph: await readTaskGraph(application.tasks, application.sidechats, application.humanlayer) }); break;
      }
      case "watch_task_graph": {
        const observer = new Observation((event) => writeEvent(id, event));
        taskGraphObservers.set(id, observer);
        let stopGraph: (() => Promise<void>) | undefined;
        try {
          const application = await app();
          if (observer.closed) break;
          stopGraph = await observeTaskGraph(
            id,
            observer,
            application,
            "Active work updates could not be read; run `tasks graph` to inspect current work.",
          );
          if (!observer.open()) break;
          await observer.finished;
        } finally {
          observer.close();
          try { await stopGraph?.(); }
          finally { taskGraphObservers.delete(id); }
        }
        break;
      }
      case "list_resources": emit(id, { type: "resources", resources: await (await app()).resources.list() }); break;
      case "resolve_action_card": {
        // A tap: the person decided on the card itself, so no model turn runs. No origin is no one, and resolves nothing.
        const { actions, harness } = await app();
        let resolution;
        try {
          resolution = await actions.resolve(command.audit_id, command.decision, { origin: command.origin ?? null, confirmation: { kind: "tap" } });
        } catch (error) {
          if (error instanceof HumanLayerError) throw new TaskError(error.message);
          throw error;
        }
        if (resolution.status === "refused") throw new TaskError(resolution.message);
        const card = actionCard(resolution.record), notice = resolution.record.notice;
        const message = card === undefined || notice === undefined ? undefined : await cardMessage(harness, notice, card);
        if (message === undefined) throw new TaskError("The card was decided, but its notice could not be read");
        emit(id, { type: "message", message });
        break;
      }
      case "collect_resources": emit(id, { type: "resources", resources: await (await app()).resources.collect(command.host_id, (operation) => hostRequests.call(id, operation)) }); break;
      case "search_tasks": emit(id, { type: "tasks", tasks: await (await app()).tasks.search(command.query) }); break;
      case "read_task": {
        const { tasks } = await app();
        emit(id, { type: "task", task: await tasks.get(command.task_id), history: await tasks.history(command.task_id) });
        break;
      }
      case "read_history":
      case "read_tool_details": {
        const { harness, tasks, histories, actions } = await app();
        const taskId = command.task_id ?? null, agentId = command.agent_id ?? null;
        if (taskId === null && agentId !== null) throw new TaskError("Choose a task for agent history");
        const directConversationId = command.type === "read_tool_details" ? command.conversation_id : undefined;
        const task = taskId === null ? undefined : await tasks.get(taskId);
        const conversation = directConversationId !== undefined && task === undefined
          ? await tasks.conversation(directConversationId)
          : task === undefined ? await harness.root(BACKGROUND_CONTEXT)
          : await tasks.conversation(agentId === null ? task.conversation_id
            : task.agents.find((agent) => agent.id === agentId)?.conversation_id ?? "");
        if (command.type === "read_history") for (const frame of await history(conversation, command.cursor, histories, actions)) emit(id, frame);
        else emit(id, { type: "tool_details", details: await toolDetails(conversation, command.entry_id, command.call_id, histories) });
        break;
      }
      case "revoke_allocation": {
        const { tasks } = await app();
        const task = await tasks.revokeAllocation(command.task_id, command.allocation_id, command.agent_id);
        emit(id, { type: "task", task, history: await tasks.history(command.task_id) });
        break;
      }
      case "transfer_task": {
        const { tasks } = await app();
        const task = await tasks.transferTask(command.task_id, command.host, (operation) => hostRequests.call(id, operation), command.cwd);
        emit(id, { type: "task", task, history: await tasks.history(command.task_id) });
        break;
      }
      case "source_states": emit(id, { type: "sources", sources: await (await app()).sources.states() }); break;
      case "ingest_source": {
        const result = await (await app()).sources.admit(command.batch, command.expected_checkpoint);
        emit(id, { type: "source_admitted", ...result });
        break;
      }
      case "triage_sources": {
        const application = await app();
        await triageSources(application, id, command);
        emit(id, { type: "sources", sources: await application.sources.states() });
        break;
      }
      case "run_task": {
        const application = await app();
        const { tasks, executions, serviceExecution, histories } = application;
        let stop: (() => Promise<void>) | undefined;
        try {
        const worker = workers.get(id);
        if (worker === undefined) throw new TaskError("This worker's request has ended");
        const configured = async (conversation: Conversation, title: string) => {
          emit(id, { type: "task_ready", conversation_id: conversation.id.toString(), title });
          const model = executions.model(conversation.id.toString());
          if (model === undefined) throw new TaskError("The worker execution model is unavailable");
          emit(id, { type: "conversation_settings", settings: { conversation_id: conversation.id.toString(),
            task_id: command.task_id, agent_id: command.agent_id ?? null, model, catalog: [] } });
        };
        const answer = await tasks.run(command, serviceExecution.bind, serviceExecution.extensions(command.agent_id),
        serviceExecution.call, serviceExecution.prepare, command.interactive !== true ? undefined : {
          signal: worker.controller.signal,
          async ready(conversation, title) {
            activeConversations.set(id, conversation);
            await configured(conversation, title);
            for (const frame of await history(conversation, null, histories)) emit(id, frame);
            stop = await activity(tasks.session, conversation, (activity) => emit(id, { type: "activity", activity }),
              (message) => emit(id, { type: "message", message }));
          },
          configured,
          answer(conversation_id, text, entry_id) { emit(id, { type: "answer", conversation_id, text, ...(entry_id === undefined ? {} : { entry_id }) }); },
          idle() { emit(id, { type: "worker_idle" }); },
          working() { emit(id, { type: "conversation_state", working: true }); },
          interrupted() { emit(id, { type: "interrupted" }); },
        });
        if (command.interactive !== true) emit(id, { type: "answer", ...answer });
        } finally { await stop?.(); }
        break;
      }
      case "main_interrupt": {
        const owner = liveTurnFor(ROOT_CONVERSATION_ID.toString())?.[0];
        if (owner !== undefined) await interrupt(owner);
        break;
      }
      case "main_feedback": {
        const application = await app();
        const root = await application.harness.root(BACKGROUND_CONTEXT);
        const host = await application.environment.defaultHost(await application.environment.hosts("/", null, []));
        if (host?.host_id === undefined || host.host_id === null) throw new TaskError("The coordinator execution host is offline");
        const refs = await application.attachments.resolve(command.attachments);
        const bundle = await application.feedback.capture(command.description, { attachments: refs, origin_host_id: host.host_id,
          cwd: host.cwd, conversation_id: root.id.toString(), task_id: null, agent_id: null,
          model: application.executions.model(root.id.toString()) ?? await application.environment.model(null),
          binding: null, draft: "", queued_inputs: [], client_errors: [] }, command.input_id);
        await application.attachments.retain(bundle.context.attachments);
        if (command.input_id !== undefined) emit(id, { type: "input_accepted", input_id: command.input_id });
        const receipt = await application.repairs.dispatch(bundle, (operation) => hostRequests.call(id, operation));
        emit(id, { type: "feedback_ready", receipt, ...(command.input_id === undefined ? {} : { input_id: command.input_id }) }); break;
      }
      case "observe_main": {
        const observer = new Observation((event) => writeEvent(id, event));
        mainObservers.set(id, observer);
        if (command.action_cards === true) cardSubscribers.add(id);
        let stopNotices: (() => void) | undefined;
        let workingWatch: WorkingWatch | undefined;
        let stopSources: (() => Promise<void>) | undefined;
        let stopTaskGraph: (() => Promise<void>) | undefined;
        try {
          const application = await app();
          if (observer.closed) break;
          const root = await application.harness.root(BACKGROUND_CONTEXT);
          if (observer.closed) break;
          stopNotices = await watchMainNotices(application.harness, root, (event) => observer.publish(event), application.actions);
          workingWatch = await watchConversationWorking(
            application.harness,
            root,
            () => liveTurnFor(ROOT_CONVERSATION_ID.toString()) !== undefined,
            (event) => observer.publish(event),
          );
          observer.snapshot({ type: "main_ready", ...MAIN_CAPABILITIES,
            conversation_id: root.id.toString(), model: await inference.legacy(root, await application.environment.model(null)), cwd: "" });
          // Reconcile optimistic rows before history exposes their saved copies.
          // Page completion makes native clients ready, so receipts must precede it.
          const receiptWork = command.input_ids.length === 0 ? undefined : await inspectMainWork(application.harness, root);
          for (const input_id of command.input_ids) {
            if (observer.closed) break;
            for (const event of await reconcileMainInput(root, input_id, application.harness, receiptWork) ?? []) observer.snapshot(event);
          }
          if (observer.closed) break;
          for (const frame of await history(root, null, application.histories, application.actions)) observer.snapshot(frame);
          if (observer.closed) break;
          if (command.task_graph === true) {
            stopTaskGraph = await observeTaskGraph(
              id,
              observer,
              application,
              "Active work updates could not be read; inspect current work.",
            );
          }
          if (!observer.open()) break;
          stopSources = await application.sources.watchStates((sources) => observer.publish({ type: "sources", sources }),
            () => failure(id, "internal", "Integration status could not be read. Reconnect to check source coverage."));
          // Native work outlives its transport owner. Publish a blocked run only
          // after history makes the observer ready, so it stays connected.
          const work = await inspectMainWork(application.harness, root);
          if (work.type === "blocked") failure(id, "invalid_request", "Main conversation paused. Worker/runtime update required before it can resume.");
          else if (work.type === "idle" && !workingWatch.isRunning() && liveTurnFor(ROOT_CONVERSATION_ID.toString()) === undefined) emit(id, { type: "worker_idle" });
          await observer.finished;
        } finally {
          observer.close();
          try { await stopSources?.(); }
          finally {
            try { await stopTaskGraph?.(); }
            finally {
              try { workingWatch?.close(); }
              finally { stopNotices?.(); mainObservers.delete(id); cardSubscribers.delete(id); }
            }
          }
        }
        break;
      }
      case "attach_main": {
        const application = await app();
        const snapshot = async () => {
          const root = await application.harness.root(BACKGROUND_CONTEXT);
          for (const frame of await history(root, null, application.histories, application.actions)) emit(id, frame);
        };
        const [owner, turn] = liveTurnFor(ROOT_CONVERSATION_ID.toString()) ?? [];
        if (owner === undefined || turn === undefined) { await snapshot(); break; }
        let finish = () => {};
        const finished = new Promise<void>((resolve) => { finish = resolve; });
        const view = { owner, live: false, finish }; mainViews.set(id, view);
        try {
          if (!await Promise.race([turn.ready, finished.then(() => false)]) || !activeTurns.has(owner)) { await snapshot(); break; }
          if (turn.info !== undefined) {
            const current = application.executions.model(turn.info.conversation_id);
            emit(id, { ...turn.info, model: current ?? turn.info.model });
            view.live = true;
          }
          await finished;
        } finally { mainViews.delete(id); }
        break;
      }
      case "chat": {
        await runConversationTurn({
          id,
          kind: sidechatTarget === undefined ? "main" : "sidechat",
          conversationId: sidechatTarget?.conversation_id ?? ROOT_CONVERSATION_ID.toString(),
          ...(sidechatTarget === undefined ? {} : { sidechat: sidechatTarget }),
          command,
          ...(inputMode === undefined ? {} : { inputMode }),
          ...(reclaimedInput === undefined ? {} : { reclaimedInput }),
        });
        break;
      }
      case "host_reply": break;
      default: throw new TaskError("This request is handled by the coordinator");
    }
  } catch (error) {
    if (interrupted.has(id)) {
      const stopping = interrupts.get(id);
      if (stopping === undefined) emit(id, { type: "interrupted" });
      else await stopping.catch(() => failure(id, "internal", "Interruption could not be confirmed; inspect current work"));
    }
    else if (error instanceof TaskError || error instanceof ModelError || error instanceof EnvironmentError || error instanceof AttachmentError || error instanceof NotificationError || error instanceof TranscriptAnnotationError) failure(id, "invalid_request", error.message);
    else emit(id, errorEvent(error));
  } finally {
    ending.add(id);
    const turn = activeTurns.get(id); if (turn !== undefined) { turn.accepting = false; turn.start(false); }
    await Promise.allSettled([...(inputControls.get(id) ?? [])]); inputControls.delete(id);
    await interrupts.get(id)?.catch(() => {});
    activeCommands.delete(id); activeConversations.delete(id); interrupted.delete(id); interrupts.delete(id);
    workers.delete(id);
    hostRequests.finish(id);
    emit(id, { type: "done" });
    activeTurns.delete(id);
    ending.delete(id);
  }
}

const pending = new Set<Promise<void>>();
try {
  for await (const line of protocolLines(process.stdin)) {
    let request: unknown;
    try { request = JSON.parse(line); } catch {
      failure(0, "invalid_request", "Invalid protocol frame"); emit(0, { type: "done" }); continue;
    }
    if (!validRequest(request)) {
      const reply = invalidHostReply(request, VERSION);
      if (reply !== undefined) {
        hostRequests.reply(reply.id, reply.command.call_id, reply.command.result);
        continue;
      }
      failure(0, "invalid_request", "Invalid protocol frame"); emit(0, { type: "done" }); continue;
    }
    if (request.version !== VERSION) {
      failure(request.id, "invalid_request", "Unsupported protocol version"); emit(request.id, { type: "done" }); continue;
    }
    if (request.command.type === "detach_main") {
      mainViews.get(request.id)?.finish();
      mainObservers.get(request.id)?.close();
      continue;
    }
    if (request.command.type === "detach_task_graph") {
      taskGraphObservers.get(request.id)?.close();
      continue;
    }
    if (request.command.type === "detach_sidechat") {
      sidechatObservers.get(request.id)?.observation.close();
      continue;
    }
    if (request.command.type === "detach_conversation") { conversationViews.detach(request.id); continue; }
    if (request.command.type === "interrupt") {
      // Done may already be buffered while Rust still owns the request and sends its last control.
      if (!activeCommands.has(request.id)) continue;
      const worker = workers.get(request.id);
      if (worker !== undefined) {
        const { task_id, agent_id } = worker.command;
        void app().then(({ tasks }) => tasks.stop({ task_id, ...(agent_id === undefined ? {} : { agent_id }) })).then((stopped) => {
          if (!stopped && activeCommands.has(request.id)) emit(request.id, { type: "interrupted" });
        }, () => {
          if (activeCommands.has(request.id)) failure(request.id, "internal", "Interruption could not be confirmed; inspect current work");
        });
        continue;
      }
      void interrupt(mainViews.get(request.id)?.owner ?? request.id).catch(() => {
        if (activeCommands.has(request.id)) failure(request.id, "internal", "Interruption could not be confirmed; inspect current work");
      });
      continue;
    }
    if (request.command.type === "submit_input") {
      submitInput(mainViews.get(request.id)?.owner ?? request.id, {
        input_id: request.command.input_id,
        input: request.command.input,
        mode: request.command.mode,
        ...(request.command.origin === undefined ? {} : { origin: request.command.origin }),
        ...(request.command.attachments === undefined ? {} : { attachments: request.command.attachments }),
      });
      continue;
    }
    if (request.command.type === "host_reply") {
      hostRequests.reply(request.id, request.command.call_id, request.command.result);
      continue;
    }
    if (request.command.type === "oauth_callback") {
      if (activeLoginRequestId === request.id) auth.forwardCallback(request.command.target);
      continue;
    }
    if (request.command.type === "worker_input" || request.command.type === "detach_worker") {
      const worker = workers.get(request.id);
      if (worker === undefined) continue;
      if (request.command.type === "detach_worker") worker.controller.abort();
      else {
        const { input, input_id } = request.command;
        try {
          if (worker.controller.signal.aborted) throw new TaskError("This worker is detaching");
          await (await app()).tasks.input(worker.command, input, input_id, undefined, request.command.attachments);
        } catch (error) {
          emit(request.id, { type: "input_rejected", input_id,
            message: error instanceof TaskError ? error.message : "Input could not be saved; its previous history is retained" });
        }
      }
      continue;
    }
    if (admissions.size >= 64) {
      failure(request.id, "coordinator_unavailable", "The coordinator is admitting other requests; retry shortly"); emit(request.id, { type: "done" }); continue;
    }
    admissions.add(request.id);
    const operation = handle(request).finally(() => pending.delete(operation));
    pending.add(operation);
  }
  const opened = application === undefined ? undefined : await application.catch(() => undefined);
  if (opened !== undefined) void opened.tasks.detachActors();
  if (backgroundOwner !== undefined) hostRequests.finish(backgroundOwner);
  stopBackground?.();
  conversationViews.close();
  for (const observer of mainObservers.values()) observer.close();
  for (const observer of taskGraphObservers.values()) observer.close();
  for (const observer of sidechatObservers.values()) observer.observation.close();
  for (const worker of workers.values()) worker.controller.abort();
  await Promise.allSettled(pending);
} finally {
  try {
    if (application !== undefined) {
      const opened = await application.catch(() => undefined);
      if (opened !== undefined) {
        opened.notifications.close(); opened.humanlayer?.close(); opened.stopInputDelivery();
        try {
          void opened.tasks.detachActors();
          await opened.harness.close(BACKGROUND_CONTEXT);
          await opened.tasks.detachActors();
          await opened.discovery.close();
          await opened.rexTools?.close();
          await opened.retrieval.close();
        }
        finally { await opened.telemetry.close(); }
      }
    }
  } finally { closed.abort(); }
}
