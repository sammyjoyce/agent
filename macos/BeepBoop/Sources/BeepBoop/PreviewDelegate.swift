#if DEBUG
  import AppKit
  import SwiftUI

  @MainActor
  final class PreviewDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
      if PreviewData.launch?.output != nil { NSApp.setActivationPolicy(.prohibited) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
      guard let data = PreviewData.launch else { return }
      data.applyAppearance()
      guard let directory = data.output else { return }
      Task {
        do { try await capture(data, in: directory) } catch { NSLog("Preview capture failed") }
        NSApp.terminate(nil)
      }
    }

    func applicationWillTerminate(_ notification: Notification) { PreviewData.launch?.finish() }

    private func capture(_ data: PreviewData, in directory: URL) async throws {
      let pages: [(String, Destination)] = [
        ("main", .main), ("side", .side("side-0")), ("requests", .requests),
        ("work", .active), ("dreams", .dreams),
      ]
      for style in ["light", "dark", "accessible"] {
        data.dark = style == "dark"
        data.contrast = style == "accessible"
        data.reduceMotion = data.contrast
        data.opaque = data.contrast
        for width: CGFloat in [600, 1060] {
          for (name, destination) in pages {
            let workspace = Workspace(qa: data)
            workspace.destination = destination
            let view = DesktopView(workspace: workspace).modifier(
              DesktopPreferences(workspace: workspace))
            try await save(
              view, size: NSSize(width: width, height: 720),
              url: directory.appending(path: "\(style)-\(Int(width))-\(name).png"))
          }
        }
        let workspace = Workspace(qa: data)
        try await save(
          ConnectionSettings(workspace: workspace).modifier(
            DesktopPreferences(workspace: workspace)),
          size: NSSize(width: 480, height: 350),
          url: directory.appending(path: "\(style)-settings.png"))
      }
    }

    private func save(_ view: some View, size: NSSize, url: URL) async throws {
      let root = view.frame(width: size.width, height: size.height).background(
        Color(nsColor: .windowBackgroundColor))
      let host = NSHostingView(rootView: root)
      let window = NSWindow(
        contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless],
        backing: .buffered, defer: false)
      host.appearance = NSApp.appearance
      host.wantsLayer = true
      window.appearance = NSApp.appearance
      window.backgroundColor = .windowBackgroundColor
      window.isOpaque = true
      window.contentView = host
      host.layoutSubtreeIfNeeded()
      try await Task.sleep(for: .milliseconds(350))
      host.layoutSubtreeIfNeeded()
      guard let bitmap = host.bitmapImageRepForCachingDisplay(in: host.bounds) else {
        throw CocoaError(.fileWriteUnknown)
      }
      host.effectiveAppearance.performAsCurrentDrawingAppearance {
        host.cacheDisplay(in: host.bounds, to: bitmap)
      }
      guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CocoaError(.fileWriteUnknown)
      }
      try png.write(to: url, options: .withoutOverwriting)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
  }
#endif
