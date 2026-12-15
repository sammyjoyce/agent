import Foundation
import Synchronization

/// Receive times for every session in the process, so rows from different coordinators sort
/// in the order this phone received them, even after the clock steps back.
public final class StampSource: Sendable {
  private let last = Mutex<TimeInterval>(0)
  private let now: @Sendable () -> TimeInterval

  public convenience init() { self.init(now: { Date().timeIntervalSince1970 }) }
  init(now: @escaping @Sendable () -> TimeInterval) { self.now = now }

  /// At least 1 ms after every stamp issued or loaded so far.
  func next() -> TimeInterval {
    last.withLock { last in
      last = max(now(), last + 0.001)
      return last
    }
  }

  /// Raises the floor to a stamp saved by an earlier launch.
  func seed(_ stamp: TimeInterval) { last.withLock { $0 = max($0, stamp) } }
}

/// One input in a coordinator's live outbox (`Outbox/pending.json`). A message to several
/// coordinators is one item per coordinator, each with its own input ID.
struct OutboxItem: Codable, Equatable, Sendable {
  var request: NativeRequestSubmit
  /// Shared by every coordinator's item for one Send. It never leaves the phone.
  var sendID: String
  /// Everyone the Send was addressed to, so each coordinator's record names them all.
  var recipients: [ProfileID]
  /// The pending row's receive stamp. It moves to the entry once placed.
  var queuedAt: TimeInterval
  /// true once the coordinator rejected this input, or an attempt failed before it was ever written,
  /// as when its upload was refused. It stays until its submit is written again or the coordinator
  /// reports it accepted or placed. Absent otherwise. A Send that carries its restored copy
  /// withdraws it only while refused.
  var refused: Bool?
  /// true from `stage` until a session first writes its submit. It is removed, and the outbox saved,
  /// before that write, so every later session knows whether the input may have left the phone.
  /// Only a staged item can be unstaged. An item without it may have left, as may every item an
  /// older build saved.
  var staged: Bool?
  /// true once the coordinator accepted this input, until a refusal. Admission is saved, so the item
  /// reads Saved through reconnects and relaunches, and is observed by its ID until placed, never
  /// written again or restored. Absent otherwise, as on every item an older build saved.
  var accepted: Bool?

  enum CodingKeys: String, CodingKey {
    case request, recipients, refused, staged, accepted
    case sendID = "send_id"
    case queuedAt = "queued_at"
  }
}

/// One coordinator's receive stamps and completed sends on this phone (`Ledger.json`). It holds
/// entry IDs, times and send IDs, never message text.
struct Ledger: Codable, Equatable, Sendable {
  struct Entry: Codable, Equatable, Sendable {
    var receivedAt: TimeInterval
    var sendID: String?
    enum CodingKeys: String, CodingKey {
      case receivedAt = "received_at"
      case sendID = "send_id"
    }
  }
  struct Send: Codable, Equatable, Sendable {
    var inputID: String
    /// nil for feedback, which is acknowledged without an entry, and for a withdrawn send.
    var entryID: String?
    var recipients: [ProfileID]
    /// When the Send was queued, which ranks it for the cap. nil in records saved before it was
    /// kept, which rank by their entry.
    var queuedAt: TimeInterval?
    /// true once its queued item was removed because the user discarded it or sent a restored copy
    /// instead. Absent once the coordinator placed it.
    var withdrawn: Bool?
    /// true while the coordinator reports holding a withdrawn input anyway. It may still place it.
    var held: Bool?
    /// Discarded without a refusal. The phone cannot say the recipient did not get it.
    var unconfirmed: Bool?
    /// A late placement still needs a Siri receipt. Never keep the discarded text.
    var siriDigest: String?

    var status: SendStatus {
      let progress: SendStatus.Progress
      if withdrawn != true {
        progress = .placed
      } else if held == true {
        progress = .held
      } else {
        progress = unconfirmed == true ? .discarded : .withdrawn
      }
      return SendStatus(recipients: recipients, progress: progress)
    }

    enum CodingKeys: String, CodingKey {
      case recipients, withdrawn, held, unconfirmed
      case siriDigest = "siri_digest"
      case inputID = "input_id"
      case entryID = "entry_id"
      case queuedAt = "queued_at"
    }
  }

  var entries: [String: Entry] = [:]
  var sends: [String: Send] = [:]

  /// Keeps the 2000 newest of each map and everything `rows` still shows.
  mutating func prune(keeping rows: [ChatRow]) {
    let limit = 2000
    let shownEntries = Set(rows.compactMap(\.entryID))
    let shownInputs = Set(rows.compactMap(\.inputID))
    if entries.count > limit {
      let oldest = entries.filter { !shownEntries.contains($0.key) }
        .sorted { $0.value.receivedAt < $1.value.receivedAt }.prefix(entries.count - limit)
      for (id, _) in oldest { entries[id] = nil }
    }
    if sends.count > limit {
      let entries = entries
      func stamp(_ send: Send) -> TimeInterval {
        send.queuedAt ?? send.entryID.flatMap { entries[$0]?.receivedAt } ?? -.infinity
      }
      let oldest = sends.filter {
        !shownInputs.contains($0.value.inputID) && !shownEntries.contains($0.value.entryID ?? "")
      }.sorted { stamp($0.value) < stamp($1.value) }.prefix(sends.count - limit)
      for (id, _) in oldest { sends[id] = nil }
    }
  }

  /// Stamps for rows in order, where `known` holds each row's saved stamp. Unknown rows fill
  /// from their neighbours, so one coordinator's order never changes: a leading run just
  /// before the first known stamp, a trailing run from `next`, a gap interpolated, and rows
  /// with nothing known as a block ending at one `next`, so a lone new row's stamp is unique.
  /// Rows sharing a key share a stamp, and stamps never decrease in row order.
  static func receiveStamps(
    keys: [String], known: [TimeInterval?], next: () -> TimeInterval
  ) -> [TimeInterval] {
    guard !known.isEmpty else { return [] }
    let step = 0.001
    var stamps = [TimeInterval](repeating: 0, count: known.count)
    let anchors = known.enumerated().compactMap { index, stamp in
      stamp.map { (index: index, stamp: $0) }
    }
    if let first = anchors.first, let last = anchors.last {
      for index in 0..<first.index {
        stamps[index] = first.stamp - Double(first.index - index) * step
      }
      for (start, end) in zip(anchors, anchors.dropFirst()) {
        stamps[start.index] = start.stamp
        for index in start.index + 1..<end.index {
          stamps[index] =
            start.stamp + (end.stamp - start.stamp) * Double(index - start.index)
            / Double(end.index - start.index)
        }
      }
      stamps[last.index] = last.stamp
      for index in last.index + 1..<known.count { stamps[index] = next() }
    } else {
      let end = next()
      for index in known.indices {
        stamps[index] = end - Double(known.count - 1 - index) * step
      }
    }
    var shared: [String: TimeInterval] = [:]
    var result: [TimeInterval] = []
    for (key, stamp) in zip(keys, stamps) {
      let stamp = shared[key] ?? stamp
      shared[key] = stamp
      result.append(max(stamp, result.last ?? stamp))
    }
    return result
  }
}
