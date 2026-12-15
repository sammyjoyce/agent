import AgentCore
import SwiftUI
import UniformTypeIdentifiers

#if os(iOS)
  import PhotosUI
  import QuickLook
#endif

private struct SidechatDestination: Hashable {
  let target: ScopedEntityID
  let request: UUID
  let initial: SidechatSummary?

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.target == rhs.target && lhs.request == rhs.request
  }
  func hash(into hasher: inout Hasher) {
    hasher.combine(target)
    hasher.combine(request)
  }
}

private enum OpenedDestination: Hashable {
  case job(ScopedEntityID, request: UUID)
  case sidechats(ProfileID?)
  case sidechat(SidechatDestination)
  case dreams
  case dream(DreamRef)
}

private struct DreamsWatch: Equatable {
  let sessions: [DreamSession]
  let active: Bool
}

private struct SidechatSeedTarget: Identifiable, Equatable {
  let id = UUID()
  let lane: ProfileID
  let seed: ReplyReference
}

private enum PresentedSheet: Identifiable, Equatable {
  case settings
  case sourceDetails(ProfileID)
  case activeWork
  case sidechatSettings
  case seedSidechat(SidechatSeedTarget)

  var id: String {
    switch self {
    case .settings: "settings"
    case .sourceDetails(let lane): "sourceDetails-\(lane)"
    case .activeWork: "activeWork"
    case .sidechatSettings: "sidechatSettings"
    case .seedSidechat(let target): "seedSidechat-\(target.id.uuidString)"
    }
  }
}

public struct MainChatView: View {
  @State private var model: ChatModel
  @State private var activityExpansion = ActivityExpansion()
  private let coordinators: Coordinators?
  private let detailLoader: ToolDetailsLoader?
  private let initialScrollTarget: String?
  private let notifications: AppNotifications?
  private let sidechatOwner: ChatModel?
  private let sidechatLane: ProfileID?
  private let sidechatNotifications: AppNotifications?
  private let relatedWork: [SavedConversation]
  private let inspectRelated: ((SavedConversation) -> Void)?
  private let dictation: Dictation?
  @Environment(\.dismiss) private var dismiss
  @FocusState private var composerFocused: Bool
  @State private var presentedSheet: PresentedSheet?
  @State private var focusWorkResponse = false
  @State private var opened: [OpenedDestination] = []
  @State private var handledOpen: OpenRequest?
  @State private var followsLatest = true
  @State private var transcriptWidth: CGFloat = 0
  @State private var userScrolling = false
  @State private var atTop = false
  @State private var latestVisible = true
  @State private var presentedLatest = false
  @State private var visibleItem: String?
  @State private var historyRequest: HistoryNavigation?
  @State private var alertNotice: String?
  @State private var pendingAlertLatest: FeedScope?
  @State private var importingFiles = false
  @State private var pickerHold: UUID?
  @State private var jumpsToLatest = 0
  @State private var sentOrStopped = 0
  #if os(iOS)
    @State private var choosingPhoto = false
    @State private var selectedPhoto: PhotosPickerItem?
    @State private var composerEditor = ComposerEditor()
    @Environment(\.dynamicTypeSize) private var composerTextSize
  #endif
  @AppStorage(AppAppearance.preferenceKey) private var appearance = AppAppearance.system
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.displayScale) private var displayScale

  public init(notifications: AppNotifications, dictation: Dictation? = nil) {
    _model = State(initialValue: notifications.coordinators.chat)
    coordinators = notifications.coordinators
    detailLoader = nil
    initialScrollTarget = nil
    self.notifications = notifications
    sidechatOwner = nil
    sidechatLane = nil
    sidechatNotifications = nil
    relatedWork = []
    inspectRelated = nil
    self.dictation = dictation
  }
  init(
    sidechatModel: ChatModel, sidechatOwner: ChatModel, sidechatLane: ProfileID,
    sidechatNotifications: AppNotifications? = nil, dictation: Dictation? = nil
  ) {
    _model = State(initialValue: sidechatModel)
    coordinators = nil
    detailLoader = nil
    initialScrollTarget = nil
    notifications = nil
    self.sidechatOwner = sidechatOwner
    self.sidechatLane = sidechatLane
    self.sidechatNotifications = sidechatNotifications
    relatedWork = []
    inspectRelated = nil
    self.dictation = dictation
  }
  // Previews and hosted rendering use the real screen with a seeded model,
  // without taking ownership of a live connection or the user's saved address.
  init(
    model: ChatModel, expansion: ActivityExpansion = ActivityExpansion(),
    details: ToolDetailsLoader? = nil, initialScrollTarget: String? = nil,
    relatedWork: [SavedConversation] = [], inspectRelated: ((SavedConversation) -> Void)? = nil,
    dictation: Dictation? = nil
  ) {
    _model = State(initialValue: model)
    _activityExpansion = State(initialValue: expansion)
    coordinators = nil
    detailLoader = details
    self.initialScrollTarget = initialScrollTarget
    notifications = nil
    sidechatOwner = nil
    sidechatLane = nil
    sidechatNotifications = nil
    self.relatedWork = relatedWork
    self.inspectRelated = inspectRelated
    self.dictation = dictation
    _followsLatest = State(initialValue: initialScrollTarget == nil)
  }
  public var body: some View {
    Group {
      if model.activeSidechat != nil {
        chatBody
      } else {
        NavigationStack(path: $opened) {
          chatBody
            .navigationDestination(for: OpenedDestination.self) { destination in
              switch destination {
              case .job(let job, _):
                LaneScreen(model: model, lane: job.profile) {
                  JobDetailView(jobID: job.item, model: model, lane: job.profile)
                }
              case .sidechats(let lane):
                SidechatsListView(
                  model: model, initialLane: lane, notifications: notifications,
                  dictation: dictation)
              case .sidechat(let target):
                LaneScreen(model: model, lane: target.target.profile) {
                  if let initial = target.initial {
                    SidechatChatView(
                      owner: model, lane: target.target.profile, initial: initial,
                      notifications: notifications, dictation: dictation)
                  } else {
                    SidechatRouteLoaderView(
                      owner: model, lane: target.target.profile,
                      conversationID: target.target.item, notifications: notifications,
                      dictation: dictation)
                  }
                }
              case .dreams:
                DreamsView(model: model)
              case .dream(let ref):
                LaneScreen(model: model, lane: ref.lane) {
                  DreamReviewView(model: model, ref: ref)
                }
              }
            }
        }
      }
    }
    .preferredColorScheme(appearance.colorScheme)
  }

  @ViewBuilder
  private var chatBody: some View {
    let workSummary = model.activeWorkSummary
    let waitingDreams = watchesDreams ? model.dreamsToReview : []
    VStack(spacing: 0) {
      StatusCard {
        if !workSummary.isEmpty && !inspecting && model.activeSidechat == nil {
          ActiveWorkStrip(summary: workSummary) { presentedSheet = .activeWork }
        }
        if !waitingDreams.isEmpty {
          DreamsStrip(count: waitingDreams.count) { openDreams(waitingDreams) }
        }
        if model.namesLanes {
          let visibleProfiles = model.profiles.filter { laneState($0) != nil }
          ForEach(visibleProfiles) { profile in laneStatus(profile) }
        } else if let shown = model.scope.coordinator,
          let profile = model.profiles.first(where: { $0.id == shown })
        {
          laneStatus(profile)
        } else if let status = connectionStatus {
          HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(status)
          }
          .statusLine()
          .accessibilityElement(children: .contain)
          .accessibilityIdentifier("connectionStatusBanner")
        }
        ForEach(model.sourceReports.filter { model.scope.shows($0.id) && $0.warning != nil }) {
          report in
          Button {
            presentedSheet = .sourceDetails(report.id)
          } label: {
            HStack(spacing: 10) {
              Image(systemName: "exclamationmark.triangle.fill")
                .controlGlyph(.body).foregroundStyle(.attention).frame(width: 24)
              Group {
                model.namesLanes
                  ? badge(report.id).title + Text(" \(report.warning ?? "")")
                  : Text(report.warning ?? "")
              }
              .multilineTextAlignment(.leading)
              Spacer(minLength: 4)
              Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
            }
            .foregroundStyle(.primary)
            .statusLine()
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("sourceCoverageWarning")
          .accessibilityHint("Show source accounts and errors")
        }
        if inspecting, !relatedWork.isEmpty, let inspectRelated {
          Menu("Related work", systemImage: "point.3.connected.trianglepath.dotted") {
            ForEach(relatedWork, id: \.conversationId) { item in
              Button("\(item.agentId == nil ? "Parent" : "Sub-agent"): \(item.title)") {
                inspectRelated(item)
              }
            }
          }
          .statusLine()
          .accessibilityIdentifier("relatedWork")
        }
        if let alertNotice {
          HStack(alignment: .firstTextBaseline, spacing: 12) {
            Label(alertNotice, systemImage: "bell.badge")
              .frame(maxWidth: .infinity, alignment: .leading)
            Button("Dismiss notification notice", systemImage: "xmark") {
              self.alertNotice = nil
            }
            .labelStyle(.iconOnly).foregroundStyle(.secondary)
            // A full touch target that does not make the row taller.
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()).padding(.vertical, -6)
          }
          .statusLine()
          .accessibilityIdentifier("notificationNotice")
        }
      }
      .animation(reduceMotion ? nil : ChatMotion.context, value: waitingDreams.count)
      transcript.id(model.scope)
      if let error = model.draftError {
        VStack(alignment: .leading) {
          Text(error).font(.callout).foregroundStyle(.red)
          Button("Retry saving the unsent draft") {
            Task {
              if !model.draftReady {
                await model.restoreDraft()
              } else if model.pendingSharedImport {
                await model.receiveSharedDrafts()
              } else {
                _ = await model.saveDraft()
              }
            }
          }
        }.padding(.horizontal)
      }
      if let error = composerError {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
          Text(error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityLabel("Error. \(error)")
          if !model.multiple, unpaired != nil || model.connection != .connected {
            Button("Try again") { tryAgain() }.font(.callout)
          }
        }
        .padding(.horizontal).padding(.vertical, 8)
      }
    }
    .background(.background)
    .onscreenEntity(covered ? nil : .feed(of: model))
    .safeAreaInset(edge: .bottom, spacing: 0) { if !inspecting { composer } }
    .navigationTitle(model.activeSidechat?.title ?? "Beep Boop")
    #if os(iOS)
      .navigationBarTitleDisplayMode(.inline)
      .toolbarBackground(Color(uiColor: .systemBackground), for: .navigationBar)
      .toolbarBackground(.visible, for: .navigationBar)
    #endif
    .toolbar {
      if !inspecting, model.activeSidechat == nil, model.sidechatsSupported {
        #if os(iOS)
          ToolbarItem(placement: .topBarLeading) {
            Button("Side chats", systemImage: "bubble.left.and.bubble.right") {
              leaveComposer()
              opened.append(.sidechats(model.defaultSidechatLane()))
            }
            .tint(.primary)
            .accessibilityIdentifier("sidechatsButton")
          }
        #else
          ToolbarItem(placement: .navigation) {
            Button("Side chats", systemImage: "bubble.left.and.bubble.right") {
              leaveComposer()
              opened.append(.sidechats(model.defaultSidechatLane()))
            }
            .accessibilityIdentifier("sidechatsButton")
          }
        #endif
      }
      ToolbarItem(placement: .principal) {
        if model.multiple && !inspecting && model.activeSidechat == nil {
          ScopeMenu(model: model, badge: badge) { alertNotice = nil }
        } else {
          VStack(spacing: 1) {
            Text(
              model.activeSidechat?.title ?? model.inspectedConversation?.title ?? "Beep Boop"
            ).font(.headline).lineLimit(1)
            Text(model.model.split(separator: "/").last.map(String.init) ?? model.model)
              .font(.caption).foregroundStyle(.primary.opacity(0.65)).lineLimit(1)
          }.accessibilityElement(children: .combine)
        }
      }
      ToolbarItem(placement: .primaryAction) {
        if inspecting {
          Button("Done") { dismiss() }.accessibilityIdentifier("closeWorkInspection")
        } else if model.activeSidechat != nil, sidechatOwner != nil, sidechatLane != nil {
          Button("Side chat settings", systemImage: "slider.horizontal.3") {
            composerFocused = false
            #if os(iOS)
              UIApplication.shared.sendAction(
                #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            #endif
            presentedSheet = .sidechatSettings
          }
          .tint(.primary)
          .accessibilityIdentifier("sidechatSettingsButton")
        } else {
          Button("Connection", systemImage: "slider.horizontal.3") {
            composerFocused = false
            #if os(iOS)
              // The iOS draft is a UIKit text view, which focus state does not reach.
              UIApplication.shared.sendAction(
                #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            #endif
            presentedSheet = .settings
          }
          .tint(.primary)
        }
      }
    }
    .sheet(item: $presentedSheet, onDismiss: focusAfterWorkResponse) { sheet in
      Group {
        switch sheet {
        case .settings:
          connectionSettings
        case .sourceDetails(let lane):
          NavigationStack {
            SourceDetailsView(model: model, preferredLane: lane)
              .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                  Button("Done") { presentedSheet = nil }
                }
              }
          }
        case .activeWork:
          ActiveWorkSheet(
            model: model,
            openSidechat: { lane, conversationID in
              presentedSheet = nil
              opened.append(
                .sidechat(
                  SidechatDestination(
                    target: ScopedEntityID(profile: lane, item: conversationID),
                    request: UUID(), initial: nil)))
            },
            respond: { target in
              Task {
                guard await model.respond(inChatTo: target), case .activeWork? = presentedSheet
                else { return }
                focusWorkResponse = true
                presentedSheet = nil
              }
            })
        case .sidechatSettings:
          if let sidechat = model.activeSidechat, let sidechatOwner, let sidechatLane {
            SidechatSettingsSheet(
              owner: sidechatOwner, lane: sidechatLane, sidechatModel: model, sidechat: sidechat,
              notifications: sidechatNotifications)
          }
        case .seedSidechat(let target):
          CreateSidechatSheet(model: model, lane: target.lane, seed: target.seed) { created in
            opened.append(
              .sidechat(
                SidechatDestination(
                  target: ScopedEntityID(profile: target.lane, item: created.conversationId),
                  request: UUID(), initial: created)))
          }
        }
      }
      .preferredColorScheme(appearance.colorScheme)
    }
    .fileImporter(
      isPresented: $importingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true
    ) { result in
      switch result {
      case .success(let urls): model.attach(urls: urls)
      case .failure(let error): model.failure = error.localizedDescription
      }
      endPicker()
    } onCancellation: {
      endPicker()
    }
    .dropDestination(for: URL.self) { urls, _ in
      guard !inspecting, !dictating, model.draftReady, !urls.isEmpty else { return false }
      model.attach(urls: urls)
      return true
    }
    #if os(iOS)
      .quickLookPreview($model.previewURL)
      .photosPicker(isPresented: $choosingPhoto, selection: $selectedPhoto, matching: .images)
      .onChange(of: choosingPhoto) { _, open in
        if !open { endPicker() }
      }
      .onChange(of: selectedPhoto) { _, photo in
        guard let photo else { return }
        let attaching = model.attach(photo: photo)
        endPicker()
        Task {
          await attaching?.value
          selectedPhoto = nil
        }
      }
    #endif
    .task {
      guard let coordinators else { return }
      await model.restoreDraft()
      // With nothing saved, start on the Add form.
      if coordinators.profiles.isEmpty { presentedSheet = .settings }
    }
    .task(id: DreamsWatch(sessions: model.dreamSessions, active: scenePhase == .active)) {
      guard watchesDreams, scenePhase == .active else { return }
      await model.refreshDreams()
    }
    .onChange(of: scenePhase) { _, phase in
      notifications?.mainVisible = mainVisible
      Task {
        // Attached sessions share the same scene lifecycle as configured ones. Saved
        // coordinators follow the app's phase through `Coordinators`, and side chat sessions
        // follow their parent session's connect/disconnect, never a second competing call here.
        // Publish connection intent before file I/O can yield to a newer phase.
        if coordinators == nil && model.activeSidechat == nil {
          await model.setActive(phase == .active)
        }
        if phase == .active {
          await model.receiveSharedDrafts()
        } else {
          _ = await model.saveDraft()
        }
      }
    }
    .onAppear { notifications?.mainVisible = mainVisible }
    .onDisappear { notifications?.mainVisible = .hidden }
    .onChange(of: model.scope) { _, scope in
      if pendingAlertLatest != scope { pendingAlertLatest = nil }
      followsLatest = true
      userScrolling = false
      atTop = false
      latestVisible = true
      presentedLatest = false
      visibleItem = nil
      activityExpansion = ActivityExpansion()
      if case .latest(_, scope: scope)? = historyRequest { return }
      historyRequest = model.includesLatest ? nil : .latest(UUID(), scope: scope)
    }
    .onChange(of: presentedSheet) { _, _ in notifications?.mainVisible = mainVisible }
    .onChange(of: opened) { _, _ in notifications?.mainVisible = mainVisible }
    .onChange(of: latestVisible) { _, _ in notifications?.mainVisible = mainVisible }
    .onChange(of: model.includesLatest) { _, _ in notifications?.mainVisible = mainVisible }
    .onChange(of: model.connection) { _, connection in
      guard connection == .connected, pendingAlertLatest == model.scope else { return }
      pendingAlertLatest = nil
      historyRequest = .latest(UUID(), scope: model.scope)
    }
    .onChange(of: notifications?.openRequest, initial: true) { _, request in
      // The initial call runs again whenever the feed reappears, as after Back from an opened
      // job, so each request is handled once.
      guard let request, request != handledOpen else { return }
      handledOpen = request
      presentedSheet = nil
      switch request.destination {
      case .job(let job):
        opened = [.job(job, request: request.id)]
      case .sidechat(let target):
        dictation?.stop(for: model)
        opened = [
          .sidechat(SidechatDestination(target: target, request: request.id, initial: nil))
        ]
      case .feed(let notice):
        opened = []
        followsLatest = true
        alertNotice = notice
        pendingAlertLatest = model.connection == .connected ? nil : model.scope
        historyRequest = .latest(UUID(), scope: model.scope)
      }
    }
  }
  private var mainVisible: MainVisibility {
    scenePhase == .active && !covered
      ? .visible(atLatest: latestVisible && model.includesLatest) : .hidden
  }
  private var covered: Bool {
    presentedSheet != nil || !opened.isEmpty
  }
  private var inspecting: Bool { model.inspectedConversation != nil }
  private var watchesDreams: Bool { !inspecting && model.activeSidechat == nil }

  private func leaveComposer() {
    dictation?.stop(for: model)
    composerFocused = false
    #if os(iOS)
      UIApplication.shared.sendAction(
        #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    #endif
  }

  private func openDreams(_ waiting: [DreamRef]) {
    leaveComposer()
    opened.append(.dreams)
    if waiting.count == 1, let only = waiting.first { opened.append(.dream(only)) }
  }
  /// A saved profile that is not paired yet. It shows its held messages and takes no sends.
  private var unpaired: CoordinatorProfile? { coordinators?.profiles.first { $0.pin == nil } }
  /// The error under the feed. With one coordinator saved, an unpaired one's pairing error stands
  /// in for the composer's latest failure, after what the composer reported.
  private var composerError: String? {
    guard !model.multiple, let pairing = unpaired.flatMap({ coordinators?.pairingError[$0.id] })
    else { return model.error }
    return (model.reports + [pairing]).joined(separator: " ")
  }
  private var connectionStatus: String? {
    if let unpaired, coordinators?.pairingError[unpaired.id] == nil {
      return ConnectionState.connecting.label
    }
    return model.connection == .connecting || model.connection == .reconnecting
      ? model.connection.label : nil
  }
  private func tryAgain() {
    if let unpaired, let coordinators {
      coordinators.retryPairing(unpaired.id)
    } else {
      Task { await model.reconnect() }
    }
  }
  /// Each coordinator's name and color, with two or more saved. Empty otherwise, which keeps
  /// the one-coordinator feed as it was.
  private var badges: [ProfileID: CoordinatorBadge] {
    guard model.multiple else { return [:] }
    return Dictionary(
      model.profiles.enumerated().map { index, profile in
        (
          profile.id,
          CoordinatorBadge(
            name: profile.name.description,
            color: colorScheme == .dark
              ? coordinatorPalette[index % 4].dark : coordinatorPalette[index % 4].light)
        )
      }, uniquingKeysWith: { first, _ in first })
  }
  private func badge(_ id: ProfileID) -> CoordinatorBadge {
    badges[id] ?? CoordinatorBadge(name: model.name(id), color: .secondary)
  }
  /// Why a coordinator needs a line above the feed, or nil while it is connected and quiet.
  private func laneState(_ profile: CoordinatorProfile) -> (
    message: String, waiting: Bool, retry: Bool
  )? {
    guard model.paired(profile.id) else {
      if let error = coordinators?.pairingError[profile.id] { return (error, false, true) }
      return (ConnectionState.connecting.label, true, false)
    }
    guard let snapshot = model.snapshots[profile.id] else {
      return (ConnectionState.connecting.label, true, false)
    }
    if let error = model.laneError(profile.id) {
      return (error, false, snapshot.connection != .connected)
    }
    switch snapshot.connection {
    case .connected: return nil
    case .connecting, .reconnecting: return (snapshot.connection.label, true, false)
    case .disconnected: return (snapshot.connection.label, false, true)
    }
  }
  private func statusText(_ profile: CoordinatorProfile) -> String {
    laneState(profile)?.message ?? ConnectionState.connected.label
  }
  @ViewBuilder private func laneStatus(_ profile: CoordinatorProfile) -> some View {
    if let state = laneState(profile) {
      HStack(spacing: 10) {
        if state.waiting {
          ProgressView().controlSize(.small)
        } else {
          Image(systemName: state.retry ? "wifi.exclamationmark" : "exclamationmark.circle")
            .foregroundStyle(.secondary).accessibilityHidden(true)
        }
        (model.namesLanes
          ? badge(profile.id).title + Text(" \(state.message)")
          : Text(state.message))
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
          .accessibilityLabel("\(profile.name.description). \(state.message)")
        if state.retry {
          Button("Try again") {
            if !model.paired(profile.id), let coordinators {
              coordinators.retryPairing(profile.id)
            } else {
              Task { await model.reconnect(profile.id) }
            }
          }
          .statusAction()
          .accessibilityLabel("Try \(profile.name.description) again")
        }
      }
      .statusLine()
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("connectionStatusBanner")
    }
  }
  private var transcript: some View {
    let items = model.transcriptItems
    let starts = model.namesLanes ? TranscriptItem.runStarts(items) : []
    let badges = badges
    return ScrollViewReader { scroll in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 18) {
          // Pagination is section structure, not transcript content. Keep
          // one lazy layout so explicit row targets remain discoverable.
          Section {
            if model.rows.isEmpty && model.shownHeld.isEmpty {
              ZStack {
                // The empty state sits near the middle of the feed, and still gets its own
                // height when the feed is shorter than it, as with large text in landscape.
                Color.clear.containerRelativeFrame(.vertical) { height, _ in height * 0.7 }
                ContentUnavailableView {
                  Label("No messages yet", systemImage: "bubble.left.and.text.bubble.right")
                } description: {
                  if !inspecting, model.connection == .connected {
                    Text("Send a message to start the conversation.")
                      .foregroundStyle(.primary.opacity(0.65))
                  }
                }
              }
            }
            if let heldError = model.heldError {
              Text(heldError).font(.callout).foregroundStyle(.red)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(model.shownHeld) { message in
              HeldMessageRow(
                message: message,
                restore: { Task { await model.restoreHeld(message) } },
                discard: { Task { await model.discardHeld(message) } }
              )
              .confirmationDialog(
                "Who should get this message?",
                isPresented: Binding(
                  get: { model.asking?.id == message.id }, set: { if !$0 { model.stopAsking() } }),
                titleVisibility: .visible
              ) {
                ForEach(model.heldChoices) { profile in
                  Button(profile.name.description) {
                    Task { await model.restoreHeld(message, for: profile.id) }
                  }
                }
              } message: {
                Text(model.heldNote(message))
              }
            }
            ForEach(items) { item in
              Group {
                if starts.contains(item.id), let lane = item.lane, let badge = badges[lane] {
                  VStack(alignment: .leading, spacing: 6) {
                    badge.title.font(.footnote).accessibilityLabel("From \(badge.name)")
                    transcriptItem(item, badges: badges)
                  }
                } else {
                  transcriptItem(item, badges: badges)
                }
              }
              .id(item.id)
            }
          } header: {
            if model.canLoadEarlier {
              Button {
                requestHistory()
              } label: {
                Text("Load earlier messages")
                  .opacity(model.loadingHistory ? 0 : 1)
                  .overlay {
                    if model.loadingHistory { ProgressView().controlSize(.small) }
                  }
              }
              .accessibilityLabel("Load earlier messages")
              .accessibilityValue(model.loadingHistory ? "Loading" : "")
              .statusAction()
              .disabled(model.loadingHistory).frame(maxWidth: .infinity).padding(.vertical)
              .id(TranscriptControlAnchor.earlier)
              .onScrollVisibilityChange(threshold: 0.1) { visible in
                // Initial/live-tail layout is not an instruction to page backward.
                if visible && presentedLatest && !followsLatest { requestHistory() }
              }
            }
          }
          if model.busy {
            HStack(spacing: 8) {
              ProgressView().controlSize(.mini)
              Text("Working…").font(.footnote).foregroundStyle(.supportingText)
            }.frame(maxWidth: .infinity, alignment: .leading)
              .accessibilityLabel("Beep Boop is working")
          }
          Color.clear.frame(height: 16).id(TranscriptControlAnchor.latest)
        }
        .scrollTargetLayout()
        .padding([.horizontal, .top]).frame(maxWidth: 720).frame(maxWidth: .infinity)
        .overlay(alignment: .top) { if showsLatestBar { latestBarTapShield } }
      }
      .accessibilityIdentifier("transcript")
      .scrollDismissesKeyboard(.interactively)
      .scrollBounceBehavior(.always, axes: .vertical)
      .defaultScrollAnchor(initialScrollTarget == nil ? .bottom : .top, for: .initialOffset)
      // Keep the live bottom through keyboard and composer size changes.
      .defaultScrollAnchor(followsLatest ? .bottom : nil, for: .sizeChanges)
      .scrollPosition(
        id: Binding(
          // Keep the observed row binding stable when leaving the live tail. Switching from nil
          // to an already-visible ID makes SwiftUI align that row's top, jumping across a tall
          // message and stranding subsequent downward drags at the start of the transcript.
          get: { visibleItem },
          set: { item in
            // Structural controls have no transcript row ID. Keep the real
            // reading anchor when a paging control temporarily leads.
            if let item { visibleItem = item }
          }), anchor: .top
      )
      .task {
        if let initialScrollTarget {
          await Task.yield()
          scroll.scrollTo(initialScrollTarget, anchor: .top)
        }
      }
      .task(id: historyRequest) {
        guard let request = historyRequest else { return }
        switch request {
        case .earlier(_, let anchorID, let scope):
          await model.history(anchorID: anchorID, in: scope)
        case .latest(_, let scope):
          await model.latestHistory(in: scope)
        case .entry(_, let entryID, let scope):
          guard scope == model.scope,
            let target = model.transcriptItems.first(where: { item in
              if case .message(let row) = item { return row.row.entryID == entryID }
              return false
            })
          else { break }
          followsLatest = false
          withAnimation(reduceMotion ? nil : ChatMotion.scroll) {
            scroll.scrollTo(target.id, anchor: .center)
          }
        }
        if !Task.isCancelled { historyRequest = nil }
      }
      .onScrollPhaseChange { _, phase in
        userScrolling = phase == .interacting || phase == .decelerating
        if userScrolling {
          followsLatest = latestVisible
          if atTop { requestHistory() }
        }
      }
      .onChange(of: followsLatest && !userScrolling) { _, following in
        // Following the latest, code scrolls without updating the binding, so a row left there
        // goes stale. A size change, such as the composer growing, would scroll back to it.
        if following { visibleItem = nil }
      }
      .onScrollGeometryChange(for: TranscriptEdges.self) { geometry in
        TranscriptEdges(
          top: geometry.contentOffset.y + geometry.contentInsets.top <= 80,
          latest: geometry.visibleRect.maxY >= geometry.contentSize.height - 1 / displayScale)
      } action: { _, current in
        atTop = current.top
        latestVisible = current.latest
        if current.latest && !model.rows.isEmpty { presentedLatest = true }
        // Reflow preserves reading intent. A person's scroll can leave the
        // live tail or return to it; explicit navigation sets its own intent.
        if userScrolling { followsLatest = current.latest }
      }
      .onScrollGeometryChange(for: CGFloat.self) {
        $0.containerSize.width
      } action: { _, current in
        transcriptWidth = current
      }
      .task(id: transcriptWidth) {
        guard transcriptWidth > 0 else { return }
        // Apply a width change outside the geometry callback.
        // SwiftUI cancels an obsolete width request or a removed transcript.
        await Task.yield()
        if !Task.isCancelled && followsLatest && !userScrolling {
          scroll.scrollTo(TranscriptControlAnchor.latest, anchor: .bottom)
        }
      }
      .onChange(of: model.revision) { _, _ in
        if followsLatest { scroll.scrollTo(TranscriptControlAnchor.latest, anchor: .bottom) }
      }
      .onChange(of: activityExpansion.groups) { _, _ in
        if followsLatest && !userScrolling {
          Task { @MainActor in
            await Task.yield()
            if followsLatest && !userScrolling {
              scroll.scrollTo(TranscriptControlAnchor.latest, anchor: .bottom)
            }
          }
        }
      }
      .onScrollGeometryChange(for: CGFloat.self) { geometry in
        geometry.containerSize.height
      } action: { old, new in
        // A taller composer, such as one opening the picker, makes the feed shorter. SwiftUI keeps
        // its bottom in view for a short feed but not for a long one.
        if new < old && followsLatest && !userScrolling {
          scroll.scrollTo(TranscriptControlAnchor.latest, anchor: .bottom)
        }
      }
      .onChange(of: handledOpen) { _, request in
        guard case .feed? = request?.destination else { return }
        followsLatest = true
        scroll.scrollTo(TranscriptControlAnchor.latest, anchor: .bottom)
      }
      .clipped()
      .overlay(alignment: .top) { ScrollEdgeFade(fading: .top) }
      .safeAreaInset(edge: .bottom, spacing: 0) {
        VStack(spacing: 0) {
          if showsLatestBar {
            HStack {
              Spacer()
              Button("Latest", systemImage: "arrow.down") {
                jumpsToLatest += 1
                followsLatest = true
                historyRequest = .latest(UUID(), scope: model.scope)
                withAnimation(reduceMotion ? nil : ChatMotion.scroll) {
                  scroll.scrollTo(TranscriptControlAnchor.latest, anchor: .bottom)
                }
              }
              .accessibilityIdentifier("latest-messages")
              .glassButtonStyle().buttonBorderShape(.capsule).tint(.primary)
              .sensoryFeedback(.impact(weight: .light), trigger: jumpsToLatest)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            // A drag that starts on the bar scrolls the transcript under it.
            .background { Rectangle().fill(.background).allowsHitTesting(false) }
          }
        }
        .frame(maxWidth: .infinity)
        .background(alignment: .top) {
          ScrollEdgeFade(fading: .bottom).offset(y: -ScrollEdgeFade.height)
        }
      }
    }
  }
  private var showsLatestBar: Bool {
    (!latestVisible || !model.includesLatest) && !model.rows.isEmpty
  }
  /// Takes a tap on the Latest bar, which would otherwise reach a row that the bar hides. It lies
  /// in the scroll content, from the lower edge of the visible transcript down, so a drag that
  /// starts on it still scrolls. A view outside the scroll content that took the touch would stop
  /// that drag.
  private var latestBarTapShield: some View {
    // Extra height only reaches further down, away from the visible transcript.
    let tallerThanTheBar: CGFloat = 2000
    let aboveTheFirstRow = -tallerThanTheBar
    return Color.clear.frame(height: tallerThanTheBar).contentShape(Rectangle())
      .onTapGesture {}
      .accessibilityHidden(true)
      .visualEffect { content, geometry in
        content.offset(y: geometry.bounds(of: .scrollView)?.maxY ?? aboveTheFirstRow)
      }
  }
  private func requestHistory() {
    guard historyRequest == nil, !model.loadingHistory, model.canLoadEarlier else { return }
    followsLatest = false
    let anchor =
      model.transcriptItems.first(where: { $0.id == visibleItem })
      ?? model.transcriptItems.first
    historyRequest = .earlier(UUID(), anchorID: anchor?.anchorID, scope: model.scope)
  }
  @ViewBuilder private func transcriptItem(
    _ item: TranscriptItem, badges: [ProfileID: CoordinatorBadge]
  ) -> some View {
    switch item {
    case .message(let row):
      let entryID = row.row.entryID
      let canReply =
        model.inspectedConversation == nil && entryID != nil && row.row.role.canReply
        && !model.producingWorkResponse
      let onStartSidechat: (() -> Void)? = {
        guard !inspecting, model.activeSidechat == nil, let entryID,
          let lane = row.lane ?? model.profiles.first?.id,
          model.snapshots[lane]?.sidechatsSupported == true,
          !row.row.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { return nil }
        return {
          presentedSheet = .seedSidechat(
            SidechatSeedTarget(
              lane: lane,
              seed: ReplyReference(
                entryId: entryID, excerpt: String(row.row.text.prefix(600)), role: row.row.role)))
        }
      }()
      MessageRow(
        model: row, retry: { id in Task { await model.retry(id) } },
        restore: { id in Task { await model.restore(id) } },
        discard: { id in Task { await model.discard(id) } },
        preview: { file in Task { await model.preview(file, lane: row.lane) } },
        onReply: canReply ? { model.reply(to: row) } : nil,
        onTapReplyQuote: { targetEntryID in
          historyRequest = .entry(UUID(), entryID: targetEntryID, scope: model.scope)
        },
        onStartSidechat: onStartSidechat,
        badges: badges, implied: model.scope.coordinator)
    case .activity(let group):
      let isLiveTailGroup =
        followsLatest && group.id == model.transcriptItems.last?.id
        && (group.running || model.busy)
      ActivityGroupView(
        group: group, expansion: $activityExpansion,
        details: { row in try await loadDetails(row, lane: group.lane) },
        onExpand: { followsLatest = false },
        onExpandGroup: {
          if !isLiveTailGroup { followsLatest = false }
        },
        preview: { file in Task { await model.preview(file, lane: group.lane) } })
    }
  }
  private func loadDetails(_ row: ChatRow, lane: ProfileID?) async throws -> ToolDetails {
    if let detailLoader { return try await detailLoader(row) }
    return try await model.toolDetails(for: row, lane: lane)
  }
  private var isDictatingHere: Bool { dictation?.take?.target.chat === model }
  private var ownsDictationChrome: Bool { model.activeSidechat != nil || !covered }
  private var dictating: Bool { isDictatingHere }
  #if os(iOS)
    private var dictationTarget: DictationTarget {
      DictationTarget(
        chat: model, reserve: composerEditor.reserve, insert: composerEditor.insert,
        unlock: composerEditor.unlock)
    }
  #endif
  private var showsStop: Bool {
    model.workResponseTarget == nil && !model.admitting && model.busy
      && model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && model.attachments.isEmpty
  }

  private func beginPicker() -> Bool {
    pickerHold = model.beginPicker()
    return pickerHold != nil
  }

  private func endPicker() {
    guard let pickerHold else { return }
    self.pickerHold = nil
    model.endPicker(pickerHold)
  }

  private func focusAfterWorkResponse() {
    guard focusWorkResponse else { return }
    focusWorkResponse = false
    guard model.workResponseTarget != nil, model.draftReady, !dictating else { return }
    #if os(iOS)
      composerEditor.view?.becomeFirstResponder()
    #else
      composerFocused = true
    #endif
  }

  private func composerContextBanner(
    heading: String, excerpt: String, lines: Int, id: String, cancel: String, cancelID: String
  ) -> some View {
    QuotedMessageBar(
      heading: heading, excerpt: excerpt, accentColor: Color.accentColor, lineLimit: lines
    ) {
      Spacer(minLength: 4)
      Button(cancel, systemImage: "xmark.circle.fill") {
        model.clearComposerContext()
      }
      .labelStyle(.iconOnly)
      .foregroundStyle(.secondary)
      .frame(minWidth: 36, minHeight: 36)
      .disabled(model.producingWorkResponse)
      .accessibilityIdentifier(cancelID)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .concentricBackground(.fill.quaternary, fallbackRadius: Self.composerInnerRadius)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier(id)
    .transition(reduceMotion ? .identity : ChatMotion.contextEntrance)
  }
  /// Half of a 44-point control plus the padding around it.
  private static let composerRadius: CGFloat = 27
  private static let composerPadding: CGFloat = 5
  private static let composerInnerRadius = composerRadius - composerPadding
  private static let composerShape = RoundedRectangle(
    cornerRadius: composerRadius, style: .continuous)
  private var composerLayout: AnyLayout {
    #if os(iOS)
      AnyLayout(
        ComposerLayout(singleLineHeight: ComposerField.singleLineHeight(at: composerTextSize)))
    #else
      AnyLayout(HStackLayout(alignment: .bottom, spacing: 4))
    #endif
  }
  private var composer: some View {
    VStack(spacing: 6) {
      if !model.pickerMatches.isEmpty, !dictating { picker }
      #if os(iOS)
        if let dictation, isDictatingHere || ownsDictationChrome {
          DictationStatus(dictation: dictation, chat: model)
        }
      #endif
      if let recovered = model.recoveredWorkResponse {
        VStack(alignment: .leading, spacing: 3) {
          Text("Unsent response · \(recovered.metadata.reference.title)")
            .font(.caption.weight(.semibold))
          Button("Restore work response") { Task { await model.restoreRecoveredWorkResponse() } }
            .disabled(!model.canRestoreWorkResponse || dictating)
          if !model.canRestoreWorkResponse {
            Text("Send or clear the current draft to restore this response.").font(.caption)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
      }
      VStack(spacing: 6) {
        if let reply = model.replyTarget {
          composerContextBanner(
            heading: "Replying to \(reply.role.speakerLabel)", excerpt: reply.excerpt, lines: 1,
            id: "replyTargetBanner", cancel: "Cancel reply", cancelID: "cancelReplyButton")
        } else if let work = model.workResponseTarget?.reference {
          composerContextBanner(
            heading: "Responding in \(work.coordinator) chat", excerpt: work.excerpt, lines: 2,
            id: "workResponseBanner", cancel: "Cancel work response", cancelID: "cancelWorkResponse"
          )
        }
        if !model.attachments.isEmpty {
          HStack {
            Text("Unsent attachments").font(.caption.weight(.medium))
            Spacer()
          }
          .padding(.horizontal, 10).padding(.top, 4)
          ScrollView(.horizontal) {
            HStack(spacing: 8) {
              ForEach(model.attachments) { file in
                HStack(spacing: 0) {
                  AttachmentLabel(reference: file.reference)
                  Button("Remove \(file.reference.name)", systemImage: "xmark.circle.fill") {
                    Task { await model.removeAttachment(file) }
                  }
                  .labelStyle(.iconOnly).symbolRenderingMode(.hierarchical)
                  .foregroundStyle(.secondary).frame(minWidth: 44, minHeight: 44)
                  .disabled(model.admitting || model.preparingAttachments)
                }
              }
            }
            .padding(.horizontal, 5)
          }
          .scrollIndicators(.hidden)
        }
        composerLayout {
          Menu {
            Section("Attachments") {
              Button("Choose files", systemImage: "folder") { importingFiles = beginPicker() }
              #if os(iOS)
                Button("Choose photo", systemImage: "photo") { choosingPhoto = beginPicker() }
              #endif
            }.disabled(
              model.admitting || model.preparingAttachments || dictating
                || model.attachments.count >= AttachmentLimits.maximumCount)
            Menu("Commands", systemImage: "command") {
              ForEach(model.commands, id: \.usage) { command in
                Button {
                  model.insertCommand(command)
                } label: {
                  Text(command.usage)
                  Text(command.description)
                }
              }
            }.disabled(
              model.admitting || dictating || model.commands.isEmpty
                || model.workResponseTarget != nil)
            Picker("Delivery", selection: $model.mode) {
              Text("Steer").tag(InputMode.steer)
              Text("Follow-up").tag(InputMode.followUp)
            }.pickerStyle(.inline).disabled(model.admitting || dictating)
            if model.busy {
              Button("Stop response", systemImage: "stop.fill") {
                let shown = model.scope
                Task { await model.interrupt(in: shown) }
              }
            }
          } label: {
            Image(systemName: "plus").controlGlyph(.title3)
              .frame(width: 44, height: 44).contentShape(Circle())
          }
          .tint(.primary).accessibilityLabel("Add attachments or commands")
          .accessibilityIdentifier("composerMenu").disabled(!model.draftReady)
          #if os(macOS)
            PasteButton(supportedContentTypes: [.image]) { providers in
              model.attach(providers: providers)
            }
            .labelStyle(.iconOnly).buttonBorderShape(.circle)
            .frame(minWidth: 44, minHeight: 44)
            .accessibilityLabel("Paste images")
            .disabled(
              !model.draftReady || model.preparingAttachments || model.admitting || dictating
                || model.attachments.count >= AttachmentLimits.maximumCount)
          #endif
          Group {
            #if os(iOS)
              draftField
            #else
              // Top-aligned, so a wrapping draft's first line stays beside the chip.
              HStack(alignment: .top, spacing: 4) {
                if let recipient = model.shownChip { chip(recipient) }
                // A key that leaves the text as it was, such as one finishing an inline
                // prediction, gets no field update, and SwiftUI then drops the next change made in
                // code, such as Send's clear. A new binding each render gives the field that update.
                TextField(
                  placeholder, text: Binding(get: { model.draft }, set: { model.draft = $0 }),
                  axis: .vertical
                )
                .focused($composerFocused)
                .lineLimit(1...6).textFieldStyle(.plain).padding(.vertical, 11)
                .padding(.horizontal, 2)
                .accessibilityLabel("Message the coordinator").accessibilityIdentifier(
                  "Message the coordinator")
              }
            #endif
          }
          .disabled(!model.draftReady)
          // The field drops a rewrite made inside its own write, so the tag moves after it. Tags are
          // read from committed text alone, so one an input method composes moves once committed.
          .onChange(of: model.committed) { model.promoteTypedTag() }
          // Mark the complete editor subview, not a view inside its modifiers.
          .layoutValue(key: ComposerEditorLayoutKey.self, value: true)
          #if os(iOS)
            if let dictation, dictation.model != .unsupported {
              MicButton(dictation: dictation, target: dictationTarget)
            }
          #endif
          Button {
            if showsStop {
              sentOrStopped += 1
              let shown = model.scope
              Task { await model.interrupt(in: shown) }
            } else {
              #if os(iOS)
                let sent = composerEditor.submit { text in
                  model.draft = text
                  return model.submit()
                }
              #else
                let sent = model.submit()
              #endif
              if sent { sentOrStopped += 1 }
            }
          } label: {
            Group {
              if model.admitting || model.preparingAttachments {
                ProgressView().tint(colorScheme == .dark ? .black : .white)
              } else {
                Image(systemName: showsStop ? "stop.fill" : "arrow.up")
                  .font(.system(size: 15, weight: .semibold))
                  .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
                  .animation(reduceMotion ? nil : ChatMotion.control, value: showsStop)
              }
            }
            // Fixed colors, because glass draws a `.primary` fill as a translucent one.
            .foregroundStyle(colorScheme == .dark ? Color.black : Color.white)
            .frame(width: 32, height: 32)
            .background(colorScheme == .dark ? Color.white : Color.black, in: Circle())
            .opacity(showsStop || (model.canSend && !dictating) ? 1 : 0.25)
            .frame(width: 44, height: 44).contentShape(Circle())
          }
          .buttonStyle(.plain)
          .sensoryFeedback(.impact(weight: .light), trigger: sentOrStopped)
          .disabled(showsStop ? model.connection != .connected : !model.canSend || dictating)
          .accessibilityLabel(
            showsStop ? "Stop response" : model.mode == .steer ? "Send message" : "Queue follow-up")
        }
      }
      .padding(Self.composerPadding)
      .containerShape(Self.composerShape)
      .glassSurface(in: Self.composerShape)
      if model.addressesByName || model.workResponseTarget != nil {
        RecipientLine(model: model)
      }
    }
    .padding(.horizontal, 12).padding(.vertical, 8).background(.background)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("messageComposer")
    #if os(iOS)
      .confirmationDialog(
        dictation?.offering?.question ?? "",
        isPresented: Binding(
          get: { ownsDictationChrome && dictation?.offering != nil },
          set: { if !$0 { dictation?.offering = nil } }),
        titleVisibility: .visible
      ) {
        Button("Download") { dictation?.download() }
        Button(dictation?.offering?.cellular == true ? "Not now" : "Cancel", role: .cancel) {}
      } message: {
        Text("What you say never leaves this iPhone.")
      }
    #endif
  }
  private var placeholder: String {
    if let sidechat = model.activeSidechat {
      return model.mode == .steer ? "Message \(sidechat.title)" : "Queue a follow-up"
    }
    if let shown = model.scope.coordinator {
      return model.mode == .steer
        ? "Message \(model.name(shown))" : "Queue a follow-up for \(model.name(shown))"
    }
    return model.mode == .steer ? "Message Beep Boop" : "Queue a follow-up"
  }
  #if os(iOS)
    /// The draft with the chip on its first line, like a word typed there.
    private var draftField: some View {
      ComposerField(
        text: model.draft, placeholder: placeholder,
        compactPlaceholder: model.mode == .steer ? "Message" : "Follow-up",
        chip: model.shownChip.map {
          let badge = badge($0)
          return .init(
            name: badge.name, color: UIColor(badge.color),
            removable: !model.admitting && !dictating)
        }, editor: composerEditor, promotion: model.promotion, restoredFrom: model.restoredFrom,
        provisional: isDictatingHere ? (dictation?.take?.provisional ?? "") : "",
        reservation: isDictatingHere ? dictation?.take?.reservation : nil,
        canPasteImages: { model.canPasteImages },
        pasteImages: { model.attach(providers: $0) },
        edit: { model.edit($0, committed: $1) }, removeChip: { model.removeChip() })
    }
  #else
    private func chip(_ recipient: ProfileID) -> some View {
      let badge = badge(recipient)
      return Button {
        model.removeChip()
      } label: {
        HStack(spacing: 3) {
          Text("@\(badge.name)").fontWeight(.semibold)
          Image(systemName: "xmark.circle.fill").font(.caption)
        }
        // The field's vertical padding, so the chip's text shares its first line.
        .padding(.vertical, 11).foregroundStyle(badge.color).frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain).disabled(model.admitting).accessibilityLabel("To \(badge.name)")
      .accessibilityHint(
        "Removes the recipient. The draft is addressed to every coordinator and may need All to send."
      )
    }
  #endif
  /// Saved names matching an `@` being typed. Choosing one sets the composer's recipient.
  private var picker: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(model.pickerMatches) { profile in
        Button {
          model.choose(profile.id)
        } label: {
          HStack(spacing: 10) {
            Circle().fill(badge(profile.id).color).frame(width: 8, height: 8)
            Text(profile.name.description).foregroundStyle(.primary)
          }
          .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          .padding(.horizontal, 12).contentShape(Rectangle())
        }
        .buttonStyle(.plain).accessibilityLabel("Send to \(profile.name.description)")
      }
    }
    .padding(6).frame(maxWidth: 220)
    .glassSurface(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .frame(maxWidth: .infinity, alignment: .leading).padding(.leading, 44)
  }
  private var connectionSettings: some View {
    NavigationStack {
      Form {
        if model.multiple, let shown = model.scope.coordinator,
          let profile = model.profiles.first(where: { $0.id == shown })
        {
          Section(model.name(shown)) {
            LabeledContent("Status", value: statusText(profile))
            LabeledContent("Model", value: model.model)
            CoordinatorControls(
              model: model, lane: shown, notifications: notifications, dictation: dictation)
          }
        }
        Section {
          if !model.multiple {
            LabeledContent("Status", value: model.connection.label)
            LabeledContent("Model", value: model.model)
          }
          NavigationLink("Sources") { SourceDetailsView(model: model) }
          DreamsLink(model: model)
          if !model.multiple, let lane = model.profiles.first?.id {
            CoordinatorControls(
              model: model, lane: lane, notifications: notifications, dictation: dictation)
          }
          Picker("Appearance", selection: $appearance) {
            ForEach(AppAppearance.allCases) { appearance in
              Text(appearance.label).tag(appearance)
            }
          }
          .pickerStyle(.menu).tint(.primary).accessibilityIdentifier("appearancePicker")
        }
        #if os(iOS)
          if let dictation, let summary = voiceModelSummary(dictation) {
            Section {
              LabeledContent("Voice model", value: summary)
              if dictation.diskUsage > 0 {
                Button("Remove voice model", role: .destructive) { dictation.removeModel() }
                  .disabled(!dictation.canRemoveModel)
              }
            } header: {
              Text("Dictation").foregroundStyle(Color.primary)
            }
          }
        #endif
        if let coordinators {
          if model.multiple {
            Section("Coordinators") {
              ForEach(coordinators.profiles) { profile in
                NavigationLink {
                  Form {
                    Section {
                      LabeledContent("Status", value: statusText(profile))
                      LabeledContent(
                        "Model", value: model.snapshots[profile.id]?.model ?? "Unknown")
                      CoordinatorControls(
                        model: model, lane: profile.id, notifications: notifications,
                        dictation: dictation)
                    }
                    CoordinatorForm(coordinators: coordinators, profile: profile, pushed: true)
                  }
                  .navigationTitle(profile.name.description)
                } label: {
                  VStack(alignment: .leading, spacing: 2) {
                    badge(profile.id).title
                    Text(statusText(profile)).font(.footnote).foregroundStyle(.secondary)
                    if let state = model.snapshots[profile.id], state.connection == .connected {
                      Text(state.model).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                  }
                  .accessibilityElement(children: .combine)
                }
              }
              addCoordinator(coordinators)
            }
          } else {
            CoordinatorForm(
              coordinators: coordinators, profile: coordinators.profiles.first, pushed: false)
            if !coordinators.profiles.isEmpty { addCoordinator(coordinators) }
          }
        }
        if let registration = notifications?.registration {
          let channel = coordinators?.profiles.first.map { registration.status($0.id) }
          Section {
            Toggle(
              "Main-chat updates",
              isOn: Binding(
                get: { registration.enabled },
                set: { value in Task { await registration.setEnabled(value) } }
              )
            )
            .disabled(registration.busy)
            if model.multiple {
              if let error = registration.error {
                Text(error).font(.footnote).foregroundStyle(.primary)
              }
              ForEach(model.profiles) { profile in
                if let hint = alertHint(registration, profile.id) {
                  Text("\(profile.name.description): \(hint)").font(.footnote)
                }
              }
              if !registration.enabled,
                model.profiles.contains(where: {
                  registration.status($0.id).registered && !registration.hasSidechatOverrides($0.id)
                })
              {
                Button("Retry removing this device") {
                  Task { await registration.setEnabled(false) }
                }.disabled(registration.busy)
              } else if !registration.enabled,
                model.profiles.contains(where: { registration.hasSidechatOverrides($0.id) })
              {
                Text("Side chat alerts remain active for topics set to On.").font(.footnote)
                  .foregroundStyle(.secondary)
              }
            } else if let error = registration.error ?? channel?.error {
              Text(error).font(.footnote).foregroundStyle(.primary)
              if !registration.enabled, channel?.registered == true,
                let lane = coordinators?.profiles.first?.id,
                !registration.hasSidechatOverrides(lane)
              {
                Button("Retry removing this device") {
                  Task { await registration.setEnabled(false) }
                }.disabled(registration.busy)
              }
            } else if !registration.enabled, let lane = coordinators?.profiles.first?.id,
              registration.hasSidechatOverrides(lane)
            {
              Text("Side chat alerts remain active for topics set to On.").font(.footnote)
                .foregroundStyle(.secondary)
            } else if model.connection != .connected {
              Text("Connect to the coordinator to receive updates.").font(.footnote)
                .fixedSize(horizontal: false, vertical: true)
            } else if channel?.configured != true {
              Text("APNs setup is required on the coordinator.").font(.footnote)
            } else if registration.enabled, channel?.registered != true {
              Text("Waiting for this device's Apple registration.").font(.footnote)
            }
          } header: {
            Text("Notifications").foregroundStyle(Color.primary)
          }
        }
      }
      .navigationTitle("Connection")
      #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
      #endif
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { presentedSheet = nil }.accessibilityIdentifier("dismissConnection")
        }
      }
    }
  }
  #if os(iOS)
    private func voiceModelSummary(_ dictation: Dictation) -> String? {
      let size = DictationStatus.size(dictation.diskUsage)
      switch dictation.model {
      case .checking: return nil
      case .unsupported:
        return dictation.diskUsage > 0 ? "Not supported on this iPhone · \(size)" : nil
      case .downloading(let fraction, _): return "Downloading · \(Int(fraction * 100))%"
      case .missing:
        return dictation.diskUsage > 0 ? "Partly downloaded · \(size)" : "Not downloaded"
      case .preparing, .ready: return "On this iPhone · \(size)"
      }
    }
  #endif
  private func addCoordinator(_ coordinators: Coordinators) -> some View {
    NavigationLink("Add coordinator") {
      Form { CoordinatorForm(coordinators: coordinators, profile: nil, pushed: true) }
        .navigationTitle("Add coordinator")
    }
  }
  /// One coordinator's alert state, as the single-coordinator section words it.
  private func alertHint(_ registration: NotificationRegistration, _ id: ProfileID) -> String? {
    let channel = registration.status(id)
    if let error = channel.error { return error }
    if model.snapshots[id]?.connection != .connected {
      return "Connect to the coordinator to receive updates."
    }
    if !channel.configured { return "APNs setup is required on the coordinator." }
    if registration.enabled, !channel.registered {
      return "Waiting for this device's Apple registration."
    }
    return nil
  }
}

/// Adds a coordinator, or edits a saved one. The form edits a copy, and Save stores nothing
/// until it has probed the address.
private struct CoordinatorForm: View {
  let coordinators: Coordinators
  let profile: CoordinatorProfile?
  /// On its own page, which closes after Remove. Inline, it is the Connection sheet's form.
  let pushed: Bool
  @State private var name = ""
  @State private var host = ""
  @State private var port = "43187"
  @State private var formError: String?
  @State private var saving = false
  @State private var removal: Coordinators.Removal?
  @Environment(\.dismiss) private var dismiss

  init(coordinators: Coordinators, profile: CoordinatorProfile?, pushed: Bool) {
    self.coordinators = coordinators
    self.profile = profile
    self.pushed = pushed
    _name = State(initialValue: profile?.name.description ?? "")
    _host = State(initialValue: profile?.address.host ?? "")
    _port = State(initialValue: String(profile?.address.port ?? 43187))
  }

  var body: some View {
    Section {
      LabeledContent("Name") {
        TextField("", text: $name, prompt: Text("Optional"))
          #if os(iOS)
            .textInputAutocapitalization(.never)
          #endif
          .autocorrectionDisabled().accessibilityIdentifier("coordinatorName")
      }
      VStack(alignment: .leading, spacing: 8) {
        Text("Tailscale address").font(.subheadline)
        TextField("", text: $host, prompt: Text("machine.example.ts.net"), axis: .vertical)
          #if os(iOS)
            .keyboardType(.URL).textInputAutocapitalization(.never)
          #endif
          .lineLimit(1...3).fixedSize(horizontal: false, vertical: true)
          .autocorrectionDisabled().accessibilityIdentifier("coordinatorAddress")
          .accessibilityLabel("Tailscale address")
      }
      LabeledContent("Port") {
        TextField("", text: $port, prompt: Text("43187"))
          #if os(iOS)
            .keyboardType(.numberPad)
          #endif
          .accessibilityIdentifier("coordinatorPort")
      }
    }
    if let error = coordinators.failure ?? formError ?? (pushed ? nil : coordinators.chat.error) {
      Text(error).foregroundStyle(.red)
    }
    Button("Save") { Task { await save() } }.disabled(!canSave)
      // Inline, Remove leaves the form to add a coordinator in its place.
      .onChange(of: profile?.id) { load() }
    if let profile {
      Button("Remove coordinator", role: .destructive) {
        removal = coordinators.removal(profile.id)
      }
      .disabled(saving)
      .confirmationDialog(
        "Remove \(profile.name.description)?",
        isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
        titleVisibility: .visible, presenting: removal
      ) { confirmed in
        Button("Remove", role: .destructive) { Task { await remove(confirmed) } }
      } message: { confirmed in
        Text(confirmed.message)
      }
    }
  }
  private var formAddress: CoordinatorAddress? {
    UInt16(port).flatMap {
      try? CoordinatorAddress(host: host.trimmingCharacters(in: .whitespacesAndNewlines), port: $0)
    }
  }
  private var canSave: Bool {
    guard !saving, let address = formAddress else { return false }
    guard let profile else { return true }
    return profile.address != address || profile.name.description != name
  }
  private func load() {
    name = profile?.name.description ?? ""
    host = profile?.address.host ?? ""
    port = String(profile?.address.port ?? 43187)
    formError = nil
  }
  /// Closes the Connection sheet inline, or this page when pushed.
  private func save() async {
    guard let address = formAddress else { return }
    saving = true
    defer { saving = false }
    do {
      let typed = name.trimmingCharacters(in: .whitespacesAndNewlines)
      let tag = typed.isEmpty ? TagName(defaultFor: address) : try TagName(typed)
      if let profile {
        try await coordinators.update(profile.id, name: tag, address: address)
      } else {
        try await coordinators.add(name: tag, address: address)
      }
      dismiss()
    } catch { formError = error.localizedDescription }
  }
  private func remove(_ confirmed: Coordinators.Removal) async {
    do {
      try await coordinators.remove(confirmed)
      if pushed { dismiss() }
    } catch { formError = error.localizedDescription }
  }
}

/// The title chooses the feed without changing the draft's destination.
private struct ScopeMenu: View {
  let model: ChatModel
  let badge: (ProfileID) -> CoordinatorBadge
  let didChoose: () -> Void

  var body: some View {
    Menu {
      row(.all, title: "All coordinators", news: nil)
      Divider()
      ForEach(model.news) { news in
        row(.one(news.id), title: model.name(news.id), news: news)
      }
    } label: {
      VStack(spacing: 1) {
        HStack(spacing: 4) {
          if let shown = model.scope.coordinator { dot(shown, size: 8) }
          Text(model.scope.coordinator.map(model.name) ?? "All coordinators").font(.headline)
          Image(systemName: "chevron.down").font(.caption.weight(.bold)).foregroundStyle(.secondary)
        }
        if let other = singleOtherWithNews {
          HStack(spacing: 4) {
            dot(other.id, size: 6)
            Text("\(model.name(other.id)) · \(summary(other))")
          }
          .font(.caption.weight(.semibold)).foregroundStyle(badge(other.id).color)
        } else {
          Text(subtitle).font(.caption).foregroundStyle(.primary.opacity(0.65))
        }
      }
      .foregroundStyle(.primary).lineLimit(1).minimumScaleFactor(0.7)
    }
    .accessibilityIdentifier("scopeMenu")
  }

  private var others: [LaneNews] {
    model.news.filter { $0.id != model.scope.coordinator }
  }
  private var singleOtherWithNews: LaneNews? {
    guard model.scope.coordinator != nil, others.count == 1,
      let other = others.first, !summary(other).isEmpty
    else { return nil }
    return other
  }
  private var subtitle: String {
    guard model.scope.coordinator != nil else {
      return joinedNames(model.profiles.map(\.name.description))
    }
    guard others.count > 1 else {
      return model.model.split(separator: "/").last.map(String.init) ?? model.model
    }
    let attention = others.filter { $0.attention != nil }.count
    let held = others.reduce(0) { $0 + $1.held }
    let unseen = others.reduce(0) { $0 + $1.unseen }
    if attention > 0 {
      return "\(others.count) others · \(attention) \(attention == 1 ? "needs" : "need") attention"
    }
    if held > 0 { return "\(others.count) others · \(held) held" }
    if unseen > 0 { return "\(others.count) others · \(unseen) new" }
    return model.model.split(separator: "/").last.map(String.init) ?? model.model
  }
  private func summary(_ news: LaneNews) -> String {
    switch news.attention {
    case .notPaired: return "Not paired"
    case .notConnected: return "Not connected"
    case .error(let error): return error
    case nil: break
    }
    if news.held > 0 { return "\(news.held) held" }
    if news.unseen > 0 { return "\(news.unseen) new" }
    return ""
  }
  private func rowSubtitle(_ news: LaneNews?) -> String? {
    guard let news else {
      let held = model.unownedHeld
      return held == 0
        ? nil : "\(held) held \(held == 1 ? "message needs" : "messages need") a coordinator"
    }
    if news.attention != nil { return summary(news) }
    if news.held > 0 { return "\(news.held) held" }
    if news.unseen > 0 { return "\(news.unseen) new since you last looked" }
    return nil
  }
  @ViewBuilder private func row(_ scope: FeedScope, title: String, news: LaneNews?) -> some View {
    let subtitle = rowSubtitle(news)
    if model.scope == scope {
      Toggle(isOn: Binding(get: { true }, set: { _ in didChoose() })) {
        Text(title)
        icon(scope)
      }
      .accessibilityLabel(title)
    } else {
      Button {
        didChoose()
        model.show(scope)
      } label: {
        Text(title)
        if let subtitle { Text(subtitle) }
        icon(scope)
      }
      .accessibilityLabel(
        news.map {
          $0.unseen > 0 && $0.attention == nil && $0.held == 0
            ? "\(title), \($0.unseen) new \($0.unseen == 1 ? "reply" : "replies") since you last looked"
            : [title, subtitle].compactMap { $0 }.joined(separator: ", ")
        } ?? [title, subtitle].compactMap { $0 }.joined(separator: ", "))
    }
  }
  @ViewBuilder private func icon(_ scope: FeedScope) -> some View {
    if let id = scope.coordinator {
      #if os(iOS)
        if let image = UIImage(systemName: "circle.fill") {
          Image(
            uiImage: image.withTintColor(UIColor(badge(id).color), renderingMode: .alwaysOriginal))
        }
      #else
        Image(systemName: "circle.fill").foregroundStyle(badge(id).color)
      #endif
    } else {
      Image(systemName: "square.stack")
    }
  }
  private func dot(_ id: ProfileID, size: CGFloat) -> some View {
    Circle().fill(badge(id).color).frame(width: size, height: size)
  }
}

private struct RecipientLine: View {
  let model: ChatModel

  var body: some View {
    let blocked: Bool =
      switch model.addressing {
      case .blocked: model.pickerMatches.isEmpty
      case .elsewhere: true
      case .to, .empty: false
      }
    VStack(alignment: .leading, spacing: 4) {
      Text(model.recipientLine).font(.footnote)
        .foregroundStyle(blocked ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
        .accessibilityIdentifier("recipientLine")
      if case .elsewhere(let ids, let narrows) = model.addressing {
        ViewThatFits(in: .horizontal) {
          HStack { actions(ids, narrows: narrows) }
          VStack(alignment: .leading) { actions(ids, narrows: narrows) }
        }
        .font(.footnote)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12)
  }
  @ViewBuilder private func actions(_ ids: [ProfileID], narrows: Bool) -> some View {
    Button("Show \(ids.count == 1 ? model.name(ids[0]) : "All")") {
      model.show(FeedScope(sending: ids))
    }
    if narrows, let shown = model.scope.coordinator {
      Button("Address to \(model.name(shown)) only") { model.setChip(shown) }
        .disabled(model.admitting)
    }
  }
}

/// A coordinator as the feed draws it: its name in its color.
struct CoordinatorBadge {
  let name: String
  let color: Color
  /// The coordinator's dot and name as one run of text.
  var title: Text {
    Text(Image(systemName: "circle.fill")).font(.system(size: 7)).foregroundStyle(color)
      + Text(" \(name)").fontWeight(.semibold).foregroundStyle(color)
  }
}

/// Coordinator colors by profile index: blue, orange, green and purple, each dark enough on a
/// light background and light enough on a dark one to read as text.
private let coordinatorPalette: [(light: Color, dark: Color)] = [
  (Color(red: 0.11, green: 0.31, blue: 0.85), Color(red: 0.38, green: 0.65, blue: 0.98)),
  (Color(red: 0.76, green: 0.25, blue: 0.05), Color(red: 0.98, green: 0.57, blue: 0.24)),
  (Color(red: 0.08, green: 0.50, blue: 0.24), Color(red: 0.29, green: 0.87, blue: 0.50)),
  (Color(red: 0.49, green: 0.13, blue: 0.81), Color(red: 0.75, green: 0.52, blue: 0.99)),
]

/// A message queued before the update. It has no transport. It leaves only when the user sends its
/// restored copy unchanged, or by Discard.
private struct HeldMessageRow: View {
  let message: HeldMessage
  let restore: () -> Void
  let discard: () -> Void

  var body: some View {
    VStack(alignment: .trailing, spacing: 8) {
      VStack(alignment: .leading, spacing: 8) {
        Text(message.item.text).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
        ForEach(message.item.attachments, id: \.id) { reference in
          AttachmentLabel(reference: reference)
        }
      }
      .userBubble()
      Label(
        message.item.accepted
          ? "Held from before the update. Its coordinator already saved it."
          : "Held from before the update. It may already have been delivered.",
        systemImage: "tray"
      )
      .font(.caption.weight(.medium)).fixedSize(horizontal: false, vertical: true)
      UnsentActions(recovery: message.item.accepted ? nil : .restore(restore), discard: discard)
    }
    .padding(.leading, 32)
    .frame(maxWidth: .infinity, alignment: .trailing)
    .accessibilityElement(children: .contain).accessibilityLabel("Held message")
  }
}

private struct UnsentActions: View {
  enum Recovery {
    case retry(() -> Void)
    case restore(() -> Void)
  }
  /// nil for a held message its coordinator already saved, since a restored copy would send it
  /// twice.
  let recovery: Recovery?
  let discard: () -> Void
  /// The coordinator whose copy the buttons act on, named for VoiceOver with two or more.
  var name: String?

  var body: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 16) { buttons }
      VStack(alignment: .trailing, spacing: 0) { buttons }
    }
    .font(.callout).buttonStyle(.plain)
  }
  @ViewBuilder private var buttons: some View {
    switch recovery {
    case .retry(let retry):
      Button(action: retry) {
        Label("Check / retry", systemImage: "arrow.clockwise")
          .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
          .frame(minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityLabel(name.map { "Check / retry \($0)" } ?? "Check / retry")
      .accessibilityHint(
        "Checks the original message ID and retries without creating another message.")
    case .restore(let restore):
      Button(action: restore) {
        Label("Restore to composer", systemImage: "arrow.uturn.backward")
          .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
          .frame(minHeight: 44).contentShape(Rectangle())
      }
      .accessibilityLabel(
        name.map { "Restore \($0)'s copy to composer" } ?? "Restore to composer")
    case nil: EmptyView()
    }
    Button(role: .destructive, action: discard) {
      Label("Discard", systemImage: "trash")
        .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
        .frame(minHeight: 44).contentShape(Rectangle())
    }
    .accessibilityLabel(UnsentCopy.action(named: name))
  }
}

// End visibility belongs to the viewport, not to a lazy one-pixel child.
// Allow one display pixel for native content-size rounding at the end.
private struct TranscriptEdges: Equatable {
  let top: Bool
  let latest: Bool
}

// Controls remain scroll-addressable without sharing transcript row identity.
private enum TranscriptControlAnchor: Hashable {
  case earlier
  case latest
}

/// A history load or scroll request and the scope on screen when it was asked for.
private enum HistoryNavigation: Hashable {
  case earlier(UUID, anchorID: String?, scope: FeedScope)
  case latest(UUID, scope: FeedScope)
  case entry(UUID, entryID: String, scope: FeedScope)
}

extension View {
  fileprivate func userBubble(_ shown: Bool = true) -> some View {
    padding(.horizontal, shown ? 14 : 0).padding(.vertical, shown ? 10 : 0)
      .background(
        shown ? AnyShapeStyle(.fill.tertiary) : AnyShapeStyle(.clear),
        in: RoundedRectangle(cornerRadius: 20, style: .continuous))
  }
}

struct MessageRow: View {
  let model: RowModel
  let retry: (String) -> Void
  let restore: (String) -> Void
  let discard: (String) -> Void
  let preview: (AttachmentRef) -> Void
  let onReply: (() -> Void)?
  let onTapReplyQuote: ((String) -> Void)?
  let onStartSidechat: (() -> Void)?
  /// Names and colors with two or more coordinators. Empty draws the one-coordinator row.
  let badges: [ProfileID: CoordinatorBadge]
  let implied: ProfileID?
  @State private var expanded = false
  @State private var showingNoticeDetails = false
  @State private var discarding: UnsentCopy?
  @Environment(\.dynamicTypeSize) private var typeSize

  init(
    model: RowModel, retry: @escaping (String) -> Void, restore: @escaping (String) -> Void,
    discard: @escaping (String) -> Void, preview: @escaping (AttachmentRef) -> Void = { _ in },
    onReply: (() -> Void)? = nil, onTapReplyQuote: ((String) -> Void)? = nil,
    onStartSidechat: (() -> Void)? = nil,
    badges: [ProfileID: CoordinatorBadge] = [:], implied: ProfileID? = nil
  ) {
    self.model = model
    self.retry = retry
    self.restore = restore
    self.discard = discard
    self.preview = preview
    self.onReply = onReply
    self.onTapReplyQuote = onTapReplyQuote
    self.onStartSidechat = onStartSidechat
    self.badges = badges
    self.implied = implied
  }

  var body: some View {
    VStack(alignment: isUser ? .trailing : .leading, spacing: 8) {
      content
        .userBubble(isUser)
        .frame(
          maxWidth: isUser && !typeSize.isAccessibilitySize ? 520 : .infinity,
          alignment: isUser ? .trailing : .leading)
      if isUser, let provenance = model.row.provenanceLabel {
        Text(provenance).font(.caption).foregroundStyle(.supportingText)
      }
      if namesRecipients { receipt } else { delivery }
    }
    .padding(.leading, isUser && !typeSize.isAccessibilitySize ? 32 : 0)
    .frame(maxWidth: .infinity, alignment: isUser ? .trailing : .leading)
    .accessibilityElement(children: .contain).accessibilityLabel(title)
    .messageTextActions(
      model.row.text, onReply: onReply, onStartSidechat: onStartSidechat,
      discarding: unsentCopies, onDiscard: { discarding = $0 }
    )
    .confirmationDialog(
      discarding?.question ?? "",
      isPresented: Binding(get: { discarding != nil }, set: { if !$0 { discarding = nil } }),
      titleVisibility: .visible, presenting: discarding
    ) { copy in
      Button(copy.confirmation, role: .destructive) { discard(copy.id) }
    } message: { copy in
      Text(copy.consequence)
    }
  }
  private var namesRecipients: Bool {
    isUser && !badges.isEmpty && !model.receipts.isEmpty
      && model.receipts.map(\.lane) != implied.map { [$0] }
  }
  private func name(_ receipt: Receipt) -> String {
    badges[receipt.lane]?.name ?? "a removed coordinator"
  }
  private var unsentCopies: [UnsentCopy] {
    if namesRecipients { return model.receipts.compactMap { $0.unsentCopy(named: name($0)) } }
    return [UnsentCopy(delivery: model.row.delivery, inputID: model.row.inputID)].compactMap { $0 }
  }
  @ViewBuilder private func actions(for copy: UnsentCopy?) -> some View {
    if let copy {
      UnsentActions(
        recovery: copy.unconfirmed ? .retry { retry(copy.id) } : .restore { restore(copy.id) },
        discard: { discarding = copy }, name: copy.name)
    }
  }
  @ViewBuilder private var receipt: some View {
    if let summary = Receipt.summary(model.receipts, names: model.receipts.map(name)) {
      Text(summary).font(.caption.weight(.medium)).foregroundStyle(.supportingText)
    } else {
      ForEach(model.receipts, id: \.lane) { receipt in
        let badge =
          badges[receipt.lane]
          ?? CoordinatorBadge(name: "A removed coordinator", color: .secondary)
        (Text(Image(systemName: "circle.fill")).font(.system(size: 7)).foregroundStyle(badge.color)
          + Text(" " + receipt.line(badge.name)))
          .font(.caption.weight(.medium)).fixedSize(horizontal: false, vertical: true)
        if let work = receipt.work { workLabel(work) }
        actions(for: receipt.unsentCopy(named: name(receipt)))
      }
    }
  }
  @ViewBuilder private var delivery: some View {
    if let delivery = model.row.delivery {
      Label(delivery.rawValue, systemImage: delivery.symbol)
        .font(.caption.weight(.medium)).foregroundStyle(.primary)
        .fixedSize(horizontal: false, vertical: true)
    }
    if let work = model.row.work { workLabel(work) }
    actions(for: unsentCopies.first)
  }
  /// What the coordinator reports about processing an input it accepted, apart from its delivery.
  private func workLabel(_ work: InputWorkState) -> some View {
    Label(work.label, systemImage: work.symbol)
      .font(.caption).foregroundStyle(.supportingText)
      .fixedSize(horizontal: false, vertical: true)
  }
  private var isUser: Bool { model.row.role == .user }
  private var showsHeader: Bool {
    model.row.role == .notice
  }
  private var content: some View {
    VStack(alignment: .leading, spacing: 8) {
      if showsHeader {
        Button {
          showingNoticeDetails = true
        } label: {
          Label(title, systemImage: symbol)
            .font(.caption.weight(.semibold))
            .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            .fixedSize(horizontal: false, vertical: true)
            .frame(minHeight: 44, alignment: .leading)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Details for " + title)
        .accessibilityHint("Shows recorded source information. Does not start any work.")
        .sheet(isPresented: $showingNoticeDetails) {
          NoticeDetailsView(row: model.row)
        }
      }
      if model.row.tool != nil || model.row.role == .thinking
        || (model.row.role == .tool && model.row.presentation != nil)
      {
        ActivityItemView(
          model: model, expanded: $expanded,
          details: { row in .unavailable(.init(callId: row.tool?.callId ?? "")) })
      } else {
        if let presentation = model.row.presentation {
          Text(presentation.activityTitle()).font(.caption.weight(.semibold))
            .foregroundStyle(.supportingText)
        }
        if let reply = model.row.replyTo {
          Button {
            onTapReplyQuote?(reply.entryId)
          } label: {
            QuotedMessageBar(
              heading: "Replying to \(reply.role.speakerLabel)",
              excerpt: reply.excerpt,
              accentColor: .secondary,
              lineLimit: 2,
              excerptColor: .primary.opacity(0.75),
              headingFont: .caption2.weight(.semibold)
            ) {
              EmptyView()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(
              .fill.quaternary, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("replyQuoteCard:\(reply.entryId)")
        }
        RichMessage(blocks: blocks)
      }
      ForEach(model.row.attachments, id: \.id) { reference in
        Button {
          preview(reference)
        } label: {
          AttachmentLabel(reference: reference)
        }
        .buttonStyle(.plain).accessibilityHint("Download and preview attachment")
      }
    }
  }
  /// The row's text, led by the tag of the one coordinator a tagged Send went to.
  private var blocks: [RichBlock] {
    guard isUser, model.receipts.count == 1, let lane = model.receipts.first?.lane,
      lane != implied, let badge = badges[lane]
    else { return model.row.blocks }
    var tag = AttributedString("@\(badge.name) ")
    tag.foregroundColor = badge.color
    tag.font = .body.weight(.semibold)
    guard case .prose(let text)? = model.row.blocks.first else {
      return [.prose(tag)] + model.row.blocks
    }
    return [.prose(tag + text)] + model.row.blocks.dropFirst()
  }
  private var title: String {
    switch model.row.role {
    case .user: "You"
    case .assistant, .final: "Beep Boop"
    case .commentary: "Update"
    case .partialAnswer: "Partial answer"
    case .notice: model.row.provenanceLabel ?? "Update"
    case .thinking: "Reasoning"
    case .tool: "Tool"
    }
  }
  private var symbol: String {
    switch model.row.role {
    case .user: "person"
    case .thinking: "sparkle"
    case .tool: "terminal"
    case .notice: "info.circle"
    default: "bubble.left"
    }
  }
}

extension Delivery {
  fileprivate var symbol: String {
    switch self {
    case .sending: "clock"
    case .saved: "checkmark.circle"
    case .uncertain: "questionmark.circle"
    case .rejected: "exclamationmark.triangle"
    case .withdrawn: "xmark.circle"
    }
  }
}

extension InputWorkState {
  var label: String {
    switch self {
    case .queued: "Queued"
    case .running: "Working"
    case .completed: "Completed"
    case .stopped: "Stopped"
    case .blocked(let blocked):
      switch blocked.reason {
      case .restartLimit: "Processing paused after repeated restarts"
      case .missingTask: "Processing paused: task definition unavailable"
      case .taskTooOld: "Processing paused: task needs a compatible runtime"
      case .migrationFailed: "Processing paused: task migration needs attention"
      }
    }
  }
  fileprivate var symbol: String {
    switch self {
    case .queued: "clock"
    case .running: "ellipsis.circle"
    case .completed: "checkmark.circle"
    case .blocked: "pause.circle"
    case .stopped: "stop.circle"
    }
  }
}

struct RichMessage: View {
  let blocks: [RichBlock]
  var textStyle: Font = .body
  var compact = false
  @ScaledMetric(relativeTo: .body) private var leading = 3
  @ScaledMetric(relativeTo: .body) private var columnSpacing = 16
  @Environment(\.isUnderAQuoteBar) private var isUnderAQuoteBar
  private var showsCopyButtons: Bool { !compact && !isUnderAQuoteBar }
  private var copyButtonWidth: CGFloat {
    showsCopyButtons ? CopyBlockButton.trailingWidthABlockKeepsClear : 0
  }
  private static let blockShape = RoundedRectangle(cornerRadius: 14, style: .continuous)
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      ForEach(blocks.indices, id: \.self) { index in
        switch blocks[index] {
        case .prose(let text):
          Text(text).font(textStyle).lineSpacing(leading).messageTextSelection()
            .fixedSize(horizontal: false, vertical: true)
        case .heading(let text, let level):
          Text(text).font(compact ? textStyle : level <= 2 ? .title3.weight(.semibold) : .headline)
            .accessibilityAddTraits(.isHeader)
            .messageTextSelection()
        case .quote(let quote, let listItemDepth):
          let block = QuoteBlock(
            quote: quote, textStyle: textStyle, compact: compact,
            showsCopyButton: showsCopyButtons)
          if let listItemDepth {
            ListItemRow(marker: "", depth: listItemDepth, markerFont: textStyle) { block }
          } else {
            block
          }
        case .listItem(let text, let marker, let depth):
          ListItemRow(marker: marker, depth: depth, markerFont: textStyle) {
            Text(text).font(textStyle).lineSpacing(leading).messageTextSelection()
              .fixedSize(horizontal: false, vertical: true)
          }
          .accessibilityElement(children: .combine)
        case .divider: Divider()
        case .code(let code, let language):
          VStack(alignment: .leading, spacing: 8) {
            if showsCopyButtons || !language.isEmpty {
              Text(language).font(.caption.weight(.medium)).foregroundStyle(.supportingText)
                .padding(.trailing, copyButtonWidth)
            }
            HorizontalBlock {
              Text(code).font(.system(.callout, design: .monospaced)).messageTextSelection()
                .fixedSize(horizontal: true, vertical: false)
            }
          }
          .overlay(alignment: .trailingFirstTextBaseline) {
            if showsCopyButtons { CopyBlockButton(text: code, label: "Copy code") }
          }
          .padding(12).background(.fill.quaternary, in: Self.blockShape)
        case .table(let rows):
          HorizontalBlock {
            Grid(alignment: .topLeading, horizontalSpacing: columnSpacing, verticalSpacing: 10) {
              ForEach(rows.indices, id: \.self) { row in
                GridRow {
                  ForEach(rows[row].indices, id: \.self) { column in
                    Text(rows[row][column]).fontWeight(row == 0 ? .semibold : .regular)
                      .fixedSize(horizontal: true, vertical: false).messageTextSelection()
                  }
                }
                if row == 0 {
                  GridRow {
                    Divider().gridCellColumns(rows[row].count).gridCellUnsizedAxes(.horizontal)
                  }
                }
              }
            }.padding(12)
          }
          .background(.fill.quaternary, in: Self.blockShape)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading).multilineTextAlignment(.leading)
  }
}

// Pure snapshot inspection: no session, transport, or worker actions.
private struct NoticeDetailsView: View {
  let row: ChatRow
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      List {
        Section("Publication") {
          value("Source", row.provenanceLabel ?? "Unknown — not recorded")
          value("Notice entry", row.entryID)
        }
        if let job = row.noticeOrigin {
          Section("Scheduled job") {
            value("Title", job.title)
            value("Job ID", job.jobId)
          }
        }
        if let details = row.noticeDetails {
          Section("Task and original entry") {
            value("Task title", details.taskTitle)
            value("Task ID", details.taskId)
            value("Conversation ID", details.sourceConversationId)
            value("Entry ID", details.sourceEntryId)
          }
          ForEach(Array(details.sources.enumerated()), id: \.offset) { _, source in
            Section("Recorded source") {
              value("Title", source.title)
              value("Provider", source.provider)
              value("Account", source.account)
              value("Thread ID", source.threadId)
              value("Event ID", source.eventId)
              value("Version", source.eventVersion)
            }
          }
          if details.sources.isEmpty {
            Text("External source details were not recorded.")
          }
        } else {
          Text("Source and task details were not recorded for this message.")
        }
      }
      .textSelection(.enabled)
      .navigationTitle("Notice details")
      #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
      #endif
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
  }

  private func value(_ label: String, _ value: String?) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(label).font(.caption).foregroundStyle(.secondary)
      Text(value.flatMap { $0.isEmpty ? nil : $0 } ?? "Not recorded")
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}
