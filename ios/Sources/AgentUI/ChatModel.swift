import AgentCore
import Foundation
import OSLog
import Observation

#if os(iOS)
  import PhotosUI
  import SwiftUI
#endif

@MainActor @Observable
final class RowModel: Identifiable {
  let id: String
  var row: ChatRow
  /// The coordinator the row came from. nil only for rows seeded without a feed.
  var lane: ProfileID?
  /// For a Send's row: everyone it was addressed to, each with its status.
  var receipts: [Receipt] = []
  init(_ row: ChatRow) {
    id = row.id
    self.row = row
  }
  init(_ feed: FeedRow) {
    id = feed.id
    row = feed.row
    lane = feed.lane
    receipts = feed.receipts
  }
  @discardableResult
  func update(_ feed: FeedRow) -> Bool {
    let changed = row != feed.row || lane != feed.lane || receipts != feed.receipts
    if row != feed.row { row = feed.row }
    if lane != feed.lane { lane = feed.lane }
    if receipts != feed.receipts { receipts = feed.receipts }
    return changed
  }
}

/// One saved coordinator in the feed. `session` is nil until the profile is paired.
struct Lane {
  let id: ProfileID
  let session: CoordinatorSession?
}

/// One queue the single-address build left, and the store that reads its folder.
struct Hold {
  var queue: HeldQueue
  let store: LegacyHold
}

/// A tag typed at the start of the draft that became the chip. The draft went from `typed` to
/// `rest`, which lost the tag and its space from the start.
struct Promotion: Equatable {
  let typed: String
  let rest: String
}

struct HeldMessage: Identifiable, Equatable {
  /// The `HeldQueue` holding it.
  let queue: UUID
  let item: LegacyItem
  var id: String { item.id }
}

/// Where the feed scope is remembered for the device. `Coordinators` passes `UserDefaults`.
/// Inspections and previews keep it in memory.
struct ScopePreference {
  static let key = "feedScope"
  static var memory: ScopePreference { ScopePreference(defaults: nil) }
  let defaults: UserDefaults?

  /// "all", or a profile ID. Anything else loads as All.
  func load() -> FeedScope {
    defaults?.string(forKey: Self.key).flatMap(ProfileID.init(wire:)).map(FeedScope.one) ?? .all
  }
  func save(_ scope: FeedScope) {
    defaults?.set(scope.coordinator?.description ?? "all", forKey: Self.key)
  }
}

/// The one feed and the one composer for every saved coordinator.
@MainActor @Observable
final class ChatModel {
  private enum ComposerEvent: String {
    case active, inactive, restored, edited, sendRequested, sendIgnored, cleared, outboxSaved,
      localDraftRestored,
      saveFailed
  }

  @ObservationIgnored private let composerLogger = Logger(
    subsystem: "dev.jessfraz.Agent", category: "Composer")
  private enum Admission {
    case pending(ComposerSubmission)
    case saved
  }
  private struct ReturnedText {
    let sendOrder: Int
    let text: String
  }
  /// Runs a Send's delivery to its recipients' outboxes and answers whether any took it. Tests
  /// wrap the delivery to hold a Send in flight, or answer without it to refuse one.
  typealias Admit = @MainActor (_ deliver: @MainActor () async -> Bool) async -> Bool

  var rows: [RowModel] = [] {
    didSet { transcriptItems = TranscriptItem.grouped(rows, preserving: transcriptItems) }
  }
  private(set) var transcriptItems: [TranscriptItem] = []
  /// The feed's aggregate: the best state any lane is in. One coordinator's own state is its
  /// snapshot's.
  var connection: ConnectionState = .disconnected
  /// The model of the first lane that has reported, the header's label with one coordinator saved.
  var model = "Unknown"
  var commands: [SlashCommand] = []
  let inspectedConversation: SavedConversation?
  var activeSidechat: SidechatSummary?
  var busy = false
  var canLoadEarlier = false
  var loadingHistory = false
  var includesLatest = true
  /// What the composer shows under the feed: what it reported since the last Send, its own latest
  /// failure, then, with one coordinator, that coordinator's current error, which has no line of
  /// its own.
  var error: String? {
    let current = multiple ? nil : lanes.lazy.compactMap { self.laneError($0.id) }.first
    let parts = reports + [failure, current].compactMap { $0 }
    return parts.isEmpty ? nil : parts.joined(separator: " ")
  }
  /// What the last Send left out, and why: who did not get it. Only the next Send clears it.
  private(set) var reports: [String] = []
  /// The composer's own latest failure.
  var failure: String?
  var revision = 0
  /// Saved coordinators in order, kept by `Coordinators`. Names, colors and the feed's lane
  /// order come from here.
  var profiles: [CoordinatorProfile] = [] {
    didSet {
      dreams.retain(Set(profiles.map(\.id)))
      endAnsweredQuestion()
      followScope()
      pushFeedbackTarget()
      indexSaved()
    }
  }
  /// The scope last asked for, as saved. Only `show(_:)` changes it.
  private var requested: FeedScope {
    didSet {
      followScope()
      pushFeedbackTarget()
    }
  }
  @ObservationIgnored private let preference: ScopePreference
  /// The scope `rows` were built for.
  @ObservationIgnored private var projected = FeedScope.all
  /// What the feed shows. It is the request while that names a saved coordinator not being removed
  /// and two or more are saved, else All. It is derived on every read, so Remove has nothing to fix
  /// up.
  var scope: FeedScope { FeedScope.resolve(requested, profiles: profiles, removed: removed) }
  private func followScope() {
    if scope != projected { refresh() }
  }
  /// Where the draft goes when its text does not say. Showing another scope never changes it.
  private(set) var destination: DraftDestination = .open { didSet { draftChanged() } }
  /// The latest tag that became the chip, so the composer moves the caret back by exactly what
  /// the draft lost.
  private(set) var promotion: Promotion?
  /// Coordinators removed in this process, or being removed, by the name they had. Nothing
  /// addresses one again, and profile IDs are never reused.
  var removed: [ProfileID: String] = [:] {
    didSet {
      endAnsweredQuestion()
      followScope()
      pushFeedbackTarget()
      indexSaved()
    }
  }
  private func indexSaved() { spotlight?.save(profiles.filter { removed[$0.id] == nil }) }
  /// What the composer holds. A draft changed in code replaces the field's text, composition
  /// included, so all of it is committed.
  var draft = "" {
    didSet {
      if draft.isEmpty { textsReturnedSinceEmpty = [] }
      if oldValue.isEmpty, attachments.isEmpty, !draft.isEmpty { stampBegun() }
      committed = draft
      forgetClearedSource()
      draftChanged()
      if !changingDraft, oldValue.isEmpty != draft.isEmpty { logComposer(.edited) }
    }
  }
  /// Counts every write to the draft's text, files, destination, mode, `restoredFrom` and `source`.
  /// A Send that went clears who the draft is for only when nothing changed since its tap, and a
  /// file action stamps only a draft nothing changed since the action began.
  @ObservationIgnored private var draftRevision = 0
  /// The draft without the text an input method is still composing in the field, and the only text
  /// tags are read from. A composition is tentative until the input method commits it, so it never
  /// picks a recipient or changes the picker before then.
  private(set) var committed = ""
  var attachments: [LocalAttachment] = [] {
    didSet {
      forgetClearedSource()
      draftChanged()
    }
  }
  /// The queues the single-address build left, kept by `Coordinators`, each with the store that
  /// reads its folder. A queue that arrives is read at once.
  var holds: [Hold] = [] {
    didSet {
      let current = Set(holds.map(\.queue.id))
      for id in reads.keys where !current.contains(id) { reads[id] = nil }
      let known = Set(oldValue.map(\.queue.id))
      for hold in holds where !known.contains(hold.queue.id) { Task { await read(hold) } }
      endAnsweredQuestion()
      pushFeedbackTarget()
    }
  }
  /// The saved coordinator a held message belongs to: the one its queue went to once this phone
  /// proved it answers at the address the message was queued for. nil until then, and Restore then
  /// asks the user.
  func owner(_ message: HeldMessage) -> ProfileID? {
    guard
      let coordinator = holds.first(where: { $0.queue.id == message.queue })?.queue.coordinator
    else { return nil }
    return profiles.first { $0.pin == coordinator && removed[$0.id] == nil }?.id
  }
  /// Whom Restore offers for a held message without an owner: every paired coordinator not being
  /// removed.
  var heldChoices: [CoordinatorProfile] {
    profiles.filter { $0.pin != nil && removed[$0.id] == nil }
  }
  /// The held message Restore is asking who should get. Restore asks only about a message with no
  /// owner, and `heldNote` says so, so the question ends once the message gains one, as when its
  /// queue's coordinator pairs, and does not come back if that owner goes.
  private(set) var asking: HeldMessage?
  func stopAsking() { asking = nil }
  /// Runs on each change to `profiles`, `removed` and `holds`, which are what `owner` reads.
  private func endAnsweredQuestion() {
    if let asking, owner(asking) != nil { self.asking = nil }
  }
  /// Why Restore asks who gets a held message, and what a Send to the one chosen leaves. It names
  /// the address the message was queued for only when this phone recorded it, and says no saved
  /// coordinator is paired there only when none is.
  func heldNote(_ message: HeldMessage) -> String {
    let queue = holds.first { $0.queue.id == message.queue }?.queue
    let stays =
      heldChoices.isEmpty
      ? ". Pair a coordinator to send it." : ", so it stays held after you send it."
    guard let address = queue?.address else {
      return "This phone did not record which coordinator it was queued for\(stays)"
    }
    let at = "\(address.host):\(address.port)"
    if queue?.coordinator != nil {
      return "It was queued for a coordinator at \(at) that is no longer saved\(stays)"
    }
    let queued = "It was queued for the coordinator at \(at)."
    if heldChoices.isEmpty { return "\(queued) Pair a coordinator to send it." }
    // Launch binds a queue only when exactly one coordinator is paired at its address.
    return heldChoices.contains { $0.address == address }
      ? "\(queued) This phone cannot tell which saved coordinator that is\(stays)"
      : "\(queued) No saved coordinator is paired there\(stays)"
  }
  /// Messages held from before the update, queue by queue.
  var held: [HeldMessage] {
    holds.flatMap { hold in
      ((try? reads[hold.queue.id]?.get()) ?? []).map {
        HeldMessage(queue: hold.queue.id, item: $0)
      }
    }
  }
  /// The held messages the scope shows. All shows every queue's, and one coordinator's feed shows
  /// only the messages it is proven to own.
  var shownHeld: [HeldMessage] {
    scope.coordinator.map { id in held.filter { owner($0) == id } } ?? held
  }
  /// How many held messages no saved coordinator is proven to own. Only All shows them.
  var unownedHeld: Int { held.filter { owner($0) == nil }.count }
  /// Shown while any queue's held messages could not be read when last loaded.
  var heldError: String? {
    reads.values.contains { if case .failure = $0 { true } else { false } }
      ? "Messages held from before the update could not be read. They stay on this phone." : nil
  }
  /// Each queue's latest read of its messages.
  private var reads: [UUID: Result<[LegacyItem], any Error>] = [:] {
    didSet { pushFeedbackTarget() }
  }
  /// The coordinator whose restored message the draft holds. While it is set, no tag in the draft
  /// is read, so the text goes as written. It goes to that coordinator under its chip, and to every
  /// paired coordinator once the chip is removed. Only clearing the draft ends it, and the field's
  /// Undo never reaches back past that.
  private(set) var restoredFrom: ProfileID? { didSet { draftChanged() } }
  /// The original Restore copied into the draft, until the next Send or until the composer is
  /// emptied. A Send that carries it unchanged to its coordinator withdraws it.
  private(set) var source: RestoredSource? { didSet { draftChanged() } }
  /// Each lane's latest published state.
  private(set) var snapshots: [ProfileID: ChatSnapshot] = [:]
  let dreams: DreamsInbox
  /// Bumped when a lane's session starts to retire and whenever a session attaches. Never reset,
  /// so a value is never reused.
  private(set) var laneEpochs: [ProfileID: Int] = [:]
  /// Each lane's `liveReplies` when it was last shown while the app was active, with the lane epoch
  /// it was read under. A lane's first snapshot under a new epoch sets it, so a new coordinator, a
  /// replaced session or a fresh launch has nothing new.
  private var seen: [ProfileID: (epoch: Int, count: Int)] = [:]
  /// One coordinator's source checks from its current connection, and the warning their gaps raise.
  struct SourceReport: Identifiable, Equatable {
    let id: ProfileID
    let states: [SourceState]
    let warning: String?
  }
  /// Every connected coordinator's latest source checks, in lane order. Coverage belongs to each
  /// coordinator's own connection, so no report speaks for another.
  var sourceReports: [SourceReport] {
    lanes.compactMap { lane in
      snapshots[lane.id].map {
        SourceReport(id: lane.id, states: $0.sources, warning: $0.sourceWarning)
      }
    }
  }
  private func isCurrentlyViewedWorkItem(_ item: ActiveWorkItem, snapshot: ChatSnapshot) -> Bool {
    if let sidechat = activeSidechat {
      return item.conversationId == sidechat.conversationId
    }
    if item.id == "main" { return true }
    if let mainID = snapshot.conversationID, item.conversationId == mainID { return true }
    return false
  }
  var activeWorkSummary: ActiveWorkSummary {
    guard inspectedConversation == nil else { return .empty }
    var omitted = 0
    var omittedWork = 0
    var shownLanes = 0
    var rows: [ActiveWorkRow] = []
    for lane in lanes where scope.shows(lane.id) {
      guard let snapshot = snapshots[lane.id], snapshot.activeWorkSupported,
        let graph = snapshot.taskGraph
      else { continue }
      shownLanes += 1
      omitted += graph.omitted
      omittedWork += graph.omittedWork ?? 0
      for item in graph.work
      where !isCurrentlyViewedWorkItem(item, snapshot: snapshot)
        && !(OwnerWaitKey(lane: lane.id, item: item).map(dismissing.contains) ?? false)
      {
        rows.append(
          ActiveWorkRow(
            id: "\(lane.id)-\(item.id)", lane: lane.id, laneEpoch: laneEpoch(lane.id),
            laneName: name(lane.id), item: item
          ))
      }
    }
    if shownLanes > 1 {
      let rank: (ActiveWorkStatus) -> Int = {
        switch $0 {
        case .running: 0
        case .waitingOwner: 1
        case .waitingExternal: 2
        }
      }
      rows.sort { left, right in
        let lRank = rank(left.item.status)
        let rRank = rank(right.item.status)
        if lRank != rRank { return lRank < rRank }
        let lStart = left.item.startedAt ?? Int.max
        let rStart = right.item.startedAt ?? Int.max
        if lStart != rStart { return lStart < rStart }
        return left.id < right.id
      }
    }
    return ActiveWorkSummary(omittedCount: omitted, items: rows, omittedWorkCount: omittedWork)
  }
  // Keep successful dismissals hidden until their lane pushes a graph without that wait.
  private var dismissing: Set<OwnerWaitKey> = []
  private(set) var dismissalNotice: String?
  func clearDismissalNotice() { dismissalNotice = nil }
  func dismiss(_ rows: [ActiveWorkRow]) async -> Int {
    let targets = Dictionary(
      rows.compactMap { row in row.ownerWaitKey.map { ($0, row) } }, uniquingKeysWith: { a, _ in a }
    ).filter { !dismissing.contains($0.key) }
    guard !targets.isEmpty else { return 0 }
    dismissalNotice = nil
    dismissing.formUnion(targets.keys)
    var closed = 0
    var notes: [String] = []
    func quoted(_ keys: [OwnerWaitKey]) -> String {
      keys.count == 1 ? "“\(targets[keys[0]]?.item.title ?? "")”" : "\(keys.count) requests"
    }
    func keep(_ keys: [OwnerWaitKey], _ why: String) {
      dismissing.subtract(keys)
      notes.append("Could not dismiss \(quoted(keys)). \(why)")
    }
    for (lane, keys) in Dictionary(grouping: targets.keys, by: \.lane) {
      let ordered = keys.sorted { ($0.since, $0.taskID) > ($1.since, $1.taskID) }
      let limit = CoordinatorSession.mostOwnerWaitsPerDismissal
      for start in stride(from: 0, to: ordered.count, by: limit) {
        let chunk = Array(ordered[start..<min(start + limit, ordered.count)])
        guard isSaved(lane), paired(lane),
          chunk.allSatisfy({ targets[$0]?.laneEpoch == laneEpoch(lane) })
        else {
          keep(Array(ordered[start...]), "Open Active work again and retry.")
          break
        }
        let outcomes: [TaskId: OwnerWaitDismissalOutcome]
        do {
          let results = try await onLane(lane) {
            try await $0.dismissOwnerWaits(
              chunk.map { OwnerWaitRef(since: $0.since, taskId: $0.taskID) })
          }
          outcomes = Dictionary(
            results.map { ($0.taskId, $0.outcome) }, uniquingKeysWith: { a, _ in a })
        } catch {
          keep(chunk, error.localizedDescription)
          continue
        }
        for key in chunk {
          switch outcomes[key.taskID] {
          case .dismissed: closed += 1
          case .notWaiting: break
          case .changed: keep([key], "It asks something newer now.")
          case .busy: keep([key], "It has work running.")
          case nil: keep([key], "\(name(lane)) did not answer for it.")
          }
        }
      }
    }
    if !notes.isEmpty { dismissalNotice = notes.joined(separator: " ") }
    return closed
  }
  private func forgetDismissed(lane id: ProfileID, in graph: TaskGraphSnapshot?) {
    guard dismissing.contains(where: { $0.lane == id }) else { return }
    let held = Set(graph?.work.compactMap { OwnerWaitKey(lane: id, item: $0) } ?? [])
    let kept = dismissing.filter { $0.lane != id || held.contains($0) }
    if kept != dismissing { dismissing = kept }
  }
  private struct PendingReply {
    let reference: ReplyReference
    let lane: ProfileID?
  }
  private enum ComposerContext {
    case reply(PendingReply)
    case work(WorkResponseTarget)
  }
  var previewURL: URL?
  private var draftFileOperations = 0
  var preparingAttachments: Bool { draftFileOperations > 0 }
  private enum DraftProducer: Hashable {
    case dictation
    case fileImport(UUID)
    case picker(UUID)
  }
  private var draftProducers: Set<DraftProducer> = []
  private var dictationInProgress: Bool { draftProducers.contains(.dictation) }
  @ObservationIgnored private var workProducerWaiters: [CheckedContinuation<Void, Never>] = []
  var producingWorkResponse: Bool { workResponseTarget != nil && !draftProducers.isEmpty }
  var mode: InputMode = .steer { didSet { draftChanged() } }
  private var pendingContext: ComposerContext?
  private(set) var recoveredWorkResponse: RecoveredWorkResponse?
  private var selectingWorkResponse = false
  @ObservationIgnored private var draftRevisionAtWorkSelection: Int?
  private var pendingReply: PendingReply? {
    if case .reply(let reply) = pendingContext { return reply }
    return nil
  }
  var replyTarget: ReplyReference? { pendingReply?.reference }
  var workResponseTarget: WorkResponseTarget? {
    if case .work(let target) = pendingContext { return target }
    return nil
  }
  var canSelectWorkResponse: Bool {
    draftReady && !admitting && !selectingWorkResponse && !preparingAttachments
      && draftProducers.isEmpty
      && !pendingSharedImport && recoveredWorkResponse == nil
      && inspectedConversation == nil && activeSidechat == nil
  }
  @discardableResult
  func respond(inChatTo target: WorkResponseTarget) async -> Bool {
    let lane = target.reference.lane
    guard canSelectWorkResponse, isSaved(lane), paired(lane), target.laneEpoch == laneEpoch(lane)
    else { return false }
    var reference = target.reference
    if let existing = workResponseTarget, !composerIsEmpty {
      guard existing.reference.identifiesSameItem(as: reference) else {
        failure = "Select the original work item again or cancel its response first."
        return false
      }
      reference = existing.reference
    } else {
      draftRevisionAtWorkSelection = draftRevision
      if addressesByName, destination.chip == nil, restoredFrom == nil {
        reference.conflictsWithLeadingTags = Addressing.leadingTags(committed).tags.contains {
          $0.lowercased() != name(lane).lowercased()
        }
      }
    }
    selectingWorkResponse = true
    defer { selectingWorkResponse = false }
    pendingContext = .work(.init(reference: reference, laneEpoch: target.laneEpoch))
    return await saveDraft()
  }
  func reply(to row: RowModel) {
    guard !selectingWorkResponse, !producingWorkResponse, let entryID = row.row.entryID else {
      return
    }
    let condensed =
      row.row.text
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
      .joined(separator: " ")
    let excerpt =
      condensed.count > 160 ? String(condensed.prefix(159)) + "…" : condensed
    clearComposerContext()
    pendingContext = .reply(
      PendingReply(
        reference: ReplyReference(entryId: entryID, excerpt: excerpt, role: row.row.role),
        lane: row.lane))
  }
  func clearComposerContext() {
    guard !selectingWorkResponse else { return }
    if producingWorkResponse {
      voidHeldDictationSend()
      return
    }
    let work = workResponseTarget?.reference
    pendingContext = nil
    guard let work else { return }
    if draftRevisionAtWorkSelection != draftRevision, !composerIsEmpty,
      compatibleWithWorkDraft(work)
    {
      destination = .chip(work.lane)
    } else {
      draftChanged()
    }
  }

  private var composerIsEmpty: Bool { draft.isEmpty && attachments.isEmpty }
  private(set) var draftReady: Bool
  private(set) var pendingSharedImport = false
  var draftError: String?
  @ObservationIgnored private let persistence: ComposerDraftStore?
  @ObservationIgnored private let sharedInbox: SharedDraftInbox?
  @ObservationIgnored let spotlight: SpotlightIndex?
  @ObservationIgnored private var persistentRevision: UInt64 = 0
  @ObservationIgnored private var composerID = UUID()
  @ObservationIgnored private var consumedTransfers: Set<UUID> = []
  @ObservationIgnored private var changingDraft = false
  @ObservationIgnored private var restoringDraft = false
  private var admission: Admission?
  var admitting: Bool { admission != nil }
  @ObservationIgnored private var sendsStarted = 0
  @ObservationIgnored private var textsReturnedSinceEmpty: [ReturnedText] = []
  @ObservationIgnored private var draftStore: AttachmentStore?
  @ObservationIgnored private var retiredDraftFiles: [LocalAttachment] = []
  @ObservationIgnored private let admit: Admit
  @ObservationIgnored private let registration: NotificationRegistration?
  /// The scene's activity as the latest `setActive` asked for it, and the leases on each lane.
  @ObservationIgnored private(set) var demand = ConnectionDemand()
  private struct Lifecycle {
    /// What `session` was last told. A session that later takes the lane's place has been told
    /// nothing, and the weak reference keeps no retired session alive.
    struct Told {
      enum Call {
        case connect, disconnect
        /// Told to connect, the session dialed nothing, because its saved outbox could not be
        /// read. It counts as told nothing, so the next `reconcile` tells it again.
        case outboxUnreadable
      }
      weak var session: CoordinatorSession?
      var call: Call
    }
    var told: Told?
    /// The lifecycle call in flight on the lane, if any.
    var inFlight: Task<Void, Never>?
    /// "Try again" asked for one redial.
    var restart = false
  }
  @ObservationIgnored private var lifecycles: [ProfileID: Lifecycle] = [:]
  @ObservationIgnored private(set) var lanes: [Lane] = []
  @ObservationIgnored private var observations: [ProfileID: Task<Void, Never>] = [:]
  /// Inputs of a Send that reached no one, staged at a session that was retired before they could
  /// be withdrawn, by profile. The profile's next session withdraws them once it is attached.
  @ObservationIgnored private var unstaging: [ProfileID: [StagedInput]] = [:]

  init(
    inspecting conversation: SavedConversation? = nil,
    sidechat: SidechatSummary? = nil,
    draftStore: AttachmentStore? = nil, persistence: ComposerDraftStore? = nil,
    sharedInbox: SharedDraftInbox? = nil, registration: NotificationRegistration? = nil,
    scope preference: ScopePreference = .memory, dreams dismissals: DreamDismissals = .memory,
    spotlight: SpotlightIndex? = nil,
    admit: @escaping Admit = { deliver in await deliver() }
  ) {
    dreams = DreamsInbox(dismissals: dismissals)
    inspectedConversation = conversation
    activeSidechat = sidechat
    self.draftStore = draftStore
    self.persistence = persistence
    self.sharedInbox = sharedInbox
    self.spotlight = spotlight
    draftReady = persistence == nil
    self.registration = registration
    self.admit = admit
    self.preference = preference
    requested = preference.load()
  }
  deinit {
    for observation in observations.values { observation.cancel() }
    let sessions = lanes.compactMap(\.session)
    Task { for session in sessions { await session.disconnect() } }
  }

  func insertCommand(_ command: SlashCommand) {
    let name = command.usage.prefix(while: { !$0.isWhitespace })
    guard draftReady, !name.isEmpty, workResponseTarget == nil else { return }
    let text = draft.drop(while: \.isWhitespace)
    let leading = text.prefix(while: { !$0.isWhitespace })
    if commands.contains(where: { $0.usage.prefix(while: { !$0.isWhitespace }) == leading }) {
      let note = text.dropFirst(leading.count)
      draft = String(name) + (note.isEmpty ? " " : String(note))
    } else {
      draft = String(name) + " " + draft
    }
  }

  private var currentDraft: ComposerDraft {
    var value = ComposerDraft(
      text: draft, mode: mode, attachments: attachments, consumedTransfers: consumedTransfers,
      composerID: composerID, addressing: draftAddressing,
      workResponse: workResponseTarget?.reference, recoveredWorkResponse: recoveredWorkResponse)
    if case .pending(let submission) = admission {
      let submittedIDs = Set(submission.attachments.map(\.id))
      value.submission = submission
      value.returnedText = String(splitAfterReturns().returned)
      value.attachments.removeAll { submittedIDs.contains($0.id) }
    }
    return value
  }
  /// Whom the draft is for, as it would be saved.
  var draftAddressing: DraftAddressing {
    DraftAddressing(destination: destination, restoredFrom: restoredFrom, source: source)
  }
  private func draftChanged() {
    draftRevision &+= 1
    scheduleDraftSave()
  }
  private func scheduleDraftSave() {
    guard draftReady, !changingDraft, let persistence else { return }
    persistentRevision &+= 1
    let revision = persistentRevision
    let value = currentDraft
    Task { [weak self] in
      do { try await persistence.save(value, revision: revision) } catch {
        if let self, self.persistentRevision == revision {
          self.draftError = error.localizedDescription
          self.logComposer(.saveFailed, error: error)
        }
      }
    }
  }
  private func persistDraft() async throws {
    guard let persistence else { return }
    guard draftReady else { throw SharedDraftError.busy }
    persistentRevision &+= 1
    try await persistence.save(currentDraft, revision: persistentRevision)
  }
  @discardableResult func saveDraft() async -> Bool {
    do {
      try await persistDraft()
      // The saved record no longer references these admitted copies. A failed
      // checkpoint must keep them available for another restoration attempt.
      if let store = draftStore {
        let retired = retiredDraftFiles
        retiredDraftFiles = []
        for file in retired {
          do { try await store.remove(file) } catch { retiredDraftFiles.append(file) }
        }
      }
      draftError = nil
      return true
    } catch {
      draftError = error.localizedDescription
      logComposer(.saveFailed, error: error)
      return false
    }
  }
  func restoreDraft() async {
    guard !draftReady, !restoringDraft, let persistence else { return }
    restoringDraft = true
    defer { restoringDraft = false }
    let revision = draftRevision
    do {
      let restored = try await persistence.load(from: attachmentStore())
      guard draftRevision == revision, draft.isEmpty, attachments.isEmpty else {
        throw AttachmentError.unavailable(
          "The saved draft was preserved. Clear the current composer before restoring it.")
      }
      changingDraft = true
      draft = restored.draft.text
      mode = restored.draft.mode
      attachments = restored.draft.attachments
      consumedTransfers = restored.draft.consumedTransfers
      composerID = restored.draft.composerID ?? composerID
      retiredDraftFiles = restored.retiredAttachments
      // Last, since the text's and files' didSet drops a restored source while both are empty.
      adoptAddressing(restored.draft.addressing)
      if let reference = restored.draft.workResponse {
        pendingContext = .work(.init(reference: reference, laneEpoch: nil))
      }
      recoveredWorkResponse = restored.draft.recoveredWorkResponse
      persistentRevision = restored.revision
      changingDraft = false
      draftReady = true
      logComposer(.restored)
      pendingSharedImport = !consumedTransfers.isEmpty
      _ = await saveDraft()
      guard sharedInbox != nil || consumedTransfers.isEmpty else {
        throw SharedDraftError.notConfigured
      }
      await receiveSharedDrafts()
    } catch { draftError = error.localizedDescription }
  }
  /// Restores whom the saved draft is for. A chip, stamp or source coordinator not saved now,
  /// whether removed earlier or not loaded, is marked removed, so Send blocks instead of reaching
  /// another.
  private func adoptAddressing(_ addressing: DraftAddressing) {
    let named = [addressing.destination.coordinator, addressing.restoredFrom].compactMap { $0 }
    for id in named where !profiles.contains(where: { $0.id == id }) {
      removed[id] = removed[id] ?? "A coordinator"
    }
    source = addressing.source
    restoredFrom = addressing.restoredFrom
    destination = addressing.destination
  }
  func receiveSharedDrafts() async {
    guard let sharedInbox else { return }
    let waiting = sharedInbox.hasWaitingBatch()
    if waiting { await takeOverFromWorkProducers() }
    guard draftReady, !preparingAttachments, !admitting, persistence != nil else { return }
    guard !Task.isCancelled else { return }
    draftFileOperations += 1
    defer { draftFileOperations -= 1 }
    do {
      let store = try attachmentStore()
      try await retireAcknowledgedTransfers(in: sharedInbox)
      if waiting {
        // One activation must not drain an unbounded queue or overfill the composer.
        for _ in 0..<AttachmentLimits.maximumCount {
          let consumed = try await sharedInbox.consumeNext(into: store) { [self] batch in
            try await adoptSharedDraft(batch)
          }
          guard consumed else { break }
          // Only acknowledged IDs may leave the durable host ledger. A crash
          // before this cleanup is harmless and is reconciled on next launch.
          try await retireAcknowledgedTransfers(in: sharedInbox)
        }
      }
      draftError = nil
    } catch {
      if !(error is CancellationError) { draftError = error.localizedDescription }
    }
  }
  private func retireAcknowledgedTransfers(in inbox: SharedDraftInbox) async throws {
    let acknowledged = consumedTransfers.filter { inbox.acknowledged($0) }
    consumedTransfers.subtract(acknowledged)
    pendingSharedImport = !consumedTransfers.isEmpty
    if !acknowledged.isEmpty { try await persistDraft() }
  }
  private func adoptSharedDraft(_ batch: SharedDraftBatch) async throws {
    if !consumedTransfers.contains(batch.id) {
      let existingFiles = workResponseTarget == nil ? attachments.count : 0
      guard batch.attachments.count <= AttachmentLimits.maximumCount - existingFiles else {
        throw AttachmentError.tooMany
      }
      changingDraft = true
      parkWorkComposer()
      if !batch.note.isEmpty { draft += (draft.isEmpty ? "" : "\n\n") + batch.note }
      attachments.append(contentsOf: batch.attachments)
      consumedTransfers.insert(batch.id)
      changingDraft = false
    }
    pendingSharedImport = true
    // This complete atomic record, including the UUID, must reach disk before
    // SharedDraftInbox is allowed to acknowledge or delete the source batch.
    try await persistDraft()
  }

  /// True with two or more saved coordinators, when the feed names them and the composer
  /// addresses them.
  var multiple: Bool { profiles.count > 1 }
  /// True while the composer names who gets the draft: with two or more saved coordinators, or
  /// once one was removed. With one saved and none removed it works as on `main`.
  var addressesByName: Bool { multiple || !removed.isEmpty }
  /// True while the feed names coordinators, with two or more saved and All shown. It never gates
  /// the composer, which reads `multiple` and `addressesByName`.
  var namesLanes: Bool { multiple && scope == .all }
  /// The chip the composer draws while the composer names recipients. With one coordinator saved
  /// and none removed none is drawn, as on `main`, though a restored draft keeps its chip, so it
  /// stays its source's when another coordinator is added.
  var shownChip: ProfileID? { addressesByName ? destination.chip : nil }

  /// Addresses the draft to `id` alone and keeps its text, as "Address to Work only" does. A
  /// coordinator no longer saved blocks Send as a stale chip does. While a Send is admitting it
  /// changes nothing.
  func setChip(_ id: ProfileID) {
    guard !admitting, !producingWorkResponse else { return }
    destination = .chip(id)
  }

  /// The chip's ⓧ. The draft goes to every coordinator, as its hint says, and a restored draft's
  /// text stays literal. While a Send is admitting the chip stays, since a changed draft would keep
  /// the sent text in the composer.
  func removeChip() {
    guard !admitting, !producingWorkResponse, case .chip = destination else { return }
    destination = .open
  }

  /// Shows a scope and saves it for the device, with fresh rows. It changes no draft, lane or
  /// session.
  func show(_ scope: FeedScope) {
    guard scope != requested else { return }
    requested = scope
    preference.save(scope)
  }

  func name(_ id: ProfileID) -> String {
    profiles.first { $0.id == id }?.name.description ?? removed[id] ?? "Coordinator"
  }

  func paired(_ id: ProfileID) -> Bool { lanes.first { $0.id == id }?.session != nil }

  func laneEpoch(_ id: ProfileID) -> Int { laneEpochs[id] ?? 0 }

  /// For the UI: whether `id` is saved and not being removed.
  func isSaved(_ id: ProfileID) -> Bool {
    removed[id] == nil && profiles.contains { $0.id == id }
  }

  /// `base` led by the coordinator's name while several are saved, as in "Work · Jobs and work".
  func laneTitle(_ base: String, for id: ProfileID) -> String {
    multiple ? "\(name(id)) · \(base)" : base
  }

  /// A coordinator's line under the feed and in Settings. When its address answers as another
  /// saved coordinator, the line names that one and points to this one's address, since editing
  /// it keeps the queue that Remove would delete.
  func laneError(_ id: ProfileID) -> String? {
    guard let snapshot = snapshots[id] else { return nil }
    guard let found = snapshot.answeredAs,
      let other = profiles.first(where: { $0.id != id && $0.pin == found })
    else { return snapshot.error }
    return "This address now answers as \(other.name). Edit \(name(id))'s address."
  }

  /// Every saved coordinator's news, in profile order, for whichever switcher is drawn.
  var news: [LaneNews] {
    let owners = held.map(owner)
    return profiles.map { profile in
      let id = profile.id
      let count = snapshots[id]?.liveReplies ?? 0
      return LaneNews(
        id: id, unseen: max(0, count - (seen[id]?.count ?? count)), attention: attention(id),
        held: owners.filter { $0 == id }.count)
    }
  }

  private func attention(_ id: ProfileID) -> LaneNews.Attention? {
    guard paired(id) else { return .notPaired }
    guard let snapshot = snapshots[id] else { return nil }
    if let error = laneError(id) { return .error(error) }
    return snapshot.connection == .disconnected ? .notConnected : nil
  }

  /// Adds a saved coordinator's lane, or replaces an unpaired lane with its paired one.
  /// A lane whose session was live must be detached first, so two sessions never share
  /// an outbox. A removed coordinator gets none. Connecting is `reconcile`'s job.
  func attach(_ lane: Lane) {
    guard removed[lane.id] == nil else { return }
    observations.removeValue(forKey: lane.id)?.cancel()
    if let index = lanes.firstIndex(where: { $0.id == lane.id }) {
      lanes[index] = lane
    } else {
      // Lanes keep profile order, the feed's tiebreak between equal receive times.
      let rank = { (id: ProfileID) in self.profiles.firstIndex { $0.id == id } ?? .max }
      lanes.insert(
        lane, at: lanes.firstIndex { rank($0.id) > rank(lane.id) } ?? lanes.endIndex)
    }
    if let session = lane.session {
      snapshots[lane.id] = nil
      laneEpochs[lane.id, default: 0] += 1
      refresh()
      observations[lane.id] = observe(session, lane: lane.id)
      if let inputs = unstaging.removeValue(forKey: lane.id) {
        Task { for input in inputs { await withdraw(input, from: session, lane: lane.id) } }
      }
    }
  }

  /// Retires the lane's session, then drops the lane. Every session that is not in a lane is
  /// retired, so nothing connects, sends or writes the profile's directory through it again. The
  /// composer names what the retirement cancelled before it left the phone.
  func detach(_ id: ProfileID) async {
    if lanes.contains(where: { $0.id == id && $0.session != nil }) {
      laneEpochs[id, default: 0] += 1
    }
    let cancelled = await lanes.first { $0.id == id }?.session?.retire() ?? []
    if let index = lanes.firstIndex(where: { $0.id == id }) {
      let lane = lanes.remove(at: index)
      observations.removeValue(forKey: id)?.cancel()
      registration?.disconnect(id)
      if lane.session != nil {
        snapshots[id] = nil
        if !multiple { failure = nil }
        refresh()
      }
    }
    report(cancelled.compactMap { input in missed(id, input, .retired).map { (id, input, $0) } })
  }

  /// Connects every lane while the app is active, and disconnects every lane no lease holds while
  /// it is not. An older call that finishes last never undoes a newer one, since `reconcile` acts
  /// on the latest demand.
  func setActive(_ active: Bool) async {
    demand.sceneActive = active
    logComposer(active ? .active : .inactive)
    for id in lanes.map(\.id) { await reconcile(id) }
  }

  /// Tells lane `id`'s session to connect or disconnect, as `demand` wants it, and returns once
  /// it has been told. Until the model ends, nothing else in it connects or disconnects a lane's
  /// session. A lane has one call in flight at a time, so two never overlap on one session. A
  /// caller that waited for one reads `demand` and the lane again, so a change made while a call
  /// was in flight is acted on by the `reconcile` that follows it. A session already told what
  /// `demand` wants is left alone, because `connect` redials a connected session and would cut
  /// the requests in flight on it.
  func reconcile(_ id: ProfileID) async {
    while let call = lifecycles[id]?.inFlight { await call.value }
    guard pendingCall(id) != nil else { return }
    // A task of its own, which later callers can await and a cancelled caller does not cancel.
    let call = Task { await tell(id) }
    lifecycles[id, default: Lifecycle()].inFlight = call
    await call.value
  }

  /// Makes the one call lane `id`'s session is due, and records what the session was told.
  private func tell(_ id: ProfileID) async {
    if let call = pendingCall(id) {
      lifecycles[id, default: Lifecycle()].told = .init(
        session: call.session, call: call.connect ? .connect : .disconnect)
      lifecycles[id]?.restart = false
      if !call.connect {
        await call.session.disconnect()
      } else if await call.session.connect() == .outboxUnreadable {
        lifecycles[id]?.told = .init(session: call.session, call: .outboxUnreadable)
      }
    }
    lifecycles[id]?.inFlight = nil
  }

  /// What lane `id`'s session must be told next: what `demand` wants, if that is not what it was
  /// last told, or a redial "Try again" asked for. Nil when neither applies or it has no session.
  private func pendingCall(_ id: ProfileID) -> (session: CoordinatorSession, connect: Bool)? {
    guard let session = lanes.first(where: { $0.id == id })?.session else { return nil }
    let wanted = demand.wants(id)
    let restart = wanted && lifecycles[id]?.restart == true
    return told(session, on: id) != (wanted ? .connect : .disconnect) || restart
      ? (session, wanted) : nil
  }

  /// What `session` was last told as lane `id`'s session, or nil if it has been told nothing.
  private func told(_ session: CoordinatorSession, on id: ProfileID) -> Lifecycle.Told.Call? {
    lifecycles[id]?.told.flatMap { $0.session === session ? $0.call : nil }
  }

  /// Holds lane `id` connected while `body` runs, whatever the scene is doing. The lane is dialed
  /// only if nothing else had it connecting, and it disconnects after `body` only if nothing else
  /// wants it, before this returns. `body` runs once, on the lane's session, and only after that
  /// session itself reported connected within `limit`. Otherwise `body` never runs, and this throws
  /// `LaneError.gone` or `.notPaired` for a lane without a session, `.outboxUnreadable` as soon
  /// as the session has dialed nothing because it could not read its saved outbox, `.unanswered`
  /// once `limit` passes, or `CancellationError` for a cancelled task.
  func withConnection<T>(
    to id: ProfileID, within limit: Duration, _ body: (CoordinatorSession) async throws -> T
  ) async throws -> T {
    try Task.checkCancellation()
    _ = try session(on: id)
    let deadline = ContinuousClock.now + limit
    let lease = demand.take(id)
    let outcome: Result<T, any Error>
    do {
      await reconcile(id)
      let session = try await awaitConnection(id, until: deadline)
      outcome = .success(try await body(session))
    } catch {
      outcome = .failure(error)
    }
    demand.drop(lease)
    await reconcile(id)
    // A session can report a request that this task's cancellation cut as a closed connection.
    if Task.isCancelled, case .failure = outcome { throw CancellationError() }
    return try outcome.get()
  }

  /// Returns lane `id`'s session once it reports connected with no lifecycle call on the lane in
  /// flight, since a redial closes the connection that a read before it saw. It asks the session,
  /// because `snapshots` is a copy that trails it. A session that dialed nothing for want of its
  /// outbox ends the wait at once, since nothing dials it again until the next `reconcile`.
  private func awaitConnection(_ id: ProfileID, until deadline: ContinuousClock.Instant)
    async throws -> CoordinatorSession
  {
    while true {
      let session = try session(on: id)
      let connected = await session.connectionState == .connected
      // Checked after the last await before the body, so a cancelled or late caller never runs it.
      try Task.checkCancellation()
      if told(session, on: id) == .outboxUnreadable { throw LaneError.outboxUnreadable(name(id)) }
      guard ContinuousClock.now < deadline else { throw LaneError.unanswered(name(id)) }
      if connected, lifecycles[id]?.inFlight == nil { return session }
      try await Task.sleep(for: .milliseconds(5))
    }
  }

  /// "Try again": redials now instead of waiting out the backoff, one lane or every lane that is
  /// not connected. A lane nothing wants connected stays down.
  func reconnect(_ id: ProfileID? = nil) async {
    for lane in lanes.map(\.id) where id == lane || (id == nil && !connected(lane)) {
      guard demand.wants(lane), paired(lane) else { continue }
      lifecycles[lane, default: Lifecycle()].restart = true
      await reconcile(lane)
    }
  }

  private func observe(_ session: CoordinatorSession, lane id: ProfileID) -> Task<Void, Never> {
    Task { [weak self] in
      var connected = false
      for await update in session.updates {
        guard !Task.isCancelled, let self else { return }
        self.apply(update, lane: id)
        guard (update.connection == .connected) != connected else { continue }
        connected.toggle()
        // Only this lane's own session carries its installation ID.
        if !connected {
          self.registration?.disconnect(id)
        } else if let registration = self.registration {
          let syncSidechats =
            update.sidechatsSupported && self.activeSidechat == nil
            && self.inspectedConversation == nil
          Task {
            await registration.connect(session.notificationChannel)
            if syncSidechats {
              await self.syncSidechatNotificationOverrides(lane: id)
            }
          }
        }
      }
    }
  }

  private func connected(_ id: ProfileID) -> Bool { snapshots[id]?.connection == .connected }

  // MARK: - Conversation settings and Jobs and work, each on one coordinator

  /// The one way a lane control reaches a session. It runs `run` once and retries nothing, and
  /// nothing comes back from a session that changed under the call.
  func onLane<T>(_ id: ProfileID, _ run: (CoordinatorSession) async throws -> T) async throws -> T {
    let session = try session(on: id)
    let epoch = laneEpoch(id)
    let value: T
    do { value = try await run(session) } catch {
      if let name = removed[id] { throw LaneError.gone(name) }
      // A session throws CancellationError when its connection is cut mid-request. Only this
      // task's own cancellation stays one.
      if laneEpoch(id) != epoch || (error is CancellationError && !Task.isCancelled) {
        throw LaneError.interrupted(name(id))
      }
      throw error
    }
    guard laneEpoch(id) == epoch else { throw LaneError.interrupted(name(id)) }
    return value
  }

  /// Lane `id`'s session, or why it has none.
  private func session(on id: ProfileID) throws -> CoordinatorSession {
    if let name = removed[id] { throw LaneError.gone(name) }
    guard let lane = lanes.first(where: { $0.id == id }) else { throw LaneError.gone(name(id)) }
    guard let session = lane.session else { throw LaneError.notPaired(name(id)) }
    return session
  }
  /// Opens this inspection on `owner`'s coordinator `id`, over a read-only session that the
  /// coordinator's own session mints and ends.
  func connectInspection(using owner: ChatModel, lane id: ProfileID) async {
    guard let conversation = inspectedConversation, lanes.isEmpty else {
      failure = ConnectionError.closed.localizedDescription
      return
    }
    do {
      let minted = try await owner.onLane(id) { await $0.inspector(conversation) }
      guard let inspector = minted else { throw ConnectionError.closed }
      profiles = owner.profiles.filter { $0.id == id }
      lanes = [Lane(id: id, session: inspector)]
      snapshots[id] = nil
      observations[id] = observe(inspector, lane: id)
      demand.sceneActive = owner.demand.sceneActive
      if demand.sceneActive { await reconcile(id) }
    } catch { failure = error.localizedDescription }
  }
  /// Opens this standing side chat on `owner`'s coordinator `id`, over an interactive session that
  /// the coordinator's own session mints and ends, with its own isolated outbox and ledger.
  func connectSidechat(using owner: ChatModel, lane id: ProfileID, sidechat: SidechatSummary) async
  {
    guard lanes.isEmpty else {
      failure = ConnectionError.closed.localizedDescription
      return
    }
    activeSidechat = sidechat
    do {
      let minted = try await owner.onLane(id) { await $0.sidechatSession(sidechat) }
      guard let session = minted else { throw ConnectionError.closed }
      profiles = owner.profiles.filter { $0.id == id }
      lanes = [Lane(id: id, session: session)]
      snapshots[id] = nil
      observations[id] = observe(session, lane: id)
      demand.sceneActive = owner.demand.sceneActive
      if demand.sceneActive { await reconcile(id) }
    } catch { failure = error.localizedDescription }
  }
  /// True when at least one connected coordinator advertises standing side chats.
  var sidechatsSupported: Bool {
    lanes.contains { snapshots[$0.id]?.sidechatsSupported == true }
  }
  /// True while `lane` is connected and advertises standing side chats.
  func sidechatsReady(_ lane: ProfileID) -> Bool {
    snapshots[lane].map { $0.sidechatsSupported && $0.connection == .connected } ?? false
  }
  /// Default coordinator lane when opening the Side chats list from Main.
  func defaultSidechatLane() -> ProfileID? {
    if let shown = scope.coordinator, snapshots[shown]?.sidechatsSupported == true { return shown }
    return lanes.first(where: { snapshots[$0.id]?.sidechatsSupported == true })?.id
      ?? scope.coordinator ?? profiles.first?.id
  }
  func listSidechats(includeArchived: Bool = false, lane: ProfileID) async throws
    -> [SidechatSummary]
  {
    let items = try await onLane(lane) {
      try await $0.listSidechats(includeArchived: includeArchived)
    }
    if includeArchived {
      await registration?.setSidechatAlertsOn(
        items.contains { $0.notifications == .on }, for: lane)
    }
    return items
  }
  func createSidechat(_ request: NativeRequestCreateSidechat, lane: ProfileID) async throws
    -> SidechatSummary
  {
    let created = try await onLane(lane) { try await $0.createSidechat(request) }
    if created.notifications == .on {
      await registration?.setSidechatAlertsOn(true, for: lane)
    }
    return created
  }
  func updateSidechat(_ request: NativeRequestUpdateSidechat, lane: ProfileID) async throws
    -> SidechatSummary
  {
    let updated = try await onLane(lane) { try await $0.updateSidechat(request) }
    if activeSidechat?.conversationId == updated.conversationId {
      await applyLocalSidechatUpdate(updated)
    }
    if updated.notifications == .on {
      await registration?.setSidechatAlertsOn(true, for: lane)
    } else if registration?.hasSidechatOverrides(lane) == true {
      await syncSidechatNotificationOverrides(lane: lane)
    }
    return updated
  }
  /// Updates local side chat metadata and pushes it into the active side chat session so subsequent
  /// streaming or history snapshots never revert settings edits.
  func applyLocalSidechatUpdate(_ updated: SidechatSummary) async {
    guard activeSidechat?.conversationId == updated.conversationId else { return }
    activeSidechat = updated
    for lane in lanes {
      await lane.session?.updateActiveSidechat(updated)
    }
  }
  private func syncSidechatNotificationOverrides(lane: ProfileID) async {
    guard let registration else { return }
    if let items = try? await onLane(lane, { try await $0.listSidechats(includeArchived: true) }) {
      await registration.setSidechatAlertsOn(
        items.contains { $0.notifications == .on }, for: lane)
    }
  }
  /// Keeps an inspection or side chat connected until the task that owns it is cancelled.
  func runUntilCancelled() async {
    let lifetime = AsyncStream<Void> { _ in }
    for await _ in lifetime {}
    for observation in observations.values { observation.cancel() }
    observations = [:]
    let sessions = lanes.compactMap(\.session)
    lanes = []
    connection = .disconnected
    if activeSidechat != nil, persistence == nil, !attachments.isEmpty {
      let unsent = attachments
      attachments = []
      if let store = draftStore {
        for file in unsent { try? await store.remove(file) }
      }
    }
    for session in sessions { await session.retire() }
  }
  func jobs(_ id: String? = nil, lane: ProfileID) async throws -> NativeJobStatus {
    let status = try await onLane(lane) { try await $0.jobs(id) }
    if case .list(let listing) = status { spotlight?.list(listing.jobs, of: lane) }
    return status
  }
  func retryJob(_ id: String, lane: ProfileID) async throws -> ScheduledJobStatus {
    try await onLane(lane) { try await $0.retryJob(id) }
  }
  func conversations(query: String = "", cursor: String? = nil, lane: ProfileID) async throws
    -> NativeEventConversations
  {
    try await onLane(lane) { try await $0.conversations(query: query, cursor: cursor) }
  }
  func dreamsList(lane: ProfileID) async throws -> NativeEventDreamsList {
    try await onLane(lane) { try await $0.dreamsList() }
  }
  func dreamsShow(_ run: String, lane: ProfileID) async throws -> DreamsRunDetail {
    try await onLane(lane) { try await $0.dreamsShow(run) }
  }
  func dreamsApply(run: String, approve: String, lane: ProfileID) async throws
    -> NativeEventDreamsApplied
  {
    try await onLane(lane) { try await $0.dreamsApply(run: run, approve: approve) }
  }
  /// Reads the lane's conversation settings, or changes them. The value lands in the lane's
  /// snapshot through its session's own publish.
  func settings(change: ConversationChange? = nil, lane: ProfileID) async throws {
    _ = try await onLane(lane) { try await $0.settings(change: change) }
  }

  // MARK: - Addressing

  /// Who Send reaches with the current draft from the scope shown, or why it does not.
  var addressing: Addressing {
    guard let target = workResponseTarget else {
      return address(
        draft, hasAttachments: !attachments.isEmpty, destination: destination, in: scope)
    }
    let reference = target.reference
    guard isSaved(reference.lane), target.laneEpoch == laneEpoch(reference.lane) else {
      return .blocked("Select this item again in Active work to send the response.")
    }
    guard compatibleWithWorkDraft(reference) else {
      return .blocked(
        "This draft is addressed elsewhere. Change its recipient or cancel the work response.")
    }
    return address(
      draft, hasAttachments: !attachments.isEmpty, destination: .chip(reference.lane), in: scope)
  }

  private func compatibleWithWorkDraft(_ reference: WorkResponseReference) -> Bool {
    !reference.conflictsWithLeadingTags
      && [destination.coordinator, restoredFrom].compactMap { $0 }.allSatisfy {
        $0 == reference.lane
      }
  }

  /// True while the draft is the coordinator's. That is while the coordinator is its chip, the
  /// draft began in its conversation or was restored from it, or a typed tag with its name leads it.
  func addresses(_ id: ProfileID) -> Bool {
    if recoveredWorkResponse?.metadata.reference.lane == id { return true }
    if !composerIsEmpty || producingWorkResponse, workResponseTarget?.reference.lane == id {
      return true
    }
    if destination.coordinator == id || restoredFrom == id { return true }
    if let work = workResponseTarget, !work.reference.conflictsWithLeadingTags { return false }
    guard destination.chip == nil, restoredFrom == nil,
      let name = profiles.first(where: { $0.id == id })?.name.description
    else { return false }
    return Addressing.leadingTags(draft).tags.contains { $0.lowercased() == name.lowercased() }
  }

  /// Parses the draft over every coordinator not removed, then applies the veto of the scope shown.
  /// An empty composer with no chip or stamp in one coordinator's feed reads as begun there, since
  /// the first character will stamp it. With `anyConnection`, a coordinator not connected counts
  /// as connected.
  private func address(
    _ text: String, hasAttachments: Bool, destination: DraftDestination, in scope: FeedScope,
    anyConnection: Bool = false
  ) -> Addressing {
    // A restored message stays its source's under any chip, so a removed source blocks it.
    if let lane = restoredFrom, let name = removed[lane] {
      return .blocked("\(name) was removed")
    }
    let effective =
      text.isEmpty && !hasAttachments && destination == .open
      ? scope.coordinator.map(DraftDestination.begunIn) ?? .open : destination
    // A restored message's text is never a tag, whatever its chip (DESIGN-REVIEW A2).
    let parsed = Addressing.parse(
      text, hasAttachments: hasAttachments, destination: effective, literal: restoredFrom != nil,
      among: lanes.filter { removed[$0.id] == nil }.map {
        .init(
          id: $0.id, name: name($0.id), paired: $0.session != nil,
          connected: anyConnection || connected($0.id))
      }, removed: removed)
    let unbound =
      effective == .open && restoredFrom == nil && Addressing.leadingTags(text).tags.isEmpty
    return parsed.gated(by: scope, unbound: unbound)
  }

  /// The line under the composer with two or more saved coordinators, or once one was removed.
  var recipientLine: String {
    switch addressing {
    case .to(let ids, _), .empty(let ids): "To " + joinedNames(ids.map(name))
    case .blocked(let reason): reason
    case .elsewhere(let ids, _): "This draft goes to " + joinedNames(ids.map(name))
    }
  }

  /// Saved coordinators matching an `@` still being typed in the committed text, for the picker
  /// above the composer. A restored draft offers none, since choosing one replaces the draft.
  var pickerMatches: [CoordinatorProfile] {
    guard workResponseTarget == nil, addressesByName, destination.chip == nil, restoredFrom == nil,
      committed.first == "@",
      !committed.contains(where: \.isWhitespace)
    else { return [] }
    let typed = committed.dropFirst().lowercased()
    return profiles.filter {
      removed[$0.id] == nil && $0.name.description.lowercased().hasPrefix(typed)
    }
  }

  func choose(_ id: ProfileID) {
    guard removed[id] == nil, workResponseTarget == nil else { return }
    destination = .chip(id)
    draft = ""
  }

  /// The field's text, and that text without what an input method is still composing.
  func edit(_ text: String, committed: String) {
    // Send's clear reports the emptied field back. An echo of the draft is not an edit.
    if draft != text { draft = text }
    self.committed = committed
  }

  /// A complete leading tag followed by a space becomes the chip, and the text after it is
  /// never read for tags. The composer calls this whenever the committed text changes. A restored
  /// draft's text is literal for good, so no tag in it ever becomes the chip, and none does while
  /// an input method is still composing the draft.
  func promoteTypedTag() {
    guard workResponseTarget == nil, addressesByName, destination.chip == nil, restoredFrom == nil,
      committed == draft,
      draft.first == "@"
    else { return }
    let word = draft.dropFirst().prefix { !$0.isWhitespace }
    let named = profiles.filter { $0.name.description.lowercased() == word.lowercased() }
    guard word.endIndex < draft.endIndex, let match = named.first, named.count == 1 else { return }
    destination = .chip(match.id)
    let typed = draft
    draft = String(draft[draft.index(after: word.endIndex)...])
    promotion = Promotion(typed: typed, rest: draft)
  }

  // MARK: - Feedback

  /// Records the screen for typed `/feedback` and the recording gesture. The app installs it.
  @ObservationIgnored var feedbackRecorder: (any FeedbackRecorder)? {
    didSet { pushFeedbackTarget() }
  }

  /// The coordinator a recording goes to: the one the feed shows, while every held message it
  /// shows is that coordinator's.
  var feedbackTarget: FeedbackTarget? {
    .shown(scope: scope, profiles: profiles, removed: removed, owners: shownHeld.map(owner))
  }

  /// Runs on each change to what `feedbackTarget` reads.
  private func pushFeedbackTarget() { feedbackRecorder?.setTarget(feedbackTarget) }

  private typealias FeedbackDraft = (description: String, recipients: [ProfileID])

  /// A `/feedback` draft's description and whom the draft names. Send's grammar reads the
  /// recipients, with every coordinator counted as connected, since the recording reaches its
  /// coordinator through the Mac, and with no scope veto, since the target is the coordinator the
  /// feed shows. nil for any other draft.
  private var feedbackDraft: FeedbackDraft? {
    guard activeSidechat == nil, workResponseTarget == nil else { return nil }
    let parsed = address(
      draft, hasAttachments: !attachments.isEmpty, destination: destination, in: .all,
      anyConnection: true)
    guard case .to(let ids, let body) = parsed else {
      return feedbackDescription(in: draft).map { ($0, []) }
    }
    return feedbackDescription(in: body).map { ($0, ids) }
  }

  /// Starts a recording for the target that carries the draft's description, or says why not.
  private func startRecording(_ feedback: FeedbackDraft) -> FeedbackRefusal? {
    guard let target = feedbackTarget else { return .noCoordinator }
    guard feedback.recipients == [target.profile] else {
      return .addressedElsewhere(name(target.profile))
    }
    guard attachments.isEmpty else { return .files }
    guard let recorder = feedbackRecorder, recorder.isPaired else { return .unpaired }
    return FeedbackRefusal(recorder.start(description: feedback.description))
  }

  // MARK: - Send

  enum SendBlocker: Equatable {
    case draftNotRestored
    case sharedImport
    case admitting
    case preparingAttachments
    case dictating
    case addressing(Addressing)
  }

  var sendBlocker: SendBlocker? {
    if !draftReady { return .draftNotRestored }
    if pendingSharedImport { return .sharedImport }
    if admitting || selectingWorkResponse { return .admitting }
    if preparingAttachments { return .preparingAttachments }
    if workResponseTarget != nil, dictationInProgress { return .dictating }
    if producingWorkResponse { return .preparingAttachments }
    if feedbackDraft != nil { return nil }
    guard case .to = addressing else { return .addressing(addressing) }
    return nil
  }

  /// True while Send would take the draft. A `/feedback` draft can always be tried, and a tap that
  /// starts no recording says why.
  var canSend: Bool { sendBlocker == nil }

  struct DraftMark: Equatable {
    fileprivate let revision: Int
    fileprivate let scope: FeedScope
    fileprivate let workResponse: WorkResponseTarget?
  }

  var draftMark: DraftMark {
    DraftMark(revision: draftRevision, scope: scope, workResponse: workResponseTarget)
  }

  var dictationAllowed: Bool {
    guard draftReady, !admitting, !selectingWorkResponse, !pendingSharedImport, !dictationInProgress
    else { return false }
    guard let work = workResponseTarget else { return true }
    return compatibleWithWorkDraft(work.reference) && !preparingAttachments
  }

  func beginDictation() { draftProducers.insert(.dictation) }

  func endDictation() { endProducing(.dictation) }

  func beginPicker() -> UUID? {
    guard !preparingAttachments, takesFiles() else { return nil }
    let picker = UUID()
    draftProducers.insert(.picker(picker))
    return picker
  }

  func endPicker(_ picker: UUID) { endProducing(.picker(picker)) }

  private func endProducing(_ producer: DraftProducer) {
    draftProducers.remove(producer)
    resumeWorkProducerWaiters()
  }

  private func takeOverFromWorkProducers() async {
    while producingWorkResponse {
      voidHeldDictationSend()
      await withCheckedContinuation { workProducerWaiters.append($0) }
    }
  }

  private func voidHeldDictationSend() { draftRevision &+= 1 }

  private func resumeWorkProducerWaiters() {
    guard !producingWorkResponse else { return }
    let waiters = workProducerWaiters
    workProducerWaiters.removeAll()
    for waiter in waiters { waiter.resume() }
  }

  func send() async {
    await startSend()?.value
  }

  /// A recipient with the session it had at the tap. A session retired since refuses its stage,
  /// and no other session stands in for it.
  private typealias Target = (id: ProfileID, session: CoordinatorSession)

  /// A Send refused in the tap's own turn, which keeps the draft as it is.
  @discardableResult
  private func ignoreSend(_ reason: String? = nil) -> Task<Void, Never>? {
    if let reason { failure = reason }
    logComposer(.sendIgnored)
    return nil
  }

  /// Send's tap. A `/feedback` draft starts a recording and any other draft starts a Send. True
  /// once the draft left the composer.
  func submit() -> Bool {
    guard let feedback = feedbackDraft else { return startSend() != nil }
    logComposer(.sendRequested)
    guard canSend else {
      ignoreSend()
      return false
    }
    if let refusal = startRecording(feedback) {
      ignoreSend(refusal.message)
      return false
    }
    failure = nil
    draft = ""
    destination = .open
    return true
  }

  /// Snapshot and clear on the button's event, before scheduling any async work. The draft, its
  /// recipients and their sessions all come from the tap, so nothing after it, whether a switch,
  /// an edit or an address change, decides where the message goes. The message is then saved in
  /// every recipient's outbox before any of them starts, so a refusal leaves nothing queued
  /// anywhere and the text comes back to the composer. A `/feedback` draft never goes to a
  /// coordinator, since `submit()` records it.
  @discardableResult
  func startSend() -> Task<Void, Never>? {
    logComposer(.sendRequested)
    guard canSend, feedbackDraft == nil, case .to(let recipients, let body) = addressing else {
      return ignoreSend()
    }
    let text = draft
    let workResponse = workResponseTarget
    let targets: [Target] = recipients.compactMap { id in
      lanes.first { $0.id == id }?.session.map { (id, $0) }
    }
    guard targets.count == recipients.count else { return ignoreSend() }
    let mode = mode
    let original = source
    let addressedTo = DraftAddressing(destination: destination, restoredFrom: restoredFrom)
    let files = attachments
    let isControl =
      workResponse == nil && activeSidechat == nil && CoordinatorSession.isControlInput(text)
    if !isControl, let reply = pendingReply, let replyLane = reply.lane,
      recipients != [replyLane]
    {
      report(
        "Nothing was sent. Reply target belongs to \(name(replyLane)); address \(name(replyLane)) alone or clear the reply banner first."
      )
      return ignoreSend()
    }
    let context = isControl ? nil : pendingContext
    let reply = isControl ? nil : pendingReply?.reference
    let message = workResponse?.reference.message(with: body) ?? body
    let workDraft = workResponse.map { captureWorkDraft($0.reference) }
    let submission = submission(
      ComposerInputIdentity(composerID: composerID), text: text, files: files, at: targets,
      workResponse: workDraft?.metadata)
    sendsStarted += 1
    let sendOrder = sendsStarted
    // Clear the actual bound value before any await. The pending admission
    // retains the recovery copy until the durable outboxes take ownership.
    admission = .pending(submission)
    changingDraft = true
    if workDraft != nil {
      emptyWorkComposer()
    } else {
      if !isControl { pendingContext = nil }
      draft = ""
    }
    changingDraft = false
    logComposer(.cleared)
    let clearedRevision = draftRevision
    return Task {
      var admitted = false
      var departing: [ControlDeparture] = []
      defer {
        admission = nil
        if !admitted, workDraft == nil {
          putBack(text, of: sendOrder)
          if pendingContext == nil {
            pendingContext = context
          }
        }
        // A composer emptied during the Send kept whom its draft was for until now.
        forgetClearedSource()
      }
      // The pending identity must be durable before the independent outboxes can
      // claim it. New typing and files remain separate from this submitted note.
      let checkpoint = await saveDraft()
      if checkpoint {
        admitted = await admit { [self] in
          let delivery = await deliver(
            message, mode: mode, files: files, replyTo: reply, to: targets,
            receipt: submission.identity)
          departing = delivery.departing
          return delivery.admitted
        }
      }
      guard admitted else {
        if let workDraft {
          admission = .saved
          recoverWorkDraft(workDraft, laneEpoch: workResponse?.laneEpoch)
          if checkpoint { _ = await saveDraft() }
        }
        return
      }
      // The outboxes own this message even if their connections have since stopped.
      admission = .saved
      logComposer(.outboxSaved)
      if !departing.isEmpty {
        Task {
          await putBack(text, of: sendOrder, addressedTo: addressedTo, unlessAnyWrote: departing)
        }
      }
      // Who the draft is for goes with the Send only while nothing changed since its tap.
      if draftRevision == clearedRevision {
        restoredFrom = nil
        destination = .open
      }
      let sentIDs = Set(files.map(\.id))
      attachments.removeAll { sentIDs.contains($0.id) }
      retiredDraftFiles.append(contentsOf: files)
      _ = await saveDraft()
      guard let original else { return }
      if source == original { source = nil }
      if original.isCarried(by: message, files: files, to: recipients) { await remove(original) }
    }
  }

  private func captureWorkDraft(_ reference: WorkResponseReference) -> RecoveredWorkResponse {
    RecoveredWorkResponse(
      metadata: .init(reference: reference, mode: mode, addressing: draftAddressing),
      text: draft, attachments: attachments)
  }

  private func emptyWorkComposer() {
    pendingContext = nil
    draft = ""
    attachments = []
    destination = .open
    restoredFrom = nil
    source = nil
  }

  private func parkWorkComposer() {
    guard let work = workResponseTarget else { return }
    recoveredWorkResponse = captureWorkDraft(work.reference)
    emptyWorkComposer()
  }

  private func recoverWorkDraft(_ response: RecoveredWorkResponse, laneEpoch: Int?) {
    if composerIsEmpty, destination == .open, pendingContext == nil, !preparingAttachments {
      loadWorkDraft(response, laneEpoch: laneEpoch)
    } else {
      recoveredWorkResponse = response
    }
    draftChanged()
  }

  private func loadWorkDraft(_ response: RecoveredWorkResponse, laneEpoch: Int?) {
    changingDraft = true
    draft = response.text
    attachments = response.attachments
    mode = response.metadata.mode
    adoptAddressing(response.metadata.addressing)
    pendingContext = .work(.init(reference: response.metadata.reference, laneEpoch: laneEpoch))
    changingDraft = false
  }

  var canRestoreWorkResponse: Bool {
    draftReady && !admitting && !preparingAttachments && !pendingSharedImport
      && !dictationInProgress && composerIsEmpty && pendingContext == nil
  }

  func restoreRecoveredWorkResponse() async {
    guard canRestoreWorkResponse, let response = recoveredWorkResponse else { return }
    recoveredWorkResponse = nil
    loadWorkDraft(response, laneEpoch: nil)
    _ = await saveDraft()
  }

  private var leadingReturns: [(returned: ReturnedText, paragraphEnd: String.Index)] {
    var leading: [(returned: ReturnedText, paragraphEnd: String.Index)] = []
    var later = textsReturnedSinceEmpty[...]
    var rest = draft[...]
    while let match = later.firstIndex(where: { rest.starts(with: $0.text) }) {
      let paragraph = rest.dropFirst(later[match].text.count)
      let paragraphEnd = paragraph.firstRange(of: "\n\n")?.lowerBound ?? paragraph.endIndex
      leading.append((later[match], paragraphEnd))
      later = later[(match + 1)...]
      rest = draft[paragraphEnd...].dropFirst(2)
    }
    return leading
  }

  private func splitAfterReturns(olderThan sendOrder: Int = .max) -> (
    returned: Substring, rest: Substring
  ) {
    guard let last = leadingReturns.last(where: { $0.returned.sendOrder < sendOrder }) else {
      return ("", draft[...])
    }
    return (draft[..<last.paragraphEnd], draft[last.paragraphEnd...].dropFirst(2))
  }

  private func insertedAfterReturns(_ text: String, olderThan sendOrder: Int = .max) -> String {
    let (returned, rest) = splitAfterReturns(olderThan: sendOrder)
    return [returned, text[...], rest].filter { !$0.isEmpty }.joined(separator: "\n\n")
  }

  private func putBack(
    _ text: String, of sendOrder: Int, addressedTo addressing: DraftAddressing? = nil
  ) {
    guard !text.isEmpty else { return }
    changingDraft = true
    parkWorkComposer()
    let empty = composerIsEmpty
    // It returns as the draft it was, so the scope shown now does not begin it again.
    draft = insertedAfterReturns(text, olderThan: sendOrder)
    textsReturnedSinceEmpty.insert(
      ReturnedText(sendOrder: sendOrder, text: text),
      at: textsReturnedSinceEmpty.firstIndex { $0.sendOrder > sendOrder }
        ?? textsReturnedSinceEmpty.endIndex)
    if empty, let addressing {
      restoredFrom = addressing.restoredFrom
      destination = addressing.destination
    }
    changingDraft = false
    scheduleDraftSave()
    logComposer(.localDraftRestored)
  }

  private func putBack(
    _ text: String, of sendOrder: Int, addressedTo addressing: DraftAddressing,
    unlessAnyWrote departing: [ControlDeparture]
  ) async {
    for departure in departing {
      if await departure.wrote { return }
    }
    await takeOverFromWorkProducers()
    putBack(text, of: sendOrder, addressedTo: addressing)
  }

  /// Saves the message in every target's outbox, then starts each. A refusal withdraws every
  /// staged copy, so nothing is queued anywhere. Every copy carries the composer's receipt, and a
  /// copy that does not go releases only its own, so recovery offers the text again only when no
  /// recipient took it. Admitted once any recipient has the message or still will.
  private func deliver(
    _ body: String, mode: InputMode, files: [LocalAttachment], replyTo: ReplyReference?,
    to targets: [Target], receipt: ComposerInputIdentity
  ) async -> (admitted: Bool, departing: [ControlDeparture]) {
    let recipients = targets.map(\.id)
    let sendID = UUID().uuidString
    // Cleared before staging, so what a retirement cancels during this Send stays named.
    failure = nil
    reports = []
    var staged: [(target: Target, input: StagedInput)] = []
    for target in targets {
      guard
        let input = await target.session.stage(
          body, mode: mode, files: files, sendID: sendID, recipients: recipients,
          composer: receipt, replyTo: replyTo)
      else {
        for item in staged {
          await withdraw(item.input, from: item.target.session, lane: item.target.id)
        }
        // With one coordinator saved and none removed, its own reason is the composer's error.
        if removed[target.id] != nil {
          report("Nothing was sent. " + Missed.removed.sentence([name(target.id)], "this message"))
        } else if addressesByName {
          report("Nothing was sent. \(name(target.id)) did not take the message.")
        }
        return (false, [])
      }
      staged.append((target, input))
    }
    var misses: [(ProfileID, StagedInput, Missed)] = []
    var departing: [ControlDeparture] = []
    for item in staged {
      let outcome = await item.target.session.start(item.input)
      if let why = missed(item.target.id, item.input, outcome) {
        misses.append((item.target.id, item.input, why))
      } else if let departure = item.input.departure {
        departing.append(departure)
      }
    }
    report(misses)
    return (misses.count < staged.count, departing)
  }

  /// The composer's receipt for a Send, held in the outbox of each of its `targets`.
  private func submission(
    _ identity: ComposerInputIdentity, text: String, files: [LocalAttachment],
    at targets: [Target], workResponse: RecoveredWorkResponse.Metadata?
  ) -> ComposerSubmission {
    ComposerSubmission(
      identity: identity, outboxURLs: targets.map(\.session.outboxURL), text: text,
      attachments: files, workResponse: workResponse)
  }
  private func logComposer(_ event: ComposerEvent, error: (any Error)? = nil) {
    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"
    let failure = error.map { $0 as NSError }
    let domain = failure?.domain ?? "none"
    let code = failure?.code ?? 0
    // Only state, counts and error metadata enter logs; never text, paths or addresses.
    composerLogger.notice(
      "event=\(event.rawValue, privacy: .public) build=\(build, privacy: .public) lanes=\(self.lanes.count) revision=\(self.draftRevision) characters=\(self.draft.count) attachments=\(self.attachments.count) active=\(self.demand.sceneActive) ready=\(self.draftReady) connected=\(self.connection == .connected) busy=\(self.busy) admitting=\(self.admitting) preparing=\(self.preparingAttachments) shared=\(self.pendingSharedImport) errorDomain=\(domain, privacy: .public) errorCode=\(code)"
    )
  }

  /// Withdraws an input a Send staged and never started from its coordinator's outbox, through the
  /// session that holds the outbox now. An address edit retires the session that staged it and
  /// attaches the profile's next one, which then withdraws it, at once or once it is attached.
  /// Remove deletes the outbox, so nothing is left to withdraw.
  private func withdraw(_ input: StagedInput, from session: CoordinatorSession, lane id: ProfileID)
    async
  {
    var session = session
    while await session.unstage(input) == false {
      guard let next = lanes.first(where: { $0.id == id })?.session, next !== session else {
        if removed[id] == nil { unstaging[id, default: []].append(input) }
        return
      }
      session = next
    }
  }

  /// Why a coordinator did not get an input of a Send.
  private enum Missed {
    case notConnected, removed, readdressed

    /// "Work did not get /status. It was removed."
    func sentence(_ names: [String], _ what: String) -> String {
      let one = names.count == 1
      let reason =
        switch self {
        case .notConnected: one ? "It is not connected." : "They are not connected."
        case .removed: one ? "It was removed." : "They were removed."
        case .readdressed: one ? "Its address changed." : "Their addresses changed."
        }
      return "\(joinedNames(names)) did not get \(what). \(reason)"
    }
  }

  /// Why `lane` did not get `input`, or nil if it did or still will. A retired session's durable
  /// input stays in its outbox, which an address edit keeps for the new session and Remove deletes.
  private func missed(_ lane: ProfileID, _ input: StagedInput, _ outcome: StartOutcome) -> Missed? {
    switch outcome {
    case .started: nil
    case .notSent: .notConnected
    case .retired where removed[lane] != nil: .removed
    case .retired: input.command == nil ? nil : .readdressed
    }
  }

  /// Names each coordinator that did not get an input, and why, after what the composer already
  /// reported. A control is named by its command, anything else as "this message".
  private func report(_ misses: [(lane: ProfileID, input: StagedInput, why: Missed)]) {
    var groups: [(why: Missed, what: String, names: [String])] = []
    for miss in misses {
      let name = name(miss.lane)
      let what = miss.input.command ?? "this message"
      if let index = groups.firstIndex(where: { $0.why == miss.why && $0.what == what }) {
        if !groups[index].names.contains(name) { groups[index].names.append(name) }
      } else {
        groups.append((miss.why, what, [name]))
      }
    }
    for group in groups { report(group.why.sentence(group.names, group.what)) }
  }
  private func report(_ sentence: String) { reports.append(sentence) }

  // MARK: - Restore

  /// Copies a queued input into the composer, addressed to its own coordinator, with its text
  /// as it was. The input stays queued until a Send carries the copy unchanged.
  func restore(_ inputID: String) async {
    guard let lane = lane(holding: inputID), readyToRestore(from: lane.id) else { return }
    draftFileOperations += 1
    defer { draftFileOperations -= 1 }
    do {
      let store = try attachmentStore()
      guard let restored = await lane.session?.restore(inputID, to: store) else { return }
      await fill(restored, for: lane.id, source: (inputID, .live), store)
    } catch { failure = error.localizedDescription }
  }
  /// Copies a held message into the composer with its text as it was, addressed to its owner, or
  /// else to `chosen`, and with neither asks who should get it. It stays held until a Send carries
  /// the copy unchanged to its owner, since only that one is known to be the coordinator it was
  /// queued for. A `chosen` answers only a message with no owner, so once the message has gained
  /// another owner, as when its queue's coordinator paired while Restore asked, it restores nothing.
  func restoreHeld(_ message: HeldMessage, for chosen: ProfileID? = nil) async {
    let owner = owner(message)
    if chosen == nil, owner == nil {
      asking = message
      return
    }
    if let chosen, let owner, chosen != owner { return }
    guard let hold = holds.first(where: { $0.queue.id == message.queue }),
      let recipient = chosen ?? owner, readyToRestore(from: recipient)
    else { return }
    draftFileOperations += 1
    defer { draftFileOperations -= 1 }
    do {
      let store = try attachmentStore()
      guard let restored = try await hold.store.restore(message.id, to: store) else { return }
      await fill(
        restored, for: recipient,
        source: recipient == owner ? (message.id, .held(queue: message.queue)) : nil, store)
    } catch { failure = error.localizedDescription }
  }
  func discardHeld(_ message: HeldMessage) async {
    guard let hold = holds.first(where: { $0.queue.id == message.queue }) else { return }
    do { try await hold.store.discard(message.id) } catch { failure = error.localizedDescription }
    await read(hold)
  }
  private func readyToRestore(from lane: ProfileID) -> Bool {
    guard draftReady else {
      draftError = draftError ?? "Restore the saved draft before replacing the composer."
      return false
    }
    if let name = removed[lane] {
      failure = "\(name) is being removed."
      return false
    }
    guard !admitting, !preparingAttachments, composerIsEmpty, workResponseTarget == nil else {
      failure = "Send or clear the current draft before restoring another message."
      return false
    }
    return true
  }
  private func namesNoOneBut(_ lane: ProfileID) -> Bool {
    guard addressesByName else { return true }
    if let chip = destination.chip { return chip == lane }
    let tags = restoredFrom == nil ? Addressing.leadingTags(draft).tags : []
    guard tags.isEmpty else {
      return tags.allSatisfy { $0.lowercased() == name(lane).lowercased() }
    }
    return destination.coordinator.map { $0 == lane } ?? true
  }
  /// Puts the restored message before what the user typed or attached while its files were copied,
  /// as on `main`. Without a `source` it is a copy that withdraws nothing.
  private func fill(
    _ restored: RestoredDraft, for lane: ProfileID,
    source original: (item: String, kind: RestoredSource.Kind)?, _ store: AttachmentStore
  ) async {
    guard workResponseTarget == nil, composerIsEmpty || namesNoOneBut(lane) else {
      failure = "Send or clear the current draft before restoring another message."
      for file in restored.attachments { try? await store.remove(file) }
      return
    }
    draft = insertedAfterReturns(restored.text)
    attachments.insert(contentsOf: restored.attachments, at: 0)
    mode = restored.mode
    restoredFrom = lane
    source = original.map {
      RestoredSource(
        lane: lane, item: $0.item, kind: $0.kind, text: restored.text,
        files: Set(restored.attachments.map(\.id)))
    }
    // Last, since an empty restored text clears the draft above, which drops an undrawn chip.
    destination = .chip(lane)
    // The original stays queued or held until a Send carries this copy, so the copy is made
    // durable here and a relaunch keeps it.
    _ = await saveDraft()
  }
  private func forgetClearedSource() {
    // A Send in flight emptied the composer at its tap and still decides who the message is for.
    guard admission == nil, draft.isEmpty && attachments.isEmpty else { return }
    restoredFrom = nil
    source = nil
    if let work = workResponseTarget, work.reference.conflictsWithLeadingTags {
      var reference = work.reference
      reference.conflictsWithLeadingTags = false
      pendingContext = .work(.init(reference: reference, laneEpoch: work.laneEpoch))
    }
    switch destination {
    case .begunIn: destination = .open
    // Only Restore sets a chip the composer does not draw, so it goes with the draft it was set for.
    case .chip where !addressesByName: destination = .open
    case .open, .chip: break
    }
  }
  /// Runs once a Send carried the source's content unchanged. A lane or queue removed meanwhile
  /// took its source with it.
  private func remove(_ source: RestoredSource) async {
    switch source.kind {
    case .live: await lanes.first { $0.id == source.lane }?.session?.withdrawRestored(source.item)
    case .held(let queue):
      guard let hold = holds.first(where: { $0.queue.id == queue }) else { return }
      do { try await hold.store.discard(source.item) } catch {
        failure = error.localizedDescription
      }
      await read(hold)
    }
  }
  private func read(_ hold: Hold) async {
    let result: Result<[LegacyItem], any Error>
    do { result = .success(try await hold.store.items()) } catch { result = .failure(error) }
    guard holds.contains(where: { $0.queue.id == hold.queue.id }) else { return }
    reads[hold.queue.id] = result
  }

  // MARK: - Attachments

  private func attachmentStore() throws -> AttachmentStore {
    if let draftStore { return draftStore }
    let directory = try FileManager.default.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let store = AttachmentStore(directory: directory.appending(path: "Agent/Drafts"))
    draftStore = store
    return store
  }

  /// The text's begin stamp, in the same turn as the first character typed into an empty
  /// composer. Share imports and a draft reload run under `changingDraft` and never stamp.
  private func stampBegun() {
    guard !changingDraft, destination == .open,
      let shown = workResponseTarget?.reference.lane ?? scope.coordinator
    else { return }
    destination = .begunIn(shown)
  }

  /// A file action's begin stamp. It holds the destination the scope shown gave an empty draft when
  /// the user chose files, a photo, a paste or a drop, and the draft's revision then.
  private struct BeginClaim {
    let destination: DraftDestination
    let revision: Int
  }

  private func claimBegin() -> BeginClaim? {
    guard draft.isEmpty, attachments.isEmpty, destination == .open,
      let shown = workResponseTarget?.reference.lane ?? scope.coordinator
    else { return nil }
    return BeginClaim(destination: .begunIn(shown), revision: draftRevision)
  }

  /// The one way a file action's files join the draft. The claim stamps only a draft nothing
  /// changed since it was taken, so a file that lands after a switch keeps the scope it was chosen
  /// in, and one that lands in a draft typed, replaced or cleared meanwhile joins it unstamped.
  private func append(_ files: [LocalAttachment], claim: BeginClaim?) {
    let stamps = claim?.revision == draftRevision
    attachments.append(contentsOf: files)
    if stamps, let claim { destination = claim.destination }
  }

  private func takesFiles() -> Bool {
    guard draftReady else { return false }
    if let work = workResponseTarget, !compatibleWithWorkDraft(work.reference) {
      failure = "Cancel the work response before adding files to this draft."
      return false
    }
    return true
  }

  private func beginAttachmentImport() -> UUID? {
    guard takesFiles() else { return nil }
    let fileImport = UUID()
    draftProducers.insert(.fileImport(fileImport))
    draftFileOperations += 1
    return fileImport
  }

  private func endAttachmentImport(_ fileImport: UUID) {
    draftFileOperations -= 1
    endProducing(.fileImport(fileImport))
  }

  /// Returns the copy it started, or nil when the composer takes no files now.
  @discardableResult
  func attach(urls: [URL]) -> Task<Void, Never>? {
    guard !preparingAttachments, let fileImport = beginAttachmentImport() else { return nil }
    var claim = claimBegin()
    return Task {
      defer { endAttachmentImport(fileImport) }
      do {
        let store = try attachmentStore()
        for url in urls {
          guard attachments.count < AttachmentLimits.maximumCount else {
            throw AttachmentError.tooMany
          }
          let scoped = url.startAccessingSecurityScopedResource()
          defer { if scoped { url.stopAccessingSecurityScopedResource() } }
          append([try await store.stage(url: url)], claim: claim)
          claim = nil
        }
      } catch { failure = error.localizedDescription }
    }
  }

  var canPasteImages: Bool {
    draftReady && !admitting && !preparingAttachments && !dictationInProgress
  }

  @discardableResult
  func attach(providers: [NSItemProvider]) -> Task<Void, Never>? {
    guard canPasteImages, let fileImport = beginAttachmentImport() else { return nil }
    let claim = claimBegin()
    return Task {
      defer { endAttachmentImport(fileImport) }
      var staged: [LocalAttachment] = []
      do {
        guard providers.count <= AttachmentLimits.maximumCount - attachments.count else {
          throw AttachmentError.tooMany
        }
        let images = try await ItemProviderImages.load(providers)
        let store = try attachmentStore()
        for image in images {
          try Task.checkCancellation()
          staged.append(
            try await store.stage(data: image.data, name: image.name, mediaType: image.mediaType))
        }
        try Task.checkCancellation()
        guard staged.count <= AttachmentLimits.maximumCount - attachments.count else {
          throw AttachmentError.tooMany
        }
        // Adopt the complete selection once. Neither the note nor existing files
        // belong to this import, including when a provider fails or is cancelled.
        append(staged, claim: claim)
      } catch {
        for file in staged { try? await draftStore?.remove(file) }
        if !(error is CancellationError) { failure = error.localizedDescription }
      }
    }
  }
  func attach(data: Data, name: String, mediaType: String) async {
    guard let fileImport = beginAttachmentImport() else { return }
    defer { endAttachmentImport(fileImport) }
    await attach(data: data, name: name, mediaType: mediaType, claim: claimBegin())
  }
  private func attach(data: Data, name: String, mediaType: String, claim: BeginClaim?) async {
    guard draftReady else { return }
    do {
      guard attachments.count < AttachmentLimits.maximumCount else { throw AttachmentError.tooMany }
      let file = try await attachmentStore().stage(data: data, name: name, mediaType: mediaType)
      guard attachments.count < AttachmentLimits.maximumCount else {
        try? await draftStore?.remove(file)
        throw AttachmentError.tooMany
      }
      append([file], claim: claim)
    } catch { failure = error.localizedDescription }
  }
  #if os(iOS)
    @discardableResult
    func attach(photo: PhotosPickerItem) -> Task<Void, Never>? {
      guard !preparingAttachments, let fileImport = beginAttachmentImport() else { return nil }
      let claim = claimBegin()
      return Task {
        defer { endAttachmentImport(fileImport) }
        do {
          guard let image = try await photo.loadTransferable(type: ImportedPhoto.self) else {
            throw AttachmentError.invalidFile
          }
          await attach(data: image.data, name: "Photo.jpg", mediaType: "image/jpeg", claim: claim)
        } catch { failure = error.localizedDescription }
      }
    }
  #endif
  func removeAttachment(_ file: LocalAttachment) async {
    guard !admitting, !preparingAttachments else { return }
    attachments.removeAll { $0.id == file.id }
    if await saveDraft() { try? await draftStore?.remove(file) }
  }

  // MARK: - Row actions, each routed to the row's own coordinator

  /// The lane whose outbox holds `inputID`. Every input ID is minted for one coordinator.
  private func lane(holding inputID: String) -> Lane? {
    lanes.first { lane in snapshots[lane.id]?.rows.contains { $0.inputID == inputID } == true }
  }
  private func session(_ lane: ProfileID?) -> CoordinatorSession? {
    lanes.first { $0.id == lane }?.session
  }
  func preview(_ reference: AttachmentRef, lane: ProfileID?) async {
    guard let session = session(lane) else { return }
    do { previewURL = try await session.preview(reference) } catch {
      failure = error.localizedDescription
    }
  }
  func retry(_ inputID: String) async { await lane(holding: inputID)?.session?.retry(inputID) }
  func discard(_ inputID: String) async {
    await lane(holding: inputID)?.session?.discard(inputID)
  }
  func toolDetails(for row: ChatRow, lane: ProfileID?) async throws -> ToolDetails {
    guard let entryID = row.entryID, let tool = row.tool, let session = session(lane) else {
      throw ConnectionError.closed
    }
    return try await session.toolDetails(entryID: entryID, callID: tool.callId)
  }
  /// Every coordinator `scope` shows with older history loads a page. The one holding `anchorID`
  /// keeps that row in its window.
  func history(anchorID: String?, in scope: FeedScope) async {
    let anchor = rows.first { $0.id == anchorID }
    let pages = lanes.filter { scope.shows($0.id) }.compactMap { lane in
      lane.session.map { ($0, anchor?.lane == lane.id ? anchor?.row.id : nil) }
    }
    await withTaskGroup(of: Void.self) { group in
      for (session, rowID) in pages {
        group.addTask { await session.loadEarlier(anchorID: rowID) }
      }
    }
  }
  /// Every coordinator `scope` shows loads its latest page.
  func latestHistory(in scope: FeedScope) async {
    let sessions = lanes.filter { scope.shows($0.id) }.compactMap(\.session)
    await withTaskGroup(of: Void.self) { group in
      for session in sessions { group.addTask { await session.loadLatest() } }
    }
  }
  /// Stop response stops only the working coordinators `scope` shows.
  func interrupt(in scope: FeedScope) async {
    for lane in lanes where scope.shows(lane.id) && snapshots[lane.id]?.busy == true {
      await lane.session?.interrupt()
    }
  }

  // MARK: - Feed

  func apply(_ update: ChatSnapshot, lane id: ProfileID) {
    snapshots[id] = update
    forgetDismissed(lane: id, in: update.taskGraph)
    if activeSidechat != nil, let sidechat = update.sidechat { activeSidechat = sidechat }
    if seen[id]?.epoch != laneEpoch(id) { seen[id] = (laneEpoch(id), update.liveReplies) }
    refresh(changed: id)
  }

  /// Rebuilds the feed and the composer's view of the coordinators from every lane's state. Rows
  /// built for another scope are never reused, since one ID can stand for another recipient's
  /// copy there.
  private func refresh(changed: ProfileID? = nil) {
    let states = lanes.compactMap { lane in
      snapshots[lane.id].map { (id: lane.id, snapshot: $0) }
    }
    let scope = scope
    let projection = Feed.project(states, scope: scope)
    let rebuilt = scope != projected
    projected = scope
    let existing =
      rebuilt
      ? [:] : Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { original, _ in original })
    var changedShown = rebuilt || rows.map(\.id) != projection.rows.map(\.id)
    let next = projection.rows.map { row -> RowModel in
      guard let model = existing[row.id] else { return RowModel(row) }
      if model.update(row) { changedShown = true }
      return model
    }
    if rebuilt || rows.map(\.id) != next.map(\.id) {
      rows = next
    } else {
      transcriptItems = TranscriptItem.grouped(rows, preserving: transcriptItems)
    }
    if connection != projection.connection || model != projection.model || busy != projection.busy
      || commands != projection.commands || canLoadEarlier != projection.canLoadEarlier
      || loadingHistory != projection.loadingHistory || includesLatest != projection.includesLatest
    {
      changedShown = true
    }
    connection = projection.connection
    model = projection.model
    busy = projection.busy
    commands = projection.commands
    canLoadEarlier = projection.canLoadEarlier
    loadingHistory = projection.loadingHistory
    includesLatest = projection.includesLatest
    if changedShown || changed == nil { revision &+= 1 }
    guard demand.sceneActive else { return }
    for id in lanes.map(\.id) where scope.shows(id) {
      if let count = snapshots[id]?.liveReplies, seen[id]?.count != count {
        seen[id]?.count = count
      }
    }
  }
}
