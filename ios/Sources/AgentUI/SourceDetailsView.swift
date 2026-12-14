import AgentCore
import SwiftUI

struct SourceDetailsView: View {
  let model: ChatModel
  var preferredLane: ProfileID?

  var body: some View {
    Form {
      let reports = model.sourceReports.sorted {
        $0.id == preferredLane && $1.id != preferredLane
      }
      if reports.allSatisfy(\.states.isEmpty) {
        ContentUnavailableView(
          "No source status", systemImage: "network",
          description: Text(
            model.multiple
              ? "Connect to a coordinator to check its sources."
              : "Connect to the coordinator to check sources."))
      }
      // Two coordinators can watch the same account, so each section names its coordinator.
      ForEach(reports) { report in
        let states = report.states.sorted {
          $0.coverage.diagnostic != nil && $1.coverage.diagnostic == nil
        }
        ForEach(states, id: \.source) { state in
          Section(
            model.multiple
              ? "\(model.name(report.id)) · \(state.displayName)" : state.displayName
          ) {
            details(state)
          }
        }
      }
    }
    .accessibilityIdentifier("sourceDetails")
    .navigationTitle("Sources")
  }

  @ViewBuilder private func details(_ state: SourceState) -> some View {
    LabeledContent("Account") {
      Text(verbatim: state.source.account).textSelection(.enabled)
    }
    if state.coverage.diagnostic != nil {
      LabeledContent("Status") {
        HStack(spacing: 6) {
          Image(systemName: "exclamationmark.triangle.fill").accessibilityHidden(true)
          Text(state.statusLabel)
        }
        .fontWeight(.medium).foregroundStyle(.attention)
      }
    } else {
      LabeledContent("Status", value: state.statusLabel)
    }
    LabeledContent("Last checked") {
      if let checked = state.lastChecked {
        Text(checked.formatted(date: .abbreviated, time: .standard))
      } else {
        Text("Not checked")
      }
    }
    LabeledContent("Last completed scan") {
      if let completed = state.lastCompleted {
        Text(completed.formatted(date: .abbreviated, time: .standard))
      } else {
        Text("Not recorded")
      }
    }
    if let progress = state.progress {
      LabeledContent("Scan progress", value: progress.summary)
      LabeledContent("Scan window") {
        Text(
          "\(progress.scanStart.formatted(date: .abbreviated, time: .omitted)) to \(progress.scanEnd.formatted(date: .abbreviated, time: .omitted))"
        )
      }
    }
    if let diagnostic = state.coverage.diagnostic {
      Text(verbatim: diagnostic).font(.callout).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}
