import AgentCore
import SwiftUI

struct WorkView: View {
  let workspace: Workspace
  let needsYou: Bool
  @State private var pending: ActiveWorkItem?
  @State private var dismissing = false
  private var snapshot: ChatSnapshot { workspace.main.snapshot }

  var body: some View {
    if snapshot.connection != .connected {
      ContentUnavailableView(snapshot.connection.label, systemImage: "network")
    } else if !snapshot.activeWorkSupported {
      ContentUnavailableView(
        "Active work unavailable", systemImage: "waveform.path.ecg",
        description: Text("Update the coordinator to view active work."))
    } else if let graph = snapshot.taskGraph {
      let items = graph.work.filter { !needsYou || $0.status == .waitingOwner }
      List {
        if items.isEmpty {
          ContentUnavailableView(
            needsYou ? "No requests" : "No active work", systemImage: "checkmark.circle")
        }
        ForEach(WorkGroup.allCases, id: \.self) { group in
          let rows = items.filter { WorkGroup($0) == group }
          if !rows.isEmpty {
            Section(group.rawValue) {
              ForEach(rows, id: \.id) { item in row(item) }
            }
          }
        }
        if graph.omitted > 0 || (graph.omittedWork ?? 0) > 0 {
          Text("The coordinator returned a partial list.").foregroundStyle(.secondary)
        }
      }
      .listStyle(.inset)
      .confirmationDialog(
        "Dismiss without replying?",
        isPresented: Binding(
          get: { pending != nil }, set: { if !$0 { pending = nil } }), presenting: pending
      ) { item in
        Button("Dismiss Request", role: .destructive) {
          dismissing = true
          Task {
            defer { dismissing = false }
            do { try await workspace.dismiss(item) } catch {
              workspace.alert = error.localizedDescription
            }
          }
        }
      } message: {
        Text($0.title)
      }
    } else {
      ProgressView("Loading work…")
    }
  }

  private func row(_ item: ActiveWorkItem) -> some View {
    VStack(alignment: .leading, spacing: 9) {
      Text(item.title).font(.headline).textSelection(.enabled)
      if let detail = item.detail { Text(detail).textSelection(.enabled) }
      if let time = item.ownerWait?.since ?? item.startedAt {
        Text(Date(timeIntervalSince1970: Double(time) / 1000), style: .relative).font(.caption)
          .foregroundStyle(.secondary)
      }
      ForEach(item.children ?? [], id: \.agentId) { child in
        Label(child.title, systemImage: "arrow.turn.down.right").foregroundStyle(.secondary)
        if let detail = child.detail { Text(detail).font(.callout).padding(.leading, 20) }
        HStack {
          if child.status == .waitingOwner {
            Button("Respond") { workspace.respond(to: item, child: child) }
          }
          if snapshot.workInspectionSupported {
            Button("Inspect") { Task { await workspace.inspect(item, child: child) } }
          }
        }.buttonStyle(.bordered).padding(.leading, 20)
      }
      HStack {
        if item.status == .waitingOwner {
          Button("Respond") { workspace.respond(to: item) }.buttonStyle(.borderedProminent)
          if item.ownerWait != nil && item.taskId != nil {
            Button("Dismiss…") { pending = item }.disabled(dismissing)
          }
        }
        if snapshot.workInspectionSupported {
          Button("Inspect") { Task { await workspace.inspect(item) } }
        }
      }.buttonStyle(.bordered)
    }.padding(.vertical, 10)
  }
}

enum WorkGroup: String, CaseIterable {
  case requests = "Needs You"
  case older = "Older Requests"
  case running = "Running"
  case waiting = "Waiting"
  init(_ item: ActiveWorkItem) {
    switch item.status {
    case .waitingOwner: self = item.ownerWait?.stale == true ? .older : .requests
    case .running: self = .running
    case .waitingExternal: self = .waiting
    }
  }
}
