import AgentCore
import SwiftUI

struct OwnerWaitKey: Hashable, Sendable {
  let lane: ProfileID
  let taskID: TaskId
  let since: Int

  init?(lane: ProfileID, item: ActiveWorkItem) {
    guard item.status == .waitingOwner, let wait = item.ownerWait, let taskID = item.taskId else {
      return nil
    }
    self.lane = lane
    self.taskID = taskID
    since = wait.since
  }
}

enum ActiveWorkSection: CaseIterable, Sendable {
  case needsYou, olderRequests, running, waiting

  init(_ status: ActiveWorkStatus, stale: Bool = false) {
    switch status {
    case .waitingOwner: self = stale ? .olderRequests : .needsYou
    case .running: self = .running
    case .waitingExternal: self = .waiting
    }
  }

  var title: String {
    switch self {
    case .needsYou: "Needs you"
    case .olderRequests: "Older requests"
    case .running: "Running"
    case .waiting: "Waiting"
    }
  }
}

struct ActiveWorkRow: Identifiable, Equatable, Sendable {
  let id: String
  let lane: ProfileID
  let laneEpoch: Int
  let laneName: String
  let item: ActiveWorkItem

  var section: ActiveWorkSection {
    ActiveWorkSection(item.status, stale: item.ownerWait?.stale == true)
  }
  var ownerWaitKey: OwnerWaitKey? { OwnerWaitKey(lane: lane, item: item) }
  var since: Int? { item.ownerWait?.since ?? item.startedAt }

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

struct ActiveWorkStripPart: Equatable {
  let text: String
  let spoken: String
  let needsOwner: Bool
}

struct ActiveWorkSummary: Equatable, Sendable {
  let omittedCount: Int
  let items: [ActiveWorkRow]
  var omittedWorkCount = 0

  static let empty = ActiveWorkSummary(omittedCount: 0, items: [])

  var isEmpty: Bool {
    items.isEmpty && omittedCount == 0 && omittedWorkCount == 0
  }

  func count(_ section: ActiveWorkSection) -> Int { items.count { $0.section == section } }

  func rows(_ section: ActiveWorkSection) -> [ActiveWorkRow] {
    let rows = items.filter { $0.section == section }
    switch section {
    case .needsYou, .olderRequests:
      return rows.sorted { left, right in
        if left.since == right.since { return left.id < right.id }
        return (left.since ?? .min) > (right.since ?? .min)
      }
    case .running, .waiting:
      return rows
    }
  }

  var stripParts: [ActiveWorkStripPart] {
    func plain(_ text: String) -> ActiveWorkStripPart {
      ActiveWorkStripPart(text: text, spoken: text, needsOwner: false)
    }
    var parts: [ActiveWorkStripPart] = []
    let running = count(.running)
    if running > 0 { parts.append(plain("\(running) running")) }
    let fresh = count(.needsYou)
    if fresh > 0 {
      let text = fresh == 1 ? "1 needs you" : "\(fresh) need you"
      parts.append(ActiveWorkStripPart(text: text, spoken: text, needsOwner: true))
    }
    let older = count(.olderRequests)
    if older > 0 {
      parts.append(
        ActiveWorkStripPart(
          text: "\(older) older",
          spoken: older == 1 ? "1 older request" : "\(older) older requests",
          needsOwner: false))
    }
    let waiting = count(.waiting)
    if waiting > 0 { parts.append(plain("\(waiting) waiting")) }
    if omittedWorkCount > 0 {
      parts.append(plain("Partial list"))
    } else if omittedCount > 0 {
      parts.append(plain("+\(omittedCount) more"))
    }
    return parts
  }

  var stripText: String { stripParts.map(\.text).joined(separator: " · ") }
  var stripAccessibilityLabel: String { stripParts.map(\.spoken).joined(separator: " · ") }

  var leadingSection: ActiveWorkSection {
    [.needsYou, .running, .olderRequests].first { count($0) > 0 } ?? .waiting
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
        ActiveWorkStatusGlyph(section: summary.leadingSection)
          .accessibilityHidden(true)
          .animation(reduceMotion ? nil : ChatMotion.control, value: summary.leadingSection)
        ViewThatFits(in: .vertical) {
          counts.fixedSize(horizontal: false, vertical: true)
          if let first = summary.stripParts.first(where: \.needsOwner)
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
        .accessibilityLabel(summary.stripAccessibilityLabel)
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

private struct ActiveWorkStatusGlyph: View {
  let section: ActiveWorkSection
  var small = false

  var body: some View {
    Group {
      switch section {
      case .running:
        Image(systemName: "circle.fill").font(.caption2).imageScale(small ? .small : .medium)
          .foregroundStyle(.green)
      case .needsYou:
        Image(systemName: "exclamationmark.bubble.fill").foregroundStyle(.attention)
      case .olderRequests:
        Image(systemName: "bubble.left").foregroundStyle(.secondary)
      case .waiting:
        Image(systemName: "hourglass").foregroundStyle(.secondary)
      }
    }
    .controlGlyph(small ? .caption : .body)
    .frame(width: Self.width(small: small))
    .accessibilityElement()
    .accessibilityLabel(section.title)
  }

  static func width(small: Bool) -> CGFloat { small ? 16 : 24 }
}

private enum PendingDismissal: Identifiable {
  case request(ActiveWorkRow)
  case older([ActiveWorkRow])

  var id: [String] { rows.map(\.id) }
  var rows: [ActiveWorkRow] {
    switch self {
    case .request(let row): [row]
    case .older(let rows): rows
    }
  }
  var title: String {
    switch self {
    case .request: "Dismiss this request?"
    case .older(let rows):
      rows.count == 1 ? "Dismiss 1 older request?" : "Dismiss \(rows.count) older requests?"
    }
  }
  var confirmation: String {
    switch self {
    case .request: "Dismiss Request"
    case .older(let rows): rows.count == 1 ? "Dismiss 1 Request" : "Dismiss \(rows.count) Requests"
    }
  }
  var message: String {
    switch self {
    case .request(let row): "\u{201C}\(row.item.title)\u{201D} closes without a reply."
    case .older(let rows):
      rows.count == 1 ? "It closes without a reply." : "Each closes without a reply."
    }
  }
}

struct ActiveWorkSheet: View {
  let model: ChatModel
  var openSidechat: ((ProfileID, String) -> Void)? = nil
  let respond: (WorkResponseTarget) -> Void
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var inspection: ActiveWorkInspectionTarget?
  @State private var detent: PresentationDetent
  @State private var pendingDismissal: PendingDismissal?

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
        if let notice = model.dismissalNotice {
          Section {
            Label {
              Text(notice)
            } icon: {
              Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.attention)
            }
            .font(.footnote)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("activeWorkDismissalNotice")
          }
        }
        if summary.omittedWorkCount > 0 {
          Section {
            Text("Some active work isn't shown. You can dismiss requests individually.")
              .font(.footnote)
              .foregroundStyle(.supportingText)
              .accessibilityIdentifier("activeWorkPartialList")
          }
        }
        if summary.isEmpty {
          ContentUnavailableView(
            "No active work",
            systemImage: "checklist",
            description: Text(
              "Running and waiting tasks across connected coordinators appear here."))
        } else {
          ForEach(ActiveWorkSection.allCases, id: \.self) { section in
            let rows = summary.rows(section)
            if !rows.isEmpty {
              if section == .olderRequests {
                olderRequests(rows, allowClearAll: summary.omittedWorkCount == 0)
              } else {
                Section(section.title) {
                  ForEach(rows) { row in rowButtons(row) }
                }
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
      .animation(reduceMotion ? nil : ChatMotion.context, value: summary.items.map(\.id))
      .onChange(of: summary.omittedWorkCount) { _, count in
        if count > 0, case .older? = pendingDismissal { pendingDismissal = nil }
      }
      .confirmationDialog(
        pendingDismissal?.title ?? "",
        isPresented: Binding(
          get: { pendingDismissal != nil }, set: { if !$0 { pendingDismissal = nil } }),
        titleVisibility: .visible, presenting: pendingDismissal
      ) { pending in
        Button(pending.confirmation, role: .destructive) { dismissNow(pending.rows) }
        Button("Cancel", role: .cancel) {}
      } message: { pending in
        Text(pending.message)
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
    .onDisappear { model.clearDismissalNotice() }
    .presentationDetents(
      typeSize.isAccessibilitySize ? [.large] : [.medium, .large],
      selection: typeSize.isAccessibilitySize ? .constant(.large) : $detent
    )
    .presentationDragIndicator(.visible)
    .sheet(item: $inspection) { target in
      ConversationInspectionView(owner: model, lane: target.lane, initial: target.conversation)
    }
  }

  private func olderRequests(_ rows: [ActiveWorkRow], allowClearAll: Bool) -> some View {
    let dismissible = allowClearAll ? rows.filter { $0.ownerWaitKey != nil } : []
    return Section {
      ForEach(rows) { row in rowButtons(row) }
    } header: {
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .firstTextBaseline) {
          Text(ActiveWorkSection.olderRequests.title)
          Spacer(minLength: 8)
          clearAll(dismissible)
        }
        VStack(alignment: .leading, spacing: 0) {
          Text(ActiveWorkSection.olderRequests.title)
          clearAll(dismissible)
        }
      }
    } footer: {
      Text("These requests have waited at least a week for your reply.")
    }
  }

  @ViewBuilder
  private func clearAll(_ rows: [ActiveWorkRow]) -> some View {
    if !rows.isEmpty {
      Button("Clear all") { pendingDismissal = .older(rows) }
        .font(.subheadline.weight(.semibold))
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .buttonStyle(.borderless)
        .accessibilityHint(
          rows.count == 1 ? "Dismisses 1 older request" : "Dismisses \(rows.count) older requests"
        )
        .accessibilityIdentifier("activeWorkClearOlder")
    }
  }

  private func rowButtons(_ row: ActiveWorkRow) -> some View {
    ActiveWorkRowButtons(
      row: row, showLaneName: model.namesLanes, openSidechat: openSidechat,
      inspect: { lane, conversation in
        inspection = ActiveWorkInspectionTarget(lane: lane, conversation: conversation)
      }, respond: respond, responseEnabled: model.canSelectWorkResponse,
      askToDismiss: askToDismiss, dismissNow: { dismissNow([$0]) })
  }

  private func askToDismiss(_ row: ActiveWorkRow) {
    if row.section == .olderRequests {
      dismissNow([row])
    } else {
      pendingDismissal = .request(row)
    }
  }

  private func dismissNow(_ rows: [ActiveWorkRow]) {
    Task {
      let closed = await model.dismiss(rows)
      let done =
        closed == 0 ? nil : closed == 1 ? "Dismissed 1 request." : "Dismissed \(closed) requests."
      let spoken = [done, model.dismissalNotice].compactMap { $0 }.joined(separator: " ")
      if !spoken.isEmpty { AccessibilityNotification.Announcement(spoken).post() }
    }
  }
}

private struct ActiveWorkRowButtons: View {
  let row: ActiveWorkRow
  let showLaneName: Bool
  let openSidechat: ((ProfileID, String) -> Void)?
  let inspect: (ProfileID, SavedConversation) -> Void
  let respond: (WorkResponseTarget) -> Void
  let responseEnabled: Bool
  let askToDismiss: (ActiveWorkRow) -> Void
  let dismissNow: (ActiveWorkRow) -> Void
  @Environment(\.dynamicTypeSize) private var typeSize

  private static let glyphGap: CGFloat = 10
  private static let childIndent: CGFloat = 24

  var body: some View {
    let target = row.responseTarget()
    let dismissible = row.ownerWaitKey != nil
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
      .accessibilityActions {
        if let target, responseEnabled { Button("Respond") { respond(target) } }
        if dismissible { Button("Dismiss") { askToDismiss(row) } }
      }
      .accessibilityIdentifier("activeWorkRow:\(row.id)")
      actionRow(target, dismissible: dismissible)
        .padding(.leading, ActiveWorkStatusGlyph.width(small: false) + Self.glyphGap)
    }
    .swipeActions(edge: .leading) { respondAction(target) }
    .swipeActions(edge: .trailing, allowsFullSwipe: row.section == .olderRequests) {
      if dismissible {
        Button("Dismiss", systemImage: "xmark") { dismissNow(row) }
          .tint(.gray)
          .accessibilityIdentifier("activeWorkSwipeDismiss:\(row.id)")
      }
    }
    if let children = row.item.children, !children.isEmpty {
      ForEach(children, id: \.agentId) { child in
        let childTarget = row.responseTarget(for: child)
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
          .accessibilityActions {
            if let childTarget, responseEnabled { Button("Respond") { respond(childTarget) } }
          }
          .accessibilityIdentifier("activeWorkChild:\(row.id):\(child.agentId)")
          respondButton(childTarget, id: "\(row.id):\(child.agentId)")
            .padding(
              .leading,
              Self.childIndent + ActiveWorkStatusGlyph.width(small: true) + Self.glyphGap)
        }
        .swipeActions(edge: .leading) { respondAction(childTarget) }
      }
    }
  }

  @ViewBuilder
  private func actionRow(_ target: WorkResponseTarget?, dismissible: Bool) -> some View {
    let layout =
      typeSize.isAccessibilitySize
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 0))
      : AnyLayout(HStackLayout(spacing: 20))
    if target != nil || dismissible {
      layout {
        respondButton(target, id: row.id)
        if dismissible { dismissButton }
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

  private var dismissButton: some View {
    Button {
      askToDismiss(row)
    } label: {
      Label {
        Text("Dismiss").foregroundStyle(Color.primary)
      } icon: {
        Image(systemName: "xmark").foregroundStyle(Color.secondary)
      }
      .font(.subheadline.weight(.semibold))
      .frame(minWidth: 48, minHeight: 48)
      .contentShape(Rectangle())
    }
    .buttonStyle(.borderless)
    .help("Dismiss without a reply")
    .accessibilityHint(
      row.section == .olderRequests
        ? "Closes \(row.item.title) without a reply"
        : "Asks before it closes \(row.item.title) without a reply"
    )
    .accessibilityIdentifier("activeWorkDismiss:\(row.id)")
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
      ActiveWorkStatusGlyph(section: row.section)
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
              row.section == .needsYou
                ? AnyShapeStyle(.attention) : AnyShapeStyle(.supportingText)
            )
            .lineLimit(typeSize.isAccessibilitySize ? 4 : 2)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.vertical, 2)
  }

  private var title: some View {
    let older = row.section == .olderRequests
    return Text(row.item.title)
      .font(older ? .body : .body.weight(.medium))
      .foregroundStyle(older ? AnyShapeStyle(.supportingText) : AnyShapeStyle(.primary))
  }

  @ViewBuilder private var elapsed: some View {
    if let since = row.since {
      TimelineView(.periodic(from: .now, by: 15)) { context in
        let age = Self.age(sinceMs: since, now: context.date)
        Text(age.short)
          .font(.caption.monospacedDigit())
          .foregroundStyle(.supportingText)
          .accessibilityLabel(
            row.item.status == .waitingOwner ? "waited \(age.spoken)" : "for \(age.spoken)")
      }
    }
  }

  private static func age(sinceMs: Int, now: Date) -> (short: String, spoken: String) {
    let nowMs = Int(now.timeIntervalSince1970 * 1000)
    let seconds = max(0, (nowMs - sinceMs) / 1000)
    let (count, short, unit) =
      seconds < 60
      ? (seconds, "s", "second")
      : seconds < 3600
        ? (seconds / 60, "m", "minute")
        : seconds < 86_400 ? (seconds / 3600, "h", "hour") : (seconds / 86_400, "d", "day")
    return ("\(count)\(short)", "\(count) \(unit)\(count == 1 ? "" : "s")")
  }
}

private struct ActiveWorkChildRowContent: View {
  let child: ActiveWorkChild
  let gap: CGFloat

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: gap) {
      ActiveWorkStatusGlyph(section: ActiveWorkSection(child.status), small: true)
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
