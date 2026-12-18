#if DEBUG
  import AgentCore
  import AppKit
  import SwiftUI

  @MainActor @Observable
  final class PreviewData {
    static let launch: PreviewData? = {
      let env = ProcessInfo.processInfo.environment
      guard env["BEEP_BOOP_QA"] == "1" else { return nil }
      return PreviewData(output: env["BEEP_BOOP_SNAPSHOTS"].map { URL(filePath: $0) })
    }()

    let output: URL?
    let folder: URL
    let defaults: UserDefaults
    private let suite: String
    var dark = false { didSet { applyAppearance() } }
    var opaque = false
    var contrast = false { didSet { applyAppearance() } }
    var reduceMotion = false

    init(output: URL? = nil) {
      self.output = output
      suite = "sh.sammy.agent.macos.preview.\(UUID().uuidString)"
      folder = FileManager.default.temporaryDirectory.appending(path: suite)
      guard let defaults = UserDefaults(suiteName: suite) else {
        fatalError("Preview storage unavailable")
      }
      self.defaults = defaults
    }

    func finish() {
      defaults.removePersistentDomain(forName: suite)
      if FileManager.default.fileExists(atPath: folder.path) {
        do { try FileManager.default.removeItem(at: folder) } catch {
          NSLog("Could not remove preview files")
        }
      }
    }

    func applyAppearance() {
      let normal: NSAppearance.Name = dark ? .darkAqua : .aqua
      let strong: NSAppearance.Name =
        dark ? .accessibilityHighContrastDarkAqua : .accessibilityHighContrastAqua
      NSApp.appearance = NSAppearance(named: contrast ? strong : normal)
    }

    let mainMessages = [
      Message(.user, "Can you go through the field guide before I send it to the printer?"),
      Message(
        .assistant,
        "I checked all 24 pages. The map and species index are ready. Two details still need a decision:\n\n- The trailhead caption wraps onto a third line.\n- The last two illustrations use different scales."
      ),
      Message(
        .user, "Keep both illustrations at the same scale. What would you cut from the caption?"),
      Message(
        .assistant,
        "I'd keep the landmark and drop the distance. It's already marked on the map.\n\n**Proposed caption**\n\nFollow the creek to the footbridge, then take the path beside the cedar grove."
      ),
      Message(.user, "Save a proof with those edits.", delivery: .uncertain),
    ]

    private let now = Int(Date().timeIntervalSince1970 * 1000)
    var sides: [SidechatSummary] {
      ["Field guide", "Print proofs", "Trail survey"].enumerated().map { index, title in
        SidechatSummary(
          conversationId: "side-\(index)", createdAt: now, isolated: false,
          notifications: .inherit, pinned: index == 0, slug: "project-\(index)", title: title,
          updatedAt: now)
      }
    }

    func messages(for side: SidechatSummary) -> [Message] {
      [
        Message(.user, "What's left on the \(side.title.lowercased()) checklist?"),
        Message(
          .assistant,
          "The map labels are approved. I still need the final page size to set the margins."),
      ]
    }

    var work: [ActiveWorkItem] {
      [
        ActiveWorkItem(
          conversationId: "side-1",
          detail: "Should the foldout use the compact map or the full valley map?",
          id: "proof", isJob: false, ownerWait: .init(since: now - 300_000, stale: false),
          sidechatSlug: "project-1", startedAt: now - 600_000, status: .waitingOwner,
          taskId: "foldout", title: "Choose a map for the foldout"),
        ActiveWorkItem(
          conversationId: "side-0", detail: "Checking names against the index.",
          id: "guide", isJob: false, startedAt: now - 180_000, status: .running,
          taskId: "index", title: "Check the species list"),
        ActiveWorkItem(
          conversationId: "side-2", detail: "Waiting for the next scheduled survey export.",
          id: "trail", isJob: true, startedAt: now - 120_000, status: .waitingExternal,
          title: "Refresh trail distances"),
      ]
    }

    var dreams: NativeEventDreamsList {
      .init(
        pendingCount: 1,
        runs: [
          .init(
            coverageComplete: true, outcomeLabel: "proposal", proposalStatus: .pending,
            run: "print-review", windowEndMs: now - 3_600_000, windowStartMs: now - 86_400_000),
          .init(
            coverageComplete: true, outcomeLabel: "quiet", run: "review",
            windowEndMs: now - 90_000_000, windowStartMs: now - 172_800_000),
        ])
    }

    func report(_ run: String) throws -> DreamsRunDetail {
      guard let summary = dreams.runs.first(where: { $0.run == run }) else {
        throw DesktopError.changed
      }
      let proposal = summary.proposalStatus == .pending
      return DreamsRunDetail(
        attemptsUsed: 1, baseRevision: "preview", canApply: false,
        checks: [], citedEvidence: [], coverageComplete: true,
        files: proposal ? ["Print notes.md"] : [],
        gaps: [], outcomeLabel: summary.outcomeLabel,
        patch: proposal
          ? "@@ -1 +1 @@\n- Check the final proof.\n+ Check that captions fit on two lines before exporting."
          : nil,
        proposalStatus: summary.proposalStatus,
        rationaleOrNote: proposal
          ? "Keep captions short enough to fit beside the trail map." : "No changes proposed.",
        receiptsCount: 2, run: run, summariesCapturedAtMs: now, summariesCount: 4,
        windowEndMs: summary.windowEndMs, windowStartMs: summary.windowStartMs)
    }
  }

  struct PreviewControls: View {
    @Bindable var data: PreviewData
    var body: some View {
      Toggle("Dark Appearance", isOn: $data.dark)
      Toggle("Increase Contrast", isOn: $data.contrast)
      Toggle("Reduce Transparency", isOn: $data.opaque)
      Toggle("Reduce Motion", isOn: $data.reduceMotion)
    }
  }
#endif
