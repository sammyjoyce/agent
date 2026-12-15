import AgentCore
import Foundation
import Observation

struct DreamRef: Hashable, Sendable {
  let lane: ProfileID
  let run: String
}

enum DreamBlock: Equatable, Sendable {
  case stale, targetDirty, targetLocked, patchChanged, policyChanged
}

enum DreamOutcome: Equatable, Sendable {
  case quiet, insufficientCoverage, noSupportedChange, attemptsExhausted, undecided
  /// A label this build does not know, kept so the row can still show it.
  case other(String)

  init(label: String) {
    self =
      switch label {
      case "abstained: quiet": .quiet
      case "abstained: insufficient_coverage": .insufficientCoverage
      case "abstained: no_supported_change": .noSupportedChange
      case "abstained: attempts_exhausted": .attemptsExhausted
      case "undecided": .undecided
      default: .other(label)
      }
  }
}

enum DreamReviewState: Equatable, Sendable {
  case toReview
  case dismissed
  case applied
  case unavailable(DreamBlock)
  case noProposal(DreamOutcome)

  init(status: DreamsProposalStatus?, outcomeLabel: String, dismissed: Bool) {
    self =
      switch status {
      case .pending: dismissed ? .dismissed : .toReview
      case .applied: .applied
      case .stale: .unavailable(.stale)
      case .targetDirty: .unavailable(.targetDirty)
      case .targetLocked: .unavailable(.targetLocked)
      case .patchChanged: .unavailable(.patchChanged)
      case .policyChanged: .unavailable(.policyChanged)
      case nil: .noProposal(DreamOutcome(label: outcomeLabel))
      }
  }
}

struct DreamEntry: Identifiable, Equatable, Sendable {
  let ref: DreamRef
  let summary: DreamsRunSummary
  let state: DreamReviewState
  var id: DreamRef { ref }
}

struct DreamDismissals {
  static let key = "dreamsDismissed"
  static var memory: DreamDismissals { DreamDismissals(defaults: nil) }
  let defaults: UserDefaults?

  func load() -> [ProfileID: Set<String>] {
    let stored = defaults?.dictionary(forKey: Self.key) as? [String: [String]] ?? [:]
    return stored.reduce(into: [:]) { dismissed, pair in
      if let lane = ProfileID(wire: pair.key) { dismissed[lane] = Set(pair.value) }
    }
  }
  func save(_ dismissed: [ProfileID: Set<String>]) {
    defaults?.set(
      dismissed.reduce(into: [String: [String]]()) { stored, pair in
        if !pair.value.isEmpty { stored[pair.key.description] = pair.value.sorted() }
      }, forKey: Self.key)
  }
}

@MainActor @Observable
final class DreamsInbox {
  enum Load: Equatable {
    case loading
    case loaded
    case failed(String)
  }

  private var runs: [ProfileID: [DreamsRunSummary]] = [:]
  private var failures: [ProfileID: String] = [:]
  private var dismissed: [ProfileID: Set<String>]
  @ObservationIgnored private var tickets: [ProfileID: UUID] = [:]
  @ObservationIgnored private var reads: [DreamSession: Task<Void, Never>] = [:]
  @ObservationIgnored private let dismissals: DreamDismissals

  init(dismissals: DreamDismissals = .memory) {
    self.dismissals = dismissals
    dismissed = dismissals.load()
  }

  // Leaving the list must not cancel a read the chat still needs.
  func refresh(
    _ session: DreamSession, read: @MainActor @escaping () async throws -> NativeEventDreamsList
  ) async {
    if let current = reads[session] {
      await current.value
      return
    }
    let lane = session.lane
    let ticket = beginRefresh(lane)
    let task = Task {
      do {
        receive(try await read(), lane: lane, ticket: ticket)
      } catch {
        fail(error.localizedDescription, lane: lane, ticket: ticket)
      }
      if tickets[lane] == ticket { reads[session] = nil }
    }
    reads[session] = task
    await task.value
  }

  func beginRefresh(_ lane: ProfileID) -> UUID {
    reads = reads.filter { $0.key.lane != lane }
    let ticket = UUID()
    tickets[lane] = ticket
    return ticket
  }

  func receive(_ list: NativeEventDreamsList, lane: ProfileID, ticket: UUID) {
    guard tickets[lane] == ticket else { return }
    runs[lane] = list.runs
    failures[lane] = nil
  }

  func fail(_ message: String, lane: ProfileID, ticket: UUID) {
    guard tickets[lane] == ticket else { return }
    failures[lane] = message
  }

  func load(of lane: ProfileID) -> Load {
    if let message = failures[lane] { return .failed(message) }
    return runs[lane] == nil ? .loading : .loaded
  }

  // A detail or receipt can be newer than a list still in flight.
  func update(_ ref: DreamRef, status: DreamsProposalStatus?) {
    guard let index = runs[ref.lane]?.firstIndex(where: { $0.run == ref.run }),
      runs[ref.lane]?[index].proposalStatus != status
    else { return }
    tickets[ref.lane] = nil
    reads = reads.filter { $0.key.lane != ref.lane }
    runs[ref.lane]?[index].proposalStatus = status
  }

  func dismiss(_ ref: DreamRef) {
    dismissed[ref.lane, default: []].insert(ref.run)
    dismissals.save(dismissed)
  }

  func isDismissed(_ ref: DreamRef) -> Bool { dismissed[ref.lane]?.contains(ref.run) == true }

  func retain(_ saved: Set<ProfileID>) {
    reads = reads.filter { saved.contains($0.key.lane) }
    tickets = tickets.filter { saved.contains($0.key) }
    runs = runs.filter { saved.contains($0.key) }
    failures = failures.filter { saved.contains($0.key) }
    let kept = dismissed.filter { saved.contains($0.key) }
    guard kept != dismissed else { return }
    dismissed = kept
    dismissals.save(kept)
  }

  private func state(of summary: DreamsRunSummary, ref: DreamRef) -> DreamReviewState {
    DreamReviewState(
      status: summary.proposalStatus, outcomeLabel: summary.outcomeLabel,
      dismissed: isDismissed(ref))
  }

  func entries(in lanes: [ProfileID]) -> [DreamEntry] {
    lanes.flatMap { lane in
      (runs[lane] ?? []).map { summary in
        let ref = DreamRef(lane: lane, run: summary.run)
        return DreamEntry(ref: ref, summary: summary, state: state(of: summary, ref: ref))
      }
    }
    .sorted { $0.summary.windowEndMs > $1.summary.windowEndMs }
  }

  func toReview(in lanes: [ProfileID]) -> [DreamRef] {
    lanes.flatMap { lane in
      (runs[lane] ?? []).compactMap { summary -> DreamRef? in
        let ref = DreamRef(lane: lane, run: summary.run)
        return state(of: summary, ref: ref) == .toReview ? ref : nil
      }
    }
  }
}

struct DreamSession: Hashable, Sendable {
  let lane: ProfileID
  let epoch: Int
}

extension ChatModel {
  var dreamLanes: [ProfileID] {
    profiles.map(\.id).filter {
      snapshots[$0]?.connection == .connected && snapshots[$0]?.dreamsSupported == true
    }
  }
  var dreamEntries: [DreamEntry] { dreams.entries(in: dreamLanes) }
  var dreamsToReview: [DreamRef] { dreams.toReview(in: dreamLanes) }
  var dreamSessions: [DreamSession] {
    dreamLanes.map { DreamSession(lane: $0, epoch: laneEpoch($0)) }
  }

  /// Reads every advertising coordinator's runs. Nothing is pushed when a nightly run ends, so the
  /// chat asks when a coordinator connects and when the app comes forward.
  func refreshDreams() async {
    await withTaskGroup(of: Void.self) { group in
      for lane in dreamLanes { group.addTask { await self.refreshDreams(on: lane) } }
    }
  }

  func refreshDreams(on lane: ProfileID) async {
    let session = DreamSession(lane: lane, epoch: laneEpoch(lane))
    await dreams.refresh(session) { try await self.dreamsList(lane: lane) }
  }

  func applyDream(_ ref: DreamRef, approving digest: String) async throws
    -> NativeEventDreamsApplied
  {
    let result = try await dreamsApply(run: ref.run, approve: digest, lane: ref.lane)
    dreams.update(ref, status: .applied)
    return result
  }
}
