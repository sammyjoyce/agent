import AgentCore
import SwiftUI

struct ConnectionSettings: View {
  let workspace: Workspace
  @State private var host = ""
  @State private var port = "43187"
  @State private var error: String?
  @State private var confirming = false
  @FocusState private var editing: Bool

  var body: some View {
    Form {
      Section {
        LabeledContent("Status", value: workspace.main.snapshot.connection.label)
        TextField("Tailscale address", text: $host, prompt: Text("Host name or IP address"))
          .autocorrectionDisabled().focused($editing)
        TextField("Port", text: $port)
        if let error = error ?? workspace.main.snapshot.error {
          Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        }
        HStack {
          if workspace.profile != nil {
            Button("Forget…", role: .destructive) { confirming = true }
              .confirmationDialog("Forget this coordinator?", isPresented: $confirming) {
                Button("Forget Coordinator", role: .destructive) {
                  Task {
                    do {
                      try await workspace.forget()
                      host = ""
                      port = "43187"
                      error = nil
                    } catch { self.error = error.localizedDescription }
                  }
                }
              } message: {
                Text(
                  "This deletes the saved connection and its local history and attachment cache. Messages on the coordinator are not deleted."
                )
              }
            if let session = workspace.main.session {
              Button(
                workspace.main.snapshot.connection == .disconnected ? "Reconnect" : "Disconnect"
              ) {
                Task {
                  if workspace.main.snapshot.connection == .disconnected {
                    await session.connect()
                  } else {
                    await session.disconnect()
                  }
                }
              }
            }
          }
          Spacer()
          if workspace.pairing { ProgressView().controlSize(.small) }
          Button("Connect") {
            error = nil
            Task {
              do { try await workspace.pair(host: host, port: port) } catch {
                self.error = error.localizedDescription
              }
            }
          }.keyboardShortcut(.defaultAction).disabled(
            host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      } header: {
        Text("Connection")
      } footer: {
        Text(
          "Use a Tailscale IPv4 address or a full name ending in .ts.net. Beep Boop checks the saved coordinator identity on every connection."
        )
      }
      .disabled(workspace.pairing)
      #if DEBUG
        if let qa = workspace.qa, qa.output == nil {
          Section("Preview") { PreviewControls(data: qa) }
        }
      #endif
    }
    .formStyle(.grouped)
    .frame(width: 480).fixedSize(horizontal: false, vertical: true)
    .onAppear {
      if let address = workspace.profile?.address {
        host = address.host
        port = String(address.port)
      } else {
        editing = true
      }
    }
  }
}
