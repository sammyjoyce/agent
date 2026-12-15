import AgentCore
import CryptoKit
import Foundation
import Network
import XCTest

// Shared DEBUG app fixture, real screen/session and an owned NDJSON loopback
// peer. Replies are released by assertions instead of elapsed time.
actor InteractionPeer {
  /// The ID this peer answers `identify` with. The app pins it.
  nonisolated let coordinator: UUID
  init(coordinator: UUID = UUID()) { self.coordinator = coordinator }
  private var listener: NWListener?
  private var sockets: [UUID: NWConnection] = [:]
  private var initial: NativeEventHistory?
  private var pages: [String: NativeEventHistory] = [:]
  private var latest: NativeEventHistory?
  private var observer: NWConnection?
  private var toolReplies: [String: ToolDetails] = [:]
  private var settingsValue: NativeSettingsSnapshot?
  private var settingRequests: [NativeRequestSettings] = []
  private var submitted: [NativeRequestSubmit] = []
  private var observations = 0
  private var working = false
  private var streamsOnSubmit = false
  private var commandValues: [SlashCommand] = []
  private var servedJobs: [ScheduledJobStatus]?
  private var activeWorkSnapshot: TaskGraphSnapshot?
  private var inspectedConversations: [String: [HistoryMessage]] = [:]
  private var uploads: [String: Data] = [:]
  private var dreamsSummaries: [DreamsRunSummary] = []
  private var dreamsDetails: [String: DreamsRunDetail] = [:]
  private var dreamsApplyRequests: [NativeRequestDreamsApply] = []
  private var dreamsApplyRefusal: String?
  private var dropReceipt = false
  private var sidechatsAdvertised: Bool?
  private var servedSidechats: [SidechatSummary] = []
  private var sidechatObservers: [String: NWConnection] = [:]
  private var sidechatHistory: [String: [HistoryMessage]] = [:]
  private var sidechatAutoReply: String?
  private var createdSidechats: [NativeRequestCreateSidechat] = []
  private var updatedSidechats: [NativeRequestUpdateSidechat] = []
  private var receivedSidechatInputs: [NativeRequestSidechatInput] = []
  private var retried: [String] = []
  private var submitCount = 0
  private var files: [String: Data] = [:]
  private var downloaded: [String] = []
  func observationCount() -> Int { observations }
  func retain(_ data: Data, id: String) { files[id] = data }
  func downloads() -> [String] { downloaded }
  func streamRepliesOnSubmit() { streamsOnSubmit = true }
  func toolDetails(_ values: [String: ToolDetails]) { toolReplies = values }
  func commands(_ values: [SlashCommand]) { commandValues = values }
  func settings(_ value: NativeSettingsSnapshot) { settingsValue = value }
  func settingsControls() -> [NativeRequestSettings] { settingRequests }
  func inputs() -> [NativeRequestSubmit] { submitted }
  private var sourceStates: [SourceState]?
  private var requests: [String] = []
  private var held: Set<String> = []
  private var releases: [String: CheckedContinuation<Void, Never>] = [:]
  private var holdingObservations = false
  private var heldObservations: [CheckedContinuation<Void, Never>] = []
  private var rejecting = false
  private var announced: [SlashCommand] = []
  private var origins: [String]?
  private var attempts: [NativeRequestSubmit] = []
  private var holdingSubmits = false
  private var heldSubmits: [CheckedContinuation<Void, Never>] = []
  private var submitFailure: String?
  /// Advertises these input origins in each observation's `ready`.
  func acceptOrigins(_ values: [String]?) { origins = values }
  /// Every submit this peer received, in order, whatever it answered.
  func submitRequests() -> [NativeRequestSubmit] { attempts }
  /// Answers no submit until `releaseSubmits`, as a coordinator whose reply is lost does.
  func holdSubmits() { holdingSubmits = true }
  func releaseSubmits() {
    holdingSubmits = false
    for continuation in heldSubmits { continuation.resume() }
    heldSubmits = []
  }
  func failSubmits(_ message: String?) { submitFailure = message }
  private var sidechatAttempts = 0
  func sidechatInputAttempts() -> Int { sidechatAttempts }

  func history(
    initial: NativeEventHistory, pages: [String: NativeEventHistory], latest: NativeEventHistory
  ) {
    self.initial = initial
    self.pages = pages
    self.latest = latest
  }
  func cursors() -> [String] { requests }
  func coverage(_ states: [SourceState]) async throws {
    sourceStates = states
    if let observer { try await emit(.sources(.init(sources: states)), to: observer) }
  }
  func submits() -> [String] { submitted.map(\.text) }
  func retries() -> Int { retried.count }
  /// The job of each `retry_job` this peer received, in order.
  func retriedJobs() -> [String] { retried }
  /// Advertises work inspection, and answers `jobs` and `retry_job` from these.
  func serve(jobs: [ScheduledJobStatus]) { servedJobs = jobs }
  func serveActiveWork(_ graph: TaskGraphSnapshot?) { activeWorkSnapshot = graph }
  private var dismissalRequests: [NativeRequestDismissOwnerWaits] = []
  private var dismissalFailure: String?
  private var holdingDismissals = false
  private var heldDismissals: [CheckedContinuation<Void, Never>] = []
  func dismissals() -> [NativeRequestDismissOwnerWaits] { dismissalRequests }
  func failDismissals(_ message: String?) { dismissalFailure = message }
  func holdDismissals() { holdingDismissals = true }
  func releaseDismissals() {
    holdingDismissals = false
    for continuation in heldDismissals { continuation.resume() }
    heldDismissals = []
  }
  private func dismiss(_ request: NativeRequestDismissOwnerWaits) -> [OwnerWaitDismissalResult] {
    request.waits.map { wait in
      let open = activeWorkSnapshot?.work.first {
        $0.taskId == wait.taskId && $0.ownerWait != nil
      }
      guard let open else { return .init(outcome: .notWaiting, taskId: wait.taskId) }
      guard open.ownerWait?.since == wait.since else {
        return .init(outcome: .changed, taskId: wait.taskId)
      }
      activeWorkSnapshot?.work.removeAll { $0.taskId == wait.taskId }
      return .init(outcome: .dismissed, taskId: wait.taskId)
    }
  }
  func serveInspection(_ conversationId: String, messages: [HistoryMessage]) {
    inspectedConversations[conversationId] = messages
  }
  func serveDreams(summaries: [DreamsRunSummary], details: [DreamsRunDetail]) {
    dreamsSummaries = summaries
    dreamsDetails = Dictionary(uniqueKeysWithValues: details.map { ($0.run, $0) })
  }
  func dreamsApplies() -> [NativeRequestDreamsApply] { dreamsApplyRequests }
  func refuseDreamsApplies(_ message: String?) { dreamsApplyRefusal = message }
  func dropDreamsReceipt() { dropReceipt = true }
  func serveSidechats(_ items: [SidechatSummary], advertise: Bool = true, autoReply: String? = nil)
  {
    sidechatsAdvertised = advertise
    servedSidechats = items
    sidechatAutoReply = autoReply
  }
  func serveSidechatHistory(_ conversationId: String, messages: [HistoryMessage]) {
    sidechatHistory[conversationId] = messages
  }
  func sidechatCreations() -> [NativeRequestCreateSidechat] { createdSidechats }
  func sidechatUpdates() -> [NativeRequestUpdateSidechat] { updatedSidechats }
  func sidechatInputs() -> [NativeRequestSidechatInput] { receivedSidechatInputs }
  func submitAttempts() -> Int { submitCount }
  /// Rejects each submit while set, as a coordinator that cannot take a message does.
  func rejectSubmits(_ value: Bool) { rejecting = value }
  /// The commands each observation announces, as a coordinator's `commands` frame does.
  func announce(_ commands: [SlashCommand]) { announced = commands }
  /// Closes the app's observation, as a dropped network does.
  func dropObserver() { observer?.cancel() }
  func holdObservations() { holdingObservations = true }
  func releaseObservations() {
    holdingObservations = false
    for continuation in heldObservations { continuation.resume() }
    heldObservations = []
  }
  func setWorking(_ value: Bool) { working = value }
  func updateHistory(initial: NativeEventHistory, latest: NativeEventHistory) {
    self.initial = initial
    self.latest = latest
  }
  func publish(_ event: NativeEvent) async throws {
    try await emit(event, to: XCTUnwrap(observer))
  }
  func placeLastSubmit() async throws {
    let input = try XCTUnwrap(submitted.last)
    try await emit(
      .placed(.init(entryId: "placed-\(input.inputId)", inputId: input.inputId)),
      to: XCTUnwrap(observer))
  }
  func beginReply(_ text: String) async throws {
    working = true
    try await emit(.textDelta(.init(text: text)), to: XCTUnwrap(observer))
  }
  func reply(_ text: String, id: String = "concurrent-reply") async throws {
    let message = HistoryMessage(
      continuation: false, entryId: id, finalChunk: true, role: .final, text: text)
    latest?.messages.append(message)
    try await emit(.answer(.init(entryId: id, text: text)), to: XCTUnwrap(observer))
    working = false
    try await emit(.idle, to: XCTUnwrap(observer))
  }
  func hold(_ cursor: String) { held.insert(cursor) }
  func release(_ cursor: String) {
    held.remove(cursor)
    releases.removeValue(forKey: cursor)?.resume()
  }
  func start() async throws -> UInt16 {
    let parameters = NWParameters.tcp
    parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
    let listener = try NWListener(using: parameters)
    self.listener = listener
    let ready = AsyncThrowingStream<Void, any Error>.makeStream()
    listener.stateUpdateHandler = { state in
      if case .ready = state { ready.continuation.yield(()) }
      if case .failed(let error) = state { ready.continuation.finish(throwing: error) }
    }
    listener.newConnectionHandler = { socket in Task { await self.accept(socket) } }
    listener.start(queue: .global())
    for try await _ in ready.stream { break }
    return try XCTUnwrap(listener.port).rawValue
  }
  func stop() {
    for continuation in releases.values { continuation.resume() }
    releases = [:]
    releaseObservations()
    releaseSubmits()
    releaseDismissals()
    listener?.cancel()
    listener = nil
    for socket in sockets.values { socket.cancel() }
    sockets = [:]
  }
  private func acceptUpload(_ chunk: AttachmentRequestUpload, on socket: NWConnection)
    async throws
  {
    var received = uploads[chunk.id] ?? Data()
    received.append(try XCTUnwrap(Data(base64Encoded: chunk.dataBase64)))
    uploads[chunk.id] = received
    let attachment =
      chunk.complete
      ? AttachmentRef(
        id: chunk.id, mediaType: chunk.mediaType, name: chunk.name,
        sha256: SHA256.hash(data: received).map { String(format: "%02x", $0) }.joined(),
        sizeBytes: received.count) : nil
    try await emit(
      .attachment(
        .init(response: .uploaded(.init(attachment: attachment, nextOffset: received.count)))),
      to: socket)
    try await emit(.done, to: socket)
  }
  private func accept(_ socket: NWConnection) async {
    let id = UUID()
    sockets[id] = socket
    socket.start(queue: .global())
    defer {
      sockets.removeValue(forKey: id)
      socket.cancel()
    }
    do {
      var data = Data()
      var request = try await read(socket, &data)
      if case .identify = request {
        try await emit(
          .identity(.init(coordinatorId: coordinator.uuidString.lowercased())), to: socket)
        request = try await read(socket, &data)
      }
      while case .attachment(let value) = request, case .upload(let chunk) = value.request {
        try await acceptUpload(chunk, on: socket)
        request = try await read(socket, &data)
      }
      switch request {
      case .observe(let observe):
        observations += 1
        if holdingObservations { await withCheckedContinuation { heldObservations.append($0) } }
        observer = socket
        if !announced.isEmpty {
          try await emit(.commands(.init(commands: announced)), to: socket)
        }
        try await emit(
          .ready(
            .init(
              acceptedInputOrigins: origins, activeWork: activeWorkSnapshot == nil ? nil : true,
              conversationId: "fixture-root",
              conversationSettings: settingsValue == nil ? nil : true,
              dreams: dreamsDetails.isEmpty && dreamsSummaries.isEmpty ? nil : true,
              inputOrigins: settingsValue == nil && origins == nil ? nil : true,
              model: "fixture/model",
              sidechats: sidechatsAdvertised,
              workInspection: servedJobs == nil && inspectedConversations.isEmpty ? nil : true,
              working: working)), to: socket)
        try await emitHistory(try XCTUnwrap(initial), to: socket)
        if let activeWorkSnapshot {
          try await emit(.taskGraph(.init(graph: activeWorkSnapshot)), to: socket)
        }
        if !commandValues.isEmpty {
          try await emit(.commands(.init(commands: commandValues)), to: socket)
        }
        if observe.sourceStatus == true, let sourceStates {
          try await emit(.sources(.init(sources: sourceStates)), to: socket)
        }
        if !working { try await emit(.idle, to: socket) }
      case .toolDetails(let request):
        let details = toolReplies[request.callId] ?? .unavailable(.init(callId: request.callId))
        try await emit(.toolDetails(.init(details: details)), to: socket)
        try await emit(.done, to: socket)
      case .settings(let request):
        settingRequests.append(request)
        var settings = try XCTUnwrap(settingsValue)
        switch request.change {
        case .setModel(let value):
          let option = try XCTUnwrap(
            settings.configured.catalog.first {
              $0.provider == value.provider && $0.modelId == value.modelId
            }, "The UI must send a catalog-backed provider/model pair")
          let saved = settings.configured.model
          settings.configured.model = .init(
            fast: saved.fast && option.fast, modelId: option.modelId, provider: option.provider,
            reasoning: saved.reasoning.flatMap { option.reasoning.contains($0) ? $0 : nil })
        case .setReasoning(let value): settings.configured.model.reasoning = value.reasoning
        case .setFast(let value): settings.configured.model.fast = value.mode == .on
        case .none: break
        default: XCTFail("Unexpected settings control")
        }
        settingsValue = settings
        try await emit(
          .notice(.init(settings: settings, text: "Conversation settings")), to: socket)
        try await emit(.done, to: socket)
      case .history(let request):
        let cursor = request.cursor ?? "<latest>"
        requests.append(cursor)
        if held.contains(cursor) { await withCheckedContinuation { releases[cursor] = $0 } }
        if let conversationId = request.conversationId,
          let messages = inspectedConversations[conversationId]
        {
          try await emit(
            .history(.init(messages: messages, nextCursor: nil, pageComplete: true)), to: socket)
        } else {
          try await emitHistory(
            try XCTUnwrap(request.cursor == nil ? latest : pages[cursor]), to: socket)
        }
        try await emit(.done, to: socket)
      case .attachment(let value):
        guard case .download(let chunk) = value.request, let file = files[chunk.id] else {
          try await emit(.failure(.init(message: "Invented: no such attachment")), to: socket)
          try await emit(.done, to: socket)
          break
        }
        downloaded.append(chunk.id)
        let end = min(chunk.offset + chunk.limit, file.count)
        try await emit(
          .attachment(
            .init(
              response: .download(
                .init(
                  dataBase64: file.subdata(in: chunk.offset..<end).base64EncodedString(),
                  nextOffset: end < file.count ? end : nil)))), to: socket)
        try await emit(.done, to: socket)
      case .jobs(let request):
        if let servedJobs { try await emit(jobStatus(request.jobId, in: servedJobs), to: socket) }
        try await emit(.done, to: socket)
      case .retryJob(let request):
        retried.append(request.jobId)
        if let servedJobs { try await emit(jobStatus(request.jobId, in: servedJobs), to: socket) }
        try await emit(.done, to: socket)
      case .dismissOwnerWaits(let request):
        dismissalRequests.append(request)
        if holdingDismissals { await withCheckedContinuation { heldDismissals.append($0) } }
        if let dismissalFailure {
          try await emit(.failure(.init(message: dismissalFailure)), to: socket)
          try await emit(.done, to: socket)
          break
        }
        try await emit(.ownerWaitsDismissed(.init(results: dismiss(request))), to: socket)
        try await emit(.done, to: socket)
        if let observer, let activeWorkSnapshot {
          try await emit(.taskGraph(.init(graph: activeWorkSnapshot)), to: observer)
        }
      case .submit(let request):
        submitCount += 1
        attempts.append(request)
        if holdingSubmits { await withCheckedContinuation { heldSubmits.append($0) } }
        if let submitFailure {
          try await emit(.failure(.init(message: submitFailure)), to: socket)
        } else if rejecting {
          try await emit(
            .rejected(
              .init(inputId: request.inputId, message: "Invented: the coordinator is busy")),
            to: socket)
        } else {
          submitted.append(request)
          if streamsOnSubmit { try await beginReply("A reply starts before acknowledgement. ") }
          try await emit(.accepted(.init(inputId: request.inputId)), to: socket)
          if streamsOnSubmit { try await beginReply("More text streams after acknowledgement. ") }
        }
        try await emit(.done, to: socket)
      case .conversations:
        try await emit(.conversations(.init(items: [], nextCursor: nil)), to: socket)
        try await emit(.done, to: socket)
      case .dreamsList:
        let pendingCount = dreamsSummaries.filter { $0.proposalStatus == .pending }.count
        try await emit(
          .dreamsList(.init(pendingCount: pendingCount, runs: dreamsSummaries)), to: socket)
        try await emit(.done, to: socket)
      case .dreamsShow(let request):
        if let report = dreamsDetails[request.run] {
          try await emit(.dreamsShow(.init(report: report)), to: socket)
        } else {
          try await emit(.failure(.init(message: "Unknown dreams run \(request.run)")), to: socket)
        }
        try await emit(.done, to: socket)
      case .dreamsApply(let request):
        dreamsApplyRequests.append(request)
        if let dreamsApplyRefusal {
          try await emit(.failure(.init(message: dreamsApplyRefusal)), to: socket)
          try await emit(.done, to: socket)
          break
        }
        guard var detail = dreamsDetails[request.run] else {
          try await emit(.failure(.init(message: "Unknown dreams run \(request.run)")), to: socket)
          try await emit(.done, to: socket)
          break
        }
        guard detail.outcomeSha256 == request.approve else {
          try await emit(.failure(.init(message: "Outcome digest mismatch")), to: socket)
          try await emit(.done, to: socket)
          break
        }
        let alreadyApplied = detail.proposalStatus == .applied
        let commit = "1111222233334444555566667777888899990000"
        detail.canApply = false
        detail.proposalStatus = .applied
        detail.statusDetail = "Applied as commit 111122223333."
        dreamsDetails[request.run] = detail
        dreamsSummaries = dreamsSummaries.map { summary in
          guard summary.proposalStatus == .pending, var report = dreamsDetails[summary.run],
            report.baseRevision == detail.baseRevision
          else { return summary }
          if summary.run != request.run {
            report.canApply = false
            report.proposalStatus = .stale
            report.statusDetail = "Repository moved past proposal base."
            dreamsDetails[summary.run] = report
          }
          var next = summary
          next.proposalStatus = report.proposalStatus
          return next
        }
        if dropReceipt {
          socket.cancel()
          return
        }
        try await emit(
          .dreamsApplied(.init(alreadyApplied: alreadyApplied, commit: commit, run: request.run)),
          to: socket)
        try await emit(.done, to: socket)
      case .listSidechats(let request):
        let items =
          request.includeArchived
          ? servedSidechats : servedSidechats.filter { $0.archivedAt == nil }
        try await emit(.sidechats(.init(items: items)), to: socket)
        try await emit(.done, to: socket)
      case .createSidechat(let request):
        createdSidechats.append(request)
        let slug =
          request.slug
          ?? request.title.lowercased().replacingOccurrences(of: " ", with: "-")
        let now = Int(Date().timeIntervalSince1970 * 1000)
        let created = SidechatSummary(
          archivedAt: nil,
          charter: request.charter,
          conversationId: "sc-\(servedSidechats.count + 100)",
          createdAt: now,
          isolated: request.isolated ?? false,
          notifications: request.notifications ?? .inherit,
          pinned: false,
          seed: request.seed,
          slug: slug,
          title: request.title,
          updatedAt: now)
        servedSidechats.insert(created, at: 0)
        try await emit(.sidechat(.init(sidechat: created)), to: socket)
        try await emit(.done, to: socket)
      case .updateSidechat(let request):
        updatedSidechats.append(request)
        guard
          let index = servedSidechats.firstIndex(where: {
            $0.conversationId == request.conversationId
          })
        else {
          try await emit(.failure(.init(message: "Side chat not found")), to: socket)
          try await emit(.done, to: socket)
          break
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
        try await emit(.sidechat(.init(sidechat: updated)), to: socket)
        try await emit(.done, to: socket)
      case .observeSidechat(let request):
        sidechatObservers[request.conversationId] = socket
        let summary = servedSidechats.first { $0.conversationId == request.conversationId }
        try await emit(
          .ready(
            .init(
              acceptedInputOrigins: origins,
              conversationId: request.conversationId,
              conversationSettings: settingsValue == nil ? nil : true,
              inputOrigins: true,
              model: "fixture/model",
              sidechat: summary,
              sidechats: true,
              working: false)),
          to: socket)
        try await emitHistory(
          .init(
            messages: sidechatHistory[request.conversationId] ?? [], nextCursor: nil,
            pageComplete: true),
          to: socket)
        try await emit(.idle, to: socket)
      case .sidechatInput(let request):
        sidechatAttempts += 1
        if let submitFailure {
          try await emit(.failure(.init(message: submitFailure)), to: socket)
          try await emit(.done, to: socket)
          break
        }
        receivedSidechatInputs.append(request)
        try await emit(.accepted(.init(inputId: request.inputId)), to: socket)
        try await emit(
          .placed(.init(entryId: "sc-placed-\(request.inputId)", inputId: request.inputId)),
          to: socket)
        try await emit(.done, to: socket)
        if let reply = sidechatAutoReply, let scSocket = sidechatObservers[request.conversationId] {
          try await emit(.textDelta(.init(text: reply)), to: scSocket)
          try await emit(
            .answer(.init(entryId: "sc-answer-\(request.inputId)", text: reply)), to: scSocket)
          try await emit(.idle, to: scSocket)
        }
      case .sidechatInterrupt:
        try await emit(.done, to: socket)
      case .inspect(let inspect):
        try await emit(
          .ready(
            .init(
              conversationId: inspect.conversationId, model: "fixture/model", working: false)),
          to: socket)
      default: try await emit(.done, to: socket)
      }
      _ = try await receive(socket)
    } catch {
      // Client cancellation owns closing both observers and history requests.
    }
  }
  private func jobStatus(_ id: String?, in jobs: [ScheduledJobStatus]) -> NativeEvent {
    guard let id else {
      return .notice(.init(jobStatus: .list(.init(jobs: jobs)), text: "Scheduled jobs"))
    }
    guard let job = jobs.first(where: { $0.job.id == id }) else {
      return .failure(.init(message: "Invented: no scheduled job \(id)"))
    }
    return .notice(.init(jobStatus: .detail(.init(job: job)), text: job.job.title))
  }
  private func read(_ socket: NWConnection, _ data: inout Data) async throws -> NativeRequest {
    while !data.contains(10) { data.append(try await receive(socket)) }
    let end = try XCTUnwrap(data.firstIndex(of: 10))
    let command = try JSONDecoder().decode(NativeCommand.self, from: data.prefix(upTo: end))
    data.removeSubrange(...end)
    guard case .native(let value) = command else { throw CocoaError(.fileReadUnknown) }
    return value.request
  }
  private func receive(_ socket: NWConnection) async throws -> Data {
    try await withCheckedThrowingContinuation { continuation in
      socket.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, complete, error in
        if let error {
          continuation.resume(throwing: error)
        } else if complete && (data?.isEmpty ?? true) {
          continuation.resume(throwing: CocoaError(.fileReadUnknown))
        } else {
          continuation.resume(returning: data ?? Data())
        }
      }
    }
  }
  private func emitHistory(_ page: NativeEventHistory, to socket: NWConnection) async throws {
    var batch: [HistoryMessage] = []
    var characters = 0
    for message in page.messages {
      if characters + message.text.utf16.count > 65536 {
        try await emit(
          .history(.init(messages: batch, nextCursor: nil, pageComplete: false)), to: socket)
        batch = []
        characters = 0
      }
      batch.append(message)
      characters += message.text.utf16.count
    }
    try await emit(
      .history(.init(messages: batch, nextCursor: page.nextCursor, pageComplete: true)), to: socket)
  }

  private func emit(_ event: NativeEvent, to socket: NWConnection) async throws {
    var data = try JSONEncoder().encode(event)
    data.append(10)
    try await withCheckedThrowingContinuation {
      (continuation: CheckedContinuation<Void, any Error>) in
      socket.send(
        content: data,
        completion: .contentProcessed { error in
          if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        })
    }
  }
}
