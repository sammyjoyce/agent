import CryptoKit
import Foundation
import Network
import Testing

@testable import AgentCore
@testable import AgentUI

func send(_ data: Data, on connection: NWConnection) async throws {
  try await withCheckedThrowingContinuation {
    (continuation: CheckedContinuation<Void, any Error>) in
    connection.send(
      content: data,
      completion: .contentProcessed { error in
        if let error { continuation.resume(throwing: error) } else { continuation.resume() }
      })
  }
}

actor FixtureCoordinator {
  /// What this fixture answers `identify` with. Sessions pass it as their pin.
  nonisolated let id: CoordinatorID
  nonisolated let closedObservations: AsyncStream<Void>
  nonisolated let closedToolLookups: AsyncStream<Void>
  private let closedContinuation: AsyncStream<Void>.Continuation
  private let closedToolContinuation: AsyncStream<Void>.Continuation
  private var toolRequests: [NativeRequestToolDetails] = []
  private var toolReply: [NativeEvent] = []
  private var conversationSettings: Bool?
  private var settingsReply: [NativeEvent] = []
  private var settingsRequests: [NativeRequestSettings] = []
  private let settingsObserved = AsyncStream<Void>.makeStream()
  nonisolated var observedSettings: AsyncStream<Void> { settingsObserved.stream }
  private let settingsClosed = AsyncStream<Void>.makeStream()
  nonisolated var closedSettings: AsyncStream<Void> { settingsClosed.stream }
  private let inputsObserved = AsyncStream<NativeRequestSubmit>.makeStream()
  nonisolated var observedInputs: AsyncStream<NativeRequestSubmit> { inputsObserved.stream }
  private let inspectionsClosed = AsyncStream<String>.makeStream()
  /// The conversation ID of each inspection socket the phone closed.
  nonisolated var closedInspections: AsyncStream<String> { inspectionsClosed.stream }
  func advertiseSettings(_ value: Bool?) { conversationSettings = value }
  func replyToSettings(_ value: NativeSettingsSnapshot) {
    settingsReply = [.notice(.init(settings: value, text: "Conversation settings")), .done]
  }
  func rejectSettings(_ message: String) {
    settingsReply = [.failure(.init(message: message)), .done]
  }
  func settingsControls() -> [NativeRequestSettings] { settingsRequests }
  private var inputOrigins: Bool?
  func advertiseInputOrigins(_ value: Bool?) { inputOrigins = value }
  private var acceptedInputOrigins: [String]?
  func advertiseAcceptedInputOrigins(_ value: [String]?) { acceptedInputOrigins = value }
  private var workInspection: Bool?
  func advertiseWorkInspection(_ value: Bool?) { workInspection = value }
  private var dreamsSupported: Bool?
  func advertiseDreams(_ value: Bool?) { dreamsSupported = value }
  private var dreamsSummaries: [DreamsRunSummary] = []
  private var dreamsDetails: [String: DreamsRunDetail] = [:]
  private var dreamsApplyRequests: [NativeRequestDreamsApply] = []
  func serveDreams(summaries: [DreamsRunSummary], details: [DreamsRunDetail]) {
    dreamsSummaries = summaries
    dreamsDetails = Dictionary(uniqueKeysWithValues: details.map { ($0.run, $0) })
  }
  func appliedDreams() -> [NativeRequestDreamsApply] { dreamsApplyRequests }
  private var sidechatsAdvertised: Bool?
  func advertiseSidechats(_ value: Bool?) { sidechatsAdvertised = value }
  private var servedSidechats: [SidechatSummary] = []
  func serveSidechats(_ items: [SidechatSummary]) { servedSidechats = items }
  private var sidechatObservers: [String: NWConnection] = [:]
  private var sidechatHistory: [String: NativeEventHistory] = [:]
  func replyToSidechatHistory(_ cid: String, page: NativeEventHistory) {
    sidechatHistory[cid] = page
  }
  private var receivedSidechatSubmits: [NativeRequestSidechatInput] = []
  func sidechatSubmissions() -> [NativeRequestSidechatInput] { receivedSidechatSubmits }
  private var receivedSidechatInterrupts: [String] = []
  func sidechatInterrupts() -> [String] { receivedSidechatInterrupts }
  func emitOnSidechatObserver(_ cid: String, event: NativeEvent) async throws {
    try await emit(event, on: #require(sidechatObservers[cid]))
  }
  private var servedJobs: [ScheduledJobStatus] = []
  private var servedConversations: [SavedConversation] = []
  private var pageSize = 10
  /// Answers Jobs and work from these. A catalog cursor is the index of the page's first item.
  func serveWork(jobs: [ScheduledJobStatus], conversations: [SavedConversation], pageSize: Int) {
    servedJobs = jobs
    servedConversations = conversations
    self.pageSize = pageSize
  }
  private var retried: [String] = []
  private var holdsRetryReply = false
  private var retryReplyRelease: CheckedContinuation<Void, Never>?
  /// Holds the answer to the next retry until `releaseRetryReply`.
  func holdNextRetryReply() { holdsRetryReply = true }
  func releaseRetryReply() {
    holdsRetryReply = false
    retryReplyRelease?.resume()
    retryReplyRelease = nil
  }
  /// The job ID of every retry received, in arrival order.
  func retryRequests() -> [String] { retried }
  private var activeWork: TaskGraphSnapshot?
  func serveActiveWork(_ graph: TaskGraphSnapshot?) { activeWork = graph }
  private var dismissals: [NativeRequestDismissOwnerWaits] = []
  func dismissalRequests() -> [NativeRequestDismissOwnerWaits] { dismissals }
  private var dismissalOutcomes: [TaskId: OwnerWaitDismissalOutcome] = [:]
  func answerDismissals(_ outcomes: [TaskId: OwnerWaitDismissalOutcome]) {
    dismissalOutcomes = outcomes
  }
  private var dismissalFailure: String?
  func failDismissals(_ message: String?) { dismissalFailure = message }
  private var holdsDismissalReply = false
  private var dismissalReplyRelease: CheckedContinuation<Void, Never>?
  func holdNextDismissalReply() { holdsDismissalReply = true }
  func releaseDismissalReply() {
    holdsDismissalReply = false
    dismissalReplyRelease?.resume()
    dismissalReplyRelease = nil
  }
  private func dismiss(_ request: NativeRequestDismissOwnerWaits) -> [OwnerWaitDismissalResult] {
    request.waits.map { wait in
      if let outcome = dismissalOutcomes[wait.taskId] {
        return .init(outcome: outcome, taskId: wait.taskId)
      }
      let open = activeWork?.work.first { $0.taskId == wait.taskId && $0.ownerWait != nil }
      guard let open else { return .init(outcome: .notWaiting, taskId: wait.taskId) }
      guard open.ownerWait?.since == wait.since else {
        return .init(outcome: .changed, taskId: wait.taskId)
      }
      activeWork?.work.removeAll { $0.taskId == wait.taskId }
      return .init(outcome: .dismissed, taskId: wait.taskId)
    }
  }
  private var holdsJobsReply = false
  private var jobsReplyRelease: CheckedContinuation<Void, Never>?
  func holdNextJobsReply() { holdsJobsReply = true }
  func releaseJobsReply() {
    holdsJobsReply = false
    jobsReplyRelease?.resume()
    jobsReplyRelease = nil
  }
  private var notificationRequests: [NotificationRequest] = []
  /// Each installation this coordinator holds a registration for, with its device token.
  private var registrations: [String: String] = [:]
  private var registrationMainEnabled: [String: Bool] = [:]
  private var notificationsHeld = false
  private var dropNotificationRemoval = false
  private var notificationRelease: CheckedContinuation<Void, Never>?
  private let notificationObserved = AsyncStream<Void>.makeStream()
  nonisolated var observedNotifications: AsyncStream<Void> { notificationObserved.stream }
  private var delaySnapshot = false
  private var dropInputAcknowledgements = false
  private var release: CheckedContinuation<Void, Never>?
  private var initialHistory: NativeEventHistory?
  private var latestHistory: NativeEventHistory?
  private var observer: NWConnection?
  private var historyPages: [String: NativeEventHistory] = [:]
  private var requestedHistory: [String] = []
  private var heldHistory: String?
  private var historyRelease: CheckedContinuation<Void, Never>?
  private let historyObserved = AsyncStream<String>.makeStream()
  nonisolated var observedHistory: AsyncStream<String> { historyObserved.stream }
  /// `id` answers as a coordinator an earlier launch saw.
  init(id: CoordinatorID = CoordinatorID(UUID())) {
    self.id = id
    let pair = AsyncStream<Void>.makeStream()
    closedObservations = pair.stream
    closedContinuation = pair.continuation
    let details = AsyncStream<Void>.makeStream()
    closedToolLookups = details.stream
    closedToolContinuation = details.continuation
  }
  func replyToToolLookups(with events: [NativeEvent]) { toolReply = events }
  func loseInputAcknowledgements() { dropInputAcknowledgements = true }
  func replyToHistory(initial: NativeEventHistory, pages: [String: NativeEventHistory]) {
    initialHistory = initial
    historyPages = pages
  }
  func historyRequests() -> [String] { requestedHistory }
  func replyToLatest(_ page: NativeEventHistory) { latestHistory = page }
  func liveMessage(_ message: HistoryMessage) async throws {
    try await emit(.message(.init(message: message)), on: #require(observer))
  }
  func holdHistory(_ cursor: String) { heldHistory = cursor }
  func releaseHistory() {
    heldHistory = nil
    historyRelease?.resume()
    historyRelease = nil
  }
  func toolLookups() -> [NativeRequestToolDetails] { toolRequests }
  func notificationControls() -> [NotificationRequest] { notificationRequests }
  /// Whether this coordinator holds any device registration, as its applied controls left it.
  func holdsRegistration() -> Bool { !registrations.isEmpty }
  /// Whether this coordinator holds a registration for `installation`.
  func holds(_ installation: String) -> Bool { registrations[installation.lowercased()] != nil }
  /// Registers `installation` as a client that never identifies does, such as the single-address
  /// build.
  func register(_ installation: String, token: String, mainEnabled: Bool? = nil) {
    enroll(installation, token: token, mainEnabled: mainEnabled)
  }
  /// A token names one app on one device, so it moves to the installation that registered it
  /// last, as `runtime/src/notifications.ts` does.
  private func enroll(_ installation: String, token: String, mainEnabled: Bool? = nil) {
    let key = installation.lowercased()
    let normalizedToken = token.lowercased()
    if registrations[key] != normalizedToken {
      registrations = registrations.filter { $0.value != normalizedToken }
      registrations[key] = normalizedToken
      registrationMainEnabled[key] = mainEnabled
    } else if let mainEnabled {
      registrationMainEnabled[key] = mainEnabled
    } else if registrationMainEnabled[key] == false {
      registrationMainEnabled[key] = nil
    }
  }
  func dropNextNotificationRemoval() { dropNotificationRemoval = true }
  func holdNotificationRegistration() { notificationsHeld = true }
  func releaseNotificationRegistration() {
    notificationsHeld = false
    notificationRelease?.resume()
    notificationRelease = nil
  }
  func holdSnapshot() { delaySnapshot = true }
  func releaseSnapshot() {
    delaySnapshot = false
    release?.resume()
    release = nil
  }
  private var sockets: [NWConnection] = []
  private var requests: [NativeRequest] = []
  private var dropsIdentify = false
  private var holdsIdentity = false
  private var heldIdentitySocket: NWConnection?
  var identityHeld: Bool { heldIdentitySocket != nil }
  private var identityRelease: CheckedContinuation<Void, Never>?
  /// Holds the answer to the next `identify` until `releaseIdentity`, as a slow proof would.
  func holdNextIdentity() { holdsIdentity = true }
  func releaseIdentity() {
    holdsIdentity = false
    identityRelease?.resume()
    identityRelease = nil
  }
  /// Every request any socket carried, in arrival order.
  func received() -> [NativeRequest] { requests }
  /// Behaves like a coordinator built before identities. It closes on `identify` without a frame.
  func dropIdentify(_ drops: Bool = true) { dropsIdentify = drops }
  /// How an observe goes unanswered, with no frame.
  enum UnansweredObserve: Sendable {
    /// The coordinator closes on an observe carrying `source_status`, as one built with identities
    /// but before source status, such as `0d8daa0`, does when it cannot parse it.
    case closedOnSourceStatus
    /// The coordinator accepts `source_status`, but closes on `task_graph` (`deny_unknown_fields`).
    case closedOnTaskGraph
    /// The network resets the socket.
    case reset
    /// Nothing arrives, and the socket stays open until the phone closes it, as on a stalled network.
    case silent
  }
  private var unansweredObserve: UnansweredObserve?
  func leaveObserveUnanswered(_ how: UnansweredObserve?) { unansweredObserve = how }
  func emitOnObserver(_ event: NativeEvent) async throws {
    try await emit(event, on: #require(observer))
  }
  func dropObserver() {
    observer?.cancel()
    observer = nil
  }
  private var submissions: [NativeRequestSubmit] = []
  private var files: [String: Data] = [:]
  private var uploads = 0
  private var rejectUploads = false
  func refuseUploads() { rejectUploads = true }
  func acceptUploads() { rejectUploads = false }
  private var rejectsSubmits = false
  private var rejection = "Invented: the coordinator refused this input"
  /// Rejects each submit once read, as a coordinator refusing an input does, and keeps nothing.
  func rejectSubmits(
    _ rejects: Bool = true, saying message: String = "Invented: the coordinator refused this input"
  ) {
    rejectsSubmits = rejects
    rejection = message
  }
  private var submitFailure: String?
  /// Answers each submit with a `failure` carrying `message`, then `done`, and keeps nothing, as a
  /// coordinator whose execution host is offline does.
  func failSubmits(_ message: String?) { submitFailure = message }
  private var holdsSubmitReply = false
  private var submitReplyRelease: CheckedContinuation<Void, Never>?
  /// Keeps the next submit and holds its answer until `releaseSubmitReply`, as a slow coordinator
  /// does after the write.
  func holdNextSubmitReply() { holdsSubmitReply = true }
  func releaseSubmitReply() {
    holdsSubmitReply = false
    submitReplyRelease?.resume()
    submitReplyRelease = nil
  }
  func uploadCount() -> Int { uploads }
  func uploaded(_ id: String) -> Data? { files[id] }
  func retain(_ data: Data, id: String) { files[id] = data }
  func count() -> Int { submissions.count }
  private var placesEachSubmit = false
  private var answer: String?
  /// From now on places each submit on its own socket once it is accepted, then ends that socket,
  /// as an idle coordinator does, so its completion and answer can reach the phone only on the
  /// observer.
  func placeEachSubmit() { placesEachSubmit = true }
  /// Places each submit as `placeEachSubmit` does, then tells the observer that its work completed
  /// with an answer entry of its own, and that entry's `text`.
  func answerEachSubmit(_ text: String) {
    placesEachSubmit = true
    answer = text
  }
  private var busy = false
  /// Submits the busy turn has not placed, each with the socket still waiting for it.
  private var unplaced: [(input: String, socket: NWConnection?)] = []
  private var keepsNextRejected = false
  /// From now on accepts each submit at once and places it only at `finishTurn`, as a coordinator
  /// busy with a turn does with a follow-up.
  func holdPlacements() { busy = true }
  /// Rejects the next submit but keeps it, as a coordinator whose turn ended while saving it does.
  /// Observing reports it as the turn left it.
  func rejectNextSubmitButKeepIt() { keepsNextRejected = true }
  /// The turn ends, and every submit it held is placed in order. Each placement goes to the socket
  /// that sent the submit while the phone keeps it open. A kept input's socket closed with its
  /// rejection, so its placement goes to the observer, as a coordinator tells every observer.
  func finishTurn() async throws {
    busy = false
    for (input, socket) in unplaced {
      let placed = NativeEvent.placed(.init(entryId: "placed-\(input)", inputId: input))
      if let socket {
        try? await emit(placed, on: socket)
        try? await emit(.done, on: socket)
      } else if let observer {
        try? await emit(placed, on: observer)
      }
    }
    unplaced = []
  }
  /// The input IDs of every submit placed so far.
  func placedInputs() -> [String] { placedSubmits.map(\.inputId) }
  private var placedSubmits: [NativeRequestSubmit] {
    submissions.filter { submit in !unplaced.contains { $0.input == submit.inputId } }
  }
  func stop() {
    releaseHistory()
    releaseIdentity()
    releaseSubmitReply()
    releaseRetryReply()
    releaseJobsReply()
    releaseDismissalReply()
    for socket in sockets { socket.cancel() }
    sockets = []
  }
  func accept(_ socket: NWConnection) async throws {
    defer { if heldIdentitySocket === socket { heldIdentitySocket = nil } }
    sockets.append(socket)
    socket.start(queue: .global())
    var bytes = Data()
    while true {
      while !bytes.contains(10) {
        let data = try await withCheckedThrowingContinuation {
          (continuation: CheckedContinuation<Data, any Error>) in
          socket.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            data, _, complete, error in
            if let error {
              continuation.resume(throwing: error)
            } else if complete && data == nil {
              continuation.resume(throwing: ConnectionError.closed)
            } else {
              continuation.resume(returning: data ?? Data())
            }
          }
        }
        bytes.append(data)
      }
      let end = try #require(bytes.firstIndex(of: 10))
      let command = try JSONDecoder().decode(NativeCommand.self, from: bytes.prefix(upTo: end))
      bytes.removeSubrange(...end)
      guard case .native(let value) = command else { return }
      requests.append(value.request)
      switch value.request {
      case .identify:
        if holdsIdentity {
          holdsIdentity = false
          heldIdentitySocket = socket
          await withCheckedContinuation { identityRelease = $0 }
        }
        if dropsIdentify {
          socket.cancel()
          return
        }
        try await emit(.identity(.init(coordinatorId: "\(id.uuid)".lowercased())), on: socket)
      case .settings(let request):
        settingsRequests.append(request)
        settingsObserved.continuation.yield(())
        for event in settingsReply { try await emit(event, on: socket) }
        if settingsReply.isEmpty {
          await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, complete, error in
              #expect(complete || error != nil)
              continuation.resume()
            }
          }
          settingsClosed.continuation.yield(())
        }
        return
      case .notifications(let request):
        notificationRequests.append(request.request)
        notificationObserved.continuation.yield(())
        if case .unregister = request.request, dropNotificationRemoval {
          dropNotificationRemoval = false
          socket.cancel()
          return
        }
        let installation: String
        switch request.request {
        case .register(let value):
          if notificationsHeld { await withCheckedContinuation { notificationRelease = $0 } }
          enroll(value.installationId, token: value.token, mainEnabled: value.mainEnabled)
          installation = value.installationId
        case .unregister(let value):
          registrations[value.installationId.lowercased()] = nil
          registrationMainEnabled[value.installationId.lowercased()] = nil
          installation = value.installationId
        case .status(let value): installation = value.installationId
        }
        try await emit(
          .notifications(
            .init(
              status: .init(
                configured: true,
                mainEnabled: registrationMainEnabled[installation.lowercased()],
                registered: holds(installation)))), on: socket)
        try await emit(.done, on: socket)
      case .toolDetails(let request):
        toolRequests.append(request)
        var reply = Data()
        for event in toolReply {
          reply.append(try JSONEncoder().encode(event))
          reply.append(10)
        }
        if !reply.isEmpty { try? await send(reply, on: socket) }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
          socket.receive(minimumIncompleteLength: 1, maximumLength: 1) {
            data, _, complete, error in
            #expect(data?.isEmpty ?? true)
            #expect(complete || error != nil)
            continuation.resume()
          }
        }
        closedToolContinuation.yield(())
        return
      case .observe(let request):
        switch unansweredObserve {
        case .closedOnSourceStatus where request.sourceStatus != nil:
          socket.cancel()
          return
        case .closedOnTaskGraph where request.taskGraph != nil:
          socket.cancel()
          return
        case .reset:
          socket.forceCancel()
          return
        case .silent:
          await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in
              continuation.resume()
            }
          }
          return
        case .closedOnSourceStatus, .closedOnTaskGraph, nil: break
        }
        observer = socket
        try await emit(
          .ready(
            .init(
              acceptedInputOrigins: acceptedInputOrigins,
              activeWork: activeWork == nil ? nil : true,
              conversationId: "fixture-root", conversationSettings: conversationSettings,
              dreams: dreamsSupported, inputOrigins: inputOrigins, model: "fixture/model",
              sidechats: sidechatsAdvertised,
              workInspection: workInspection)),
          on: socket)
        if delaySnapshot { await withCheckedContinuation { release = $0 } }
        let placed = placedSubmits
        let messages = placed.filter { request.inputIds.contains($0.inputId) }.map { input in
          HistoryMessage(
            attachments: input.attachments, continuation: false, entryId: "placed-\(input.inputId)",
            finalChunk: true, role: .user,
            text: input.text, tool: nil)
        }
        for input in submissions where request.inputIds.contains(input.inputId) {
          try await emit(
            placed.contains(input)
              ? .placed(.init(entryId: "placed-\(input.inputId)", inputId: input.inputId))
              : .accepted(.init(inputId: input.inputId)), on: socket)
        }
        try await emit(
          .history(
            initialHistory ?? .init(messages: messages, nextCursor: nil, pageComplete: true)),
          on: socket)
        if let activeWork { try await emit(.taskGraph(.init(graph: activeWork)), on: socket) }
        try await emit(.idle, on: socket)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
          socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in
            continuation.resume()
          }
        }
        if observer === socket { observer = nil }
        closedContinuation.yield(())
        return
      case .jobs(let request):
        if holdsJobsReply {
          holdsJobsReply = false
          await withCheckedContinuation { jobsReplyRelease = $0 }
        }
        try await emit(jobReply(request.jobId), on: socket)
        try await emit(.done, on: socket)
        return
      case .retryJob(let request):
        retried.append(request.jobId)
        if holdsRetryReply {
          holdsRetryReply = false
          await withCheckedContinuation { retryReplyRelease = $0 }
        }
        // The phone may have closed the socket while the answer was held.
        try? await emit(jobReply(request.jobId), on: socket)
        try? await emit(.done, on: socket)
        return
      case .dismissOwnerWaits(let request):
        dismissals.append(request)
        if holdsDismissalReply {
          holdsDismissalReply = false
          await withCheckedContinuation { dismissalReplyRelease = $0 }
        }
        if let dismissalFailure {
          try? await emit(.failure(.init(message: dismissalFailure)), on: socket)
          try? await emit(.done, on: socket)
          return
        }
        try? await emit(.ownerWaitsDismissed(.init(results: dismiss(request))), on: socket)
        try? await emit(.done, on: socket)
        if let observer, let activeWork {
          try? await emit(.taskGraph(.init(graph: activeWork)), on: observer)
        }
        return
      case .conversations(let request):
        let matches = servedConversations.filter {
          request.query.isEmpty || $0.title.contains(request.query)
            || $0.conversationId == request.query || $0.taskId == request.query
        }
        let start = request.cursor.flatMap { Int($0) } ?? 0
        let end = min(start + pageSize, matches.count)
        let page = NativeEventConversations(
          items: Array(matches[start..<end]), nextCursor: end < matches.count ? "\(end)" : nil)
        try await emit(.conversations(page), on: socket)
        try await emit(.done, on: socket)
        return
      case .dreamsList:
        let pendingCount = dreamsSummaries.filter { $0.proposalStatus == .pending }.count
        try await emit(
          .dreamsList(.init(pendingCount: pendingCount, runs: dreamsSummaries)), on: socket)
        try await emit(.done, on: socket)
        return
      case .dreamsShow(let request):
        if let report = dreamsDetails[request.run] {
          try await emit(.dreamsShow(.init(report: report)), on: socket)
        } else {
          try await emit(.failure(.init(message: "Unknown dreams run \(request.run)")), on: socket)
        }
        try await emit(.done, on: socket)
        return
      case .dreamsApply(let request):
        dreamsApplyRequests.append(request)
        guard var detail = dreamsDetails[request.run] else {
          try await emit(.failure(.init(message: "Unknown dreams run \(request.run)")), on: socket)
          try await emit(.done, on: socket)
          return
        }
        guard detail.outcomeSha256 == request.approve else {
          try await emit(.failure(.init(message: "Outcome digest mismatch")), on: socket)
          try await emit(.done, on: socket)
          return
        }
        let alreadyApplied = detail.proposalStatus == .applied
        let commit = "1111222233334444555566667777888899990000"
        detail.canApply = false
        detail.proposalStatus = .applied
        detail.statusDetail = "applied at 111122223333"
        detail.outcomeLabel = "Proposed (applied)"
        dreamsDetails[request.run] = detail
        dreamsSummaries = dreamsSummaries.map { summary in
          guard summary.run == request.run else { return summary }
          var next = summary
          next.proposalStatus = .applied
          next.outcomeLabel = "Proposed (applied)"
          return next
        }
        try await emit(
          .dreamsApplied(.init(alreadyApplied: alreadyApplied, commit: commit, run: request.run)),
          on: socket)
        try await emit(.done, on: socket)
        return
      case .listSidechats(let request):
        let items =
          request.includeArchived
          ? servedSidechats : servedSidechats.filter { $0.archivedAt == nil }
        try await emit(.sidechats(.init(items: items)), on: socket)
        try await emit(.done, on: socket)
        return
      case .createSidechat(let request):
        let slug =
          request.slug
          ?? request.title.lowercased().replacingOccurrences(of: " ", with: "-")
        let now = Int(Date().timeIntervalSince1970 * 1000)
        let created = SidechatSummary(
          archivedAt: nil,
          charter: request.charter,
          conversationId: "sc-\(servedSidechats.count + 2)",
          createdAt: now,
          isolated: request.isolated ?? false,
          notifications: request.notifications ?? .inherit,
          pinned: false,
          seed: request.seed,
          slug: slug,
          title: request.title,
          updatedAt: now)
        servedSidechats.append(created)
        try await emit(.sidechat(.init(sidechat: created)), on: socket)
        try await emit(.done, on: socket)
        return
      case .updateSidechat(let request):
        guard
          let index = servedSidechats.firstIndex(where: {
            $0.conversationId == request.conversationId
          })
        else {
          try await emit(.failure(.init(message: "Side chat not found")), on: socket)
          try await emit(.done, on: socket)
          return
        }
        var updated = servedSidechats[index]
        if let title = request.title { updated.title = title }
        if let slug = request.slug { updated.slug = slug }
        if let pinned = request.pinned { updated.pinned = pinned }
        if let archived = request.archived {
          updated.archivedAt = archived ? Int(Date().timeIntervalSince1970 * 1000) : nil
        }
        if request.clearCharter == true {
          updated.charter = nil
        } else if let charter = request.charter {
          updated.charter = charter
        }
        if let isolated = request.isolated { updated.isolated = isolated }
        if let alerts = request.notifications { updated.notifications = alerts }
        updated.updatedAt = Int(Date().timeIntervalSince1970 * 1000)
        servedSidechats[index] = updated
        try await emit(.sidechat(.init(sidechat: updated)), on: socket)
        try await emit(.done, on: socket)
        return
      case .observeSidechat(let request):
        sidechatObservers[request.conversationId] = socket
        let summary = servedSidechats.first { $0.conversationId == request.conversationId }
        try await emit(
          .ready(
            .init(
              acceptedInputOrigins: acceptedInputOrigins,
              conversationId: request.conversationId, conversationSettings: conversationSettings,
              inputOrigins: inputOrigins, model: "fixture/model", sidechat: summary,
              sidechats: true, working: false)),
          on: socket)
        try await emit(
          .history(
            sidechatHistory[request.conversationId]
              ?? .init(messages: [], nextCursor: nil, pageComplete: true)),
          on: socket)
        try await emit(.idle, on: socket)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
          socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in
            continuation.resume()
          }
        }
        if sidechatObservers[request.conversationId] === socket {
          sidechatObservers[request.conversationId] = nil
        }
        inspectionsClosed.continuation.yield(request.conversationId)
        return
      case .sidechatInput(let request):
        receivedSidechatSubmits.append(request)
        try await emit(.accepted(.init(inputId: request.inputId)), on: socket)
        if placesEachSubmit {
          try await emit(
            .placed(.init(entryId: "sc-placed-\(request.inputId)", inputId: request.inputId)),
            on: socket)
          try? await emit(.done, on: socket)
          if let answer, let sidechatObserver = sidechatObservers[request.conversationId] {
            try await emit(.textDelta(.init(text: answer)), on: sidechatObserver)
            try await emit(
              .answer(.init(entryId: "sc-answer-\(request.inputId)", text: answer)),
              on: sidechatObserver)
            try await emit(.idle, on: sidechatObserver)
          }
          return
        }
        try await emit(.done, on: socket)
        return
      case .sidechatInterrupt(let request):
        receivedSidechatInterrupts.append(request.conversationId)
        try await emit(.done, on: socket)
        return
      case .inspect(let request):
        let ready = NativeEventReady(
          conversationId: request.conversationId, model: "fixture/model", working: false)
        try await emit(.ready(ready), on: socket)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
          socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in
            continuation.resume()
          }
        }
        inspectionsClosed.continuation.yield(request.conversationId)
        return
      case .submit(let request):
        if let submitFailure {
          try await emit(.failure(.init(message: submitFailure)), on: socket)
          try await emit(.done, on: socket)
          return
        }
        if rejectsSubmits {
          try await emit(
            .rejected(.init(inputId: request.inputId, message: rejection)), on: socket)
          try await emit(.done, on: socket)
          return
        }
        submissions.append(request)
        inputsObserved.continuation.yield(request)
        if holdsSubmitReply {
          holdsSubmitReply = false
          await withCheckedContinuation { submitReplyRelease = $0 }
        }
        if keepsNextRejected {
          keepsNextRejected = false
          if busy { unplaced.append((request.inputId, nil)) }
          try await emit(
            .rejected(
              .init(
                inputId: request.inputId,
                message: "The turn ended while this input was being saved; its original is retained"
              )), on: socket)
          try await emit(.done, on: socket)
          return
        }
        if request.text.hasPrefix("/feedback ") {
          try await emit(
            .feedbackReady(
              .init(
                inputId: request.inputId,
                receipt: .init(
                  id: "feedback-fixture", path: "private/feedback", taskId: "repair-fixture"))),
            on: socket)
          // The client may close as soon as the durable receipt arrives.
          try? await emit(.done, on: socket)
          return
        }
        if !dropInputAcknowledgements {
          try await emit(.accepted(.init(inputId: request.inputId)), on: socket)
        }
        if placesEachSubmit {
          try await emit(
            .placed(.init(entryId: "placed-\(request.inputId)", inputId: request.inputId)),
            on: socket)
          // The phone may close the socket as soon as its input is placed.
          try? await emit(.done, on: socket)
          if let answer, let observer {
            let entry = "answer-\(request.inputId)"
            try await emit(
              .accepted(
                .init(inputId: request.inputId, work: .completed(.init(answerEntryId: entry)))),
              on: observer)
            try await emit(.answer(.init(entryId: entry, text: answer)), on: observer)
          }
          return
        }
        if busy {
          unplaced.append((request.inputId, socket))
          return
        }
        socket.send(
          content: nil, contentContext: .finalMessage, isComplete: true, completion: .idempotent)
        return
      case .history(let request):
        let cursor = request.cursor ?? "<latest>"
        requestedHistory.append(cursor)
        historyObserved.continuation.yield(cursor)
        if heldHistory == cursor { await withCheckedContinuation { historyRelease = $0 } }
        let page = try #require(
          request.cursor == nil ? latestHistory ?? initialHistory : historyPages[cursor])
        try await emit(.history(page), on: socket)
        try await emit(.done, on: socket)
      case .attachment(let value):
        let response: AttachmentResponse
        switch value.request {
        case .upload(let chunk):
          if rejectUploads {
            try await emit(.failure(.init(message: "Attachment storage is full")), on: socket)
            return
          }
          uploads += 1
          let data = try #require(Data(base64Encoded: chunk.dataBase64))
          var file = files[chunk.id] ?? Data()
          #expect(chunk.offset <= file.count)
          let end = chunk.offset + data.count
          if end > file.count { file.append(data.suffix(end - file.count)) }
          files[chunk.id] = file
          let reference =
            chunk.complete
            ? AttachmentRef(
              id: chunk.id, mediaType: chunk.mediaType, name: chunk.name,
              sha256: SHA256.hash(data: file).map { String(format: "%02x", $0) }.joined(),
              sizeBytes: file.count) : nil
          response = .uploaded(.init(attachment: reference, nextOffset: end))
        case .download(let chunk):
          let file = try #require(files[chunk.id])
          let end = min(chunk.offset + chunk.limit, file.count)
          response = .download(
            .init(
              dataBase64: file.subdata(in: chunk.offset..<end).base64EncodedString(),
              nextOffset: end < file.count ? end : nil))
        case .discard: response = .discarded
        }
        try await emit(.attachment(.init(response: response)), on: socket)
        try await emit(.done, on: socket)
      default:
        try await emit(.done, on: socket)
        return
      }
    }
  }
  private func jobReply(_ id: String?) -> NativeEvent {
    guard let id else {
      return .notice(.init(jobStatus: .list(.init(jobs: servedJobs)), text: "Scheduled jobs"))
    }
    guard let job = servedJobs.first(where: { $0.job.id == id }) else {
      return .failure(.init(message: "Invented: no scheduled job \(id)"))
    }
    return .notice(.init(jobStatus: .detail(.init(job: job)), text: job.job.title))
  }
  private func emit(_ event: NativeEvent, on socket: NWConnection) async throws {
    var data = try JSONEncoder().encode(event)
    data.append(10)
    try await send(data, on: socket)
  }
}

/// A Unix socket path no other fixture uses. It is under /tmp because the iOS Simulator's
/// temporary directory is too long for the 104-byte `sun_path` of a socket address.
func fixtureSocketPath() -> String { "/tmp/agent-fixture-\(UUID().uuidString).sock" }

/// Serves `fixture` until the listener is cancelled, at a Unix socket of its own, which takes no
/// loopback port that a concurrent test run could collide with. `tcp` serves it on a loopback port
/// instead, for a test of a reset, since over a Unix socket `forceCancel` reads as EOF and not
/// ECONNRESET.
func listen(_ fixture: FixtureCoordinator, tcp: Bool = false) async throws -> (
  NWListener, NWEndpoint
) {
  let path = fixtureSocketPath()
  let parameters = NWParameters.tcp
  parameters.requiredLocalEndpoint =
    tcp ? .hostPort(host: .ipv4(.loopback), port: .any) : .unix(path: path)
  let listener = try NWListener(using: parameters)
  let ready = AsyncThrowingStream<Void, any Error>.makeStream()
  listener.stateUpdateHandler = { state in
    if case .ready = state { ready.continuation.yield(()) }
    if case .failed(let error) = state { ready.continuation.finish(throwing: error) }
    if case .cancelled = state { try? FileManager.default.removeItem(atPath: path) }
  }
  listener.newConnectionHandler = { socket in
    Task {
      do { try await fixture.accept(socket) } catch ConnectionError.closed {
        // A completed transfer releases its owned socket.
      } catch let error as NWError where error == .posix(.ECANCELED) {
        // Fixture teardown cancels receives on its remaining connections.
      } catch let error as NWError
        where error == .posix(.EPIPE) || error == .posix(.ECONNRESET)
        || error == .posix(.ENOTCONN)
      {
        // A cancelled history batch closes its socket before the held reply.
      } catch { Issue.record(error) }
    }
  }
  listener.start(queue: .global())
  for try await _ in ready.stream { break }
  guard tcp else { return (listener, .unix(path: path)) }
  return (listener, .hostPort(host: .ipv4(.loopback), port: try #require(listener.port)))
}

func loopback(_ endpoint: NWEndpoint) -> CoordinatorTransport {
  CoordinatorTransport { _ in LineConnection(connection: NWConnection(to: endpoint, using: .tcp)) }
}

/// The items in a profile's live outbox, in queue order. The file is a bare array until a
/// composer's receipt is saved beside the items.
func queuedItems(_ outbox: URL) throws -> [OutboxItem] {
  struct Record: Decodable { let pending: [OutboxItem] }
  let data = try Data(contentsOf: outbox)
  if let items = try? JSONDecoder().decode([OutboxItem].self, from: data) { return items }
  return try JSONDecoder().decode(Record.self, from: data).pending
}
func queuedRequests(_ outbox: URL) throws -> [NativeRequestSubmit] {
  try queuedItems(outbox).map(\.request)
}

/// Saves `requests` in the profile's outbox, each a Send to it alone from an earlier launch.
func saveOutbox(_ requests: [NativeRequestSubmit], in directory: ProfileDirectory) throws {
  let items = requests.map {
    OutboxItem(
      request: $0, sendID: UUID().uuidString, recipients: [directory.profile],
      queuedAt: Date().timeIntervalSince1970)
  }
  try writePrivately(JSONEncoder().encode(items), to: directory.outbox)
}

/// Makes the profile's directory read-only, so the next stage cannot save, until `body` ends.
@MainActor func withReadOnlyProfile(
  _ directory: ProfileDirectory, _ body: () async throws -> Void
) async throws {
  try FileManager.default.createDirectory(at: directory.root, withIntermediateDirectories: true)
  try FileManager.default.setAttributes(
    [.posixPermissions: 0o500], ofItemAtPath: directory.root.path)
  defer {
    try? FileManager.default.setAttributes(
      [.posixPermissions: 0o700], ofItemAtPath: directory.root.path)
  }
  try await body()
}

/// A profile directory under a fresh temporary root, removed by the caller.
func temporaryProfile() -> (ProfileDirectory, URL) {
  let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  return (ProfileDirectory(ProfileID(), applicationSupport: root, caches: root), root)
}

/// The feed lane of `session`.
func lane(_ session: CoordinatorSession) -> Lane { Lane(id: session.profile, session: session) }

/// A queue the single-address build left with `messages`, queued for `address`, in its own folder
/// under `root`, and its store, for the feed to hold.
func heldQueue(
  _ messages: [NativeRequestSubmit], in root: URL, address: CoordinatorAddress? = nil,
  coordinator: CoordinatorID? = nil
) throws -> Hold {
  let queue = HeldQueue(address: address, coordinator: coordinator, installation: nil)
  let folder = queue.folder(applicationSupport: root)
  try writePrivately(JSONEncoder().encode(messages), to: folder.appending(path: "pending.json"))
  return Hold(queue: queue, store: LegacyHold(folder))
}

func withCoordinator(
  _ body: @Sendable (CoordinatorSession, FixtureCoordinator, URL) async throws -> Void
) async throws {
  let fixture = FixtureCoordinator()
  let (listener, port) = try await listen(fixture)
  defer { listener.cancel() }
  let (directory, root) = temporaryProfile()
  defer { try? FileManager.default.removeItem(at: root) }
  let session = CoordinatorSession(
    directory: directory, address: try CoordinatorAddress(host: "100.64.1.2"), pin: fixture.id,
    stamps: StampSource(), transport: loopback(port))
  do {
    try await body(session, fixture, directory.outbox)
    await session.disconnect()
    await fixture.stop()
  } catch {
    await session.disconnect()
    await fixture.stop()
    throw error
  }
}

/// Saves one coordinator for `model` on a loopback fixture and connects it as the app does, so a
/// Send reaches it. The lane is detached after `body`.
@MainActor func withConnectedCoordinator(
  _ model: ChatModel, profile: CoordinatorProfile? = nil,
  _ body: (FixtureCoordinator, ProfileDirectory) async throws -> Void
) async throws {
  let fixture = FixtureCoordinator()
  let (listener, port) = try await listen(fixture)
  defer { listener.cancel() }
  let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }
  let fresh = CoordinatorProfile(
    name: try TagName("Work"), address: try CoordinatorAddress(host: "100.64.1.2"))
  let profile = profile ?? fresh
  let directory = ProfileDirectory(profile.id, applicationSupport: root, caches: root)
  model.profiles = [profile]
  model.attach(
    Lane(
      id: profile.id,
      session: CoordinatorSession(
        directory: directory, address: profile.address, pin: fixture.id, stamps: StampSource(),
        transport: loopback(port))))
  await model.setActive(true)
  while model.connection != .connected { try await Task.sleep(for: .milliseconds(1)) }
  do {
    try await body(fixture, directory)
  } catch {
    await model.detach(profile.id)
    await fixture.stop()
    throw error
  }
  await model.detach(profile.id)
  await fixture.stop()
}
