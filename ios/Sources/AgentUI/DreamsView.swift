import AgentCore
import SwiftUI

// Dreams motion storyboard
// Chat: fade the line in or out and roll changed digits with ChatMotion.context.
// Confirm: show progress in place. On success, lift and fade in the receipt.
// Refusal: give error feedback and show the reason. Dismiss: pop to the list.
// Reduce Motion skips the transitions, not the haptics.
@MainActor enum DreamsMotion {
  static let receipt = Animation.spring(duration: 0.32, bounce: 0.12)
  static let receiptRise: CGFloat = 6
  static var receiptEntrance: AnyTransition {
    .offset(y: receiptRise).combined(with: .opacity)
  }
}

struct DreamsStrip: View {
  let count: Int
  let action: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: DreamReviewState.toReview.symbol)
          .controlGlyph(.body).foregroundStyle(.attention).frame(width: 24)
          .accessibilityHidden(true)
        Text(DreamsCopy.toReview(count)).fontWeight(.semibold).foregroundStyle(.attention)
          .multilineTextAlignment(.leading)
          .contentTransition(reduceMotion ? .identity : .numericText())
          .animation(reduceMotion ? nil : ChatMotion.context, value: count)
        Spacer(minLength: 4)
        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(.tertiary)
          .accessibilityHidden(true)
      }
      .statusLine()
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityHint(count == 1 ? "Opens the proposal" : "Opens Dreams")
    .accessibilityIdentifier("dreamsStrip")
  }
}

struct DreamsLink: View {
  let model: ChatModel

  var body: some View {
    if !model.dreamLanes.isEmpty {
      let count = model.dreamsToReview.count
      NavigationLink {
        DreamsView(model: model)
      } label: {
        if count > 0 {
          LabeledContent("Dreams") {
            Text("\(count) to review")
              .font(.subheadline.weight(.semibold).monospacedDigit())
              .foregroundStyle(.attention)
          }
        } else {
          Text("Dreams")
        }
      }
      .accessibilityIdentifier("dreamsLink")
    }
  }
}

private struct DreamsReload: Equatable {
  let refresh: UUID
  let sessions: [DreamSession]
}

struct DreamsView: View {
  let model: ChatModel
  @State private var refresh = UUID()
  @State private var reading = false

  var body: some View {
    let lanes = model.dreamLanes
    let entries = model.dreamEntries
    let waiting = entries.filter { $0.state == .toReview }
    let earlier = entries.filter { $0.state != .toReview }
    let complete = lanes.allSatisfy { model.dreams.load(of: $0) == .loaded }
    List {
      ForEach(lanes, id: \.self) { lane in
        if case .failed(let message) = model.dreams.load(of: lane) {
          WorkDiagnosticText(
            model.multiple ? "\(model.name(lane)): \(message)" : message,
            identifier: "dreamsReadError")
        }
      }
      if lanes.isEmpty {
        ContentUnavailableView(
          "Dreams are not available", systemImage: "moon.zzz",
          description: Text("This page reads again when a coordinator that runs Dreams connects."))
      } else if !entries.isEmpty {
        if waiting.isEmpty && complete {
          DreamsCaughtUp()
        } else if !waiting.isEmpty {
          Section("To review (\(waiting.count))") { rows(waiting) }
        }
        if !earlier.isEmpty {
          Section("Earlier") { rows(earlier) }
        }
      } else if lanes.contains(where: { model.dreams.load(of: $0) == .loading }) {
        ProgressView("Reading dreams")
      } else if complete {
        ContentUnavailableView(
          "No dreams yet", systemImage: "moon.stars",
          description: Text(
            "Each night your coordinator reviews the day's work. Anything it proposes to change "
              + "appears here for you to approve."))
      }
    }
    .navigationTitle("Dreams")
    .toolbar {
      ToolbarItem(placement: .primaryAction) {
        Button("Refresh", systemImage: "arrow.clockwise") { refresh = UUID() }
          .disabled(reading).accessibilityIdentifier("refreshDreams")
      }
    }
    .task(id: DreamsReload(refresh: refresh, sessions: model.dreamSessions)) { await read() }
    .refreshable { await read() }
  }

  private func rows(_ entries: [DreamEntry]) -> some View {
    let byDate = Dictionary(grouping: entries) {
      DreamsCopy.night(endingAtMs: $0.summary.windowEndMs)
    }
    return ForEach(entries) { entry in
      let end = entry.summary.windowEndMs
      let date = DreamsCopy.night(endingAtMs: end)
      NavigationLink {
        LaneScreen(model: model, lane: entry.ref.lane) {
          DreamReviewView(model: model, ref: entry.ref)
        }
      } label: {
        DreamRow(
          entry: entry, title: byDate[date]?.count == 1 ? date : DreamsCopy.moment(end),
          coordinator: model.multiple ? model.name(entry.ref.lane) : nil)
      }
      .accessibilityIdentifier(
        model.multiple
          ? "dreamsRunRow:\(entry.ref.lane):\(entry.ref.run)" : "dreamsRunRow:\(entry.ref.run)")
    }
  }

  private func read() async {
    reading = true
    defer { reading = false }
    await model.refreshDreams()
  }
}

private struct DreamsCaughtUp: View {
  var body: some View {
    Section {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        Image(systemName: "checkmark.circle")
          .controlGlyph(.body).foregroundStyle(.secondary).frame(width: 24)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 3) {
          Text("All caught up").font(.headline)
          Text("New proposals appear here after each nightly run.")
            .font(.subheadline).foregroundStyle(.supportingText)
        }
      }
      .padding(.vertical, 2)
      .accessibilityElement(children: .combine)
      .accessibilityIdentifier("dreamsCaughtUp")
    }
  }
}

private struct DreamRow: View {
  let entry: DreamEntry
  let title: String
  let coordinator: String?

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Image(systemName: entry.state.symbol)
        .controlGlyph(.body).foregroundStyle(entry.state.symbolStyle).frame(width: 24)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        Text(title).font(.headline)
        Text([entry.state.title, coordinator].compactMap { $0 }.joined(separator: " · "))
          .font(.subheadline)
          .foregroundStyle(
            entry.state == .toReview ? AnyShapeStyle(.attention) : AnyShapeStyle(.supportingText))
        if !entry.summary.coverageComplete {
          Text("Coverage has gaps").font(.footnote).foregroundStyle(.supportingText)
        }
      }
    }
    .padding(.vertical, 2)
    .accessibilityElement(children: .combine)
  }
}
