import AgentCore
import SwiftUI

struct ActiveWorkRow: Identifiable, Equatable, Sendable {
  let id: String
  let lane: ProfileID
  let laneEpoch: Int
  let laneName: String
  let item: ActiveWorkItem

  var inspectionTarget: SavedConversation {
    SavedConversation(
      agentId: nil, conversationId: item.conversationId, host: item.host, sourceThreadId: nil,
      taskId: item.taskId, title: item.title, updatedAt: item.startedAt)
  }

  func childInspectionTarget(_ child: ActiveWorkChild) -> SavedConversation {
    SavedConversation(
      agentId: child.agentId, conversationId: child.conversationId, host: child.host,
      sourceThreadId: nil, taskId: item.taskId, title: child.title, updatedAt: item.startedAt)
  }

  func responseTarget(for child: ActiveWorkChild? = nil) -> WorkResponseTarget? {
    guard (child?.status ?? item.status) == .waitingOwner else { return nil }
    return WorkResponseTarget(
      reference: WorkResponseReference(
        lane: lane, coordinator: laneName, itemID: item.id,
        conversationID: child?.conversationId ?? item.conversationId, taskID: item.taskId,
        agentID: child?.agentId, sidechatSlug: item.sidechatSlug, isJob: item.isJob,
        title: child?.title ?? item.title, detail: child == nil ? item.detail : child?.detail),
      laneEpoch: laneEpoch)
  }
}

struct ActiveWorkSummary: Equatable, Sendable {
  let omittedCount: Int
  let items: [ActiveWorkRow]

  static let empty = ActiveWorkSummary(omittedCount: 0, items: [])

  var runningCount: Int { items.count { $0.item.status == .running } }
  var waitingOwnerCount: Int { items.count { $0.item.status == .waitingOwner } }
  var waitingExternalCount: Int { items.count { $0.item.status == .waitingExternal } }

  var isEmpty: Bool {
    items.isEmpty && omittedCount == 0
  }

  var stripParts: [(text: String, needsOwner: Bool)] {
    var parts: [(text: String, needsOwner: Bool)] = []
    if runningCount > 0 { parts.append(("\(runningCount) running", false)) }
    let replies = waitingOwnerCount
    if replies > 0 { parts.append((replies == 1 ? "1 needs you" : "\(replies) need you", true)) }
    if waitingExternalCount > 0 { parts.append(("\(waitingExternalCount) waiting", false)) }
    if omittedCount > 0 { parts.append(("+\(omittedCount) more", false)) }
    return parts
  }

  var stripText: String { stripParts.map(\.text).joined(separator: " · ") }

  var leadingStatus: ActiveWorkStatus {
    if waitingOwnerCount > 0 { return .waitingOwner }
    return runningCount > 0 ? .running : .waitingExternal
  }

  func items(_ status: ActiveWorkStatus) -> [ActiveWorkRow] {
    items.filter { $0.item.status == status }
  }
}

private struct ActiveWorkInspectionTarget: Identifiable {
  let id = UUID()
  let lane: ProfileID
  let conversation: SavedConversation
}

struct ActiveWorkStrip: View {
  let summary: ActiveWorkSummary
  let action: () -> Void
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        ActiveWorkStatusGlyph(status: summary.leadingStatus)
          .accessibilityHidden(true)
          .animation(reduceMotion ? nil : ChatMotion.control, value: summary.leadingStatus)
        ViewThatFits(in: .vertical) {
          counts.fixedSize(horizontal: false, vertical: true)
          if let first = summary.stripParts.first(where: { $0.needsOwner })
            ?? summary.stripParts.first
          {
            Text(first.text).fontWeight(.semibold)
              .foregroundStyle(
                first.needsOwner ? AnyShapeStyle(.attention) : AnyShapeStyle(.primary))
          }
        }
        .foregroundStyle(.primary).multilineTextAlignment(.leading)
        .contentTransition(reduceMotion ? .identity : .numericText())
        .animation(reduceMotion ? nil : ChatMotion.context, value: summary.stripText)
        .accessibilityLabel(summary.stripText)
        Spacer(minLength: 4)
        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .foregroundStyle(.tertiary)
      }
      .statusLine()
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("activeWorkStrip")
  }

  private var counts: Text {
    summary.stripParts.enumerated().reduce(Text(verbatim: "")) { line, part in
      let count =
        part.element.needsOwner
        ? Text(verbatim: part.element.text).fontWeight(.semibold).foregroundStyle(.attention)
        : Text(verbatim: part.element.text).fontWeight(.medium)
      return part.offset == 0 ? count : Text("\(line) · \(count)")
    }
  }
}

extension ActiveWorkStatus {
  fileprivate var sectionTitle: String {
    switch self {
    case .waitingOwner: "Needs you"
    case .running: "Running"
    case .waitingExternal: "Waiting"
    }
  }
}

private struct ActiveWorkStatusGlyph: View {
  let status: ActiveWorkStatus
  var small = false

  var body: some View {
    Group {
      switch status {
      case .running:
        Image(systemName: "circle.fill").font(.caption2).imageScale(small ? .small : .medium)
          .foregroundStyle(.green)
      case .waitingOwner:
        Image(systemName: "exclamationmark.bubble.fill").foregroundStyle(.attention)
      case .waitingExternal:
        Image(systemName: "hourglass").foregroundStyle(.secondary)
      }
    }
    .controlGlyph(small ? .caption : .body)
    .frame(width: Self.width(small: small))
    .accessibilityElement()
    .accessibilityLabel(status.sectionTitle)
  }

  static func width(small: Bool) -> CGFloat { small ? 16 : 24 }
}

struct ActiveWorkSheet: View {
  let model: ChatModel
  var openSidechat: ((ProfileID, String) -> Void)? = nil
  let respond: (WorkResponseTarget) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var inspection: ActiveWorkInspectionTarget?
  @State private var detent: PresentationDetent

  private static let mostRowsAtHalfHeight = 3

  init(
    model: ChatModel, openSidechat: ((ProfileID, String) -> Void)? = nil,
    respond: @escaping (WorkResponseTarget) -> Void
  ) {
    self.model = model
    self.openSidechat = openSidechat
    self.respond = respond
    let rows = model.activeWorkSummary.items.reduce(0) { $0 + 1 + ($1.item.children?.count ?? 0) }
    _detent = State(initialValue: rows > Self.mostRowsAtHalfHeight ? .large : .medium)
  }

  var body: some View {
    let summary = model.activeWorkSummary
    NavigationStack {
      List {
        if summary.isEmpty {
          ContentUnavailableView(
            "No active work",
            systemImage: "checklist",
            description: Text(
              "Running and waiting tasks across connected coordinators appear here."))
        } else {
          ForEach([ActiveWorkStatus.waitingOwner, .running, .waitingExternal], id: \.self) {
            status in
            let rows = summary.items(status)
            if !rows.isEmpty {
              Section(status.sectionTitle) {
                ForEach(rows) { row in rowButtons(row) }
              }
            }
          }
          if summary.omittedCount > 0 {
            Section {
              Text(
                "\(summary.omittedCount) older nested tasks omitted by the coordinator graph limit."
              )
              .font(.footnote)
              .foregroundStyle(.supportingText)
            }
          }
        }
      }
      .navigationTitle("Active work")
      #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
      #endif
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
      .accessibilityIdentifier("activeWorkSheet")
    }
    .presentationDetents(
      typeSize.isAccessibilitySize ? [.large] : [.medium, .large],
      selection: typeSize.isAccessibilitySize ? .constant(.large) : $detent
    )
    .presentationDragIndicator(.visible)
    .sheet(item: $inspection) { target in
      ConversationInspectionView(owner: model, lane: target.lane, initial: target.conversation)
    }
  }

  private func rowButtons(_ row: ActiveWorkRow) -> some View {
    ActiveWorkRowButtons(
      row: row, showLaneName: model.namesLanes, openSidechat: openSidechat,
      inspect: { lane, conversation in
        inspection = ActiveWorkInspectionTarget(lane: lane, conversation: conversation)
      }, respond: respond, responseEnabled: model.canSelectWorkResponse)
  }
}

private struct ActiveWorkRowButtons: View {
  let row: ActiveWorkRow
  let showLaneName: Bool
  let openSidechat: ((ProfileID, String) -> Void)?
  let inspect: (ProfileID, SavedConversation) -> Void
  let respond: (WorkResponseTarget) -> Void
  let responseEnabled: Bool

  private static let glyphGap: CGFloat = 10
  private static let childIndent: CGFloat = 24

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        if row.item.sidechatSlug != nil, let openSidechat {
          openSidechat(row.lane, row.item.conversationId)
        } else {
          inspect(row.lane, row.inspectionTarget)
        }
      } label: {
        HStack(spacing: 8) {
          ActiveWorkRowContent(row: row, showLaneName: showLaneName)
          Image(systemName: "chevron.right")
            .font(.caption.weight(.semibold))
            .foregroundStyle(.tertiary)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("activeWorkRow:\(row.id)")
      respondButton(row.responseTarget(), id: row.id)
        .padding(.leading, ActiveWorkStatusGlyph.width(small: false) + Self.glyphGap)
    }
    .swipeActions(edge: .trailing) { respondAction(row.responseTarget()) }
    if let children = row.item.children, !children.isEmpty {
      ForEach(children, id: \.agentId) { child in
        VStack(alignment: .leading, spacing: 8) {
          Button {
            inspect(row.lane, row.childInspectionTarget(child))
          } label: {
            HStack(spacing: 8) {
              ActiveWorkChildRowContent(child: child, gap: Self.glyphGap)
                .padding(.leading, Self.childIndent)
              Spacer(minLength: 4)
              Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
            }
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("activeWorkChild:\(row.id):\(child.agentId)")
          respondButton(row.responseTarget(for: child), id: "\(row.id):\(child.agentId)")
            .padding(
              .leading,
              Self.childIndent + ActiveWorkStatusGlyph.width(small: true) + Self.glyphGap)
        }
        .swipeActions(edge: .trailing) { respondAction(row.responseTarget(for: child)) }
      }
    }
  }

  @ViewBuilder
  private func respondButton(_ target: WorkResponseTarget?, id: String) -> some View {
    if let target {
      Button {
        respond(target)
      } label: {
        Label {
          Text("Respond").foregroundStyle(Color.primary)
        } icon: {
          Image(systemName: "arrowshape.turn.up.left.fill")
        }
        .font(.subheadline.weight(.semibold))
        .frame(minWidth: 48, minHeight: 48)
        .contentShape(Rectangle())
      }
      .buttonStyle(.borderless)
      .disabled(!responseEnabled)
      .help("Respond in chat")
      .accessibilityLabel("Respond in chat")
      .accessibilityHint(
        "Respond to \(target.reference.title) in \(target.reference.coordinator) chat"
      )
      .accessibilityIdentifier("activeWorkRespond:\(id)")
    }
  }

  @ViewBuilder
  private func respondAction(_ target: WorkResponseTarget?) -> some View {
    if let target, responseEnabled {
      Button("Respond", systemImage: "arrowshape.turn.up.left.fill") { respond(target) }
        .tint(.accentColor)
    }
  }
}

private struct ActiveWorkRowContent: View {
  let row: ActiveWorkRow
  let showLaneName: Bool

  private var subtitle: String {
    var parts: [String] = []
    if let detail = row.item.detail, !detail.isEmpty {
      parts.append(detail)
    } else if row.item.status == .waitingOwner {
      parts.append("Needs your reply")
    } else if row.item.status == .waitingExternal {
      parts.append("Waiting")
    } else if let host = row.item.host, !host.isEmpty {
      parts.append(host)
    }
    if showLaneName {
      parts.append(row.laneName)
    }
    return parts.joined(separator: " · ")
  }

  private var kind: String? {
    if row.item.sidechatSlug != nil { return "Side chat" }
    return row.item.isJob ? "Job" : nil
  }

  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      ActiveWorkStatusGlyph(status: row.item.status)
      VStack(alignment: .leading, spacing: 3) {
        if typeSize.isAccessibilitySize {
          title
          HStack(spacing: 6) {
            if let kind { TagLabel(kind) }
            elapsed
          }
        } else {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            title.lineLimit(2)
            if let kind { TagLabel(kind) }
            Spacer(minLength: 4)
            elapsed
          }
        }
        if !subtitle.isEmpty {
          Text(subtitle)
            .font(.footnote)
            .foregroundStyle(
              row.item.status == .waitingOwner
                ? AnyShapeStyle(.attention) : AnyShapeStyle(.supportingText)
            )
            .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.vertical, 2)
  }

  private var title: Text { Text(row.item.title).font(.body.weight(.medium)) }

  @ViewBuilder private var elapsed: some View {
    if let startedAt = row.item.startedAt {
      TimelineView(.periodic(from: .now, by: 15)) { context in
        if let elapsed = Self.elapsedString(startedAtMs: startedAt, now: context.date) {
          Text(elapsed)
            .font(.caption.monospacedDigit())
            .foregroundStyle(.supportingText)
        }
      }
    }
  }

  private static func elapsedString(startedAtMs: Int, now: Date) -> String? {
    let nowMs = Int(now.timeIntervalSince1970 * 1000)
    let seconds = max(0, (nowMs - startedAtMs) / 1000)
    if seconds < 60 { return "\(seconds)s" }
    if seconds < 3600 { return "\(seconds / 60)m" }
    if seconds < 86_400 { return "\(seconds / 3600)h" }
    return "\(seconds / 86_400)d"
  }
}

private struct ActiveWorkChildRowContent: View {
  let child: ActiveWorkChild
  let gap: CGFloat

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: gap) {
      ActiveWorkStatusGlyph(status: child.status, small: true)
      VStack(alignment: .leading, spacing: 2) {
        Text(child.title)
          .font(.subheadline.weight(.medium))
          .lineLimit(2)
        if let detail = child.detail ?? child.host, !detail.isEmpty {
          Text(detail)
            .font(.caption)
            .foregroundStyle(.supportingText)
            .lineLimit(2)
        }
      }
    }
  }
}
