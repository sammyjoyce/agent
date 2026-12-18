import AgentCore
import SwiftUI

struct Page: Identifiable {
  let destination: Destination
  let title: String
  let icon: String
  var id: Destination { destination }
}

extension Workspace {
  static let pages = [
    Page(destination: .main, title: "Main Chat", icon: "bubble.left.and.bubble.right"),
    Page(
      destination: .requests, title: "Needs You", icon: "person.crop.circle.badge.exclamationmark"),
    Page(destination: .active, title: "Active Work", icon: "waveform.path.ecg"),
    Page(destination: .dreams, title: "Dreams", icon: "moon.stars"),
  ]

  var sides: [Page] {
    sidechats.map {
      Page(
        destination: .side($0.conversationId), title: $0.title,
        icon: $0.pinned ? "pin" : "bubble.left")
    }
  }

  func matches(_ query: String) -> [Page] {
    (Self.pages + sides).filter { query.isEmpty || $0.title.localizedStandardContains(query) }
  }
}

struct DesktopView: View {
  @Bindable var workspace: Workspace
  @Environment(\.colorScheme) private var scheme
  @Environment(\.desktopOpaque) private var opaque
  @Environment(\.desktopContrast) private var contrast
  @Environment(\.openSettings) private var openSettings
  @State private var columns = NavigationSplitViewVisibility.all
  @State private var compact = false

  private var title: String {
    workspace.matches("").first { $0.destination == workspace.destination }?.title ?? "Side Chat"
  }

  var body: some View {
    NavigationSplitView(columnVisibility: $columns) {
      sidebar.navigationSplitViewColumnWidth(min: 190, ideal: 236, max: 340)
    } detail: {
      detail
        .frame(minWidth: 340, maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle(title)
        .toolbar {
          ToolbarItem(placement: .automatic) {
            if compact {
              Button {
                openSettings()
              } label: {
                Label(
                  workspace.main.snapshot.connection.label,
                  systemImage: workspace.connected ? "checkmark.circle" : "network")
              }.help(workspace.main.snapshot.connection.label)
            }
          }
          ToolbarItem(placement: .primaryAction) {
            Button("Quick Switch", systemImage: "magnifyingglass") { workspace.switching = true }
              .help("Quick Switch (⌘K)")
          }
        }
    }
    .navigationSplitViewStyle(.balanced)
    .disabled(workspace.pairing)
    .onGeometryChange(for: Bool.self) {
      $0.size.width < 700
    } action: { narrow in
      compact = narrow
      columns = narrow ? .detailOnly : .all
    }
    .onChange(of: workspace.destination) { if compact { columns = .detailOnly } }
    .task(id: workspace.destination) { await workspace.openSelection() }
    .task(id: workspace.main.snapshot.sidechatsSupported && workspace.connected) {
      await workspace.refreshSides()
    }
    .sheet(isPresented: $workspace.switching) { Switcher(workspace: workspace) }
    .sheet(isPresented: $workspace.creating) { NewSideChat(workspace: workspace) }
    .sheet(item: $workspace.inspection) { item in
      VStack(spacing: 0) {
        HStack {
          Text(item.title).font(.headline).lineLimit(1)
          Spacer()
          Button("Done") { workspace.inspection = nil }.keyboardShortcut(.cancelAction)
        }.padding()
        Divider()
        ChatView(chat: item.chat)
      }
      .frame(minWidth: 500, idealWidth: 690, minHeight: 380, idealHeight: 560)
      .onDisappear { Task { await item.chat.retire() } }
    }
    .alert(
      "Beep Boop",
      isPresented: Binding(
        get: { workspace.alert != nil }, set: { if !$0 { workspace.alert = nil } })
    ) {
      Button("OK") { workspace.alert = nil }
    } message: {
      Text(workspace.alert ?? "")
    }
  }

  private var sidebar: some View {
    List(selection: $workspace.destination) {
      ForEach(Workspace.pages) { page in
        HStack {
          Label(page.title, systemImage: page.icon)
          if page.destination == .requests && workspace.requests > 0 {
            Spacer()
            Text(workspace.requests, format: .number).font(.callout.monospacedDigit())
          }
        }.padding(.vertical, 4).listRowSeparator(.hidden).tag(page.id)
      }
      Section {
        ForEach(workspace.sides) { side in
          Label(side.title, systemImage: side.icon).lineLimit(1).tag(side.id)
            .padding(.vertical, 4).listRowSeparator(.hidden)
        }
      } header: {
        HStack {
          Text("Side Chats").font(.callout.weight(.medium))
          Spacer()
          Button("New Side Chat", systemImage: "plus") { workspace.creating = true }
            .labelStyle(.iconOnly).buttonStyle(.borderless).help("New Side Chat (⌘N)")
            .disabled(!workspace.main.snapshot.sidechatsSupported || !workspace.connected)
        }
      }
    }
    .listStyle(.inset)
    .scrollContentBackground(.hidden)
    .background(Color(nsColor: .windowBackgroundColor))
    .safeAreaInset(edge: .bottom, spacing: 0) {
      Button {
        openSettings()
      } label: {
        HStack(spacing: 9) {
          Image(systemName: "gearshape").accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 2) {
            Text(workspace.profile?.name.description ?? "Connection").fontWeight(.medium)
            Text(workspace.main.snapshot.connection.label).font(.caption)
              .foregroundStyle(contrast ? .primary : .secondary)
          }.lineLimit(1)
          Spacer()
        }.padding(14).contentShape(Rectangle())
      }
      .buttonStyle(.plain).help("Connection Settings (⌘,)")
      .background(opaque ? Color(nsColor: .windowBackgroundColor) : Color.clear)
    }
    .foregroundStyle(scheme == .dark ? Color.white : Color.black)
  }

  @ViewBuilder private var detail: some View {
    if !workspace.hasConnection {
      ContentUnavailableView {
        Label("Connect to Beep Boop", systemImage: "bubble.left.and.bubble.right")
      } description: {
        Text("Add your coordinator's Tailscale address in Settings to start chatting.")
      } actions: {
        SettingsLink { Text("Open Connection Settings") }.buttonStyle(.borderedProminent)
      }
    } else {
      switch workspace.destination {
      case .main, .side:
        if let chat = workspace.selectedChat {
          ChatView(chat: chat).id(ObjectIdentifier(chat))
        } else if workspace.sides.contains(where: { $0.id == workspace.destination }) {
          ProgressView("Opening side chat…")
        } else {
          ContentUnavailableView("Side chat unavailable", systemImage: "bubble.left")
        }
      case .requests, .active:
        WorkView(workspace: workspace, needsYou: workspace.destination == .requests)
      case .dreams: DreamsView(workspace: workspace)
      }
    }
  }
}

private struct Switcher: View {
  let workspace: Workspace
  @State private var query = ""
  @State private var selection: Destination?
  @FocusState private var searching: Bool
  @Environment(\.dismiss) private var dismiss
  private var matches: [Page] { workspace.matches(query) }

  var body: some View {
    VStack(spacing: 0) {
      TextField("Search chats and views", text: $query).textFieldStyle(.plain)
        .font(.title3).focused($searching).padding().onSubmit(open)
        .onMoveCommand { direction in
          guard !matches.isEmpty, direction == .up || direction == .down else { return }
          let index = matches.firstIndex { $0.id == selection } ?? 0
          selection =
            matches[(index + (direction == .down ? 1 : matches.count - 1)) % matches.count].id
        }
      Divider()
      List(matches, selection: $selection) { page in
        Button {
          select(page)
        } label: {
          Label(page.title, systemImage: page.icon).frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }.buttonStyle(.plain).tag(page.id)
      }.overlay { if matches.isEmpty { ContentUnavailableView.search(text: query) } }
      Divider()
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
        Button("Open", action: open).keyboardShortcut(.defaultAction).disabled(matches.isEmpty)
      }.padding(12)
    }
    .frame(width: 460, height: 350)
    .onAppear {
      searching = true
      selection = matches.first?.id
    }
    .onChange(of: query) { selection = matches.first?.id }
  }

  private func open() {
    if let page = matches.first(where: { $0.id == selection }) ?? matches.first { select(page) }
  }

  private func select(_ page: Page) {
    workspace.destination = page.destination
    dismiss()
  }
}

private struct NewSideChat: View {
  let workspace: Workspace
  @Environment(\.dismiss) private var dismiss
  @State private var title = ""
  @State private var error: String?
  @State private var creating = false

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("New Side Chat").font(.headline)
      TextField("Title", text: $title)
      if let error { Text(error).foregroundStyle(.red) }
      HStack {
        Spacer()
        Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction).disabled(creating)
        Button("Create") {
          creating = true
          Task {
            defer { creating = false }
            do {
              try await workspace.createSide(title.trimmingCharacters(in: .whitespacesAndNewlines))
              dismiss()
            } catch { self.error = error.localizedDescription }
          }
        }.keyboardShortcut(.defaultAction).disabled(
          creating || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }.padding(20).frame(width: 360).interactiveDismissDisabled(creating)
  }
}
