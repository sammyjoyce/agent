import AgentCore
import AppKit
import SwiftUI
import UniformTypeIdentifiers

enum ReturnAction { case send, newline, system }

func returnAction(key: UInt16, flags: NSEvent.ModifierFlags, marked: Bool) -> ReturnAction {
  guard !marked, key == 36 || key == 76 else { return .system }
  switch flags.intersection([.command, .shift, .option, .control]) {
  case [], .command: return .send
  case .shift: return .newline
  default: return .system
  }
}

struct Composer: View {
  let chat: Conversation
  @Environment(\.desktopOpaque) private var opaque
  @Environment(\.desktopContrast) private var contrast
  @State private var focused = false
  @State private var choosing = false
  @State private var dropping = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if let error = chat.error ?? chat.snapshot.error {
        HStack {
          Label(error, systemImage: "exclamationmark.triangle").textSelection(.enabled)
          Spacer()
          if chat.error != nil {
            Button("Dismiss Error", systemImage: "xmark") { chat.error = nil }.labelStyle(.iconOnly)
          }
        }.font(.callout).padding(.horizontal, 6)
      }
      if let response = chat.response {
        HStack {
          Label(response.reference.title, systemImage: "arrowshape.turn.up.left").lineLimit(1)
          Spacer()
          Button("Remove Reply", systemImage: "xmark.circle.fill") { chat.response = nil }
            .labelStyle(.iconOnly).buttonStyle(.plain).disabled(chat.sending)
        }.padding(.horizontal, 6)
      }
      if !chat.files.isEmpty {
        ScrollView(.horizontal) {
          HStack {
            ForEach(chat.files) { file in
              HStack(spacing: 4) {
                AttachmentView(chat: chat, file: file.reference)
                Button("Remove \(file.reference.name)", systemImage: "xmark.circle.fill") {
                  Task { await chat.remove(file) }
                }.labelStyle(.iconOnly).buttonStyle(.plain).disabled(chat.sending)
              }
            }
          }
        }
      }
      HStack(alignment: .top, spacing: 8) {
        Button("Attach Files", systemImage: "paperclip") { choosing = true }
          .buttonStyle(.borderless).labelStyle(.iconOnly).help("Attach Files")
          .frame(width: 28, height: 30)
          .disabled(chat.sending || chat.files.count >= AttachmentLimits.maximumCount)
        Editor(chat: chat, focused: $focused, dropping: $dropping)
          .frame(height: 58)
          .overlay(alignment: .topLeading) {
            if chat.draft.isEmpty {
              Text("Message Beep Boop").foregroundStyle(.secondary)
                .padding(.top, 4).allowsHitTesting(false).accessibilityHidden(true)
            }
          }
        if chat.snapshot.busy && chat.draft.isEmpty && chat.files.isEmpty {
          Button("Interrupt", systemImage: "stop.circle.fill") { Task { await chat.interrupt() } }
            .buttonStyle(.borderless).labelStyle(.iconOnly).font(.title).frame(height: 30).help(
              "Interrupt")
        } else {
          Button("Send", systemImage: "arrow.up.circle.fill") { Task { await chat.send() } }
            .font(.title).labelStyle(.iconOnly).buttonStyle(.borderless).frame(height: 30)
            .disabled(!chat.canSend).help("Send (Return). Shift-Return inserts a new line.")
        }
      }
      .padding(10)
      .background {
        let shape = RoundedRectangle(cornerRadius: 20)
        if opaque {
          shape.fill(Color(nsColor: .controlBackgroundColor))
        } else {
          Color.clear.glassEffect(.regular, in: shape)
        }
      }
      .overlay {
        RoundedRectangle(cornerRadius: 20)
          .strokeBorder(
            focused || dropping ? Color.accentColor : Color.primary.opacity(contrast ? 0.7 : 0.15),
            lineWidth: contrast || dropping ? 2 : 1
          )
          .allowsHitTesting(false)
      }
      .fileImporter(
        isPresented: $choosing, allowedContentTypes: [.data], allowsMultipleSelection: true
      ) { result in
        switch result {
        case .success(let urls): Task { await chat.attach(urls: urls) }
        case .failure(let error): chat.error = error.localizedDescription
        }
      }
      if chat.snapshot.connection != .connected {
        Text(chat.snapshot.connection.label).font(.caption).foregroundStyle(.secondary)
      }
    }
  }
}

private struct Editor: NSViewRepresentable {
  let chat: Conversation
  @Binding var focused: Bool
  @Binding var dropping: Bool

  func makeNSView(context: Context) -> NSScrollView {
    let scroll = NSScrollView()
    scroll.drawsBackground = false
    scroll.hasVerticalScroller = true
    scroll.autohidesScrollers = true
    let text = MessageEditor()
    text.isRichText = false
    text.isAutomaticQuoteSubstitutionEnabled = false
    text.isAutomaticDashSubstitutionEnabled = false
    text.drawsBackground = false
    text.font = .preferredFont(forTextStyle: .body)
    text.textColor = .labelColor
    text.textContainerInset = NSSize(width: 0, height: 4)
    text.textContainer?.lineFragmentPadding = 0
    text.textContainer?.widthTracksTextView = true
    text.isVerticallyResizable = true
    text.isHorizontallyResizable = false
    text.autoresizingMask = [.width]
    text.setAccessibilityLabel("Message")
    text.registerForDraggedTypes([.fileURL, .png, .tiff])
    text.chat = chat
    text.focus = { focused = $0 }
    text.drop = { dropping = $0 }
    scroll.documentView = text
    return scroll
  }

  func updateNSView(_ scroll: NSScrollView, context: Context) {
    guard let text = scroll.documentView as? MessageEditor else { return }
    if text.string != chat.draft && !text.hasMarkedText() {
      text.string = chat.draft
      text.setSelectedRange(NSRange(location: text.string.utf16.count, length: 0))
    }
  }
}

private final class MessageEditor: NSTextView {
  weak var chat: Conversation?
  var focus: (Bool) -> Void = { _ in }
  var drop: (Bool) -> Void = { _ in }

  override func didChangeText() {
    super.didChangeText()
    chat?.draft = string
  }

  override func becomeFirstResponder() -> Bool {
    let accepted = super.becomeFirstResponder()
    if accepted { focus(true) }
    return accepted
  }

  override func resignFirstResponder() -> Bool {
    let resigned = super.resignFirstResponder()
    if resigned { focus(false) }
    return resigned
  }

  override func keyDown(with event: NSEvent) {
    switch returnAction(key: event.keyCode, flags: event.modifierFlags, marked: hasMarkedText()) {
    case .send: Task { [weak chat] in await chat?.send() }
    case .newline: insertNewlineIgnoringFieldEditor(nil)
    case .system: super.keyDown(with: event)
    }
  }

  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if window?.firstResponder === self, event.modifierFlags.contains(.command),
      returnAction(key: event.keyCode, flags: event.modifierFlags, marked: hasMarkedText()) == .send
    {
      keyDown(with: event)
      return true
    }
    return super.performKeyEquivalent(with: event)
  }

  override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
    if item.action == #selector(paste(_:)), accepts(.general) { return true }
    return super.validateUserInterfaceItem(item)
  }

  override func paste(_ sender: Any?) {
    if !consume(.general) { super.paste(sender) }
  }

  override func draggingEntered(_ sender: any NSDraggingInfo) -> NSDragOperation {
    if accepts(sender.draggingPasteboard) {
      drop(true)
      return .copy
    }
    return super.draggingEntered(sender)
  }

  override func draggingExited(_ sender: (any NSDraggingInfo)?) {
    drop(false)
    super.draggingExited(sender)
  }

  override func prepareForDragOperation(_ sender: any NSDraggingInfo) -> Bool {
    accepts(sender.draggingPasteboard) || super.prepareForDragOperation(sender)
  }

  override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
    drop(false)
    return consume(sender.draggingPasteboard) || super.performDragOperation(sender)
  }

  private func accepts(_ board: NSPasteboard) -> Bool {
    guard let type = board.availableType(from: [.fileURL, .string, .png, .tiff]) else {
      return false
    }
    return type != .string
  }

  private func consume(_ board: NSPasteboard) -> Bool {
    guard let chat, accepts(board) else { return false }
    if (board.pasteboardItems?.count ?? 0) > AttachmentLimits.maximumCount - chat.files.count {
      chat.error = AttachmentError.tooMany.localizedDescription
      return true
    }
    if let urls = board.readObjects(
      forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty
    {
      Task { await chat.attach(urls: urls) }
      return true
    }
    guard let type = board.availableType(from: [.png, .tiff]), let bytes = board.data(forType: type)
    else { return false }
    Task { await chat.attach(image: bytes) }
    return true
  }
}
