import AppKit
import SwiftUI

extension EnvironmentValues {
  @Entry var desktopOpaque = false
  @Entry var desktopContrast = false
  @Entry var desktopReduceMotion = false
}

struct DesktopPreferences: ViewModifier {
  let workspace: Workspace
  @Environment(\.accessibilityReduceTransparency) private var opaque
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.colorSchemeContrast) private var contrast

  func body(content: Content) -> some View {
    #if DEBUG
      if let qa = workspace.qa {
        content
          .environment(\.desktopOpaque, qa.opaque)
          .environment(\.desktopContrast, qa.contrast)
          .environment(\.desktopReduceMotion, qa.reduceMotion)
          .environment(\.colorScheme, qa.dark ? .dark : .light)
      } else {
        system(content)
      }
    #else
      system(content)
    #endif
  }

  private func system(_ content: Content) -> some View {
    content
      .environment(\.desktopOpaque, opaque)
      .environment(\.desktopContrast, contrast == .increased)
      .environment(\.desktopReduceMotion, reduceMotion)
  }
}

@main
struct BeepBoopApp: App {
  @State private var workspace: Workspace
  @Environment(\.openWindow) private var openWindow
  #if DEBUG
    @NSApplicationDelegateAdaptor(PreviewDelegate.self) private var previewDelegate
  #endif

  init() {
    #if DEBUG
      if let data = PreviewData.launch {
        _workspace = State(initialValue: Workspace(qa: data))
        return
      }
    #endif
    let namespace = "sh.sammy.agent.macos"
    _workspace = State(
      initialValue: Workspace(
        defaults: .standard,
        support: URL.applicationSupportDirectory.appending(path: namespace),
        cache: URL.cachesDirectory.appending(path: namespace)))
  }

  private var launch: SceneLaunchBehavior {
    #if DEBUG
      if workspace.qa?.output != nil { return .suppressed }
    #endif
    return .presented
  }

  var body: some Scene {
    Window("Beep Boop", id: "primary") {
      DesktopView(workspace: workspace)
        .modifier(DesktopPreferences(workspace: workspace))
        .frame(minWidth: 540, minHeight: 420)
    }
    .defaultSize(width: 1020, height: 740)
    .defaultLaunchBehavior(launch)
    .restorationBehavior(.disabled)
    .commands {
      CommandGroup(replacing: .newItem) {
        Button("New Side Chat…") {
          openWindow(id: "primary")
          workspace.creating = true
        }
        .keyboardShortcut("n")
        .disabled(!workspace.connected || !workspace.main.snapshot.sidechatsSupported)
      }
      CommandMenu("Conversation") {
        Button("Quick Switch…") {
          openWindow(id: "primary")
          workspace.switching = true
        }.keyboardShortcut("k")
        Divider()
        ForEach(Array(Workspace.pages.enumerated()), id: \.offset) { index, page in
          Button(page.title) {
            openWindow(id: "primary")
            workspace.destination = page.destination
          }.keyboardShortcut(KeyEquivalent(Character(String(index + 1))))
        }
        Divider()
        Button("Refresh Side Chats") { Task { await workspace.refreshSides() } }
          .keyboardShortcut("r")
          .disabled(!workspace.connected || !workspace.main.snapshot.sidechatsSupported)
      }
      #if DEBUG
        if let qa = workspace.qa {
          CommandMenu("Preview") { PreviewControls(data: qa) }
        }
      #endif
    }
    Settings {
      ConnectionSettings(workspace: workspace)
        .modifier(DesktopPreferences(workspace: workspace))
    }
  }
}
