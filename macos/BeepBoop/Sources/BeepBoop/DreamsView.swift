import AgentCore
import SwiftUI

struct DreamsView: View {
  let workspace: Workspace
  @State private var list: NativeEventDreamsList?
  @State private var selected: String?
  @State private var report: DreamsRunDetail?
  @State private var failure: String?
  @State private var receipt: String?
  @State private var confirming = false
  @State private var applying = false
  @State private var refresh = UUID()

  private var ready: Bool { workspace.connected && workspace.main.snapshot.dreamsSupported }

  var body: some View {
    VStack(spacing: 0) {
      if !ready {
        ContentUnavailableView(
          "Dreams unavailable", systemImage: "moon.stars",
          description: Text(
            workspace.connected
              ? "Update the coordinator to review dreams." : "Connect to review dreams."))
      } else {
        HStack {
          if let list, !list.runs.isEmpty {
            Picker("Review", selection: $selected) {
              ForEach(list.runs, id: \.run) { run in
                let date = Date(timeIntervalSince1970: Double(run.windowEndMs) / 1000)
                Text(
                  "\(date.formatted(date: .abbreviated, time: .shortened)) · \(run.proposalStatus == .pending ? "Pending" : run.outcomeLabel)"
                )
                .tag(Optional(run.run))
              }
            }
          }
          Spacer()
          Button("Refresh", systemImage: "arrow.clockwise") { refresh = UUID() }
            .labelStyle(.iconOnly).help("Refresh Dreams")
        }.disabled(applying).padding()
        Divider()
        if let failure {
          Label(failure, systemImage: "exclamationmark.triangle").padding().textSelection(.enabled)
        }
        if let receipt {
          Label(receipt, systemImage: "checkmark.circle").padding().textSelection(.enabled)
        }
        if let report, report.run == selected {
          review(report)
        } else if list?.runs.isEmpty == true {
          ContentUnavailableView("No dreams yet", systemImage: "moon")
        } else if failure == nil {
          ProgressView("Loading dreams…").frame(maxHeight: .infinity)
        } else {
          Spacer()
        }
      }
    }
    .task(id: LoadKey(revision: workspace.revision, refresh: refresh, ready: ready)) {
      list = nil
      selected = nil
      report = nil
      failure = nil
      receipt = nil
      guard ready else { return }
      do {
        let fetched = try await workspace.dreamsList()
        guard !Task.isCancelled else { return }
        list = fetched
        selected =
          fetched.runs.first(where: { $0.proposalStatus == .pending })?.run
          ?? fetched.runs.first?.run
      } catch { if !Task.isCancelled { failure = error.localizedDescription } }
    }
    .task(id: Selection(run: selected, refresh: refresh, revision: workspace.revision)) {
      report = nil
      confirming = false
      guard let selected, ready, list != nil else { return }
      failure = nil
      receipt = nil
      do {
        let fetched = try await workspace.dreamsShow(selected)
        guard !Task.isCancelled else { return }
        guard fetched.run == selected else { throw DesktopError.changed }
        report = fetched
      } catch { if !Task.isCancelled { failure = error.localizedDescription } }
    }
  }

  private struct LoadKey: Equatable {
    let revision: UUID
    let refresh: UUID
    let ready: Bool
  }
  private struct Selection: Equatable {
    let run: String?
    let refresh: UUID
    let revision: UUID
  }

  private func review(_ detail: DreamsRunDetail) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        Text(detail.proposalStatus == .pending ? "Proposed change" : detail.outcomeLabel)
          .font(.title2.bold())
        if let rationale = detail.rationaleOrNote { Text(rationale) }
        if let status = detail.statusDetail { Text(status).foregroundStyle(.secondary) }
        if !detail.coverageComplete {
          Label("Incomplete coverage", systemImage: "exclamationmark.triangle")
        }
        ForEach(detail.gaps.indices, id: \.self) { Text(detail.gaps[$0]) }
        if !detail.files.isEmpty {
          Text(detail.files.joined(separator: "\n")).font(.system(.callout, design: .monospaced))
        }
        if let patch = detail.patch {
          ScrollView(.horizontal) {
            Text(patch).font(.system(.callout, design: .monospaced)).fixedSize().padding()
          }.background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
        }
        ForEach(detail.checks.indices, id: \.self) { index in
          let check = detail.checks[index]
          DisclosureGroup {
            Text(check.output).font(.system(.callout, design: .monospaced))
          } label: {
            Label(
              "\(check.name) · \(check.verdict)",
              systemImage: check.passed ? "checkmark.circle" : "exclamationmark.triangle")
          }
        }
        ForEach(detail.citedEvidence, id: \.id) { evidence in
          DisclosureGroup(evidence.title ?? evidence.kind) { Text(evidence.body) }
        }
        DisclosureGroup("Review details") {
          VStack(alignment: .leading) {
            Text("Base revision: \(detail.baseRevision)")
            if let digest = detail.outcomeSha256 { Text("Outcome: \(digest)") }
            if let digest = detail.patchSha256 { Text("Patch: \(digest)") }
          }.font(.system(.caption, design: .monospaced))
        }
        if let run = selected,
          let digest = Self.eligibleApprovalDigest(for: detail, expectedRun: run), receipt == nil
        {
          Button(applying ? "Applying…" : "Apply Proposal…") { confirming = true }
            .buttonStyle(.borderedProminent).disabled(applying)
            .confirmationDialog("Apply the reviewed patch?", isPresented: $confirming) {
              Button("Apply Proposal") { apply(run: run, digest: digest) }
            } message: {
              Text("This will change \(detail.files.count) files on the coordinator.")
            }
        }
      }
      .frame(maxWidth: 720, alignment: .leading).padding(24).textSelection(.enabled)
    }.id(detail.run)
  }

  private func apply(run: String, digest: String) {
    guard !applying, let report, selected == run,
      Self.eligibleApprovalDigest(for: report, expectedRun: run) == digest
    else { return }
    applying = true
    failure = nil
    let revision = workspace.revision
    Task {
      defer { applying = false }
      do {
        guard revision == workspace.revision else { return }
        let result = try await workspace.dreamsApply(run: run, approve: digest)
        guard revision == workspace.revision, selected == run else { return }
        guard result.run == run else { throw DesktopError.changed }
        receipt =
          result.alreadyApplied
          ? "Previously applied: \(result.commit)" : "Applied: \(result.commit)"
        self.report?.proposalStatus = .applied
        self.report?.canApply = false
        if let index = list?.runs.firstIndex(where: { $0.run == run }) {
          list?.runs[index].proposalStatus = .applied
        }
      } catch {
        if revision == workspace.revision && selected == run {
          failure = error.localizedDescription
        }
      }
    }
  }

  nonisolated static func eligibleApprovalDigest(for detail: DreamsRunDetail, expectedRun: String)
    -> String?
  {
    guard detail.run == expectedRun, detail.canApply, detail.proposalStatus == .pending,
      let digest = detail.outcomeSha256,
      !digest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    return digest
  }
}
