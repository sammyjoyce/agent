import AgentCore

struct WorkResponseTarget: Equatable, Sendable {
  let reference: WorkResponseReference
  let laneEpoch: Int?
}

extension WorkResponseReference {
  var excerpt: String {
    [title, detail].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
  }
}
