import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, type ConversationId, type Cursor, type DocumentRecord, type JsonObject, type Page, type Storage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { CodingAssignment } from "../generated/CodingAssignment.js";
import type { CodingChange } from "../generated/CodingChange.js";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingHoldReason } from "../generated/CodingHoldReason.js";
import type { CodingLink } from "../generated/CodingLink.js";
import type { CodingMember } from "../generated/CodingMember.js";
import type { CodingOperation } from "../generated/CodingOperation.js";
import type { CodingParent } from "../generated/CodingParent.js";
import type { CodingRecovery } from "../generated/CodingRecovery.js";
import type { CodingRecoveryHold } from "../generated/CodingRecoveryHold.js";
import { PartitionedRecords } from "../partitioned-records.js";
import { nativeConversationId } from "../tasks.js";
import { codingTaskId } from "./admission.js";
import { checkIntake, claimLink, factGeneration, holderFor, leadIndex } from "./changes.js";
import { bindingMatches } from "./operations.js";
import { currentWriterRecords, writerHistoryMatches, writerOperation } from "./writer.js";
import { publicationBound } from "./publication.js";
import { answerBindingMatches, answerOperation, episodeId, nativeQuestion, noticeRequest, ownsParent } from "./decision-state.js";
import { codingChanged, codingRevision } from "./facts.js";
import { completedHandoff, linkedHandoff } from "./handoff.js";
import { checkProofHistory } from "./proofs.js";
import { checkResolution } from "./resolution.js";
import { codingAssignments, codingClaims, codingDigest, CodingError, codingOpen, codingOperations, isReleased, operationKey, parseCoding, quotaPrefix, type ReconcileTask } from "./records.js";
import { checkQuotaClaim, quotaSubjectDigest } from "./quota.js";
import { checkScopeClaim, claimKey, conflicts } from "./scopes.js";
import { installCodingSupervisor } from "./supervisor.js";
import { transferHistoryMatches } from "./transfer.js";
import { verifiedWriterKeys } from "./writer-exit.js";

type Hold = (reason: CodingHoldReason, ...subject: unknown[]) => void;
type Parent = { parent: CodingParent; conversationId: ConversationId; task: JsonObject };
type Supervisor = NonNullable<Awaited<ReturnType<Storage["task"]>>>;
const taskRecords = new PartitionedRecords<JsonObject>("agent.task");
const digest = /^[0-9a-f]{64}$/u;

async function* scan<T extends { id: number }>(load: (cursor?: Cursor) => Promise<Page<T, Cursor>>) {
  let cursor: Cursor | undefined, previous = 0;
  do {
    const page = await load(cursor);
    for (const item of page.items) {
      if (!Number.isSafeInteger(item.id) || item.id <= previous) throw new CodingError("Invalid storage scan order");
      previous = item.id;
      yield item;
    }
    cursor = page.next;
    if (cursor && !page.items.length) throw new CodingError("Empty storage continuation");
  } while (cursor);
}

async function inventory(storage: Storage, hold: Hold) {
  const documents = new Map<string, DocumentRecord[]>();
  for await (const record of scan(cursor => storage.scanDocuments({ scope: { kind: "session" }, at: "current" }, 128, cursor, context))) {
    if (!record.kind.startsWith("agent.coding.") && !record.kind.startsWith("agent.task.") && record.kind !== "agent.tasks") continue;
    const group = documents.get(record.kind) ?? [];
    group.push(record);
    documents.set(record.kind, group);
  }
  async function* read({ kind, version, family }: { kind: string; version: number; family?: true }) {
    const group = documents.get(kind) ?? [];
    documents.delete(kind);
    const keys = new Set<string | undefined>();
    for (const record of group) {
      if (record.scope.kind !== "session" || (family ? typeof record.key !== "string" : record.key !== undefined) || keys.has(record.key)) {
        throw new CodingError("Invalid document address");
      }
      keys.add(record.key);
      const saved = await storage.document(record.id, "current", context);
      if (!saved || saved.version !== version || saved.record.kind !== kind || saved.record.key !== record.key || saved.record.id !== record.id) {
        throw new CodingError("Unsupported document");
      }
      yield saved;
    }
  }

  const parents = new Map<string, Parent>(), assignments = new Map<string, CodingAssignment>();
  const claims = new Map<string, CodingClaim>(), operations = new Map<string, CodingOperation>();
  const tasksComplete = await taskRecords.inspect(read, (key, value) => {
    if (value.coding === undefined) return;
    const parent = parseCoding("parent", value.coding);
    if (typeof value.conversation_id !== "string" || typeof value.id !== "string") throw new CodingError("Malformed coding owner");
    if (key !== value.id || parent.objectiveId !== key || codingTaskId(parent.cause) !== key) hold("missing_link", "parent", key);
    parents.set(key, { parent, conversationId: nativeConversationId(value.conversation_id), task: value });
  });
  if (parents.size && !tasksComplete) hold("incomplete_history", "parents");
  for await (const { value } of read({ kind: "agent.tasks", version: 1 })) {
    if (!Array.isArray(value.tasks)) throw new CodingError("Malformed task list");
    for (const item of value.tasks) {
      if (item && typeof item === "object" && "coding" in item) hold("missing_link", "legacy", parseCoding("parent", item.coding).objectiveId);
    }
  }
  if (parents.size) {
    const byConversation = new Map<string, string>();
    for (const [key, { conversationId }] of parents) {
      const conversation = await storage.conversation(conversationId, context);
      if (byConversation.has(String(conversationId)) || conversation?.id !== conversationId || conversation.owner) hold("missing_link", "conversation", key);
      byConversation.set(String(conversationId), key);
    }
    for await (const { record, value } of read({ kind: "agent.task.owners", version: 1, family: true })) {
      if (record.key && typeof value.task_id === "string" && byConversation.get(record.key) === value.task_id && value.agent_id === null) {
        byConversation.delete(record.key);
      } else if (typeof value.task_id === "string" && parents.has(value.task_id) && value.agent_id === null) {
        hold("missing_link", "owner", value.task_id);
      }
    }
    for (const key of byConversation.values()) hold("missing_link", "owner", key);
  }
  if (!await codingAssignments.inspect(read, (key, value) => assignments.set(key, parseCoding("assignment", value)))) hold("incomplete_history", "assignments");
  if (!await codingClaims.inspect(read, (key, value) => claims.set(key, parseCoding("claim", value)))) hold("incomplete_history", "claims");
  if (!await codingOperations.inspect(read, (key, value) => operations.set(key, parseCoding("operation", value)))) hold("incomplete_history", "operations");
  let open = codingOpen.definition.initial();
  for await (const { value } of read(codingOpen.definition)) open = parseCoding("open", value);
  for (const kind of documents.keys()) if (kind.startsWith("agent.coding.")) throw new CodingError("Unknown coding document");
  return { parents, assignments, claims, operations, open };
}

type Inventory = Awaited<ReturnType<typeof inventory>>;

function checkLinks({ parents, assignments, claims, open }: Inventory, hold: Hold) {
  const index = new Map(open.leads?.map(item => [item.id, item]));
  if (index.size !== (open.leads?.length ?? 0)) hold("missing_link", "leads");
  const leads = new Map<string, CodingChange>(), links = new Map<string, CodingLink>();
  for (const [key, claim] of claims) {
    if (!key.startsWith("cause:") && !claim.link) continue;
    try {
      const link = claimLink(key, claim);
      if (link.result.type === "created" || link.result.type === "joined") links.set(key, link);
    } catch { hold("missing_link", "cause", key); }
  }
  for (const [id, { parent }] of parents) {
    if (!parent.intake) continue;
    const member = parent.assignments[0], assignment = member && assignments.get(member.id);
    if (!member || !assignment) { hold("missing_link", "lead", id); continue; }
    const pointer = index.get(member.id);
    if (isReleased(assignment.route)) {
      if (pointer || parent.retirements?.some(({ disposition, attempt }) => disposition.type === "cleanupPending" &&
          attempt?.state.type !== "proven")) hold("missing_link", "release", id);
    } else if (!pointer || codingDigest(pointer) !== codingDigest(leadIndex(member, parent.fingerprint))) hold("missing_link", "lead", id);
    index.delete(member.id);
    const receipts: CodingLink[] = [];
    for (const { key } of parent.intake) {
      const saved = links.get(key);
      if (saved) receipts.push(saved);
      links.delete(key);
    }
    try { leads.set(id, checkIntake(parent, assignment, receipts).root); }
    catch { hold("missing_link", "lead", id); }
  }
  for (const id of index.keys()) hold("missing_link", "lead", id);
  for (const key of links.keys()) hold("missing_link", "cause", key);
  return leads;
}

function plannedReservations(parentId: string, member: CodingMember, assignment: CodingAssignment | undefined, change?: CodingChange) {
  const holder = holderFor(parentId, member, assignment?.writerGeneration ?? 1, change);
  return member.spec.scopes.map(scope => codingDigest([claimKey(scope), holder, scope, assignment?.operationKeys ?? []]));
}

function checkQuotas({ claims, operations, assignments, parents }: Inventory, hold: Hold) {
  const charged = new Set<string>();
  for (const [key, claim] of claims) {
    if (!claim.quota && !key.startsWith(quotaPrefix)) continue;
    checkQuotaClaim(key, claim);
    const { cooldown } = claim.quota;
    if (cooldown?.type === "cooling") hold(cooldown.probe ? "quota_probe_needs_provider_reset" : "protected_claim", "quota", key);
    for (const charge of claim.quota.charges) {
      const { grant, operationKey, dispatchId, createdAt, state } = charge;
      const operation = operations.get(operationKey), dispatch = operation?.ordinals[0];
      const assignment = assignments.get(grant.assignmentId), parent = assignment && parents.get(assignment.parentId)?.parent;
      if (!parent || parent.grantRef !== grant.grantRef || parent.budgetRef !== grant.budgetRef ||
          operation?.assignmentId !== grant.assignmentId || operation.slot !== "place_link" || charged.has(operationKey) ||
          dispatch?.quotaKey !== key || dispatch.effect?.target.action !== "place_link" || dispatch.attempt !== grant.attempt ||
          dispatch.dispatchId !== dispatchId || dispatch.createdAt !== createdAt) throw new CodingError("Invalid coding quota backlink");
      charged.add(operationKey);
      if (state.type !== "settled") {
        hold("protected_claim", "quota", key, operationKey);
        continue;
      }
      if (!assignment || state.subjectDigest !== quotaSubjectDigest(claim.quota.pool, charge, dispatch) || assignment.operationKeys.some(id => {
        const ordinal = operations.get(id)?.ordinals[0];
        return ordinal?.attempt === grant.attempt && (ordinal.updatedAt > state.quiescentSince ||
          (ordinal.disposition !== "accepted" && ordinal.disposition !== "observed"));
      })) throw new CodingError("Invalid final coding quota evidence");
    }
  }
  for (const [key, operation] of operations) {
    for (const [index, dispatch] of operation.ordinals.entries()) {
      if (dispatch.quotaKey !== undefined && (index !== 0 || !charged.has(key))) throw new CodingError("Missing coding quota charge");
    }
  }
}

function checkMembership(inventory: Inventory, hold: Hold) {
  const { parents, assignments, claims, open } = inventory, leads = checkLinks(inventory, hold);
  const unlinked = new Set(open.assignments), expected = new Set<string>(), outside = new Set<string>();
  if (unlinked.size !== open.assignments.length) hold("incomplete_history", "open");
  for (const item of open.outside) {
    if (outside.has(item.id) || !digest.test(item.fingerprint)) hold("missing_link", "outside", item.id);
    outside.add(item.id);
    if (item.scopeDigest) {
      const scopes = item.claimKeys.map(key => claims.get(key)?.reservations.find(row => codingDigest(row.holder) === item.id)?.scope);
      if (item.scopeDigest !== codingDigest(scopes)) hold("missing_link", "outside", item.id);
    }
    for (const key of item.claimKeys) {
      const link = codingDigest([key, item.id]);
      if (expected.has(link)) hold("missing_link", "outside", item.id);
      expected.add(link);
    }
  }
  const seeded = new Set<string>();
  for (const [parentId, { parent, task }] of parents) {
    if (!parent.seeded || parent.seeded > parent.assignments.length || !parent.revision || !parent.activation ||
        !digest.test(parent.fingerprint)) hold("incomplete_history", "parent", parentId);
    if (parent.stopped) hold("stop_debt", "parent", parentId);
    try { checkProofHistory(parent, assignments); }
    catch { hold("missing_link", "proof", parentId); }
    const state = task.state;
    const resolved = state && typeof state === "object" && !Array.isArray(state) && state.state === "resolved";
    if (parent.resolution || resolved || parent.assignments.some(item => assignments.get(item.id)?.route.type === "retired")) {
      const member = parent.assignments[0], assignment = member && assignments.get(member.id);
      try {
        if (!parent.resolution || !resolved || state.evidence !== codingDigest(parent.resolution) || assignment?.route.type !== "retired") {
          throw new CodingError("Invalid coding closure");
        }
        checkResolution(task, parent, assignment, assignment.operationKeys.map(key => parseCoding("operation", inventory.operations.get(key))));
      } catch { hold("missing_link", "resolution", parentId); }
    }
    const conditions = new Set<string>();
    for (const handoff of parent.handoffs ?? []) {
      const key = codingDigest(handoff.condition);
      const producer = assignments.get(handoff.condition.producerId);
      if (!producer || conditions.has(key) || !linkedHandoff(parent, producer, handoff)) hold("missing_link", "handoff", key);
      conditions.add(key);
    }
    for (const [index, member] of parent.assignments.entries()) {
      const { id, spec, claimKeys } = member;
      const assignment = assignments.get(id);
      const released = isReleased(assignment?.route);
      if (unlinked.delete(id) === released || id !== codingDigest(["agent.coding.assignment", 1, parentId, spec.slot]) ||
          codingDigest(claimKeys) !== codingDigest(spec.scopes.map(claimKey)) || new Set(claimKeys).size !== claimKeys.length) {
        hold("missing_link", "member", id);
      }
      for (const edge of spec.prerequisites) {
        const source = parent.assignments.find(item => item.spec.slot === edge.producer)?.spec;
        if (!source || source === spec || source.predicate !== edge.predicate || source.subject !== edge.subject || edge.revision !== parent.revision) {
          hold("missing_link", "prerequisite", id);
        }
      }
      if (index < parent.seeded) {
        seeded.add(id);
        if (!assignment || assignment.parentId !== parentId || assignment.revision !== parent.revision ||
            codingDigest(assignment.claimKeys) !== codingDigest(claimKeys) ||
            codingDigest(assignment.cursors.map(cursor => cursor.producer)) !== codingDigest(spec.producers)) hold("missing_link", "member", id);
      }
      if (!released) for (const link of plannedReservations(parentId, member, assignment, leads.get(parentId))) expected.add(link);
    }
  }
  for (const id of unlinked) hold("missing_link", "open", id);
  for (const id of assignments.keys()) if (!seeded.has(id)) hold("missing_link", "member", id);
  for (const [key, claim] of claims) {
    if (claim.quota || (claim.link && !claim.reservations.length)) continue;
    try { checkScopeClaim(key, claim); } catch { hold("missing_link", "claim", key); }
    const gate = claim.gate;
    for (const [index, { holder, scope, operationKeys }] of claim.reservations.entries()) {
      const managed = holder.type === "assignment" && leads.has(holder.parentId);
      if ((managed && !gate) || (!managed && gate?.type === "managed" && (holder.type === "assignment" || holder.legacy)) ||
          claim.reservations.slice(0, index).some(saved => conflicts(saved, scope, holder))) hold("missing_link", "exclusion", key);
      hold("protected_claim", "claim", key, holder);
      const link = holder.type === "outside" ? codingDigest([key, codingDigest(holder)]) : codingDigest([key, holder, scope, operationKeys]);
      if (!expected.delete(link) || claimKey(scope) !== key || (holder.type === "outside" && operationKeys.length)) hold("missing_link", "claim", key);
    }
  }
  for (const link of expected) hold("missing_link", "reservation", link);
}

function checkAssignment(id: string, assignment: CodingAssignment, operations: Map<string, CodingOperation>, hold: Hold) {
  if (assignment.id !== id || !assignment.writerGeneration || !assignment.supervisorGeneration || !assignment.claimKeys.length ||
      new Set(assignment.operationKeys).size !== assignment.operationKeys.length) hold("missing_link", "assignment", id);
  for (const key of assignment.operationKeys) if (operations.get(key)?.assignmentId !== id) hold("missing_link", "operation", key);
  for (const attempt of [...assignment.activeAttemptRefs, ...assignment.drainingAttemptRefs]) hold("unverified_instance", id, attempt);
  for (const decision of assignment.decisionRefs) hold("pending_decision", id, decision);
  if (assignment.desired === "drain" || assignment.drainingAttemptRefs.length || assignment.route.type === "aborted") hold("stop_debt", "assignment", id);
  if (assignment.route.type === "orphaned") hold("orphan_supervisor", "task", assignment.route.previousTaskId);
  const cursors = new Map(assignment.cursors.map(cursor => [codingDigest(cursor.producer), cursor.through]));
  const received = new Set<string>();
  let incomplete = assignment.incomplete || assignment.processedRev > assignment.factRev || assignment.factRev !== assignment.facts.length + (assignment.changeCount ?? 0) ||
    cursors.size !== assignment.cursors.length || assignment.cursors.reduce((count, cursor) => count + cursor.through, 0) !== assignment.facts.length;
  for (const [index, fact] of assignment.facts.entries()) {
    const source = codingDigest(fact.producer), key = source + ":" + fact.sequence;
    if (fact.assignmentId !== id || fact.writerGeneration !== factGeneration(assignment, index) || !cursors.has(source)) hold("missing_link", "fact", id);
    if (!fact.sequence || fact.sequence > (cursors.get(source) ?? 0) || received.has(key)) incomplete = true;
    received.add(key);
  }
  if (incomplete) hold("incomplete_history", "assignment", id);
}

async function checkDeliveries(storage: Storage, { parents, assignments, operations }: Inventory, hold: Hold) {
  const settled = new Set<string>();
  for (const [parentId, { parent, conversationId }] of parents) {
    if (parent.resolution) {
      for (const { disposition, attempt } of parent.retirements ?? []) {
        if (attempt?.state.type === "possiblySent") hold("uncertain_operation", "retirement", disposition.resourceId);
        else if (disposition.type === "cleanupPending" && disposition.finalRemovalRef && !attempt) {
          hold("pending_operation", "removal", disposition.resourceId);
        }
      }
      for (const { state } of parent.handoffs ?? []) {
        if (state.type !== "admitted" || !await completedHandoff({
          submissionByRequest: (id, request) => storage.submissionByRequest(id, request, context),
          entry: async id => (await storage.entry(id, context))?.entry,
          task: id => storage.task(id, context),
        }, conversationId, state.inputId)) {
          hold("missing_link", "native-answer", parentId);
        }
      }
    }
    const requests = new Set<string>();
    const controls = parent.controls ?? [];
    for (const [index, command] of controls.entries()) {
      if (command.expectedControlVersion !== index || command.parentId !== parentId || command.coordinator !== parent.cause.coordinator ||
          requests.has(command.requestId) || (command.action === "stop" && (!parent.stopped || index + 1 !== controls.length))) {
        hold("incomplete_history", "control", parentId);
      }
      requests.add(command.requestId);
    }
    for (const { id } of parent.assignments) {
      const assignment = assignments.get(id);
      if (!assignment) continue;
      const latest = new Map<string, number>();
      for (const decision of assignment.decisions ?? []) {
        const { audience, offer, answer } = decision, slot = nativeQuestion(offer);
        if (offer.parentId !== parentId || offer.assignmentId !== id || !ownsParent(parent, audience) ||
            decision.id !== episodeId(audience, offer) || new Set(offer.choices).size !== offer.choices.length ||
            offer.version <= (latest.get(slot) ?? 0)) hold("missing_link", "decision", id);
        latest.set(slot, offer.version);
        if (decision.noticeSubmissionId) {
          const destination = nativeConversationId(audience.destination);
          const saved = await storage.submissionByRequest(destination, noticeRequest(decision), context);
          if (saved?.type !== "write" || saved.id.toString() !== decision.noticeSubmissionId || saved.conversationId !== destination) {
            hold("missing_link", "notice", decision.id);
          }
        }
        if (answer ? answer.delivery.type !== "resolved" : !decision.closed) hold("pending_decision", id, decision.id);
        if (!answer) continue;
        const expected = answerOperation(decision, answer.choice), operation = operations.get(expected.key);
        if (requests.has(answer.requestId) || !operation || !answerBindingMatches(decision, operation)) hold("missing_link", "answer", decision.id);
        requests.add(answer.requestId);
        if (answer.delivery.type === "resolved") settled.add(expected.key);
        if (answer.delivery.type === "unknown") hold("uncertain_operation", "operation", expected.key);
      }
    }
  }
  return settled;
}

function checkOperations({ assignments, operations, parents }: Inventory, hold: Hold, settled: Set<string>) {
  const exited = new Set<string>();
  for (const assignment of assignments.values()) {
    const parent = parents.get(assignment.parentId)?.parent;
    const records = assignment.operationKeys.flatMap(key => operations.get(key) ?? []);
    if (assignment.writerExit && parent) {
      try { for (const key of verifiedWriterKeys(parent, assignment, records)) exited.add(key); }
      catch { hold("incomplete_history", "writer_exit", assignment.id); }
    }
    if (assignment.transfer && (!parent || !transferHistoryMatches(parent, assignment, records))) {
      hold("incomplete_history", "transfer", assignment.id);
    }
    const history = currentWriterRecords(assignment, records).filter(operation => writerOperation(operation, parent));
    if (!history.length) continue;
    if (!parent || !writerHistoryMatches(history, parent, assignment)) hold("incomplete_history", "writer", assignment.id);
    const proof = history[0]?.ordinals[0]?.effect?.proof;
    if (proof?.type === "placed" && !assignment.writerExit && ![...assignment.activeAttemptRefs, ...assignment.drainingAttemptRefs, ...assignment.priorAttemptRefs].includes(proof.launch_id)) {
      hold("missing_link", "attempt", assignment.id);
    }
  }
  for (const [key, operation] of operations) {
    const assignment = assignments.get(operation.assignmentId), parent = assignment && parents.get(assignment.parentId)?.parent;
    if (operation.key !== key || operationKey(operation) !== key || !assignment?.operationKeys.includes(key) ||
        !parent || parent.cause.coordinator !== operation.coordinator || parent.seeded !== parent.assignments.length) hold("missing_link", "operation", key);
    if (operation.slot === "answer" && !assignment?.decisions?.some(item => item.answer && item.id === operation.cause &&
        answerOperation(item, item.answer.choice).key === key)) hold("missing_link", "answer", key);
    if ((operation.publication || operation.ordinals.some(dispatch => dispatch.publisher) || ["push", "openPull", "mergePull"].includes(operation.slot)) &&
        (!parent || !publicationBound(operation, parent))) hold("incomplete_history", "publication", key);
    if (!operation.ordinals.length && !settled.has(key)) hold("pending_operation", "operation", key);
    const dispatches = new Set<string>();
    for (const [index, dispatch] of operation.ordinals.entries()) {
      if (((dispatch.counter || operation.slot === "counter" || writerOperation(operation, parent)) && !bindingMatches(operation, dispatch)) ||
          dispatch.ordinal !== index + 1 || dispatches.has(dispatch.dispatchId) || !dispatch.writerGeneration ||
          (assignment && dispatch.writerGeneration > assignment.writerGeneration) || dispatch.updatedAt < dispatch.createdAt) {
        hold("incomplete_history", "operation", key);
      }
      dispatches.add(dispatch.dispatchId);
      const disposition = dispatch.disposition;
      switch (disposition) {
        case "prepared": hold("pending_operation", "operation", key); break;
        case "attempting": case "unknown": hold("uncertain_operation", "operation", key); break;
        case "accepted": case "observed":
          if (!dispatch.verificationRefs.length && !exited.has(key)) hold("unverified_outcome", "operation", key);
          break;
        case "withdrawn": case "notSent": break;
        default: disposition satisfies never;
      }
    }
  }
}

// Pi persists first-writer-wins signal values in task memos, separate from the sleep and wake keys.
const signalMemo = Type.Union([
  Type.Object({ expired: Type.Literal(true) }, { additionalProperties: false }),
  Type.Object({ version: Type.Literal(codingChanged.version), consumed: Type.Optional(Type.Literal(true)),
    value: codingRevision,
  }, { additionalProperties: false }),
]);
const signalPrefix = "pi.signal." + codingChanged.name + "/";

function checkSignals(task: Supervisor, generation: number, assignment: CodingAssignment | undefined, hold: Hold) {
  const { state } = task;
  const route = assignment?.route.type === "current" || assignment?.route.type === "retired" ? assignment.route : undefined;
  const arm = route?.arm;
  const wake = state.status === "pending" || state.status === "running" ? state.wake : undefined;
  if (state.status === "sleeping") {
    const signal = state.signals?.[0];
    if (!Number.isSafeInteger(state.until) || state.signals?.length !== 1 || signal?.signal !== codingChanged.name || typeof signal.key !== "string") {
      throw new CodingError("Unsupported coding sleep");
    }
    if (assignment && (!arm || arm !== signal.key)) hold("missing_link", "arm", task.id);
  } else if (wake) {
    if (wake.reason !== "expired" && (wake.reason !== "signal" || wake.signal !== codingChanged.name || typeof wake.key !== "string")) {
      throw new CodingError("Unsupported coding wake");
    }
    if (assignment && (!arm || (wake.reason === "signal" && wake.key !== arm))) hold("missing_link", "wake", task.id);
  } else if (arm && !task.abortRequested) hold("missing_link", "arm", task.id);
  if (route && arm && (!route.ordinal || arm !== generation + ":" + route.ordinal)) hold("missing_link", "arm", task.id);
  let woke = false;
  for (const [name, memo] of Object.entries(task.memos ?? {})) {
    if (!name.startsWith(signalPrefix) || !Check(signalMemo, memo)) throw new CodingError("Incompatible coding signal");
    const key = name.slice(signalPrefix.length), ordinal = Number(key.split(":")[1]);
    if (!Number.isSafeInteger(ordinal) || ordinal < 1 || key !== generation + ":" + ordinal ||
        (route && ordinal > route.ordinal) || (assignment && "value" in memo && memo.value.revision > assignment.factRev)) {
      hold("incomplete_history", "signal", task.id);
    }
    if (arm === key && wake) woke = wake.reason === "expired" ? "expired" in memo : "consumed" in memo;
    if ("value" in memo && (key !== arm || wake) && !memo.consumed) hold("incomplete_history", "signal", task.id);
    if (state.status === "sleeping" && key === arm && "consumed" in memo) hold("incomplete_history", "signal", task.id);
  }
  if (route) {
    const memos = task.memos ?? {};
    const outstanding = arm && !Object.hasOwn(memos, signalPrefix + arm) ? 1 : 0;
    if ((wake && !woke) || Object.keys(memos).length + outstanding !== route.ordinal) hold("incomplete_history", "signal", task.id);
  }
}

function supervisorId({ route }: CodingAssignment) {
  return route.type === "current" ? route.taskId : route.previousTaskId;
}

async function checkSupervisors(storage: Storage, { assignments, parents }: Inventory, hold: Hold, definition: ReconcileTask["definition"]) {
  const linked = new Set<string>(), generations = new Map<string, number>();
  for await (const task of scan(cursor => storage.scanTasks({}, 128, cursor, context))) {
    if (!task.kind.startsWith("agent.coding.")) continue;
    if (task.kind !== definition.name || task.version !== definition.version || typeof task.abortRequested !== "boolean" || typeof task.background !== "boolean") {
      throw new CodingError("Unsupported coding task");
    }
    const { assignmentId: id, supervisorGeneration: generation } = parseCoding("input", task.input);
    if (generation !== (generations.get(id) ?? 0) + 1) hold("incomplete_history", "generation", id);
    generations.set(id, generation);
    const assignment = assignments.get(id), owner = assignment && parents.get(assignment.parentId);
    const { state } = task;
    const terminal = state.status === "terminal" || state.status === "completing";
    const checkpoint = terminal ? undefined : parseCoding("checkpoint", state.checkpoint);
    if ((checkpoint && typeof definition.phases[checkpoint.phase] !== "function") || state.status === "waiting" ||
        (!terminal && state.status !== "pending" && state.status !== "running" && state.status !== "sleeping") ||
        (terminal && (task.memos !== undefined || !["aborted", "completed", "failed", "faulted", "orphaned"].includes(state.outcome.status)))) {
      throw new CodingError("Unsupported coding supervisor state");
    }
    const owned = task.background && task.owner === undefined && !task.abandonOnRestart && task.conversationId === owner?.conversationId;
    if (!owned || !generation) hold("missing_link", "task", task.id);
    const current = owned && assignment && supervisorId(assignment) === task.id && generation === assignment.supervisorGeneration;
    if (!terminal) {
      checkSignals(task, generation, current ? assignment : undefined, hold);
      if ((checkpoint?.phase === "inspect" && owner && checkpoint.seeded > owner.parent.seeded) ||
          (checkpoint?.phase === "act" && (!digest.test(checkpoint.key) || !digest.test(checkpoint.observed) || !assignment?.operationKeys.includes(checkpoint.key))) ||
          (checkpoint?.phase === "park" && !digest.test(checkpoint.observed)) ||
          (state.status === "sleeping" && checkpoint?.phase !== "inspect")) hold("incomplete_history", "checkpoint", task.id);
    }
    const retiredPredecessor = owned && assignment && generation < assignment.supervisorGeneration &&
      (checkpoint?.phase === "retire" || (terminal && (state.outcome.status === "completed" || state.outcome.status === "aborted")));
    if (retiredPredecessor) continue;
    if (!current) {
      hold("orphan_supervisor", "task", task.id);
      hold("missing_link", "task", task.id);
    } else {
      linked.add(id);
      if (assignment.route.type === "retired") {
        const memo = task.memos?.[signalPrefix + assignment.route.arm];
        if (!terminal && checkpoint?.phase === "inspect" && Check(signalMemo, memo) && "value" in memo &&
            memo.value.revision === assignment.factRev) continue;
        if (state.status === "terminal" && (state.outcome.status === "completed" || state.outcome.status === "aborted")) continue;
        hold("incomplete_history", "retirement", task.id);
      }
      if (assignment.route.type !== "current" && (!terminal || (assignment.route.type === "aborted" && state.outcome.status !== "aborted"))) {
        hold("missing_link", "task", task.id);
      }
      if (checkpoint?.phase === "retire") hold("incomplete_history", "checkpoint", task.id);
    }
    if (task.abortRequested) hold("stop_debt", "assignment", id);
    if (terminal) {
      const reason = state.outcome.status === "faulted" ? "faulted_supervisor" : state.outcome.status === "orphaned" ? "orphan_supervisor" : "terminal_supervisor";
      hold(reason, "task", task.id);
    }
  }
  for (const [id, assignment] of assignments) {
    if (!linked.has(id)) {
      hold("missing_supervisor", "task", supervisorId(assignment));
      hold("missing_link", "task", supervisorId(assignment));
    }
  }
}

/** Inspect a consistent Pi copy without opening a Harness or publishing any state. */
export async function inspectCoding(storage: Storage, installed = installCodingSupervisor(createRegistry()),
  onGate?: (claim: CodingClaim) => void): Promise<CodingRecovery> {
  const { definition } = installed.registered();
  const holds = new Map<string, CodingRecoveryHold>();
  const hold: Hold = (reason, ...identity) => {
    const subject = codingDigest(["agent.coding.recovery", 1, ...identity]);
    holds.set(reason + ":" + subject, { subject, reason });
  };
  let section = "records";
  try {
    const records = await inventory(storage, hold);
    checkQuotas(records, hold);
    checkMembership(records, hold);
    if (onGate) for (const [key, claim] of records.claims) if (claim.gate) onGate(checkScopeClaim(key, claim));
    for (const [id, assignment] of records.assignments) checkAssignment(id, assignment, records.operations, hold);
    const settled = await checkDeliveries(storage, records, hold);
    checkOperations(records, hold, settled);
    section = "supervisors";
    await checkSupervisors(storage, records, hold, definition);
    return { assignments: records.assignments.size, claims: records.claims.size, operations: records.operations.size,
      holds: [...holds].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, hold]) => hold) };
  } catch {
    // Driver and Chord exceptions may include raw document contents or addresses.
    throw new CodingError("Cannot inspect incompatible or malformed coding " + section);
  }
}
