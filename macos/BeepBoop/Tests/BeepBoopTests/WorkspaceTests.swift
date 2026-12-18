import AgentCore
import AppKit
import Foundation
import Testing

@testable import BeepBoop

@MainActor
struct WorkspaceTests {
  @Test func returnRespectsCompositionAndModifiers() {
    #expect(returnAction(key: 36, flags: [], marked: false) == .send)
    #expect(returnAction(key: 76, flags: [.command, .numericPad], marked: false) == .send)
    #expect(returnAction(key: 36, flags: .shift, marked: false) == .newline)
    #expect(returnAction(key: 36, flags: .option, marked: false) == .system)
    #expect(returnAction(key: 36, flags: .command, marked: true) == .system)
    #expect(returnAction(key: 0, flags: [], marked: false) == .system)
  }

  @Test func disconnectedSendPreservesDraftAndFiles() async throws {
    let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let chat = Conversation(session: nil, store: AttachmentStore(directory: root))
    chat.draft = "An unsent note"
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    let original = root.appending(path: "test.txt")
    try Data("test".utf8).write(to: original)
    await chat.attach(urls: [original])
    let file = try #require(chat.files.first)
    await chat.send()
    #expect(chat.draft == "An unsent note")
    #expect(chat.files == [file])
    await chat.remove(file)
    #expect(!FileManager.default.fileExists(atPath: file.url.path))
    #expect(try String(contentsOf: original, encoding: .utf8) == "test")
  }

  #if DEBUG
    @Test func previewActionsNeverAcquireASessionOrUseStandardPreferences() async throws {
      let data = PreviewData()
      defer { data.finish() }
      let workspace = Workspace(qa: data)
      #expect(data.defaults !== UserDefaults.standard)
      await #expect(throws: DesktopError.self) {
        try await workspace.pair(host: "not-an-address", port: "0")
      }
      #expect(workspace.main.session == nil)
      #expect(workspace.profile == nil)
      let hit = try #require(workspace.matches("PRINT").first)
      workspace.destination = hit.id
      await workspace.openSelection()
      let side = try #require(workspace.selectedChat)
      #expect(side !== workspace.main)
      #expect(side.session == nil)
      side.draft = "check margins"
      await side.send()
      #expect(side.draft.isEmpty)
      #expect(side.messages.last?.text == "check margins")
      #expect(!workspace.main.draft.isEmpty)
      workspace.destination = .main
      #expect(workspace.selectedChat === workspace.main)
    }

    @Test func deliveryActionsAffectOnlyTheSelectedInput() async throws {
      let data = PreviewData()
      defer { data.finish() }
      let chat = Workspace(qa: data).main
      let id = try #require(chat.messages.last?.inputID)
      let count = chat.messages.count
      await chat.retry(id)
      #expect(chat.messages.last?.delivery == .saved)
      #expect(chat.messages.count == count)
      chat.populate(data.mainMessages)
      await chat.discard(id)
      #expect(!chat.messages.contains { $0.inputID == id })
      #expect(chat.messages.count == count - 1)
    }

    @Test func attachmentLimitsRejectBeforeChangingDraft() async {
      let data = PreviewData()
      defer { data.finish() }
      let chat = Workspace(qa: data).main
      await chat.attach(
        urls: Array(repeating: data.folder, count: AttachmentLimits.maximumCount + 1))
      #expect(chat.error == AttachmentError.tooMany.localizedDescription)
      await chat.attach(image: Data(count: AttachmentLimits.maximumBytes + 1))
      #expect(chat.error == AttachmentError.tooLarge.localizedDescription)
      #expect(chat.files.isEmpty)
      #expect(!chat.draft.isEmpty)
    }

    @Test func workRepliesRequireAnAnswerAndAnUnchangedRequest() async throws {
      let data = PreviewData()
      defer { data.finish() }
      let workspace = Workspace(qa: data)
      let item = try #require(data.work.first)
      let chat = workspace.main
      workspace.respond(to: item)
      #expect(chat.response == nil)
      chat.draft = ""
      workspace.respond(to: item)
      #expect(!chat.canSend)
      chat.draft = "Use the compact map."
      let before = chat.messages.count
      try await workspace.dismiss(item)
      await chat.send()
      #expect(chat.messages.count == before)
      #expect(chat.draft == "Use the compact map.")
      #expect(chat.error == DesktopError.changed.localizedDescription)
      chat.populate(data.mainMessages, work: data.work)
      await chat.send()
      #expect(chat.messages.last?.text.contains(item.title) == true)
      #expect(chat.messages.last?.text.hasSuffix("Use the compact map.") == true)
      #expect(!chat.hasDraft)
    }

    @Test func pastedImageCanBePreviewedAfterSending() async throws {
      let data = PreviewData()
      defer { data.finish() }
      let chat = Workspace(qa: data).main
      let bitmap = try #require(
        NSBitmapImageRep(
          bitmapDataPlanes: nil, pixelsWide: 5, pixelsHigh: 4,
          bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
          colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
      let bytes = try #require(bitmap.representation(using: .tiff, properties: [:]))
      await chat.attach(image: bytes)
      let file = try #require(chat.files.first)
      #expect(file.reference.mediaType == "image/png")
      await chat.send()
      let ref = try #require(chat.messages.last?.attachments.first)
      let preview = try await ImageAttachment.preview(at: chat.preview(ref))
      #expect(preview.width == 5 && preview.height == 4)
    }

    @Test func approvalOnlyCoversTheReviewedPendingOutcome() throws {
      let data = PreviewData()
      defer { data.finish() }
      var detail = try data.report("print-review")
      detail.outcomeSha256 = "reviewed"
      #expect(DreamsView.eligibleApprovalDigest(for: detail, expectedRun: detail.run) == nil)
      detail.canApply = true
      #expect(DreamsView.eligibleApprovalDigest(for: detail, expectedRun: "different") == nil)
      #expect(DreamsView.eligibleApprovalDigest(for: detail, expectedRun: detail.run) == "reviewed")
      detail.proposalStatus = .patchChanged
      #expect(DreamsView.eligibleApprovalDigest(for: detail, expectedRun: detail.run) == nil)
    }
  #endif
}
