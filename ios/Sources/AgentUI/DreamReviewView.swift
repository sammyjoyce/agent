import AgentCore
import SwiftUI

struct DreamReviewView: View {
  let model: ChatModel
  let ref: DreamRef

  private enum Phase: Equatable {
    case loading
    case loaded(DreamsRunDetail)
    case failed(String)
  }

  private enum Decision: Equatable {
    case undecided, confirming, applying
    case applied(String)
    case failed(title: String, message: String)
  }

  @State private var phase = Phase.loading
  @State private var decision = Decision.undecided
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    List {
      switch phase {
      case .loading:
        ProgressView("Reading this dream")
      case .failed(let message):
        WorkDiagnosticText(message, identifier: "dreamReadError")
        Button("Try again") {
          phase = .loading
          Task { await load() }
        }
      case .loaded(let detail):
        DreamReviewSections(
          detail: detail, state: state(of: detail),
          coordinator: model.multiple ? model.name(ref.lane) : nil)
      }
    }
    .navigationTitle(title)
    #if os(iOS)
      .navigationBarTitleDisplayMode(.inline)
    #endif
    .pinnedBottomBar { actionBar.padding(.horizontal, 16).padding(.vertical, 10) }
    .confirmationDialog("Apply this dream?", isPresented: confirming, titleVisibility: .visible) {
      Button("Apply") {
        guard let pending else { return }
        Task { await apply(pending.digest) }
      }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(
        DreamsCopy.applyPrompt(
          files: pending?.detail.files ?? [],
          coordinator: model.multiple ? model.name(ref.lane) : "your coordinator"))
    }
    .alert(failureTitle, isPresented: showsFailure) {
      Button("OK") {}
    } message: {
      if case .failed(_, let message) = decision { Text(message) }
    }
    .sensoryFeedback(trigger: decision) { _, decision in
      switch decision {
      case .applied: .success
      case .failed: .error
      case .undecided, .confirming, .applying: nil
      }
    }
    .task { await load() }
  }

  private var title: String {
    let ended =
      if case .loaded(let detail) = phase {
        detail.windowEndMs
      } else {
        model.dreamEntries.first { $0.ref == ref }?.summary.windowEndMs
      }
    return ended.map { DreamsCopy.night(endingAtMs: $0) } ?? "Dream"
  }

  private var pending: (detail: DreamsRunDetail, digest: String)? {
    guard case .loaded(let detail) = phase, detail.run == ref.run, detail.canApply,
      detail.proposalStatus == .pending, let digest = detail.outcomeSha256
    else { return nil }
    return (detail, digest)
  }

  private var confirming: Binding<Bool> {
    Binding(
      get: { decision == .confirming },
      set: { shown in if !shown, decision == .confirming { decision = .undecided } })
  }

  private var failureTitle: String {
    if case .failed(let title, _) = decision { title } else { "" }
  }

  private var showsFailure: Binding<Bool> {
    Binding(
      get: { if case .failed = decision { true } else { false } },
      set: { shown in if !shown { decision = .undecided } })
  }

  @ViewBuilder private var actionBar: some View {
    if case .applied(let message) = decision {
      DreamReceipt(message: message)
        .transition(reduceMotion ? .identity : DreamsMotion.receiptEntrance)
    } else if let pending {
      DreamDecisionBar(
        canDismiss: state(of: pending.detail) == .toReview, applying: decision == .applying,
        apply: { decision = .confirming },
        dismiss: {
          model.dreams.dismiss(ref)
          dismiss()
        })
    }
  }

  private func state(of detail: DreamsRunDetail) -> DreamReviewState {
    DreamReviewState(
      status: detail.proposalStatus, outcomeLabel: detail.outcomeLabel,
      dismissed: model.dreams.isDismissed(ref))
  }

  private func load() async {
    do {
      let detail = try await model.dreamsShow(ref.run, lane: ref.lane)
      guard detail.run == ref.run else { throw ConnectionError.incompleteFrame }
      model.dreams.update(ref, status: detail.proposalStatus)
      phase = .loaded(detail)
    } catch is CancellationError {
      return
    } catch {
      phase = .failed(error.localizedDescription)
    }
  }

  private func showReceipt(_ message: String) {
    withAnimation(reduceMotion ? nil : DreamsMotion.receipt) { decision = .applied(message) }
    AccessibilityNotification.Announcement(message).post()
  }

  private func apply(_ digest: String) async {
    decision = .applying
    do {
      let result = try await model.applyDream(ref, approving: digest)
      if case .loaded(var detail) = phase {
        detail.proposalStatus = .applied
        detail.canApply = false
        detail.statusDetail = nil
        phase = .loaded(detail)
      }
      showReceipt(DreamReceipt.sentence(result))
    } catch {
      // The coordinator may have committed before the connection broke.
      await load()
      if case .loaded(let detail) = phase, detail.proposalStatus == .applied {
        showReceipt(detail.statusDetail ?? "Applied")
      } else {
        let title =
          error is CoordinatorRejection
          ? "Couldn’t apply this dream" : "Couldn’t confirm the result"
        decision = .failed(title: title, message: error.localizedDescription)
      }
    }
    await model.refreshDreams(on: ref.lane)
  }
}

private struct DreamDecisionBar: View {
  let canDismiss: Bool
  let applying: Bool
  let apply: () -> Void
  let dismiss: () -> Void
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    Group {
      if typeSize.isAccessibilitySize {
        VStack(spacing: 10) {
          applyButton
          if canDismiss { dismissButton(stretches: true) }
        }
      } else {
        HStack(spacing: 12) {
          if canDismiss { dismissButton(stretches: false) }
          applyButton
        }
      }
    }
    .disabled(applying)
  }

  private var applyButton: some View {
    Button(action: apply) {
      HStack(spacing: 8) {
        if applying { ProgressView() }
        Text(applying ? "Applying…" : "Apply").fontWeight(.semibold)
      }
      .frame(maxWidth: .infinity)
    }
    .mainActionButtonStyle().buttonBorderShape(.capsule).controlSize(.large)
    .accessibilityHint("Asks before it commits the changes")
    .accessibilityIdentifier("dreamsApplyButton")
  }

  private func dismissButton(stretches: Bool) -> some View {
    Button(action: dismiss) {
      Text("Dismiss").frame(maxWidth: stretches ? .infinity : nil)
    }
    .glassButtonStyle().buttonBorderShape(.capsule).controlSize(.large)
    .accessibilityHint(
      "Takes this dream off your review list on this iPhone. You can still apply it later."
    )
    .accessibilityIdentifier("dreamsDismissButton")
  }
}

private struct DreamReceipt: View {
  let message: String

  static func sentence(_ result: NativeEventDreamsApplied) -> String {
    let commit = result.commit.prefix(12)
    return result.alreadyApplied
      ? "Already applied as commit \(commit)" : "Applied as commit \(commit)"
  }

  var body: some View {
    Label {
      Text(message).fontWeight(.semibold)
    } icon: {
      Image(systemName: "checkmark.circle.fill").foregroundStyle(.green).accessibilityHidden(true)
    }
    .font(.subheadline)
    .padding(.horizontal, 16).padding(.vertical, 14)
    .frame(maxWidth: .infinity)
    .glassSurface(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("dreamsApplyReceipt")
  }
}

private struct DreamReviewSections: View {
  let detail: DreamsRunDetail
  let state: DreamReviewState
  let coordinator: String?

  private var proposes: Bool { !detail.files.isEmpty || detail.patch != nil }

  var body: some View {
    summary
    rationale
    changes
    evidence
    checks
    coverage
    technicalDetails
  }

  private var summary: some View {
    Section {
      VStack(alignment: .leading, spacing: 6) {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
          Image(systemName: state.symbol)
            .controlGlyph(.title3).foregroundStyle(state.symbolStyle)
            .accessibilityHidden(true)
          Text(state.title).font(.title3.weight(.semibold))
        }
        if let status = detail.statusDetail, status != "Ready for confirmation and apply." {
          Text(status).font(.subheadline).foregroundStyle(.supportingText)
        }
        if !detail.coverageComplete {
          Text("Coverage has gaps").font(.subheadline).foregroundStyle(.supportingText)
        }
        Text(
          "Covers \(DreamsCopy.moment(detail.windowStartMs)) to "
            + DreamsCopy.moment(detail.windowEndMs) + (coordinator.map { " on \($0)" } ?? "")
        )
        .font(.footnote).foregroundStyle(.supportingText)
      }
      .padding(.vertical, 4)
      .accessibilityElement(children: .combine)
      .accessibilityIdentifier("dreamsReviewSummary")
    }
  }

  @ViewBuilder private var rationale: some View {
    if let note = detail.rationaleOrNote, !note.isEmpty {
      Section {
        Text(note).font(.callout).textSelection(.enabled)
          .padding(.leading, 12)
          .overlay(alignment: .leading) { Capsule().fill(.secondary).frame(width: 3) }
          .padding(.vertical, 2)
      } header: {
        Text(proposes ? "Why" : "Note")
      } footer: {
        Text(
          proposes
            ? "Written by the model. Read the changes before you apply them."
            : "Written by the model.")
      }
    }
  }

  @ViewBuilder private var changes: some View {
    if proposes {
      Section(
        detail.files.isEmpty ? "Changes" : "Changes (\(DreamsCopy.files(detail.files.count)))"
      ) {
        ForEach(detail.files, id: \.self) { file in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "doc.text").foregroundStyle(.secondary).accessibilityHidden(true)
            Text(verbatim: file).font(.footnote.monospaced()).textSelection(.enabled)
          }
        }
        if let patch = detail.patch {
          DreamDiffView(patch: patch)
            .listRowInsets(EdgeInsets())
        }
      }
    }
  }

  @ViewBuilder private var evidence: some View {
    if !detail.citedEvidence.isEmpty {
      Section("Evidence (\(detail.citedEvidence.count))") {
        ForEach(detail.citedEvidence, id: \.id) { item in
          VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              TagLabel(item.kind.capitalized)
              if let title = item.title, !title.isEmpty {
                Text(title).font(.subheadline.weight(.medium))
              }
            }
            ExpandableText(text: item.body, font: .footnote)
            Text(verbatim: item.id).font(.caption2.monospaced()).foregroundStyle(.secondary)
          }
          .padding(.vertical, 2)
        }
      }
    }
  }

  @ViewBuilder private var checks: some View {
    if !detail.checks.isEmpty {
      let failed = detail.checks.count { !$0.passed }
      Section(
        failed == 0 ? "Checks (\(detail.checks.count) passed)" : "Checks (\(failed) failed)"
      ) {
        ForEach(Array(detail.checks.enumerated()), id: \.offset) { _, check in
          VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
              Image(systemName: check.passed ? "checkmark.circle.fill" : "xmark.octagon.fill")
                .foregroundStyle(check.passed ? .green : .red)
                .accessibilityLabel(check.passed ? "Passed" : "Failed")
              VStack(alignment: .leading, spacing: 2) {
                Text(check.name).font(.subheadline.weight(.medium))
                Text("\(DreamsCopy.checkPhase(check.phase)) · \(check.verdict)")
                  .font(.caption).foregroundStyle(.supportingText)
              }
            }
            if !check.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              ExpandableText(text: check.output, font: .caption.monospaced())
            }
          }
          .padding(.vertical, 2)
        }
      }
    }
  }

  private var coverage: some View {
    Section {
      LabeledContent(
        "Activity covered",
        value: detail.coverageComplete
          ? "Complete" : detail.gaps.count == 1 ? "1 gap" : "\(detail.gaps.count) gaps")
      LabeledContent("Receipts read", value: "\(detail.receiptsCount)")
      LabeledContent("Task summaries", value: "\(detail.summariesCount)")
      ForEach(Array(detail.gaps.enumerated()), id: \.offset) { _, gap in
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Image(systemName: "exclamationmark.triangle").foregroundStyle(.attention)
            .accessibilityHidden(true)
          Text(gap).font(.footnote).textSelection(.enabled)
        }
      }
    } header: {
      Text("Coverage")
    } footer: {
      if !detail.gaps.isEmpty {
        Text("A gap means some activity was not reviewed. It does not block applying.")
      }
    }
  }

  private var technicalDetails: some View {
    Section {
      DisclosureGroup("Technical details") {
        digest("Run", detail.run)
        LabeledContent("Outcome", value: detail.outcomeLabel)
        LabeledContent("Base", value: String(detail.baseRevision.prefix(12)))
        LabeledContent("Attempts", value: "\(detail.attemptsUsed)")
        if let sha = detail.outcomeSha256 { digest("Outcome digest", sha) }
        if let sha = detail.patchSha256 { digest("Patch digest", sha) }
      }
      .accessibilityIdentifier("dreamsTechnicalDetails")
    }
  }

  private func digest(_ label: String, _ value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label).font(.caption).foregroundStyle(.supportingText)
      Text(verbatim: value).font(.caption.monospaced()).textSelection(.enabled)
    }
    .accessibilityElement(children: .combine)
  }
}

private struct ExpandableText: View {
  let text: String
  let font: Font
  @State private var expanded = false

  private static let collapsedLines = 4
  private static let longAtCharacters = 240

  private var long: Bool {
    text.count > Self.longAtCharacters
      || text.count(where: \.isNewline) >= Self.collapsedLines
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(text).font(font).foregroundStyle(.supportingText)
        .lineLimit(long && !expanded ? Self.collapsedLines : nil)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
      if long {
        Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
          .font(.footnote.weight(.medium)).buttonStyle(.borderless)
          .frame(minHeight: 44, alignment: .leading).contentShape(Rectangle())
      }
    }
  }
}

struct DreamDiffView: View {
  let patch: String

  static let maximumStyledPatchLines = 800

  var body: some View {
    if patch.lazy.filter(\.isNewline).dropFirst(Self.maximumStyledPatchLines).first != nil {
      Text(patch).font(.caption.monospaced()).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
    } else {
      VStack(alignment: .leading, spacing: 0) {
        ForEach(UnifiedDiff.lines(patch)) { DiffLineRow(line: $0) }
      }
      .padding(.vertical, 6)
    }
  }
}

private struct DiffLineRow: View {
  let line: DiffLine
  @ScaledMetric(relativeTo: .caption) private var signWidth: CGFloat = 10
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      if let sign {
        Text(verbatim: sign).fontWeight(.semibold).frame(width: signWidth)
      }
      Text(verbatim: line.text.isEmpty ? " " : line.text)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .font(.caption.monospaced())
    .foregroundStyle(sign == nil ? AnyShapeStyle(.secondary) : AnyShapeStyle(.primary))
    .padding(.horizontal, 12).padding(.vertical, 3)
    .padding(.top, line.kind == .hunk ? 6 : 0)
    .background(tint)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(spoken)
  }

  private var sign: String? {
    switch line.kind {
    case .added: "+"
    case .removed: "\u{2212}"
    case .context: " "
    case .hunk, .meta: nil
    }
  }

  private var tint: Color {
    let strength = contrast == .increased ? 0.3 : 0.16
    return switch line.kind {
    case .added: .green.opacity(strength)
    case .removed: .red.opacity(strength)
    case .context, .hunk, .meta: .clear
    }
  }

  private var spoken: String {
    switch line.kind {
    case .added: "Added: \(line.text)"
    case .removed: "Removed: \(line.text)"
    case .context: "Unchanged: \(line.text)"
    case .hunk: "Next part of the patch"
    case .meta: line.text
    }
  }
}
