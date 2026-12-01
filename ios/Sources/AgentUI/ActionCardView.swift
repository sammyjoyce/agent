import AgentCore
import SwiftUI

/// An action card under its notice: what the action is, where it stands, and the decisions its
/// state allows. A tap decides it at once, with no model turn; the coordinator answers with the
/// card's new state, and every other device merges the same update.
struct ActionCardView: View {
  let card: ActionCard
  /// Nil where no decision can be sent from here, such as a saved conversation being inspected.
  let resolve: ((ActionDecision) async throws -> Void)?
  @State private var deciding: ActionDecision?
  @State private var failure: String?
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      header
      VStack(alignment: .leading, spacing: 6) {
        ScrollView(.horizontal) {
          Text(card.summary).font(.system(.callout, design: .monospaced))
            .fixedSize(horizontal: true, vertical: false).textSelection(.enabled)
        }
        .padding(10)
        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
        status
      }
      .padding(.horizontal, 12).padding(.bottom, 10)
      Divider()
      footer.padding(.horizontal, 12).padding(.vertical, 8)
      if let failure {
        Text(failure).font(.caption).foregroundStyle(.red)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 12).padding(.bottom, 8)
          .accessibilityIdentifier("actionCardFailure:\(card.auditId)")
      }
    }
    .background(.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(.quaternary)
    )
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("actionCard:\(card.auditId)")
  }

  private var header: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(card.title).font(.subheadline.weight(.semibold))
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 8)
      Text(card.actionKind.label).font(.caption.monospaced()).foregroundStyle(.secondary)
    }
    .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 6)
  }

  private var status: some View {
    let parts = [card.host, card.deliveryStatus, card.rateBudget].compactMap { $0 }
    return Label {
      Text(([card.state.label] + parts).joined(separator: " · "))
        .fixedSize(horizontal: false, vertical: true)
    } icon: {
      Image(systemName: card.state.symbol)
    }
    .font(.caption.weight(.medium)).foregroundStyle(card.state.tint)
    .accessibilityIdentifier("actionCardState:\(card.auditId)")
  }

  @ViewBuilder private var footer: some View {
    let layout =
      typeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8))
      : AnyLayout(HStackLayout(spacing: 8))
    layout {
      Text(card.auditId).font(.caption2.monospaced()).foregroundStyle(.tertiary)
        .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
      if !typeSize.isAccessibilitySize { Spacer(minLength: 8) }
      if let resolve, !card.decisions.isEmpty {
        HStack(spacing: 8) {
          ForEach(card.decisions, id: \.self) { decision in
            decisionButton(decision, resolve: resolve)
          }
        }
      } else if let label = card.reversal.label {
        Text(label).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
      }
    }
  }

  private func decisionButton(
    _ decision: ActionDecision, resolve: @escaping (ActionDecision) async throws -> Void
  ) -> some View {
    Button {
      guard deciding == nil else { return }
      deciding = decision
      failure = nil
      Task {
        do { try await resolve(decision) } catch is CancellationError {} catch {
          failure = "Not decided: \(error.localizedDescription)"
        }
        deciding = nil
      }
    } label: {
      HStack(spacing: 4) {
        if deciding == decision { ProgressView().controlSize(.mini) }
        Text(decision.label)
      }
      .font(.callout.weight(.semibold))
      .padding(.horizontal, 12).frame(minHeight: 44)
      .foregroundStyle(decision.goesAhead ? AnyShapeStyle(.background) : AnyShapeStyle(.primary))
      .background(
        decision.goesAhead ? AnyShapeStyle(.primary) : AnyShapeStyle(.quaternary.opacity(0.6)),
        in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    .buttonStyle(.plain)
    .disabled(deciding != nil)
    .accessibilityIdentifier("actionCard:\(decision.rawValue):\(card.auditId)")
    .accessibilityHint(decision.hint)
  }
}

extension ActionKind {
  var label: String {
    switch self {
    case .humanlayerApproval: "humanlayer approval"
    }
  }
}

extension ActionCardState {
  var label: String {
    switch self {
    case .paused: "Waiting on you"
    case .queuedForOrion: "Queued for Orion, runs when awake"
    case .executing: "In progress"
    case .completed: "Done"
    case .undone: "Undone"
    case .cancelled: "Not done"
    case .failed: "Failed"
    }
  }
  var symbol: String {
    switch self {
    case .paused: "hand.raised"
    case .queuedForOrion: "moon.zzz"
    case .executing: "ellipsis.circle"
    case .completed: "checkmark.circle"
    case .undone: "arrow.uturn.backward.circle"
    case .cancelled: "xmark.circle"
    case .failed: "exclamationmark.triangle"
    }
  }
  var tint: Color {
    switch self {
    case .paused, .queuedForOrion: .orange
    case .completed: .green
    case .failed: .red
    case .executing, .undone, .cancelled: .secondary
    }
  }
}

extension ActionDecision {
  var label: String {
    switch self {
    case .approve: "Approve"
    case .deny: "Deny"
    case .confirm: "Confirm"
    case .cancel: "Cancel"
    case .undo: "Undo"
    }
  }
  /// Approve and Confirm let the action go ahead, and are drawn as the primary button.
  var goesAhead: Bool { self == .approve || self == .confirm }
  var hint: String {
    switch self {
    case .approve: "Lets the action run now. No message is sent to the assistant."
    case .deny: "Stops the action. The coding agent is told it was denied."
    case .confirm: "Carries out the action now."
    case .cancel: "Drops the action without carrying it out."
    case .undo: "Reverses the action."
    }
  }
}

extension ReversalKind {
  /// What a completed card's footer says about undoing it.
  var label: String? {
    switch self {
    case .undo(let undo): undo.label
    case .retract(let retract): "\(retract.label) (\(retract.caveat))"
    case .noUndo: "No undo"
    }
  }
}
