import AgentCore
import SwiftUI

struct ChatView: View {
  let chat: Conversation
  @Environment(\.desktopReduceMotion) private var reduceMotion
  @State private var following = true
  @State private var discard: String?
  @State private var hovering = false

  var body: some View {
    VStack(spacing: 0) {
      if let warning = chat.snapshot.sourceWarning {
        Label(warning, systemImage: "exclamationmark.triangle").font(.callout).padding(10)
      }
      ScrollViewReader { reader in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 22) {
            if chat.snapshot.olderCursor != nil {
              Button("Load Earlier Messages") { Task { await chat.earlier() } }
                .disabled(chat.snapshot.loadingHistory).frame(maxWidth: .infinity)
            }
            ForEach(chat.messages) { message in
              MessageRow(chat: chat, message: message, discard: $discard)
            }
            if chat.snapshot.busy {
              Label("Working…", systemImage: "waveform.path.ecg").foregroundStyle(.secondary)
            }
            Color.clear.frame(height: 1).id("bottom")
          }
          .frame(maxWidth: 730).padding(.horizontal, 24).padding(.vertical, 18)
          .frame(maxWidth: .infinity)
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
          geometry.contentSize.height - geometry.visibleRect.maxY < 56
        } action: { _, close in
          following = close
        }
        .onChange(of: chat.messages.last?.text) {
          if following && chat.snapshot.includesLatest {
            reader.scrollTo("bottom", anchor: .bottom)
          }
        }
        .onChange(of: chat.messages.last?.id, initial: true) {
          if following || chat.messages.last?.delivery == .sending {
            reader.scrollTo("bottom", anchor: .bottom)
          }
        }
        .overlay(alignment: .bottom) {
          if !following || !chat.snapshot.includesLatest {
            Button("Latest", systemImage: "arrow.down") {
              Task {
                if !chat.snapshot.includesLatest { await chat.latest() }
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
                  reader.scrollTo("bottom", anchor: .bottom)
                }
              }
            }.padding(8)
          }
        }
        .overlay {
          if chat.messages.isEmpty {
            if chat.snapshot.connection == .connected {
              ContentUnavailableView(
                "No messages yet", systemImage: "text.bubble",
                description: Text(
                  chat.readOnly
                    ? "This conversation has no history."
                    : "Type a message below to start the conversation."))
            } else {
              ContentUnavailableView(
                chat.snapshot.connection.label, systemImage: "network",
                description: Text(chat.snapshot.error ?? "Check your connection in Settings."))
            }
          }
        }
      }
      if !chat.readOnly {
        Composer(chat: chat).frame(maxWidth: 760).padding([.horizontal, .bottom], 18)
      } else if let error = chat.error {
        Text(error).foregroundStyle(.red).padding()
      }
    }
    .dropDestination(for: URL.self) { items, _ in
      guard !chat.readOnly, !items.isEmpty, items.allSatisfy(\.isFileURL) else { return false }
      Task { await chat.attach(urls: items) }
      return true
    } isTargeted: {
      hovering = $0 && !chat.readOnly
    }
    .overlay {
      if hovering {
        RoundedRectangle(cornerRadius: 14).strokeBorder(Color.accentColor, lineWidth: 3)
          .allowsHitTesting(false)
      }
    }
    .confirmationDialog(
      "Discard the local copy?",
      isPresented: Binding(get: { discard != nil }, set: { if !$0 { discard = nil } }),
      presenting: discard
    ) { id in
      Button("Discard", role: .destructive) { Task { await chat.discard(id) } }
    } message: { _ in
      Text("If the coordinator received this message, it may still appear in the conversation.")
    }
  }
}

private struct MessageRow: View {
  let chat: Conversation
  let message: Message
  @Binding var discard: String?
  @Environment(\.desktopContrast) private var contrast
  private var user: Bool { message.role == .user }

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        if !user {
          Image(systemName: message.role == .tool ? "terminal" : "waveform").accessibilityHidden(
            true)
        }
        Text(message.role.speakerLabel).fontWeight(.semibold)
        if let date = message.receivedAt {
          Text(date, style: .time).font(.caption).foregroundStyle(.secondary)
        }
      }.font(.callout)
      if message.blocks.isEmpty {
        if !message.text.isEmpty { Text(message.text).textSelection(.enabled) }
      } else {
        MessageBody(blocks: message.blocks).textSelection(.enabled)
      }
      ForEach(message.attachments, id: \.id) { file in AttachmentView(chat: chat, file: file) }
      if let delivery = message.delivery {
        HStack {
          Text(delivery.rawValue).font(.caption).foregroundStyle(.secondary)
          if delivery == .uncertain || delivery == .rejected, let id = message.inputID,
            !chat.readOnly
          {
            Button("Retry") { Task { await chat.retry(id) } }.disabled(
              chat.snapshot.connection != .connected)
            Button("Discard…", role: .destructive) { discard = id }
          }
        }.controlSize(.small)
      }
    }
    .font(.body).lineSpacing(3)
    .padding(user ? 13 : 0)
    .background {
      if user { RoundedRectangle(cornerRadius: 16).fill(.tint.opacity(contrast ? 0.19 : 0.09)) }
    }
    .frame(maxWidth: .infinity, alignment: user ? .trailing : .leading)
    .environment(
      \.openURL,
      OpenURLAction { url in
        guard ["https", "http"].contains(url.scheme?.lowercased()) else { return .discarded }
        #if DEBUG
          if chat.session == nil { return .discarded }
        #endif
        return .systemAction
      })
  }
}

private struct MessageBody: View {
  let blocks: [RichBlock]
  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      ForEach(blocks.indices, id: \.self) { i in
        switch blocks[i] {
        case .prose(let text): Text(text)
        case .heading(let text, _): Text(text).font(.headline)
        case .code(let source, _):
          ScrollView(.horizontal) {
            Text(source).font(.system(.body, design: .monospaced)).padding(10)
          }
          .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
        case .quote(let quote, _):
          HStack {
            Rectangle().fill(.secondary).frame(width: 2)
            MessageBody(blocks: quote.blocks)
          }
        case .listItem(let text, let marker, let depth):
          HStack(alignment: .firstTextBaseline) {
            Text(marker)
            Text(text)
          }.padding(.leading, CGFloat(min(depth, 6)) * 12)
        case .divider: Divider()
        case .table(let rows):
          ScrollView(.horizontal) {
            Grid(alignment: .leading) {
              ForEach(rows.indices, id: \.self) { row in
                GridRow { ForEach(rows[row].indices, id: \.self) { col in Text(rows[row][col]) } }
              }
            }
          }
        }
      }
    }
  }
}
