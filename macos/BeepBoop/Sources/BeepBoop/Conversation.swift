import AgentCore
import Foundation
import Observation

struct WorkReply {
  let reference: WorkResponseReference
  let since: Int?

  func isCurrent(in graph: TaskGraphSnapshot?) -> Bool {
    guard let item = graph?.work.first(where: { $0.id == reference.itemID }),
      item.taskId == reference.taskID, item.ownerWait?.since == since
    else { return false }
    if let id = reference.agentID {
      return item.children?.contains {
        $0.agentId == id && $0.conversationId == reference.conversationID
          && $0.status == .waitingOwner
      } == true
    }
    return item.status == .waitingOwner && item.conversationId == reference.conversationID
  }
}

struct Message: Identifiable {
  let id: String
  let role: HistoryRole
  let text: String
  let blocks: [RichBlock]
  let attachments: [AttachmentRef]
  let inputID: String?
  var delivery: Delivery?
  let receivedAt: Date?

  init(_ row: ChatRow) {
    id = row.id
    role = row.role
    if let tool = row.tool, row.text.isEmpty {
      text = "\(tool.name) · \(tool.status.rawValue)"
    } else {
      text = row.text
    }
    blocks = row.blocks
    attachments = row.attachments
    inputID = row.inputID
    delivery = row.delivery
    receivedAt = row.receivedAt
  }

  #if DEBUG
    init(
      _ role: HistoryRole, _ text: String, delivery: Delivery? = nil, files: [AttachmentRef] = []
    ) {
      id = UUID().uuidString
      self.role = role
      self.text = text
      blocks = RichText.parse(text)
      attachments = files
      inputID = role == .user ? id : nil
      self.delivery = delivery
      receivedAt = Date()
    }
  #endif
}

@MainActor @Observable
final class Conversation {
  let session: CoordinatorSession?
  let readOnly: Bool
  private let store: AttachmentStore
  private var observation: Task<Void, Never>?
  private(set) var snapshot = ChatSnapshot()
  private(set) var messages: [Message] = []
  private(set) var files: [LocalAttachment] = []
  private(set) var sending = false
  private var importing = false
  var response: WorkReply?
  var draft = ""
  var error: String?

  init(session: CoordinatorSession?, store: AttachmentStore, readOnly: Bool = false) {
    self.session = session
    self.store = store
    self.readOnly = readOnly
    if let session {
      observation = Task { [weak self] in
        for await update in session.updates {
          guard let self, !Task.isCancelled else { break }
          snapshot = update
          messages = update.rows.map(Message.init)
        }
      }
    }
  }

  func retire() async {
    observation?.cancel()
    await session?.retire()
  }

  var hasDraft: Bool { response != nil || !draft.isEmpty || !files.isEmpty || sending || importing }

  var canSend: Bool {
    !readOnly && !sending && !importing && snapshot.connection == .connected
      && (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !files.isEmpty)
  }

  func send() async {
    guard canSend else { return }
    sending = true
    defer { sending = false }
    error = nil
    if let response, !response.isCurrent(in: snapshot.taskGraph) {
      error = DesktopError.changed.localizedDescription
      return
    }
    let originalDraft = draft
    let text = response?.reference.message(with: draft) ?? draft
    let sendingFiles = files
    if let session {
      guard await session.submit(text, files: sendingFiles) else {
        error = snapshot.error ?? "Couldn't queue this message. Your draft is still here."
        return
      }
    } else {
      #if DEBUG
        guard isFixture else { return }
        messages.append(
          Message(.user, text, delivery: .saved, files: sendingFiles.map(\.reference)))
        for file in sendingFiles { previews[file.id] = file.url }
      #else
        return
      #endif
    }
    response = nil
    if draft == originalDraft { draft = "" }
    files = []
    if session != nil {
      for file in sendingFiles { await deleteCopy(file) }
    }
  }

  func attach(urls: [URL]) async {
    guard beginImport(urls.count) else { return }
    defer { importing = false }
    for url in urls {
      do {
        guard url.isFileURL else { throw AttachmentError.invalidFile }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        files.append(try await store.stage(url: url))
      } catch { self.error = error.localizedDescription }
    }
  }

  func attach(image: Data) async {
    guard beginImport(1) else { return }
    defer { importing = false }
    do {
      let png = try await ImageAttachment.png(image)
      files.append(
        try await store.stage(data: png, name: "Pasted Image.png", mediaType: "image/png"))
    } catch { self.error = error.localizedDescription }
  }

  private func beginImport(_ count: Int) -> Bool {
    guard !readOnly else { return false }
    guard !sending && !importing else {
      error = "Wait for the current attachment or send to finish."
      return false
    }
    guard count <= AttachmentLimits.maximumCount - files.count else {
      error = AttachmentError.tooMany.localizedDescription
      return false
    }
    error = nil
    importing = true
    return true
  }

  func remove(_ file: LocalAttachment) async {
    guard !sending, let index = files.firstIndex(of: file) else { return }
    files.remove(at: index)
    await deleteCopy(file)
  }

  private func deleteCopy(_ file: LocalAttachment) async {
    do { try await store.remove(file) } catch {
      self.error = "Couldn't remove the temporary attachment copy."
    }
  }

  func preview(_ ref: AttachmentRef) async throws -> URL {
    if let file = files.first(where: { $0.reference == ref }) { return file.url }
    #if DEBUG
      if let url = previews[ref.id] { return url }
    #endif
    guard let session else { throw AttachmentError.invalidFile }
    return try await session.preview(ref)
  }

  func retry(_ inputID: String) async {
    #if DEBUG
      if isFixture {
        if let i = messages.firstIndex(where: { $0.inputID == inputID }) {
          messages[i].delivery = .saved
        }
        return
      }
    #endif
    error = nil
    if await session?.retry(inputID) == nil { error = "This message can't be retried right now." }
  }

  func discard(_ inputID: String) async {
    #if DEBUG
      if isFixture {
        messages.removeAll { $0.inputID == inputID }
        return
      }
    #endif
    await session?.discard(inputID)
  }

  func earlier() async { await session?.loadEarlier() }
  func latest() async { await session?.loadLatest() }
  func interrupt() async { await session?.interrupt() }

  #if DEBUG
    private var isFixture = false
    private var previews: [String: URL] = [:]

    func populate(_ rows: [Message], work: [ActiveWorkItem] = []) {
      precondition(session == nil)
      isFixture = true
      messages = rows
      snapshot.connection = .connected
      snapshot.model = "Local preview"
      snapshot.sidechatsSupported = true
      snapshot.activeWorkSupported = true
      snapshot.workInspectionSupported = true
      snapshot.dreamsSupported = true
      snapshot.taskGraph = TaskGraphSnapshot(conversations: [], nodes: [], omitted: 0, work: work)
    }

    func dismissFixture(_ id: String) {
      snapshot.taskGraph?.work.removeAll { $0.id == id }
    }
  #endif
}
