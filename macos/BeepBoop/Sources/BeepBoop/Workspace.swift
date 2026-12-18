import AgentCore
import Foundation
import Observation

enum Destination: Hashable {
  case main
  case side(String)
  case active, requests, dreams
}

struct Inspection: Identifiable {
  let id = UUID()
  let title: String
  let chat: Conversation
}

enum DesktopError: LocalizedError {
  case disconnected, changed, busy, missingProfile, draftInUse, queuedMessages
  var errorDescription: String? {
    switch self {
    case .disconnected: "Connect to your coordinator first."
    case .changed: "This request changed. Check the latest version."
    case .busy: "The coordinator is busy. Try again in a moment."
    case .missingProfile:
      "The saved connection could not be read. Set up a new connection in Settings."
    case .draftInUse: "Send or clear your drafts before changing coordinators."
    case .queuedMessages:
      "Resolve queued or unconfirmed messages before forgetting this coordinator."
    }
  }
}

@MainActor @Observable
final class Workspace {
  private let defaults: UserDefaults
  private let support: URL
  private let cache: URL
  private let stamps = StampSource()
  private let store: AttachmentStore
  private static let profileKey = "desktop.coordinator"
  private(set) var profile: CoordinatorProfile?
  private(set) var main: Conversation
  private(set) var revision = UUID()
  private(set) var pairing = false
  private(set) var sidechats: [SidechatSummary] = []
  private var conversations: [String: Conversation] = [:]
  private var opening = Set<String>()
  private var listRequest = UUID()
  var destination: Destination = .main
  var inspection: Inspection?
  var alert: String?
  var switching = false
  var creating = false
  #if DEBUG
    let qa: PreviewData?
  #endif

  init(defaults: UserDefaults, support: URL, cache: URL) {
    self.defaults = defaults
    self.support = support
    self.cache = cache
    store = AttachmentStore(directory: cache.appending(path: "Composer"))
    main = Conversation(session: nil, store: store)
    #if DEBUG
      qa = nil
    #endif
    if let data = defaults.data(forKey: Self.profileKey) {
      do {
        let saved = try JSONDecoder().decode(CoordinatorProfile.self, from: data)
        guard let pin = saved.pin else { throw DesktopError.missingProfile }
        install(saved, pin: pin)
        Task { [session = main.session] in await session?.connect() }
      } catch { alert = DesktopError.missingProfile.localizedDescription }
    }
  }

  #if DEBUG
    init(qa: PreviewData) {
      self.qa = qa
      defaults = qa.defaults
      support = qa.folder
      cache = qa.folder
      store = AttachmentStore(directory: cache.appending(path: "Composer"))
      main = Conversation(session: nil, store: store)
      main.populate(qa.mainMessages, work: qa.work)
      main.draft = "Can you show me the shorter version?"
      sidechats = qa.sides
      for side in sidechats {
        let chat = Conversation(session: nil, store: store)
        chat.populate(qa.messages(for: side))
        conversations[side.conversationId] = chat
      }
    }
  #endif

  var connected: Bool { main.snapshot.connection == .connected }
  var hasConnection: Bool { main.session != nil || connected }
  var requests: Int {
    main.snapshot.taskGraph?.work.count { WorkGroup($0) == .requests } ?? 0
  }
  var selectedChat: Conversation? {
    switch destination {
    case .main: main
    case .side(let id): conversations[id]
    default: nil
    }
  }

  private func install(_ saved: CoordinatorProfile, pin: CoordinatorID) {
    profile = saved
    let directory = ProfileDirectory(saved.id, applicationSupport: support, caches: cache)
    main = Conversation(
      session: CoordinatorSession(
        directory: directory, address: saved.address, pin: pin, stamps: stamps),
      store: store)
    revision = UUID()
  }

  func pair(host: String, port: String) async throws {
    #if DEBUG
      if qa != nil { throw DesktopError.disconnected }
    #endif
    guard !pairing else { throw DesktopError.busy }
    guard let port = UInt16(port) else { throw ConnectionError.invalidAddress }
    let address = try CoordinatorAddress(
      host: host.trimmingCharacters(in: .whitespacesAndNewlines), port: port)
    pairing = true
    defer { pairing = false }
    let found = try await identifyCoordinator(at: address)
    try Task.checkCancellation()
    var candidate =
      profile ?? CoordinatorProfile(name: TagName(defaultFor: address), address: address)
    candidate.address = address
    var profiles = [candidate]
    _ = try CoordinatorProfile.admit(found, for: candidate.id, in: &profiles)
    let data = try JSONEncoder().encode(profiles[0])
    try await closeProfile()
    defaults.set(data, forKey: Self.profileKey)
    install(profiles[0], pin: found)
    await main.session?.connect()
  }

  func forget() async throws {
    guard !pairing, let profile else { return }
    pairing = true
    defer { pairing = false }
    let directory = ProfileDirectory(profile.id, applicationSupport: support, caches: cache)
    guard try directory.queuedMessages() == 0 else { throw DesktopError.queuedMessages }
    try await closeProfile()
    defaults.removeObject(forKey: Self.profileKey)
    self.profile = nil
    main = Conversation(session: nil, store: store)
    revision = UUID()
    try directory.remove()
  }

  private func closeProfile() async throws {
    guard !([main] + conversations.values).contains(where: { $0.hasDraft }) else {
      throw DesktopError.draftInUse
    }
    revision = UUID()
    destination = .main
    inspection = nil
    await main.retire()
    for chat in conversations.values { await chat.retire() }
    conversations.removeAll()
    opening.removeAll()
    sidechats.removeAll()
  }

  func refreshSides() async {
    guard let session = main.session, connected, main.snapshot.sidechatsSupported else { return }
    let request = UUID()
    listRequest = request
    do {
      let sides = try await session.listSidechats()
      guard session === main.session, request == listRequest, !Task.isCancelled else { return }
      sidechats = sides
    } catch {
      if session === main.session && request == listRequest && !Task.isCancelled {
        alert = error.localizedDescription
      }
    }
  }

  func createSide(_ title: String) async throws {
    #if DEBUG
      if let qa {
        var side = qa.sides[0]
        side.title = title
        side.conversationId = UUID().uuidString
        sidechats.insert(side, at: 0)
        let chat = Conversation(session: nil, store: store)
        chat.populate([])
        conversations[side.conversationId] = chat
        destination = .side(side.conversationId)
        return
      }
    #endif
    guard let session = main.session else { throw DesktopError.disconnected }
    let side = try await session.createSidechat(.init(title: title))
    guard session === main.session else { return }
    listRequest = UUID()
    sidechats.removeAll { $0.conversationId == side.conversationId }
    sidechats.insert(side, at: 0)
    destination = .side(side.conversationId)
  }

  func openSelection() async {
    guard case .side(let id) = destination, conversations[id] == nil,
      let side = sidechats.first(where: { $0.conversationId == id }),
      let session = main.session, opening.insert(id).inserted
    else { return }
    defer { opening.remove(id) }
    guard let child = await session.sidechatSession(side), session === main.session else { return }
    conversations[id] = Conversation(session: child, store: store)
    await child.connect()
  }

  func inspect(_ item: ActiveWorkItem, child: ActiveWorkChild? = nil) async {
    let title = child?.title ?? item.title
    #if DEBUG
      if qa != nil {
        let chat = Conversation(session: nil, store: store, readOnly: true)
        chat.populate([Message(.assistant, child?.detail ?? item.detail ?? title)])
        inspection = Inspection(title: title, chat: chat)
        return
      }
    #endif
    let target = SavedConversation(
      agentId: child?.agentId, conversationId: child?.conversationId ?? item.conversationId,
      host: child == nil ? item.host : child?.host,
      taskId: item.taskId, title: title, updatedAt: item.startedAt)
    guard let session = main.session, let reader = await session.inspector(target),
      session === main.session
    else { return }
    let chat = Conversation(session: reader, store: store, readOnly: true)
    inspection = Inspection(title: title, chat: chat)
    await reader.connect()
  }

  func respond(to item: ActiveWorkItem, child: ActiveWorkChild? = nil) {
    guard !main.hasDraft else {
      alert = "Finish your Main Chat draft before replying to a request."
      return
    }
    let reference = WorkResponseReference(
      lane: profile?.id ?? ProfileID(), coordinator: profile?.name.description ?? "Main",
      itemID: item.id, conversationID: child?.conversationId ?? item.conversationId,
      taskID: item.taskId, agentID: child?.agentId,
      sidechatSlug: item.sidechatSlug, isJob: item.isJob, title: child?.title ?? item.title,
      detail: child == nil ? item.detail : child?.detail)
    main.response = WorkReply(reference: reference, since: item.ownerWait?.since)
    destination = .main
  }

  func dismiss(_ item: ActiveWorkItem) async throws {
    #if DEBUG
      if qa != nil {
        main.dismissFixture(item.id)
        return
      }
    #endif
    guard let session = main.session, let task = item.taskId, let wait = item.ownerWait else {
      throw DesktopError.changed
    }
    let results = try await session.dismissOwnerWaits([.init(since: wait.since, taskId: task)])
    switch results.first(where: { $0.taskId == task })?.outcome {
    case .dismissed, .notWaiting: return
    case .busy: throw DesktopError.busy
    default: throw DesktopError.changed
    }
  }

  func dreamsList() async throws -> NativeEventDreamsList {
    #if DEBUG
      if let qa { return qa.dreams }
    #endif
    guard let session = main.session else { throw DesktopError.disconnected }
    return try await session.dreamsList()
  }

  func dreamsShow(_ run: String) async throws -> DreamsRunDetail {
    #if DEBUG
      if let qa { return try qa.report(run) }
    #endif
    guard let session = main.session else { throw DesktopError.disconnected }
    return try await session.dreamsShow(run)
  }

  func dreamsApply(run: String, approve: String) async throws -> NativeEventDreamsApplied {
    #if DEBUG
      if qa != nil { throw DesktopError.disconnected }
    #endif
    guard let session = main.session else { throw DesktopError.disconnected }
    return try await session.dreamsApply(run: run, approve: approve)
  }
}
