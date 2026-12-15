import AgentCore
import Foundation
import SwiftUI

extension DreamReviewState {
  var title: String {
    switch self {
    case .toReview: "Waiting for your review"
    case .dismissed: "Dismissed on this iPhone"
    case .applied: "Applied"
    case .unavailable(.stale): "Out of date"
    case .unavailable(.targetDirty): "Blocked by local changes"
    case .unavailable(.targetLocked): "Blocked by a Git lock"
    case .unavailable(.patchChanged): "Patch no longer matches"
    case .unavailable(.policyChanged): "Dreams policy changed"
    case .noProposal(.quiet): "Quiet night"
    case .noProposal(.insufficientCoverage): "Not enough coverage to decide"
    case .noProposal(.noSupportedChange): "No change proposed"
    case .noProposal(.attemptsExhausted): "No valid proposal"
    case .noProposal(.undecided): "Still deciding"
    case .noProposal(.other(let label)):
      Self.sentence(label)
    }
  }

  private static func sentence(_ label: String) -> String {
    let words = label.replacingOccurrences(of: "_", with: " ")
    return words.prefix(1).uppercased() + words.dropFirst()
  }

  var symbol: String {
    switch self {
    case .toReview: "moon.stars.fill"
    case .dismissed: "minus.circle"
    case .applied: "checkmark.circle.fill"
    case .unavailable: "slash.circle"
    case .noProposal: "moon.zzz"
    }
  }

  var symbolStyle: AnyShapeStyle {
    switch self {
    case .toReview: AnyShapeStyle(.attention)
    case .applied: AnyShapeStyle(.green)
    case .dismissed, .unavailable, .noProposal: AnyShapeStyle(.secondary)
    }
  }
}

enum DreamsCopy {
  static func toReview(_ count: Int) -> String {
    count == 1 ? "1 dream to review" : "\(count) dreams to review"
  }

  static func files(_ count: Int) -> String { count == 1 ? "1 file" : "\(count) files" }

  static func applyPrompt(files: [String], coordinator: String) -> String {
    let target =
      switch files.count {
      case 0: "the proposed changes"
      case 1: "the changes to \(files[0])"
      case 2: "the changes to \(files[0]) and \(files[1])"
      default: "the changes to \(files.count) files"
      }
    return "This commits \(target) on \(coordinator)."
  }

  static func checkPhase(_ phase: String) -> String {
    switch phase {
    case "before": "Before the change"
    case "after": "With the change"
    default: phase.capitalized
    }
  }

  static func nightStyle(locale: Locale = .current, timeZone: TimeZone = .current)
    -> Date.FormatStyle
  {
    Date.FormatStyle(locale: locale, timeZone: timeZone)
      .weekday(.abbreviated).day().month(.abbreviated)
  }

  static func night(endingAtMs ms: Int, style: Date.FormatStyle = nightStyle()) -> String {
    Date(timeIntervalSince1970: TimeInterval(ms) / 1000).formatted(style)
  }

  static func moment(_ ms: Int) -> String {
    Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
      .formatted(date: .abbreviated, time: .shortened)
  }
}

struct DiffLine: Identifiable, Equatable, Sendable {
  enum Kind: Equatable, Sendable {
    case added, removed, context
    case hunk
    case meta
  }

  let id: Int
  let kind: Kind
  let text: String
}

/// Reads a unified diff by its hunk headers. A removed line whose text starts with `--` arrives as
/// `---`, so a prefix check alone would take it for a file header and hide a deletion.
enum UnifiedDiff {
  static func lines(_ patch: String) -> [DiffLine] {
    var rows = patch.split(separator: "\n", omittingEmptySubsequences: false)
    if rows.last?.isEmpty == true { rows.removeLast() }
    var remaining = (old: 0, new: 0)
    return rows.enumerated().map { index, row in
      func line(_ kind: DiffLine.Kind, dropSign: Bool = false) -> DiffLine {
        DiffLine(id: index, kind: kind, text: String(dropSign ? row.dropFirst() : row))
      }
      if let counts = hunkCounts(row) {
        remaining = counts
        return line(.hunk)
      }
      guard remaining.old > 0 || remaining.new > 0 else { return line(.meta) }
      switch row.first {
      case "+":
        remaining.new -= 1
        return line(.added, dropSign: true)
      case "-":
        remaining.old -= 1
        return line(.removed, dropSign: true)
      case " ", nil:
        remaining.old -= 1
        remaining.new -= 1
        return line(.context, dropSign: true)
      case "\\":
        return line(.meta)
      default:
        remaining = (0, 0)
        return line(.meta)
      }
    }
  }

  /// The line counts of `@@ -start,count +start,count @@`. A missing count is one line.
  private static func hunkCounts(_ row: Substring) -> (old: Int, new: Int)? {
    guard row.hasPrefix("@@ -"), let end = row.dropFirst(4).range(of: " @@") else { return nil }
    let ranges = row.dropFirst(4)[..<end.lowerBound].split(separator: " ")
    guard ranges.count == 2, ranges[1].hasPrefix("+") else { return nil }
    func count(_ range: Substring) -> Int? {
      let parts = range.split(separator: ",")
      return parts.count == 2 ? Int(parts[1]) : 1
    }
    guard let old = count(ranges[0]), let new = count(ranges[1]) else { return nil }
    return (old, new)
  }
}
