import Foundation

public enum ConnectionState: Sendable, Equatable {
  case disconnected, connecting, connected, reconnecting
  public var label: String {
    switch self {
    case .disconnected: "Disconnected"
    case .connecting: "Connecting"
    case .connected: "Connected via Tailscale"
    case .reconnecting: "Reconnecting…"
    }
  }
}

/// A coordinator's own refusal of a request, in its words, or this app's refusal to send a
/// request the coordinator does not advertise.
public struct CoordinatorRejection: LocalizedError {
  public let message: String
  let code: ErrorCode?
  init(message: String, code: ErrorCode? = nil) {
    self.message = message
    self.code = code
  }
  public var errorDescription: String? { message }
}

private struct OutboxNotSaved: LocalizedError {
  var errorDescription: String? { "The on-device outbox could not be saved. Nothing was sent." }
}

/// A notification control's answer: one status, then `done`.
func notificationStatus(on stream: VerifiedConnection) async throws -> NotificationStatus {
  var status: NotificationStatus?
  while true {
    switch try await timedNext(stream) {
    case .notifications(let value):
      guard status == nil else { throw ConnectionError.incompleteFrame }
      status = value.status
    case .done:
      guard let status else { throw ConnectionError.incompleteFrame }
      return status
    case .failure(let value):
      throw CoordinatorRejection(message: value.message, code: value.code)
    default: throw ConnectionError.incompleteFrame
    }
  }
}

public struct ChatSnapshot: Sendable {
  public var rows: [ChatRow] = []
  public var connection: ConnectionState = .disconnected
  public var conversationID: String?
  public var model = "Unknown"
  public var busy = false
  public var commands: [SlashCommand] = []
  public var olderCursor: String?
  public var loadingHistory = false
  public var includesLatest = true
  public var sourceWarning: String?
  public var sources: [SourceState] = []
  public var settingsSupported = false
  public var workInspectionSupported = false
  public var activeWorkSupported = false
  public var dreamsSupported = false
  public var taskGraph: TaskGraphSnapshot?
  public var sidechatsSupported = false
  public var sidechat: SidechatSummary?
  public var settings: NativeSettingsSnapshot?
  public var error: String?
  /// The coordinator this profile's address answers as, while that is not its pin. The session
  /// words `error` as a reinstall, since only the feed knows whether another saved profile is
  /// pinned to it, as when two coordinators trade addresses.
  public var answeredAs: CoordinatorID?
  /// Every Send this coordinator holds, from its outbox and ledger rather than the loaded
  /// rows, so a Send whose row left the window still reports.
  public var sends: [String: SendStatus] = [:]
  /// Live replies this session received while connected. It only grows. A reply counts once, at
  /// its first streamed chunk or, with nothing streamed, at its answer or message. History pages
  /// and what a reconnect catches up on before its page never count.
  public var liveReplies = 0
  public init() {}
}

/// One coordinator's part in a Send, from a record this phone holds.
public struct SendStatus: Sendable, Equatable {
  public enum Progress: Sendable, Equatable {
    /// Still in this coordinator's outbox.
    case pending(Delivery)
    case placed
    /// Its queued item was removed because the user sent a restored copy instead, and the
    /// coordinator refused it.
    case withdrawn
    /// Its queued item was withdrawn, but the coordinator reports holding it. It may still place it.
    case held
  }
  /// Everyone the Send was addressed to.
  public let recipients: [ProfileID]
  public let progress: Progress
}

public struct RestoredDraft: Sendable {
  public let text: String
  public let mode: InputMode
  public let attachments: [LocalAttachment]
  fileprivate let sourceRequest: NativeRequestSubmit
  fileprivate let sourceOwner: UUID
}

extension RestoredDraft {
  /// A copy of an input no session queues, such as one the build before the update left. Its
  /// owner is no session's, so `commitRestoration` answers `.invalidated` for it.
  init(copying request: NativeRequestSubmit, attachments: [LocalAttachment]) {
    self.init(
      text: request.text, mode: request.mode, attachments: attachments, sourceRequest: request,
      sourceOwner: UUID())
  }
}

public enum RestorationCommitResult: Sendable, Equatable {
  case committed
  /// The saved replacement owns its files; retry retirement without resending.
  case originalRetained
  /// The receipt no longer identifies an eligible pending input in this session.
  case invalidated
}

/// An input `stage` saved, waiting for `start` on the same session, or for `unstage` on whichever
/// session holds its profile's outbox.
public struct StagedInput: Sendable, Equatable {
  public let inputID: String
  public let sendID: String
  let profile: ProfileID
  /// A control command is not durable, so it waits here instead of in the outbox.
  let control: NativeRequestSubmit?
  /// The composer whose receipt this input holds in the outbox, when a composer sent it.
  let composer: ComposerInputIdentity?
  /// Whether a control was written to its coordinator, or nil for an input the outbox keeps.
  public let departure: ControlDeparture?
  /// A control's command, such as `/status`, or nil for an input the outbox keeps.
  public var command: String? {
    control.map { $0.text.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? $0.text }
  }
}

/// Whether a staged control was written to its coordinator. The session that holds the control
/// answers when its exchange starts to write it, or when it stops before it leaves the phone.
/// The first answer stands.
public final class ControlDeparture: Sendable, Equatable {
  private let answers: AsyncStream<Bool>
  private let continuation: AsyncStream<Bool>.Continuation
  init() { (answers, continuation) = AsyncStream.makeStream() }
  func settle(wrote: Bool) {
    continuation.yield(wrote)
    continuation.finish()
  }
  /// Waits for the answer, which only the first read gets. A cancelled or later read gets true, so
  /// the control is never sent twice.
  public var wrote: Bool {
    get async {
      for await wrote in answers { return wrote }
      return true
    }
  }
  public static func == (lhs: ControlDeparture, rhs: ControlDeparture) -> Bool { lhs === rhs }
}

/// What `start` did with a staged input. A control that never leaves the phone releases its
/// outbox's composer receipt, whatever the outcome.
public enum StartOutcome: Sendable, Equatable {
  /// It is on its way. A durable one may instead wait in the outbox for this lane or for Check.
  case started
  /// A control that cannot go now. It is saved nowhere, so it is not sent at all.
  case notSent
  /// This session was retired first and sent nothing. A durable input stays in the outbox, for the
  /// profile's next session or for Remove to delete.
  case retired
}

/// What a call to `CoordinatorSession.connect` did.
public enum ConnectAttempt: Sendable, Equatable {
  /// The session dials, and dials again after a failure it may retry, until it is told otherwise
  /// or stops by itself.
  case started
  /// Nothing was dialed. The session is retired, or a later connect or disconnect took this
  /// call's place.
  case superseded
  /// Nothing was dialed, because the saved outbox exists and could not be read or decoded. The
  /// session is disconnected, and reads the outbox again when it is next told to connect.
  case outboxUnreadable
}

/// Owns all network work, decoding, rendering preparation and the on-device outbox.
/// Reconnect observes and reconciles. It never automatically replays an uncertain write.
public actor CoordinatorSession {
  private struct Outbox: Codable {
    var pending: [OutboxItem]
    // One receipt per persistent composer. A newer submission can replace it
    // only after that composer's pending record has itself reached disk.
    var composerInputs: [String: String]
    var siri: [SiriReceipt]?
  }
  public nonisolated let updates: AsyncStream<ChatSnapshot>
  nonisolated let profile: ProfileID
  private let continuation: AsyncStream<ChatSnapshot>.Continuation
  private var snapshot = ChatSnapshot()
  private var acceptedInputOrigins: Set<InputOrigin> = []
  private var capabilityGeneration = UUID()
  private var transcript = Transcript()
  private let dialer: CoordinatorDialer
  private var observation: Task<Void, Never>?
  private var connection: VerifiedConnection?
  /// An identity failure stays on screen through reconnects until a connection succeeds.
  private var identityFailure: String?
  private var actions: [UUID: Task<Void, Never>] = [:]
  private enum HistoryWindow {
    case earlier(cursor: String, anchorID: String?)
    case latest
  }
  private struct HistoryAction {
    let id: UUID
    let window: HistoryWindow
  }
  private var historyAction: HistoryAction?
  private var latestRowID: String?
  private var actionConnections: [UUID: VerifiedConnection] = [:]
  private var previewRequests: Set<UUID> = []
  private var pending: [OutboxItem] = []
  private let restorationOwner = UUID()
  /// The outbox is read once per session. Its items then hold the coordinator's latest word even
  /// when a save fails.
  private var loaded = false
  private var composerInputs: [String: String] = [:]
  /// Siri inputs placed within the last hour, saved beside the outbox's items.
  private var siriReceipts: [SiriReceipt] = []
  /// Siri sends waiting for the coordinator's first word, by input ID, each with the exchange that
  /// writes it once one does.
  private var siriWaits: [String: (answer: SiriAnswer, action: UUID)] = [:]
  /// Car turns waiting on their input, by input ID, each with the exchange that writes it.
  private var voiceTickets: [String: (ticket: VoiceTicket, action: UUID)] = [:]
  private enum Unsent { case staged, waiting }
  /// Durable inputs this session staged that have not left the phone. A staged one can be
  /// unstaged, as can an inherited one no session has written. A started one waits for this lane to
  /// connect, then sends once.
  private var unsent: [String: Unsent] = [:]
  /// Exchanges that have not written their input to the coordinator yet, by action. `started` is
  /// the input a Send started, and nil for Check / retry of a queued one. An entry dropped before
  /// its exchange writes it never left the phone, so dropping it releases a started control's
  /// receipt.
  private var unwritten: [(action: UUID, inputID: String, started: StagedInput?)] = []
  /// Controls staged with a composer's receipt that `start` has not taken, by input ID.
  private var stagedControls: [String: StagedInput] = [:]
  /// Inputs this session found in its outbox, rather than staged itself.
  private var inherited: Set<String> = []
  /// Set for good by `retire`. A retired session never connects, sends or writes again.
  private var retired = false
  /// Starts true; cleared automatically if a pre-change coordinator rejects `task_graph` on observe.
  private var requestTaskGraph = true
  /// Starts true; cleared automatically, before `requestTaskGraph`, if a coordinator from before
  /// action cards rejects `action_cards` on observe (`deny_unknown_fields`). Without it the
  /// coordinator sends each notice once, as it does to builds that never asked.
  private var requestActionCards = true
  private var generation = UUID()
  private var flush: Task<Void, Never>?
  private let directory: ProfileDirectory
  public nonisolated var outboxURL: URL { directory.outbox }
  private let attachments: AttachmentStore
  private let previews: AttachmentStore
  private let inspectedConversation: SavedConversation?
  private let sidechatTarget: SidechatSummary?
  /// True when the owning coordinator advertised `sidechats` (which also added optional
  /// `conversation_id` on `tool_details`), preventing unknown-field disconnects against older
  /// coordinators during read-only inspection of saved conversations without a task.
  private let supportsConversationToolDetails: Bool
  private var activeConversationID: String? {
    sidechatTarget?.conversationId ?? inspectedConversation?.conversationId
  }
  private let stamps: StampSource
  private var ledger: Ledger
  /// true while the saved ledger exists but could not be read, as after a launch while the iPhone
  /// was locked. Nothing replaces it until a read succeeds.
  private var ledgerUnread = false
  /// Each visible row's receive stamp, kept by row ID so a row that changes key keeps it.
  private var rowStamps: [String: TimeInterval] = [:]
  private struct WeakSession { weak var session: CoordinatorSession? }
  /// The inspections this session minted. Their screens own them, and this session ends them.
  private var inspectors: [WeakSession] = []
  /// Live side chat sessions keyed by conversation ID so two views never touch one outbox at once.
  private var sidechatSessions: [String: WeakSession] = [:]
  private var liveInspectors: [CoordinatorSession] { inspectors.compactMap { $0.session } }

  /// Every socket reaches `address` and must name `pin`. A profile without a pin has no session.
  /// Every session in the process shares `stamps`.
  public init(
    directory: ProfileDirectory, address: CoordinatorAddress, pin: CoordinatorID,
    stamps: StampSource, transport: CoordinatorTransport = .tailnet
  ) {
    self.init(
      directory: directory,
      dialer: CoordinatorDialer(address: address, pin: pin, transport: transport), stamps: stamps,
      inspecting: nil, sidechat: nil, supportsConversationToolDetails: false)
  }
  /// A read-only session for one saved conversation on this session's coordinator, or nil once
  /// this session is retired or is itself an inspection or side chat. Its sockets prove the same
  /// pinned coordinator, and it never reads or writes the profile's outbox or ledger. This
  /// session's connect, disconnect and retire carry over to it.
  public func inspector(_ conversation: SavedConversation) -> CoordinatorSession? {
    guard !retired, inspectedConversation == nil, sidechatTarget == nil else { return nil }
    inspectors.removeAll { $0.session == nil }
    let inspector = CoordinatorSession(
      directory: directory, dialer: dialer, stamps: stamps, inspecting: conversation, sidechat: nil,
      supportsConversationToolDetails: snapshot.sidechatsSupported)
    inspectors.append(WeakSession(session: inspector))
    return inspector
  }
  /// An interactive session for one standing side chat on this session's coordinator, or nil once
  /// this session is retired or is itself an inspection or side chat. Its sockets prove the same
  /// pinned coordinator, and its outbox, attachments and ledger live in a subfolder under this
  /// profile's directory so they never mix with Main. This session's connect, disconnect and retire
  /// carry over to it.
  public func sidechatSession(_ summary: SidechatSummary) async -> CoordinatorSession? {
    guard !retired, inspectedConversation == nil, sidechatTarget == nil else { return nil }
    inspectors.removeAll { $0.session == nil }
    if let previous = sidechatSessions.removeValue(forKey: summary.conversationId)?.session {
      await previous.retire()
      inspectors.removeAll { $0.session === previous || $0.session == nil }
    }
    guard !retired else { return nil }
    let session = CoordinatorSession(
      directory: directory.sidechat(summary.conversationId), dialer: dialer, stamps: stamps,
      inspecting: nil, sidechat: summary, supportsConversationToolDetails: true)
    let weakRef = WeakSession(session: session)
    inspectors.append(weakRef)
    sidechatSessions[summary.conversationId] = weakRef
    return session
  }

  /// Keeps a side chat session's cached metadata in sync after a local settings save so later
  /// transcript or streaming snapshots never overwrite the updated summary.
  public func updateActiveSidechat(_ summary: SidechatSummary) {
    guard sidechatTarget?.conversationId == summary.conversationId else { return }
    snapshot.sidechat = summary
    publish()
  }
  private init(
    directory: ProfileDirectory, dialer: CoordinatorDialer, stamps: StampSource,
    inspecting conversation: SavedConversation?, sidechat: SidechatSummary?,
    supportsConversationToolDetails: Bool
  ) {
    self.directory = directory
    profile = directory.profile
    self.dialer = dialer
    inspectedConversation = conversation
    sidechatTarget = sidechat
    self.supportsConversationToolDetails = supportsConversationToolDetails
    snapshot.sidechat = sidechat
    attachments = AttachmentStore(directory: directory.outboxAttachments)
    previews = AttachmentStore(directory: directory.previews)
    self.stamps = stamps
    // Loaded before any session connects, so every saved stamp seeds the shared source. A
    // missing or corrupt ledger only loses receive order and send records, and one that cannot
    // be read yet is kept and folded in once it can be, so neither blocks the session. An
    // inspection leaves the ledger to the profile's own session.
    if conversation == nil {
      let saved = Self.readLedger(directory.ledger)
      ledger = saved ?? Ledger()
      ledgerUnread = saved == nil
    } else {
      ledger = Ledger()
    }
    if let newest = ledger.entries.values.map(\.receivedAt).max() { stamps.seed(newest) }
    let pair = AsyncStream<ChatSnapshot>.makeStream(bufferingPolicy: .bufferingNewest(1))
    updates = pair.stream
    continuation = pair.continuation
  }

  /// This session's own connection state, ahead of the copy `updates` delivers. `.connected` is
  /// always the current connection, since every connect and disconnect leaves it first.
  public var connectionState: ConnectionState { snapshot.connection }

  /// What the snapshot's error says after a connect that returned `.outboxUnreadable`.
  public static let outboxUnreadable =
    "The saved outbox could not be read. It was preserved; no messages were replayed."

  @discardableResult public func connect() async -> ConnectAttempt {
    guard !retired else { return .superseded }
    let generation = UUID()
    await disconnect(generation: generation)
    guard self.generation == generation else { return .superseded }
    identityFailure = nil
    snapshot.answeredAs = nil
    guard loadOutbox() else {
      await connectInspections(generation)
      return .outboxUnreadable
    }
    if let newest = pending.map(\.queuedAt).max() { stamps.seed(newest) }
    // The outbox belongs to this profile and every socket proves its pinned coordinator,
    // so these IDs reach only the coordinator they were queued for.
    for item in pending {
      let sending = unsent[item.request.inputId] != nil
      transcript.pending(item.request, delivery: sending ? .sending : unanswered(item))
    }
    stampRows()
    snapshot.error = nil
    observation = Task { [weak self] in await self?.observe(generation: generation) }
    await connectInspections(generation)
    return .started
  }
  private func connectInspections(_ generation: UUID) async {
    for inspector in liveInspectors where self.generation == generation {
      await inspector.connect()
    }
  }

  /// Reads the outbox, once per session. False while it cannot be read, with the reason in the
  /// snapshot's error. An inspection session never reads it.
  private func loadOutbox() -> Bool {
    guard inspectedConversation == nil, !loaded else { return true }
    do {
      let saved = try Self.readOutbox(outboxURL)
      pending = saved.pending
      composerInputs = saved.composerInputs
      siriReceipts = saved.siri ?? []
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
      pending = []
    } catch {
      snapshot.error = Self.outboxUnreadable
      publish()
      return false
    }
    inherited = Set(pending.map(\.request.inputId))
    loaded = true
    return true
  }

  public func disconnect() async {
    let generation = UUID()
    await disconnect(generation: generation)
    for inspector in liveInspectors where self.generation == generation {
      await inspector.disconnect()
    }
  }

  /// Ends this session when its lane leaves the feed, before its profile's files may be deleted.
  /// It disconnects, and whoever still holds it, it never connects, sends or writes its
  /// directory again. The inspections it minted end with it. Returns, once, the started inputs
  /// it cancels before they left the phone: durable ones waiting for this lane, and any an
  /// exchange had not written yet. A staged input that was not started stays its sender's:
  /// `start` then answers `.retired`, and `unstage` leaves it to the profile's next session.
  /// Every control it will now never send, staged or started, never left the phone, so its outbox
  /// releases their receipts before it retires and can no longer save.
  @discardableResult public func retire() async -> [StagedInput] {
    guard !retired else { return [] }
    let waiting = pending.filter { unsent[$0.request.inputId] == .waiting }.map { staged($0) }
    let cancelled = waiting + unwritten.compactMap(\.started)
    markNeverLeft(Array(stagedControls.values) + cancelled)
    retired = true
    let satellites = liveInspectors
    inspectors = []
    sidechatSessions = [:]
    await disconnect(generation: UUID())
    for inspector in satellites { await inspector.retire() }
    return cancelled
  }
  private func staged(_ item: OutboxItem) -> StagedInput {
    StagedInput(
      inputID: item.request.inputId, sendID: item.sendID, profile: profile, control: nil,
      composer: nil, departure: nil)
  }
  private func disconnect(generation: UUID) async {
    self.generation = generation
    observation?.cancel()
    observation = nil
    flush?.cancel()
    flush = nil
    for action in actions.values { action.cancel() }
    actions = [:]
    markNeverLeft(unwritten.compactMap(\.started))
    unwritten = []
    historyAction = nil
    let ownedConnections = Array(actionConnections.values) + [connection].compactMap { $0 }
    actionConnections = [:]
    connection = nil
    tellEveryVoice(.connectionLost)
    resetCapabilities()
    snapshot.connection = .disconnected
    snapshot.busy = false
    snapshot.loadingHistory = false
    for item in pending where unsent[item.request.inputId] == nil {
      transcript.delivery(item.request.inputId, unanswered(item))
    }
    publish()
    for connection in ownedConnections { await connection.close() }
  }

  /// Stages and starts at once, addressed to this coordinator alone.
  @discardableResult public func submit(
    _ text: String, mode: InputMode = .steer, files: [LocalAttachment] = [],
    composer: ComposerInputIdentity? = nil, replyTo: ReplyReference? = nil
  ) async -> Bool {
    guard
      let staged = await stage(
        text, mode: mode, files: files, sendID: UUID().uuidString, recipients: [profile],
        composer: composer, replyTo: replyTo)
    else { return false }
    start(staged)
    return true
  }

  /// Shared rule for composer inputs that run local or server controls instead of chat messages.
  public nonisolated static func isControlInput(_ text: String) -> Bool {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.hasPrefix("/") || trimmed == "?"
  }

  /// Validates the input, copies `files` into this coordinator's outbox and saves the item
  /// there. Nothing leaves the phone until `start`. Returns nil, with any reason in the
  /// snapshot's error, when this coordinator cannot take it.
  public func stage(
    _ text: String, mode: InputMode = .steer, files: [LocalAttachment] = [], sendID: String,
    recipients: [ProfileID], composer: ComposerInputIdentity? = nil,
    replyTo: ReplyReference? = nil
  ) async -> StagedInput? {
    guard !retired, inspectedConversation == nil, actions.count < 32,
      snapshot.connection == .connected,
      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty
    else { return nil }
    guard text.utf8.count <= 65536 else {
      snapshot.error = "Messages must be at most 64 KiB."
      publish()
      return nil
    }
    guard files.count <= AttachmentLimits.maximumCount,
      Set(files.map(\.id)).count == files.count
    else {
      snapshot.error = AttachmentError.tooMany.localizedDescription
      publish()
      return nil
    }
    let feedback =
      sidechatTarget == nil && text.split(whereSeparator: \.isWhitespace).first == "/feedback"
    let control = sidechatTarget == nil && Self.isControlInput(text)
    guard files.isEmpty || !control || feedback else {
      snapshot.error = "Files can be sent with messages or /feedback."
      publish()
      return nil
    }
    let generation = generation
    var adopted: [AttachmentRef] = []
    do {
      for file in files {
        // A quiesced session writes nothing more into its directory.
        guard self.generation == generation else { break }
        adopted.append(try await attachments.adopt(file).reference)
      }
    } catch {
      await removeFiles(adopted).value
      snapshot.error = error.localizedDescription
      publish()
      return nil
    }
    guard self.generation == generation, snapshot.connection == .connected, actions.count < 32
    else {
      await removeFiles(adopted).value
      return nil
    }
    let request = NativeRequestSubmit(
      attachments: files.isEmpty && !feedback ? nil : files.map(\.reference),
      inputId: UUID().uuidString, mode: mode, origin: accepts(.ios) ? .ios : nil,
      replyTo: (!control || feedback) ? replyTo : nil, text: text)
    let previousComposers = composerInputs
    if let composer { composerInputs[composer.composerID.uuidString] = composer.inputID.uuidString }
    guard !control || feedback else {
      // Controls have no replayable payload, but their admitted composer identity
      // must survive a failed draft checkpoint just like a queued message's.
      let staged = StagedInput(
        inputID: request.inputId, sendID: sendID, profile: profile, control: request,
        composer: composer, departure: ControlDeparture())
      if composer != nil {
        do { try saveOutbox() } catch {
          composerInputs = previousComposers
          snapshot.error = "The on-device outbox could not be saved. Nothing was sent."
          publish()
          return nil
        }
        stagedControls[staged.inputID] = staged
      }
      return staged
    }
    do throws(OutboxAdmission) {
      try admit(request, sendID: sendID, recipients: recipients)
    } catch {
      composerInputs = previousComposers
      await removeFiles(adopted).value
      snapshot.error =
        switch error {
        case .full: "Resolve pending messages before sending more."
        case .notSaved: "The on-device outbox could not be saved. Nothing was sent."
        }
      publish()
      return nil
    }
    return StagedInput(
      inputID: request.inputId, sendID: sendID, profile: profile, control: nil, composer: composer,
      departure: nil)
  }

  private enum OutboxAdmission: Error { case full, notSaved }
  /// Saves `request` in the outbox as staged, the one durable admission every input takes. On a
  /// throw nothing was added.
  private func admit(_ request: NativeRequestSubmit, sendID: String, recipients: [ProfileID])
    throws(OutboxAdmission)
  {
    guard pending.count < 32 else { throw .full }
    pending.append(
      OutboxItem(
        request: request, sendID: sendID, recipients: recipients, queuedAt: stamps.next(),
        staged: true))
    do { try saveOutbox() } catch {
      pending.removeLast()
      throw .notSaved
    }
    unsent[request.inputId] = .staged
    transcript.pending(request, delivery: .sending)
    stampRows()
  }

  /// What this phone holds of earlier Siri copies of `message`.
  public func siriEarlier(_ message: SiriMessage) throws(SiriNotSent) -> SiriEarlier {
    guard !retired, inspectedConversation == nil, sidechatTarget == nil else { throw .removed }
    guard loadOutbox() else { throw .outboxUnreadable }
    return .find(message, pending: pending, receipts: siriReceipts, now: Date())
  }

  /// Sends `message` as the person confirmed it against `confirmed`, and waits until `deadline`
  /// for the coordinator's first word on it. A waiting copy is written again under its own ID,
  /// unless the coordinator has it by now. Otherwise a new copy is saved under `newInputID`, and
  /// only while the outbox still says what the person confirmed. Once saved, a copy stays in the
  /// outbox until the coordinator places it, and a cancelled wait reads `saved`.
  public func sendFromSiri(
    _ message: SiriMessage, confirmed: SiriEarlier, newInputID: String,
    until deadline: ContinuousClock.Instant
  ) async -> SiriSendResult {
    guard !retired, inspectedConversation == nil, sidechatTarget == nil else {
      return .notSent(.unanswered)
    }
    let inputID: String
    var copy: NativeRequestSubmit?
    switch confirmed {
    case .accepted(let savedAt): return .alreadyDelivered(savedAt)
    case .waiting(let id, _):
      // Two asks that confirmed this copy write one ID, which the coordinator dedupes, so only
      // what became of the copy itself decides.
      guard loadOutbox() else { return .notSent(.outboxUnreadable) }
      guard
        let item = pending.first(where: { $0.request.inputId == id }),
        item.request.origin == .siri, item.request.text == message.text
      else {
        guard let receipt = siriReceipts.last(where: { $0.inputID == id }) else {
          return .notSent(.copyGone)
        }
        return .alreadyDelivered(Date(timeIntervalSince1970: receipt.sentAt))
      }
      if item.accepted == true {
        return .alreadyDelivered(Date(timeIntervalSince1970: item.queuedAt))
      }
      inputID = id
    case .none, .delivered:
      do {
        guard try siriEarlier(message) == confirmed else { return .notSent(.changed) }
      } catch { return .notSent(error) }
      inputID = newInputID
      copy = NativeRequestSubmit(
        attachments: nil, inputId: inputID, mode: .steer, origin: .siri, text: message.text)
    }
    guard snapshot.connection == .connected else { return .notSent(.unanswered) }
    // Never sent as `ios` or with no origin, so the coordinator always knows Siri sent it.
    guard accepts(.siri) else { return .notSent(.notAdvertised) }
    guard actions.count < 32, siriWaits[inputID] == nil else { return .notSent(.busy) }
    if let copy {
      do throws(OutboxAdmission) {
        try admit(copy, sendID: UUID().uuidString, recipients: [profile])
      } catch {
        publish()
        return .notSent(error == .full ? .outboxFull : .outboxNotSaved)
      }
    }
    // Check / retry's write, which also takes a copy still staged. The coordinator dedupes by
    // input ID, so writing a waiting copy again starts no second turn.
    guard let action = retry(inputID) else { return .saved }
    let answer = SiriAnswer()
    siriWaits[inputID] = (answer, action)
    let result = await answer.first(until: deadline)
    if siriWaits[inputID]?.answer === answer { siriWaits[inputID] = nil }
    return result
  }
  /// Gives a waiting Siri send its first word. With `action`, only the exchange that writes it
  /// may answer.
  private func answerSiri(_ inputID: String, _ result: SiriSendResult, from action: UUID? = nil) {
    guard let wait = siriWaits[inputID], action == nil || wait.action == action else { return }
    wait.answer.settle(result)
  }

  /// Saves `message` as a new `carplay` input under `inputID`, writes it as Check / retry does,
  /// and waits for the answer its completion names. A refusal saves nothing. Once saved, the copy
  /// stays in the outbox until the coordinator places it, and this never writes it again. The
  /// wait ends when the observer drops, since a reconnect cannot replay an answer it missed.
  /// A turn canceled before this runs saves nothing.
  public func converse(
    _ message: SiriMessage, inputID: String, limits: VoiceTurnLimits = .car
  ) async throws(CancellationError) -> VoiceReply {
    guard !Task.isCancelled else { throw CancellationError() }
    guard !retired, inspectedConversation == nil, sidechatTarget == nil else {
      return .notSent(.removed)
    }
    guard snapshot.connection == .connected else { return .notSent(.unanswered) }
    guard accepts(.carplay) else { return .notSent(.notAdvertised) }
    guard actions.count < 32, voiceTickets[inputID] == nil else { return .notSent(.busy) }
    let request = NativeRequestSubmit(
      attachments: nil, inputId: inputID, mode: .steer, origin: .carplay, text: message.text)
    do throws(OutboxAdmission) {
      try admit(request, sendID: UUID().uuidString, recipients: [profile])
    } catch {
      publish()
      return .notSent(error == .full ? .outboxFull : .outboxNotSaved)
    }
    let start = ContinuousClock.now
    guard let action = retry(inputID) else { return .unconfirmed }
    let ticket = VoiceTicket()
    voiceTickets[inputID] = (ticket, action)
    defer { if voiceTickets[inputID]?.ticket === ticket { voiceTickets[inputID] = nil } }
    return await ticket.reply(limits: limits, from: start)
  }
  /// Tells a waiting car turn about its input. With `action`, only the exchange that writes it
  /// may tell.
  private func tellVoice(_ inputID: String, _ word: InputWord, from action: UUID? = nil) {
    guard let wait = voiceTickets[inputID], action == nil || wait.action == action else { return }
    wait.ticket.hear(word)
  }
  private func tellEveryVoice(_ word: InputWord) {
    for wait in voiceTickets.values { wait.ticket.hear(word) }
  }

  private func submitRequest(for request: NativeRequestSubmit) -> NativeRequest {
    if let sidechatTarget {
      return .sidechatInput(
        .init(
          attachments: request.attachments, conversationId: sidechatTarget.conversationId,
          inputId: request.inputId, mode: request.mode, origin: request.origin,
          replyTo: request.replyTo, text: request.text))
    }
    return .submit(request)
  }

  /// Sends a staged input on this coordinator's own verified socket. While this lane is not
  /// connected, a durable one waits and goes once it connects. One this session is too busy to
  /// send stays queued as unconfirmed, for Check.
  @discardableResult public func start(_ staged: StagedInput) -> StartOutcome {
    guard staged.profile == profile else { return .notSent }
    guard !retired else { return .retired }
    stagedControls[staged.inputID] = nil
    if staged.control == nil {
      guard unsent[staged.inputID] == .staged else { return .started }
      guard snapshot.connection == .connected else {
        unsent[staged.inputID] = .waiting
        return .started
      }
      unsent[staged.inputID] = nil
    }
    guard actions.count < 32, snapshot.connection == .connected else {
      guard staged.control == nil else {
        markNeverLeft([staged])
        return .notSent
      }
      transcript.delivery(staged.inputID, .uncertain)
      publish()
      return .started
    }
    if let control = staged.control {
      perform(submitRequest(for: control), sending: staged)
    } else if let item = pending.first(where: { $0.request.inputId == staged.inputID }) {
      perform(submitRequest(for: item.request), inputID: staged.inputID, sending: staged)
    }
    snapshot.error = nil
    publish()
    return .started
  }

  /// Withdraws a staged input that never started: its outbox item, its row, and the stored
  /// files no other item uses. When an address edit retired the session that staged it, this
  /// session holds the item and withdraws it too, while its saved staged mark says no session has
  /// written it. Returns false, withdrawing nothing, once this session is retired, since its outbox
  /// is then the profile's next session's or deleted.
  @discardableResult public func unstage(_ staged: StagedInput) async -> Bool {
    guard staged.profile == profile else { return true }
    guard !retired else { return false }
    guard staged.control == nil else {
      stagedControls[staged.inputID] = nil
      // The receipt is in the outbox, which a session that has not connected has yet to read.
      if loadOutbox() { markNeverLeft([staged]) }
      return true
    }
    switch unsent[staged.inputID] {
    case .staged: break
    case .waiting: return true
    case nil:
      guard loadOutbox(), inherited.contains(staged.inputID),
        pending.contains(where: { $0.request.inputId == staged.inputID && $0.staged == true })
      else { return true }
      for attempt in unwritten where attempt.inputID == staged.inputID {
        actions[attempt.action]?.cancel()
      }
    }
    let previousComposers = composerInputs
    if let key = receiptKey(staged) { composerInputs[key] = nil }
    guard let removal = acknowledge(staged.inputID) else {
      composerInputs = previousComposers
      publish()
      return true
    }
    unsent[staged.inputID] = nil
    transcript.retirePending(staged.inputID)
    publish()
    await removal.value
    return true
  }
  private func markNeverLeft(_ inputs: [StagedInput]) {
    for input in inputs { input.departure?.settle(wrote: false) }
    let keys = inputs.filter { $0.control != nil }.compactMap(receiptKey)
    guard !keys.isEmpty else { return }
    let previousComposers = composerInputs
    for key in keys { composerInputs[key] = nil }
    do { try saveOutbox() } catch { composerInputs = previousComposers }
  }
  /// The key of the composer receipt `staged` holds in this outbox, or nil when it holds none. The
  /// receipt names the composer's submission, which every recipient's copy shares, while each
  /// copy's input ID names that copy alone.
  private func receiptKey(_ staged: StagedInput) -> String? {
    guard let composer = staged.composer else { return nil }
    let key = composer.composerID.uuidString
    return composerInputs[key] == composer.inputID.uuidString ? key : nil
  }

  /// Writes a queued input again under its original ID. One the coordinator accepted is observed by
  /// that ID until placed, never written again. One whose origin this connection does not accept
  /// stays queued and unwritten, since a coordinator refuses an origin it does not list. Returns the
  /// exchange that writes it, or nil when none started.
  @discardableResult public func retry(_ inputID: String) -> UUID? {
    guard !retired, actions.count < 32, snapshot.connection == .connected,
      let item = pending.first(where: { $0.request.inputId == inputID }), item.accepted != true,
      item.request.origin.map(accepts) ?? true
    else { return nil }
    unsent[inputID] = nil
    transcript.delivery(inputID, .sending)
    let action = perform(submitRequest(for: item.request), inputID: inputID)
    publish()
    return action
  }
  /// Copies a queued item into a draft. The item stays queued until `discard`, so a draft
  /// lost before it is sent loses nothing. An item the coordinator accepted is never copied, so a
  /// stale Restore cannot send it twice.
  public func restore(_ inputID: String, to draftStore: AttachmentStore) async -> RestoredDraft? {
    guard let item = pending.first(where: { $0.request.inputId == inputID }), item.accepted != true
    else { return nil }
    let request = item.request
    var files: [LocalAttachment] = []
    do {
      for reference in request.attachments ?? [] {
        let original = try await attachments.local(reference)
        // Restoring creates a new draft. Original acknowledgement cleanup
        // must never share a file identity with a later submission.
        files.append(try await draftStore.duplicate(original))
      }
    } catch {
      for file in files { try? await draftStore.remove(file) }
      snapshot.error = error.localizedDescription
      publish()
      return nil
    }
    guard pending.contains(where: { $0.request.inputId == inputID && $0.accepted != true }) else {
      for file in files { try? await draftStore.remove(file) }
      return nil
    }
    // The caller owns these copies, but the original remains durable until
    // that caller has saved the complete replacement and commits its receipt.
    return RestoredDraft(
      text: request.text, mode: request.mode, attachments: files,
      sourceRequest: request, sourceOwner: restorationOwner)
  }

  public func commitRestoration(_ restored: RestoredDraft) -> RestorationCommitResult {
    guard restored.sourceOwner == restorationOwner else {
      snapshot.error =
        "This restored draft belongs to another chat session. Its original was preserved."
      publish()
      return .invalidated
    }
    let request = restored.sourceRequest
    guard pending.contains(where: { $0.request == request && $0.accepted != true }) else {
      snapshot.error =
        "The original message was already accepted or restored. No message was resent."
      publish()
      return .invalidated
    }
    guard acknowledge(request.inputId) != nil else {
      publish()
      return .originalRetained
    }
    unsent[request.inputId] = nil
    for attempt in unwritten where attempt.inputID == request.inputId {
      actions[attempt.action]?.cancel()
    }
    transcript.retirePending(request.inputId)
    publish()
    return .committed
  }

  /// Removes a refused item, once a Send carried its restored copy unchanged or the user discarded
  /// it, with files no other item uses, and records it withdrawn. That holds only while the
  /// coordinator's latest word is a refusal, so an item written again or accepted since stays
  /// queued and reconciles as any other. An address edit, a reconnect or a cancelled Check / retry
  /// in between changes nothing. An attempt that has not written it is cancelled. A coordinator
  /// may still place an input it refused, so the withdrawn input stays watched, and its record
  /// follows what the coordinator reports.
  public func discard(_ inputID: String) {
    guard let item = pending.first(where: { $0.request.inputId == inputID }), item.refused == true
    else { return }
    if acknowledge(inputID) != nil {
      for attempt in unwritten where attempt.inputID == inputID {
        actions[attempt.action]?.cancel()
      }
      transcript.delivery(inputID, .withdrawn)
      ledger.sends[item.sendID] = Ledger.Send(
        inputID: inputID, recipients: item.recipients, queuedAt: item.queuedAt, withdrawn: true)
      saveLedger()
    }
    publish()
  }

  public func loadEarlier(anchorID: String? = nil) async {
    guard let cursor = snapshot.olderCursor else { return }
    await loadHistory(.earlier(cursor: cursor, anchorID: anchorID ?? transcript.rows.first?.id))
  }

  public func loadLatest() async {
    if let action = historyAction, let task = actions[action.id] {
      task.cancel()
      await actionConnections[action.id]?.close()
      await task.value
    }
    guard !Task.isCancelled else { return }
    await loadHistory(.latest)
  }

  private func loadHistory(_ window: HistoryWindow) async {
    guard actions.count < 32, historyAction == nil, snapshot.connection == .connected
    else { return }
    let id = UUID()
    let generation = generation
    historyAction = HistoryAction(id: id, window: window)
    snapshot.loadingHistory = true
    publish()
    let task = Task<Void, Never> { [weak self] in
      await self?.loadHistory(id: id, window: window, generation: generation)
    }
    actions[id] = task
    await withTaskCancellationHandler {
      await task.value
    } onCancel: {
      task.cancel()
      Task { await self.cancelHistory(id) }
    }
  }

  private func cancelHistory(_ id: UUID) async {
    guard historyAction?.id == id else { return }
    await actionConnections[id]?.close()
  }

  private func loadHistory(id: UUID, window: HistoryWindow, generation: UUID) async {
    defer {
      if historyAction?.id == id {
        historyAction = nil
        snapshot.loadingHistory = false
        publish()
      }
      actions.removeValue(forKey: id)
    }
    switch window {
    case .earlier(let cursor, _):
      await loadEarlier(id: id, cursor: cursor, generation: generation)
    case .latest:
      transcript.beginLatestHistory(id)
      await exchange(
        id: id,
        request: .history(.init(conversationId: activeConversationID, cursor: nil)),
        inputID: nil, generation: generation)
    }
  }

  private func loadEarlier(id: UUID, cursor: String, generation: UUID) async {
    let retainedEntries = Set(transcript.rows.compactMap(\.entryID))
    var cursor = cursor
    var requested: Set<String> = []
    var rows = 0
    var bytes = 0
    // A raw page can contain only collapsed activity. Fetch a useful piece of
    // conversation in one owned batch, without sweeping an unbounded history.
    for _ in 0..<8 {
      guard self.generation == generation, !Task.isCancelled,
        snapshot.connection == .connected
      else { return }
      guard requested.insert(cursor).inserted else {
        snapshot.error = "History pagination did not advance. Try loading earlier messages again."
        return
      }
      guard
        let page = await exchange(
          id: id,
          request: .history(.init(conversationId: activeConversationID, cursor: cursor)),
          inputID: nil, generation: generation)
      else { return }
      rows += page.rows
      bytes += page.bytes
      guard let next = page.nextCursor else { return }
      guard !requested.contains(next) else {
        snapshot.error = "History pagination did not advance. Try loading earlier messages again."
        return
      }
      let hasDialogue = !page.dialogueEntries.isSubset(of: retainedEntries)
      guard !hasDialogue, rows < Transcript.maximumRows, bytes < Transcript.maximumTextBytes
      else { return }
      cursor = next
    }
  }
  public func interrupt() {
    guard inspectedConversation == nil, actions.count < 32, snapshot.connection == .connected
    else { return }
    if let sidechatTarget {
      perform(.sidechatInterrupt(.init(conversationId: sidechatTarget.conversationId)))
    } else {
      perform(.interrupt)
    }
  }

  private func observe(generation: UUID) async {
    var attempt = 0
    while !Task.isCancelled && self.generation == generation {
      var stream: VerifiedConnection?
      var answered = false
      var ready = false
      do {
        resetCapabilities()
        transcript.reconnect()
        snapshot.connection = attempt == 0 ? .connecting : .reconnecting
        publish()
        let opened = try await dialer.open()
        guard self.generation == generation, !Task.isCancelled else {
          await opened.close()
          return
        }
        stream = opened
        connection = opened
        let stream = opened
        let request: NativeRequest =
          if let inspectedConversation {
            .inspect(.init(conversationId: inspectedConversation.conversationId))
          } else if let sidechatTarget {
            .observeSidechat(
              .init(conversationId: sidechatTarget.conversationId, inputIds: watched))
          } else {
            // This build merges action card updates by audit ID, so it asks for them.
            .observe(
              .init(
                actionCards: requestActionCards ? true : nil, inputIds: watched,
                sourceStatus: true, taskGraph: requestTaskGraph ? true : nil))
          }
        try await timedSend(stream, request)
        while !Task.isCancelled {
          let event =
            try await (snapshot.connection == .connected ? stream.next() : timedNext(stream))
          answered = true
          guard self.generation == generation else { return }
          // Before readiness this rejects observation admission. Afterwards the
          // same event can be a mirrored model-turn failure; keep observing.
          if case .failure(let value) = event, !ready {
            throw CoordinatorRejection(message: value.message, code: value.code)
          }
          if case .disconnect = event {
            // `/exit` ends this session's sockets, not its inspections'.
            await disconnect(generation: UUID())
            return
          }
          if case .ready(let value) = event {
            ready = true
            if let sidechatTarget {
              guard value.conversationId == sidechatTarget.conversationId else {
                throw ConnectionError.incompleteFrame
              }
            }
            if let inspectedConversation {
              guard value.conversationId == inspectedConversation.conversationId else {
                throw ConnectionError.incompleteFrame
              }
              consume(event)
              // AttachConversation observes live events. History uses its existing
              // separate reader; neither request claims or resumes execution.
              let historyID = UUID()
              historyAction = HistoryAction(id: historyID, window: .latest)
              transcript.beginLatestHistory(historyID)
              let page = await exchange(
                id: historyID,
                request: .history(
                  .init(conversationId: inspectedConversation.conversationId, cursor: nil)),
                inputID: nil, generation: generation)
              if historyAction?.id == historyID { historyAction = nil }
              guard page?.complete == true else { throw ConnectionError.incompleteFrame }
              attempt = 0
              snapshot.connection = .connected
              snapshot.error = nil
              identityFailure = nil
              schedulePublish()
              continue
            }
          }
          if case .history(let frame) = event, frame.pageComplete, ready {
            attempt = 0
            snapshot.connection = .connected
            snapshot.error = nil
            identityFailure = nil
            snapshot.answeredAs = nil
            for item in pending where unsent[item.request.inputId] == .waiting {
              unsent[item.request.inputId] = nil
              perform(
                submitRequest(for: item.request), inputID: item.request.inputId,
                sending: staged(item))
            }
          }
          if case .done = event { throw ConnectionError.closed }
          consume(event)
          schedulePublish()
        }
      } catch {
        await stream?.close()
        guard !Task.isCancelled, self.generation == generation else { return }
        // A network drop never ends the stream from the coordinator's side. Every current
        // coordinator answers an observe with a frame before anything that can fail.
        let endedByPeer = await stream?.endedByPeer ?? false
        let closedBeforeAnswer = endedByPeer && !answered && error as? ConnectionError == .closed
        // An older coordinator closes on a field it cannot parse. Drop one field per retry, the
        // newest first, so one that knows `task_graph` but not `action_cards` keeps the task graph.
        if inspectedConversation == nil, requestActionCards || requestTaskGraph, !ready,
          closedBeforeAnswer
        {
          if requestActionCards { requestActionCards = false } else { requestTaskGraph = false }
          connection = nil
          continue
        }
        let outdated = closedBeforeAnswer
        let error = outdated ? ConnectionError.outdatedCoordinator : error
        connection = nil
        tellEveryVoice(.connectionLost)
        for item in pending where unsent[item.request.inputId] == nil {
          transcript.delivery(item.request.inputId, unanswered(item))
        }
        snapshot.busy = false
        guard ConnectionError.shouldReconnect(after: error) else {
          let stoppedGeneration = UUID()
          await disconnect(generation: stoppedGeneration)
          guard self.generation == stoppedGeneration else { return }
          snapshot.error = ConnectionError.describe(error)
          publish()
          return
        }
        resetCapabilities()
        snapshot.connection = .reconnecting
        noteIdentityFailure(error)
        snapshot.error = identityFailure
        publish()
        attempt = min(attempt + 1, 5)
        do { try await Task.sleep(for: .seconds(1 << attempt)) } catch { return }
      }
    }
  }
  private func noteIdentityFailure(_ error: any Error) {
    switch error as? ConnectionError {
    case .wrongCoordinator(let found):
      // Counted as Remove's confirmation counts, since the banner sends the user to Remove.
      let held =
        switch try? directory.queuedMessages() {
        case nil: "Queued messages on this phone could not be read."
        case 1: "1 queued message is held on this phone."
        case let count?: "\(count) queued messages are held on this phone."
        }
      identityFailure =
        "This address now answers as a different coordinator. \(held) Remove it and add it again."
      snapshot.answeredAs = found
    case .unidentifiedCoordinator, .outdatedCoordinator:
      identityFailure = ConnectionError.describe(error)
      snapshot.answeredAs = nil
    default: break
    }
  }
  /// Runs `request` on its own socket. `sending` is the started input it writes, if any.
  @discardableResult private func perform(
    _ request: NativeRequest, inputID: String? = nil, sending: StagedInput? = nil
  ) -> UUID {
    let id = UUID()
    let generation = generation
    if let written = sending?.inputID ?? inputID { unwritten.append((id, written, sending)) }
    actions[id] = Task { [weak self] in
      _ = await self?.exchange(
        id: id, request: request, inputID: inputID, generation: generation)
    }
    return id
  }
  private struct HistoryPage {
    var rows = 0
    var bytes = 0
    var dialogueEntries: Set<String> = []
    var nextCursor: String?
    var complete = false

    mutating func include(_ frame: NativeEventHistory) {
      rows += frame.messages.count
      bytes += frame.messages.reduce(0) { $0 + $1.text.utf8.count }
      for message in frame.messages
      where !message.text.isEmpty || message.attachments?.isEmpty == false {
        switch message.role {
        case .user, .assistant, .partialAnswer, .final, .commentary, .notice:
          dialogueEntries.insert(message.entryId)
        case .thinking, .tool: break
        }
      }
      if frame.pageComplete {
        nextCursor = frame.nextCursor
        complete = true
      }
    }
  }

  @discardableResult private func exchange(
    id: UUID, request: NativeRequest, inputID: String?, generation: UUID
  ) async -> HistoryPage? {
    var page = HistoryPage()
    var failed = false
    defer {
      if historyAction?.id != id { actions.removeValue(forKey: id) }
      markNeverLeft(unwritten.filter { $0.action == id }.compactMap(\.started))
      unwritten.removeAll { $0.action == id }
      transcript.abandonHistory(id)
      if let inputID {
        answerSiri(inputID, .saved, from: id)
        tellVoice(inputID, .unconfirmed, from: id)
      }
    }
    do {
      let stream = try await dialer.open()
      guard self.generation == generation, !Task.isCancelled else {
        await stream.close()
        return nil
      }
      actionConnections[id] = stream
      let uploadAttachments: [AttachmentRef] =
        switch request {
        case .submit(let input): input.attachments ?? []
        case .sidechatInput(let input): input.attachments ?? []
        default: []
        }
      for reference in uploadAttachments {
        try Task.checkCancellation()
        let file = try await attachments.local(reference)
        try await upload(file, on: stream)
      }
      try Task.checkCancellation()
      guard self.generation == generation else { throw CancellationError() }
      if let inputID { try markLeaving(inputID) }
      for entry in unwritten where entry.action == id {
        entry.started?.departure?.settle(wrote: true)
      }
      unwritten.removeAll { $0.action == id }
      try await timedSend(stream, request)
      while !Task.isCancelled {
        let event = try await timedNext(stream)
        guard self.generation == generation else { break }
        if case .done = event { break }
        if case .disconnect = event {
          await disconnect(generation: UUID())
          return nil
        }
        // The observer alone owns live transcript presentation. Action
        // responses carry acknowledgements, controls and history pages.
        switch event {
        case .history(let frame):
          page.include(frame)
          consume(event, historyRequestID: id)
        case .message, .answer, .textDelta, .activity, .ready, .idle, .working: break
        case .failure(let failure):
          failed = true
          consume(event, historyRequestID: id)
          if let inputID, let item = pending.first(where: { $0.request.inputId == inputID }) {
            transcript.delivery(inputID, unanswered(item))
          }
          if let inputID {
            answerSiri(inputID, .failed(failure.message), from: id)
            tellVoice(inputID, .failed, from: id)
          }
        default: consume(event, historyRequestID: id)
        }
        schedulePublish()
        if case .placed(let placed) = event, placed.inputId == inputID { break }
        if case .rejected(let rejected) = event, rejected.inputId == inputID { break }
        if case .feedbackReady(let ready) = event, ready.inputId == inputID { break }
      }
    } catch {
      failed = true
      if self.generation == generation && !Task.isCancelled {
        if let inputID, let item = pending.first(where: { $0.request.inputId == inputID }) {
          let mayHaveLeft = item.staged != true
          transcript.delivery(inputID, mayHaveLeft ? unanswered(item) : .rejected)
          if !mayHaveLeft { mark(inputID, refused: true) }
        }
        if ConnectionError.shouldReconnect(after: error) {
          resetCapabilities()
          snapshot.connection = .reconnecting
          noteIdentityFailure(error)
          snapshot.error = identityFailure
          snapshot.busy = false
          // The observer reconciles all pending IDs after a lost action reply.
          // Closing it never resends the action or its uncertain input.
          await connection?.close()
        } else {
          snapshot.error = ConnectionError.describe(error)
        }
      }
    }
    await actionConnections.removeValue(forKey: id)?.close()
    if self.generation == generation { publish() }
    return page.complete && !failed ? page : nil
  }
  private func transfer(_ request: AttachmentRequest, on stream: VerifiedConnection) async throws
    -> AttachmentResponse
  {
    try await timedSend(stream, .attachment(.init(request: request)))
    var response: AttachmentResponse?
    while true {
      let event = try await timedNext(stream)
      switch event {
      case .attachment(let value):
        guard response == nil else { throw AttachmentError.invalidResponse }
        response = value.response
      case .done:
        guard let response else { throw AttachmentError.invalidResponse }
        return response
      case .failure(let value): throw AttachmentError.unavailable(value.message)
      default: throw AttachmentError.invalidResponse
      }
    }
  }
  private func upload(_ file: LocalAttachment, on stream: VerifiedConnection) async throws {
    let input = try FileHandle(forReadingFrom: file.url)
    defer { try? input.close() }
    let reference = file.reference
    var offset = 0
    repeat {
      let bytes = try input.read(upToCount: AttachmentLimits.chunkBytes) ?? Data()
      let end = offset + bytes.count
      guard end <= reference.sizeBytes, !bytes.isEmpty || end == reference.sizeBytes else {
        throw AttachmentError.changed
      }
      let complete = end == reference.sizeBytes
      let response = try await transfer(
        .upload(
          .init(
            complete: complete, dataBase64: bytes.base64EncodedString(), id: reference.id,
            mediaType: reference.mediaType, name: reference.name, offset: offset,
            sizeBytes: reference.sizeBytes)), on: stream)
      guard case .uploaded(let uploaded) = response, uploaded.nextOffset == end,
        complete ? uploaded.attachment == reference : uploaded.attachment == nil
      else { throw AttachmentError.changed }
      offset = end
      if complete {
        guard (try input.read(upToCount: 1) ?? Data()).isEmpty else {
          throw AttachmentError.changed
        }
        return
      }
    } while true
  }

  /// Whether the current connection records this origin. False while disconnected.
  public func accepts(_ origin: InputOrigin) -> Bool { acceptedInputOrigins.contains(origin) }

  /// The input_origins Boolean always grants cli and ios, so a list never takes them away.
  /// Listed values this build does not know are skipped.
  private static func acceptedInputOrigins(_ ready: NativeEventReady) -> Set<InputOrigin> {
    let granted: Set<InputOrigin> = ready.inputOrigins == true ? [.cli, .ios] : []
    return granted.union((ready.acceptedInputOrigins ?? []).compactMap(InputOrigin.init))
  }

  private func resetCapabilities() {
    capabilityGeneration = UUID()
    acceptedInputOrigins = []
    snapshot.settingsSupported = false
    snapshot.workInspectionSupported = false
    snapshot.activeWorkSupported = false
    snapshot.dreamsSupported = false
    snapshot.taskGraph = nil
    snapshot.sidechatsSupported = false
    snapshot.settings = nil
  }

  private func validMainSettings(_ value: NativeSettingsSnapshot) -> Bool {
    value.configured.conversationId == snapshot.conversationID
      && value.configured.taskId == nil && value.configured.agentId == nil
  }

  public func jobs(_ jobID: String? = nil) async throws -> NativeJobStatus {
    let event = try await workControl(.jobs(.init(jobId: jobID)))
    guard case .notice(let notice) = event, let jobs = notice.jobStatus else {
      throw ConnectionError.incompleteFrame
    }
    switch (jobID, jobs) {
    case (nil, .list): return jobs
    case (.some(let id), .detail(let detail)) where detail.job.job.id == id: return jobs
    default: throw ConnectionError.incompleteFrame
    }
  }

  public func retryJob(_ id: String) async throws -> ScheduledJobStatus {
    let event = try await workControl(.retryJob(.init(jobId: id)))
    guard case .notice(let notice) = event, let status = notice.jobStatus,
      case .detail(let detail) = status,
      detail.job.job.id == id
    else { throw ConnectionError.incompleteFrame }
    return detail.job
  }

  public func conversations(query: String = "", cursor: String? = nil) async throws
    -> NativeEventConversations
  {
    let event = try await workControl(.conversations(.init(cursor: cursor, query: query)))
    guard case .conversations(let page) = event else { throw ConnectionError.incompleteFrame }
    return page
  }

  public func dreamsList() async throws -> NativeEventDreamsList {
    let event = try await dreamsControl(.dreamsList)
    guard case .dreamsList(let list) = event else { throw ConnectionError.incompleteFrame }
    return list
  }

  public func dreamsShow(_ run: String) async throws -> DreamsRunDetail {
    let event = try await dreamsControl(.dreamsShow(.init(run: run)))
    guard case .dreamsShow(let show) = event else { throw ConnectionError.incompleteFrame }
    return show.report
  }

  public func dreamsApply(run: String, approve: String) async throws -> NativeEventDreamsApplied {
    let event = try await dreamsControl(.dreamsApply(.init(approve: approve, run: run)))
    guard case .dreamsApplied(let applied) = event else { throw ConnectionError.incompleteFrame }
    return applied
  }

  /// A tap on an action card's button: the coordinator decides it with no model turn and answers
  /// with the card's notice, which merges here at once. Other devices see it through their own
  /// observation. The request names no origin; the coordinator takes it from this connection.
  public func resolveActionCard(auditId: String, decision: ActionDecision) async throws {
    guard snapshot.connection == .connected, actions.count + previewRequests.count < 32
    else { throw ConnectionError.closed }
    let id = UUID()
    let generation = generation
    previewRequests.insert(id)
    defer { previewRequests.remove(id) }
    let stream = try await dialer.open()
    guard self.generation == generation, !Task.isCancelled else {
      await stream.close()
      throw CancellationError()
    }
    actionConnections[id] = stream
    try await withTaskCancellationHandler {
      do {
        try await timedSend(stream, .resolveActionCard(.init(auditId: auditId, decision: decision)))
        while true {
          let event = try await timedNext(stream)
          guard self.generation == generation, !Task.isCancelled else { throw CancellationError() }
          switch event {
          case .message(let value) where value.message.actionCard?.auditId == auditId:
            transcript.message(value.message)
            publish()
          case .done:
            await actionConnections.removeValue(forKey: id)?.close()
            return
          case .failure(let failure):
            throw CoordinatorRejection(message: failure.message, code: failure.code)
          default: throw ConnectionError.incompleteFrame
          }
        }
      } catch {
        await actionConnections.removeValue(forKey: id)?.close()
        throw error
      }
    } onCancel: {
      Task { await stream.close() }
    }
  }

  /// Action cards in this conversation still waiting on a decision, newest first.
  public func waitingActionCards() -> [ActionCard] { transcript.waitingCards }

  public func listSidechats(includeArchived: Bool = false) async throws -> [SidechatSummary] {
    let event = try await sidechatControl(.listSidechats(.init(includeArchived: includeArchived)))
    guard case .sidechats(let list) = event else { throw ConnectionError.incompleteFrame }
    return list.items
  }

  public func createSidechat(_ request: NativeRequestCreateSidechat) async throws -> SidechatSummary
  {
    let event = try await sidechatControl(.createSidechat(request))
    guard case .sidechat(let created) = event else { throw ConnectionError.incompleteFrame }
    return created.sidechat
  }

  public func updateSidechat(_ request: NativeRequestUpdateSidechat) async throws -> SidechatSummary
  {
    let event = try await sidechatControl(.updateSidechat(request))
    guard case .sidechat(let updated) = event else { throw ConnectionError.incompleteFrame }
    if sidechatTarget?.conversationId == updated.sidechat.conversationId {
      snapshot.sidechat = updated.sidechat
      publish()
    }
    return updated.sidechat
  }

  private func sidechatControl(_ request: NativeRequest) async throws -> NativeEvent {
    try await shortLivedControl(
      request,
      supported: snapshot.sidechatsSupported,
      unsupportedMessage: "Update the coordinator to use side chats.")
  }

  /// Each control owns a short-lived socket. It never enters the composer outbox
  /// or publishes control responses into the observed conversation.
  private func workControl(_ request: NativeRequest) async throws -> NativeEvent {
    try await shortLivedControl(
      request,
      supported: snapshot.workInspectionSupported,
      unsupportedMessage: "Update the coordinator to inspect scheduled jobs and saved work.")
  }

  private func dreamsControl(_ request: NativeRequest) async throws -> NativeEvent {
    try await shortLivedControl(
      request,
      supported: snapshot.dreamsSupported,
      unsupportedMessage: "Update the coordinator to inspect and apply Dreams proposals.")
  }

  private func shortLivedControl(
    _ request: NativeRequest,
    supported: Bool,
    unsupportedMessage: String
  ) async throws -> NativeEvent {
    guard snapshot.connection == .connected, actions.count + previewRequests.count < 32
    else { throw ConnectionError.closed }
    guard supported else {
      throw CoordinatorRejection(message: unsupportedMessage)
    }
    let id = UUID()
    let generation = generation
    previewRequests.insert(id)
    defer { previewRequests.remove(id) }
    let stream = try await dialer.open()
    guard self.generation == generation, !Task.isCancelled else {
      await stream.close()
      throw CancellationError()
    }
    actionConnections[id] = stream
    return try await withTaskCancellationHandler {
      do {
        try await timedSend(stream, request)
        var result: NativeEvent?
        while true {
          let event = try await timedNext(stream)
          guard self.generation == generation, !Task.isCancelled else { throw CancellationError() }
          switch event {
          case .notice(let notice) where notice.jobStatus != nil:
            guard result == nil else { throw ConnectionError.incompleteFrame }
            result = event
          case .conversations, .dreamsList, .dreamsShow, .dreamsApplied, .sidechat, .sidechats:
            guard result == nil else { throw ConnectionError.incompleteFrame }
            result = event
          case .done:
            guard let result else { throw ConnectionError.incompleteFrame }
            await actionConnections.removeValue(forKey: id)?.close()
            return result
          case .failure(let failure):
            throw CoordinatorRejection(message: failure.message, code: failure.code)
          default: throw ConnectionError.incompleteFrame
          }
        }
      } catch {
        await actionConnections.removeValue(forKey: id)?.close()
        throw error
      }
    } onCancel: {
      Task { await stream.close() }
    }
  }

  /// Main-conversation control traffic. Never a composer input or task selector.
  public func settings(change: ConversationChange? = nil, catalog: Bool = true) async throws
    -> NativeSettingsSnapshot
  {
    guard snapshot.settingsSupported else {
      throw CoordinatorRejection(
        message: "This coordinator does not support conversation settings.")
    }
    guard snapshot.connection == .connected, actions.count + previewRequests.count < 32
    else { throw ConnectionError.closed }
    let id = UUID()
    previewRequests.insert(id)
    defer { previewRequests.remove(id) }
    let generation = generation
    let capabilityGeneration = capabilityGeneration
    let stream = try await dialer.open()
    guard self.generation == generation, self.capabilityGeneration == capabilityGeneration,
      !Task.isCancelled
    else {
      await stream.close()
      throw CancellationError()
    }
    actionConnections[id] = stream
    return try await withTaskCancellationHandler {
      do {
        try await timedSend(
          stream,
          .settings(
            .init(
              catalog: catalog, change: change, conversationId: sidechatTarget?.conversationId)))
        var result: NativeSettingsSnapshot?
        while true {
          let event = try await timedNext(stream)
          guard self.generation == generation, self.capabilityGeneration == capabilityGeneration,
            !Task.isCancelled
          else { throw CancellationError() }
          switch event {
          case .notice(let notice):
            guard result == nil, let settings = notice.settings, validMainSettings(settings) else {
              throw ConnectionError.incompleteFrame
            }
            result = settings
          case .done:
            guard let result else { throw ConnectionError.incompleteFrame }
            snapshot.settings = result
            publish()
            await actionConnections.removeValue(forKey: id)?.close()
            return result
          case .failure(let value):
            throw CoordinatorRejection(message: value.message, code: value.code)
          default: throw ConnectionError.incompleteFrame
          }
        }
      } catch {
        await actionConnections.removeValue(forKey: id)?.close()
        throw error
      }
    } onCancel: {
      Task { await stream.close() }
    }
  }

  /// This profile's enrollment channel. Its requests carry this profile's installation ID and
  /// travel only over this session's identity-checked sockets.
  public nonisolated var notificationChannel: NotificationChannel {
    NotificationChannel(installation: profile) { [weak self] request in
      guard let self else { throw ConnectionError.closed }
      return try await self.notifications(request)
    }
  }

  /// Device controls share trusted transport, never model input or transcript rows.
  func notifications(_ request: NotificationRequest) async throws -> NotificationStatus {
    guard actions.count + previewRequests.count < 32, snapshot.connection == .connected
    else { throw ConnectionError.closed }
    let id = UUID()
    previewRequests.insert(id)
    defer { previewRequests.remove(id) }
    let generation = generation
    let stream = try await dialer.open()
    guard self.generation == generation, !Task.isCancelled else {
      await stream.close()
      throw CancellationError()
    }
    actionConnections[id] = stream
    do {
      try await timedSend(stream, .notifications(.init(request: request)))
      let status = try await notificationStatus(on: stream)
      guard self.generation == generation, !Task.isCancelled else { throw CancellationError() }
      await actionConnections.removeValue(forKey: id)?.close()
      return status
    } catch {
      await actionConnections.removeValue(forKey: id)?.close()
      throw error
    }
  }

  /// Tool input and output are loaded only when their durable row is opened.
  public func toolDetails(entryID: String, callID: String) async throws -> ToolDetails {
    guard actions.count + previewRequests.count < 32, snapshot.connection == .connected
    else { throw ConnectionError.closed }
    let id = UUID()
    previewRequests.insert(id)
    defer { previewRequests.remove(id) }
    let generation = generation
    let stream = try await dialer.open()
    guard self.generation == generation, !Task.isCancelled else {
      await stream.close()
      throw CancellationError()
    }
    actionConnections[id] = stream
    do {
      try await timedSend(
        stream,
        .toolDetails(
          .init(
            agentId: inspectedConversation?.agentId,
            callId: callID,
            conversationId: sidechatTarget?.conversationId
              ?? (supportsConversationToolDetails && inspectedConversation?.taskId == nil
                ? inspectedConversation?.conversationId : nil),
            entryId: entryID, taskId: inspectedConversation?.taskId)))
      var details: ToolDetails?
      while true {
        let event = try await timedNext(stream)
        guard self.generation == generation, !Task.isCancelled else { throw CancellationError() }
        switch event {
        case .toolDetails(let value):
          guard details == nil else { throw ConnectionError.incompleteFrame }
          switch value.details {
          case .available(let detail):
            guard detail.callId == callID else { throw ConnectionError.incompleteFrame }
          case .unavailable(let detail):
            guard detail.callId == callID else { throw ConnectionError.incompleteFrame }
          }
          details = value.details
        case .done:
          guard let details else { throw ConnectionError.incompleteFrame }
          await actionConnections.removeValue(forKey: id)?.close()
          return details
        case .failure(let value):
          throw CoordinatorRejection(message: value.message, code: value.code)
        default: throw ConnectionError.incompleteFrame
        }
      }
    } catch {
      await actionConnections.removeValue(forKey: id)?.close()
      throw error
    }
  }

  /// Fetch only on an explicit preview request; history carries metadata, never image bytes.
  public func preview(_ reference: AttachmentRef) async throws -> URL {
    guard actions.count + previewRequests.count < 32 else {
      throw AttachmentError.unavailable("Wait for the current files to finish opening.")
    }
    let id = UUID()
    previewRequests.insert(id)
    defer { previewRequests.remove(id) }
    if let cached = try await previews.existing(reference) { return cached.url }
    guard snapshot.connection == .connected else { throw ConnectionError.closed }
    let generation = generation
    let stream = try await dialer.open()
    guard self.generation == generation, !Task.isCancelled else {
      await stream.close()
      throw CancellationError()
    }
    actionConnections[id] = stream
    do {
      var data = Data()
      var offset = 0
      repeat {
        let response = try await transfer(
          .download(.init(id: reference.id, limit: AttachmentLimits.chunkBytes, offset: offset)),
          on: stream)
        guard self.generation == generation else { throw CancellationError() }
        guard case .download(let chunk) = response,
          let bytes = Data(base64Encoded: chunk.dataBase64),
          bytes.count <= AttachmentLimits.chunkBytes,
          data.count + bytes.count <= min(reference.sizeBytes, AttachmentLimits.maximumBytes)
        else { throw AttachmentError.invalidResponse }
        data.append(bytes)
        let end = offset + bytes.count
        if let next = chunk.nextOffset {
          guard next == end, next > offset, next < reference.sizeBytes else {
            throw AttachmentError.invalidResponse
          }
          offset = next
        } else {
          break
        }
      } while true
      let staged = try await previews.receive(data, reference: reference)
      await actionConnections.removeValue(forKey: id)?.close()
      return staged.url
    } catch {
      await actionConnections.removeValue(forKey: id)?.close()
      throw error
    }
  }
  private func consume(_ event: NativeEvent, historyRequestID: UUID? = nil) {
    let previousTail = transcript.lastReceivedRowID
    let streaming = transcript.streamingRowID
    let appends = transcript.appends
    switch event {
    case .commands(let value): snapshot.commands = value.commands
    case .sources(let value):
      snapshot.sources = value.sources
      // Coverage belongs to the current connection, not conversation history.
      // Keep provider diagnostics and private account identifiers out of the banner.
      let gaps = Set(
        value.sources.compactMap { state -> String? in
          let status: String
          switch state.coverage {
          case .partial: status = "partial"
          case .unavailable: status = "unavailable"
          case .complete, .more: return nil
          }
          return "\(state.displayName) \(status)"
        }
      ).sorted()
      snapshot.sourceWarning =
        gaps.isEmpty ? nil : "Source checks incomplete: \(gaps.joined(separator: "; "))"
    case .ready(let value):
      snapshot.error = nil
      snapshot.conversationID = value.conversationId
      acceptedInputOrigins = Self.acceptedInputOrigins(value)
      snapshot.settingsSupported = value.conversationSettings == true
      snapshot.workInspectionSupported = value.workInspection == true
      snapshot.activeWorkSupported = value.activeWork == true
      snapshot.dreamsSupported = value.dreams == true
      snapshot.sidechatsSupported = value.sidechats == true
      if let sidechat = value.sidechat { snapshot.sidechat = sidechat }
      snapshot.model = value.model
      snapshot.busy = value.working ?? true
    case .taskGraph(let value):
      snapshot.taskGraph = value.graph
    case .working(let value):
      snapshot.busy = value.working
      if !value.working { transcript.idle() }
    case .history(let value):
      let earlier: Bool
      let anchorID: String?
      if let action = historyAction, action.id == historyRequestID {
        switch action.window {
        case .earlier(_, let anchor):
          earlier = true
          anchorID = anchor
        case .latest:
          earlier = false
          anchorID = nil
        }
      } else {
        earlier = historyRequestID != nil
        anchorID = nil
      }
      transcript.history(
        value, olderPage: earlier, requestID: historyRequestID, preserving: anchorID)
      if value.pageComplete {
        snapshot.olderCursor = value.nextCursor
        if !earlier {
          latestRowID = transcript.lastReceivedRowID
          snapshot.includesLatest = true
        }
      }
    case .message(let value):
      if historyRequestID == nil, inspectedConversation == nil, value.message.role == .user {
        snapshot.busy = true
      }
      transcript.message(value.message)
    case .answer(let value):
      transcript.answer(value)
      if let entryID = value.entryId { tellEveryVoice(.answer(entryID: entryID, text: value.text)) }
    case .textDelta(let value):
      snapshot.error = nil
      snapshot.busy = true
      transcript.response(value.text)
    case .activity(let value):
      snapshot.error = nil
      snapshot.busy = true
      transcript.activity(value.activity)
    case .accepted(let value):
      if sidechatTarget != nil, var sidechat = snapshot.sidechat, sidechat.archivedAt != nil {
        sidechat.archivedAt = nil
        snapshot.sidechat = sidechat
      }
      if mark(value.inputId, refused: false, accepted: true) == .queued {
        transcript.work(value.inputId, value.work)
      }
      transcript.delivery(value.inputId, .saved)
      answerSiri(value.inputId, .delivered)
      tellVoice(value.inputId, .delivered)
      if let word = InputWord(value.work) { tellVoice(value.inputId, word) }
    case .placed(let value):
      if sidechatTarget != nil, var sidechat = snapshot.sidechat, sidechat.archivedAt != nil {
        sidechat.archivedAt = nil
        snapshot.sidechat = sidechat
      }
      answerSiri(value.inputId, .delivered)
      tellVoice(value.inputId, .delivered)
      mark(value.inputId, refused: false, accepted: true)
      // Placement confirms transcript storage, not that the work finished.
      transcript.work(value.inputId, nil)
      transcript.delivery(value.inputId, .saved, entryID: value.entryId)
      settle(value.inputId, entryID: value.entryId)
    case .feedbackReady(let value):
      mark(value.inputId, refused: false, accepted: true)
      transcript.work(value.inputId, nil)
      transcript.delivery(value.inputId, .saved)
      transcript.notice("Feedback saved. Repair task: \(value.receipt.taskId)")
      settle(value.inputId, entryID: nil)
    case .rejected(let value):
      answerSiri(value.inputId, .rejected)
      tellVoice(value.inputId, .rejected)
      transcript.work(value.inputId, nil)
      if mark(value.inputId, refused: true) == .withdrawn {
        // The user already sent its copy, so this refusal needs nothing more.
        transcript.delivery(value.inputId, .withdrawn)
      } else {
        transcript.delivery(value.inputId, .rejected)
        // Keep the original on disk until the user explicitly restores it.
        // Rejections are not proof that a queued durable input never existed.
        snapshot.error = value.message
      }
    case .notice(let value):
      if let settings = value.settings, validMainSettings(settings) { snapshot.settings = settings }
      transcript.notice(value.text)
    case .failure(let value):
      // The observer's failure is a paused main conversation, so it is no longer working.
      if historyRequestID == nil { snapshot.busy = false }
      snapshot.error = value.message
    case .idle:
      snapshot.busy = false
      transcript.idle()
    // `VerifiedConnection` fails a socket that repeats `identity`, so it never arrives here.
    case .attachment, .toolDetails, .conversations, .dreamsList, .dreamsShow, .dreamsApplied,
      .sidechat, .sidechats, .notifications, .serviceStatus, .disconnect, .done, .identity:
      break
    }
    switch event {
    case .message, .answer, .textDelta, .activity, .notice, .placed:
      if historyRequestID == nil, transcript.lastReceivedRowID != previousTail {
        latestRowID = transcript.lastReceivedRowID
      }
    default: break
    }
    // The observer is connected only once its history page is in, so what a reconnect replays
    // before that is not live. A reply's message after its streamed chunks is the same reply.
    if snapshot.connection == .connected, streaming == nil, transcript.appends != appends,
      Self.carriesReply(event)
    {
      snapshot.liveReplies += 1
    }
    stampRows(replacing: streaming)
  }

  private static func carriesReply(_ event: NativeEvent) -> Bool {
    switch event {
    case .textDelta, .answer: true
    case .message(let value): value.message.role.carriesAnswer
    default: false
    }
  }

  /// Stamps rows as the events that create them are consumed, never at publication, so the
  /// coalescing delay cannot reorder coordinators. A saved stamp wins, a pending input keeps
  /// its queue time, and a row that changes key keeps its stamp. When an event replaces the
  /// `replacing` streamed row, its first new row inherits that row's stamp.
  private func stampRows(replacing streamed: String? = nil) {
    let rows = transcript.unpreparedRows
    let queued = Dictionary(
      pending.map { ($0.request.inputId, $0.queuedAt) }, uniquingKeysWith: { first, _ in first })
    var inherited = streamed.flatMap { id in rows.contains { $0.id == id } ? nil : rowStamps[id] }
    let known = rows.map { row -> TimeInterval? in
      if let entry = row.entryID, let saved = ledger.entries[entry] { return saved.receivedAt }
      if row.entryID == nil, let input = row.inputID, let queuedAt = queued[input] {
        return queuedAt
      }
      if let stamp = rowStamps[row.id] { return stamp }
      let stamp = inherited
      inherited = nil
      return stamp
    }
    let assigned = Ledger.receiveStamps(
      keys: rows.map { $0.entryID ?? $0.id }, known: known, next: stamps.next)
    var added = false
    for (row, stamp) in zip(rows, assigned) {
      guard let entry = row.entryID, ledger.entries[entry] == nil else { continue }
      ledger.entries[entry] = Ledger.Entry(receivedAt: stamp)
      added = true
    }
    rowStamps = Dictionary(
      zip(rows.map(\.id), assigned), uniquingKeysWith: { first, _ in first })
    // shortcut: rewrites the whole ledger for each event that adds an entry, so debounce the
    // writes that are not placements if profiling shows the I/O.
    if added { saveLedger() }
  }

  /// Records a durable input's send, and its entry's stamp once placed, before the outbox lets
  /// it go. If the record cannot be saved the item stays queued, and the next reconciliation
  /// repeats this. A withdrawn input the coordinator placed anyway becomes a placed send.
  private func settle(_ inputID: String, entryID: String?) {
    if let item = pending.first(where: { $0.request.inputId == inputID }) {
      record(
        inputID, entryID: entryID, sendID: item.sendID, recipients: item.recipients,
        queuedAt: item.queuedAt)
      guard saveLedger() else {
        snapshot.error = "This phone could not record a delivered message. It stays queued."
        return
      }
      let receipt =
        item.request.origin == .siri
        ? SiriReceipt(
          text: item.request.text, inputID: inputID, sentAt: Date().timeIntervalSince1970)
        : nil
      acknowledge(inputID, receipt: receipt)
    } else if let sendID = withdrawal(of: inputID), let send = ledger.sends[sendID] {
      record(
        inputID, entryID: entryID, sendID: sendID, recipients: send.recipients,
        queuedAt: send.queuedAt)
      saveLedger()
    }
  }
  private func record(
    _ inputID: String, entryID: String?, sendID: String, recipients: [ProfileID],
    queuedAt: TimeInterval?
  ) {
    if let entryID, let queuedAt {
      ledger.entries[entryID] = Ledger.Entry(receivedAt: queuedAt, sendID: sendID)
    }
    ledger.sends[sendID] = Ledger.Send(
      inputID: inputID, entryID: entryID, recipients: recipients, queuedAt: queuedAt)
  }
  /// The send ID of the ledger's record of a withdrawn input.
  private func withdrawal(of inputID: String) -> String? {
    ledger.sends.first { $0.value.inputID == inputID && $0.value.withdrawn == true }?.key
  }
  /// Every queued input, then the newest withdrawn ones, which the coordinator may still hold or
  /// place, up to the 32 IDs a coordinator observes.
  private var watched: [String] {
    let queued = pending.map(\.request.inputId)
    let withdrawn = ledger.sends.values.filter { $0.withdrawn == true }
      .sorted { ($0.queuedAt ?? -.infinity) > ($1.queuedAt ?? -.infinity) }
    return queued + withdrawn.prefix(max(0, 32 - queued.count)).map(\.inputID)
  }

  @discardableResult private func saveLedger() -> Bool {
    guard !retired, inspectedConversation == nil, !ledgerUnread || rereadLedger() else {
      return false
    }
    ledger.prune(keeping: transcript.unpreparedRows)
    do {
      try writePrivately(JSONEncoder().encode(ledger), to: directory.ledger)
      return true
    } catch { return false }
  }
  /// Folds in the ledger an earlier launch saved, once it can be read. Its stamps and sends win
  /// over what this launch recorded without it.
  private func rereadLedger() -> Bool {
    guard let saved = Self.readLedger(directory.ledger) else { return false }
    ledger.entries.merge(saved.entries) { _, saved in saved }
    ledger.sends.merge(saved.sends) { _, saved in saved }
    if let newest = saved.entries.values.map(\.receivedAt).max() { stamps.seed(newest) }
    ledgerUnread = false
    stampRows()
    schedulePublish()
    return true
  }
  /// The saved ledger, empty when there is none or it is corrupt, or nil when it cannot be read.
  private nonisolated static func readLedger(_ url: URL) -> Ledger? {
    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
      return Ledger()
    } catch {
      return nil
    }
    return (try? JSONDecoder().decode(Ledger.self, from: data)) ?? Ledger()
  }
  private func schedulePublish() {
    guard flush == nil else { return }
    flush = Task { [weak self] in
      do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
      await self?.flushUpdate()
    }
  }
  private func flushUpdate() {
    flush = nil
    publish()
  }
  private func publish() {
    let queued = Dictionary(
      pending.map { ($0.request.inputId, $0) }, uniquingKeysWith: { first, _ in first })
    // A settled send outlives its entry's stamp, and feedback settles with no entry at all.
    let sentInputs = Dictionary(
      ledger.sends.map { ($1.inputID, $0) }, uniquingKeysWith: { first, _ in first })
    let sentEntries = Dictionary(
      ledger.sends.compactMap { id, send in send.entryID.map { ($0, id) } },
      uniquingKeysWith: { first, _ in first })
    snapshot.rows = transcript.rows.map { row in
      var row = row
      row.receivedAt = rowStamps[row.id].map(Date.init(timeIntervalSince1970:))
      row.sendID =
        row.inputID.flatMap { queued[$0]?.sendID ?? sentInputs[$0] }
        ?? row.entryID.flatMap { ledger.entries[$0]?.sendID ?? sentEntries[$0] }
      return row
    }
    snapshot.sends = ledger.sends.mapValues { send in
      let progress: SendStatus.Progress =
        send.withdrawn != true ? .placed : send.held == true ? .held : .withdrawn
      return SendStatus(recipients: send.recipients, progress: progress)
    }
    for item in pending where snapshot.sends[item.sendID] == nil {
      let row = snapshot.rows.first { $0.inputID == item.request.inputId }
      snapshot.sends[item.sendID] = SendStatus(
        recipients: item.recipients, progress: .pending(row?.delivery ?? .uncertain))
    }
    // New replies do not fill a gap left by paging. Only a fresh recent page
    // can restore the complete latest window.
    if let latestRowID, !snapshot.rows.contains(where: { $0.id == latestRowID }) {
      snapshot.includesLatest = false
    }
    continuation.yield(snapshot)
  }
  /// How a queued item this session is not sending reads until its coordinator answers about it.
  /// Once the coordinator accepted it, it reads Saved. While a refusal is the coordinator's latest
  /// word it stays refused, so Restore and Discard stay offered. Otherwise it is unconfirmed, for
  /// Check / retry, even while still staged, since only Check / retry sends a staged item that a
  /// killed app or a retired session left behind.
  private func unanswered(_ item: OutboxItem) -> Delivery {
    item.accepted == true ? .saved : item.refused == true ? .rejected : .uncertain
  }
  /// Where this phone keeps an input it sent: queued in the outbox, or withdrawn in the ledger.
  private enum Kept { case queued, withdrawn }
  /// Records the coordinator's latest word on whether it refuses an input, and with `accepted` that
  /// it accepted it: on its outbox item while queued, or on its withdrawn send, which reads Saved
  /// while the coordinator holds it. A refusal clears an acceptance. The word stands in memory when
  /// the file cannot be saved, and the next save carries it. Returns where the input is kept, if
  /// anywhere.
  @discardableResult private func mark(_ inputID: String, refused: Bool, accepted: Bool = false)
    -> Kept?
  {
    if let index = pending.firstIndex(where: { $0.request.inputId == inputID }) {
      var item = pending[index]
      item.refused = refused ? true : nil
      if refused { item.accepted = nil } else if accepted { item.accepted = true }
      if item != pending[index] {
        pending[index] = item
        do { try saveOutbox() } catch {
          if accepted {
            snapshot.error =
              "The coordinator reply could not be saved on this device. Original files were preserved."
          }
        }
      }
      return .queued
    }
    guard let sendID = withdrawal(of: inputID) else { return nil }
    if (ledger.sends[sendID]?.held == true) == refused {
      ledger.sends[sendID]?.held = refused ? nil : true
      saveLedger()
    }
    return .withdrawn
  }
  /// Records, before an input's submit is written, that it may leave the phone, so no refusal
  /// stands and it is no longer staged. A session that reads it staged withdraws it, so that mark
  /// goes only with a saved outbox, and this throws, writing nothing, when the save fails. A refusal
  /// on an item no longer staged is cleared as `mark` clears it, in memory if the save fails.
  private func markLeaving(_ inputID: String) throws {
    guard let index = pending.firstIndex(where: { $0.request.inputId == inputID }),
      pending[index].staged == true
    else {
      mark(inputID, refused: false)
      return
    }
    let item = pending[index]
    pending[index].staged = nil
    pending[index].refused = nil
    do { try saveOutbox() } catch {
      pending[index] = item
      throw OutboxNotSaved()
    }
  }
  /// Removes an item from the outbox, and adds `receipt` in the same save, so the next Siri ask
  /// finds one or the other. Returns the removal of its files, or nil when the outbox could not be
  /// saved and the item stays.
  @discardableResult private func acknowledge(_ inputID: String, receipt: SiriReceipt? = nil)
    -> Task<Void, Never>?
  {
    let previous = (pending, siriReceipts)
    let completed = pending.filter { $0.request.inputId == inputID }.flatMap {
      $0.request.attachments ?? []
    }
    pending.removeAll { $0.request.inputId == inputID }
    if let receipt { siriReceipts.append(receipt) }
    do { try saveOutbox() } catch {
      (pending, siriReceipts) = previous
      snapshot.error = "The saved outbox could not be updated. Original files were preserved."
      return nil
    }
    return removeFiles(completed)
  }
  /// Deletes stored copies that no queued item still uses.
  private func removeFiles(_ references: [AttachmentRef]) -> Task<Void, Never> {
    let retained = Set(pending.flatMap { $0.request.attachments ?? [] }.map(\.id))
    let store = attachments
    return Task {
      for reference in references where !retained.contains(reference.id) {
        if let file = try? await store.local(reference) { try? await store.remove(file) }
      }
    }
  }
  private func saveOutbox() throws {
    guard !retired else { throw CancellationError() }
    let now = Date().timeIntervalSince1970
    let receipts = Array(
      siriReceipts.filter { now - $0.sentAt < SiriReceipt.lifetime }.suffix(SiriReceipt.limit))
    let data =
      try composerInputs.isEmpty && receipts.isEmpty
      ? JSONEncoder().encode(pending)
      : JSONEncoder().encode(
        Outbox(
          pending: pending, composerInputs: composerInputs, siri: receipts.isEmpty ? nil : receipts
        ))
    try writePrivately(data, to: outboxURL)
  }

  private nonisolated static func readOutbox(_ url: URL) throws -> Outbox {
    let data = try Data(contentsOf: url)
    if let pending = try? JSONDecoder().decode([OutboxItem].self, from: data) {
      return Outbox(pending: pending, composerInputs: [:])
    }
    return try JSONDecoder().decode(Outbox.self, from: data)
  }

  /// Admission receipts survive placement and outbox retirement. The composer
  /// checks its original endpoint's owner, even if settings now name another one.
  public nonisolated static func ownsComposerInput(
    _ identity: ComposerInputIdentity, outboxURL: URL
  ) throws -> Bool {
    do {
      return try readOutbox(outboxURL).composerInputs[identity.composerID.uuidString]
        == identity.inputID.uuidString
    } catch let error as CocoaError
      where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile
    { return false }
  }
}
