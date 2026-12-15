import AgentCore
import XCTest

@MainActor
final class NeedsYouDismissTests: XCTestCase {
  private static let minute = 60_000
  private static let day = 86_400_000

  private static func request(
    _ id: String, _ title: String, age: Int, stale: Bool, detail: String? = nil,
    ownerWait: Bool = true
  ) -> ActiveWorkItem {
    let since = Int(Date().timeIntervalSince1970 * 1000) - age
    return ActiveWorkItem(
      conversationId: "c-\(id)", detail: detail, id: "task:\(id)", isJob: false,
      ownerWait: ownerWait ? ActiveWorkOwnerWait(since: since, stale: stale) : nil,
      startedAt: since, status: .waitingOwner, taskId: id, title: title)
  }

  private func launch(
    _ work: [ActiveWorkItem], arguments: [String] = [],
    configure: ((InteractionPeer) async -> Void)? = nil
  ) async throws -> (XCUIApplication, InteractionPeer) {
    continueAfterFailure = false
    executionTimeAllowance = 180
    let peer = InteractionPeer()
    let empty = NativeEventHistory(messages: [], nextCursor: nil, pageComplete: true)
    await peer.history(initial: empty, pages: [:], latest: empty)
    await peer.serveActiveWork(.init(conversations: [], nodes: [], omitted: 0, work: work))
    await configure?(peer)
    addTeardownBlock { await peer.stop() }
    let port = try await peer.start()
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERACTION_ID"] = UUID().uuidString
    app.launchEnvironment["AGENT_INTERACTION_PORT"] = String(port)
    app.launchEnvironment["AGENT_INTERACTION_COORDINATOR"] = peer.coordinator.uuidString
    app.launchArguments += ["-notificationsEnabled", "NO"] + arguments
    addTeardownBlock { @MainActor in
      if app.state != .notRunning { app.terminate() }
      app.launchEnvironment["AGENT_INTERACTION_CLEANUP"] = "1"
      app.launch()
      XCTAssertTrue(app.staticTexts["Interaction fixture cleaned"].waitForExistence(timeout: 10))
      app.terminate()
    }
    app.launch()
    XCTAssertTrue(app.textViews["Message the coordinator"].waitForExistence(timeout: 10))
    try await wait { await peer.observationCount() > 0 }
    return (app, peer)
  }

  private func wait(_ condition: () async -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while !(await condition()) {
      if ContinuousClock.now >= deadline {
        XCTFail("Timed out waiting for peer")
        return
      }
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  private func openSheet(_ app: XCUIApplication) {
    let strip = app.buttons["activeWorkStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    strip.tap()
    XCTAssertTrue(app.navigationBars["Active work"].waitForExistence(timeout: 5))
  }

  private func closeSheet(_ app: XCUIApplication) {
    let sheet = app.navigationBars["Active work"]
    sheet.buttons["Done"].tap()
    XCTAssertTrue(sheet.waitForNonExistence(timeout: 5))
  }

  private func element(_ kind: String, _ id: String, in app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(
      NSPredicate(
        format: "identifier BEGINSWITH %@ AND identifier ENDSWITH %@", "\(kind):", "-task:\(id)")
    ).firstMatch
  }

  private func since(_ item: ActiveWorkItem) -> OwnerWaitRef {
    OwnerWaitRef(since: item.ownerWait?.since, taskId: item.taskId ?? "")
  }

  private func fullSwipeLeft(_ row: XCUIElement) {
    let start = row.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5))
    start.press(
      forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -row.frame.width * 1.2, dy: 0)),
      withVelocity: .fast, thenHoldForDuration: 0)
  }

  // Popover dialogs have no Cancel button. A tap outside closes them.
  private func cancelDialog(_ app: XCUIApplication) {
    let cancel = app.buttons["Cancel"]
    if cancel.exists {
      cancel.tap()
    } else {
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
    }
  }

  /// Keeps a capture of the screen for review.
  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  func testDismissingAnOlderRequestSendsItsWaitHidesItAtOnceAndSurvivesARelaunch() async throws {
    let fresh = Self.request("f1", "Approve canary window", age: 15 * Self.minute, stale: false)
    let router = Self.request("o1", "Assess router firmware", age: 20 * Self.day, stale: true)
    let sensor = Self.request("o2", "Port the sensor reader", age: 9 * Self.day, stale: true)
    let (app, peer) = try await launch([fresh, router, sensor]) { await $0.holdDismissals() }
    let strip = app.buttons["activeWorkStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10))
    XCTAssertTrue(strip.label.contains("1 needs you · 2 older requests"), strip.label)
    openSheet(app)
    let row = element("activeWorkRow", "o1", in: app)
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    XCTAssertTrue(row.label.contains("waited 20 days"), row.label)
    let dismiss = element("activeWorkDismiss", "o1", in: app)
    XCTAssertGreaterThanOrEqual(dismiss.frame.height, 44)
    dismiss.tap()
    // The peer holds its answer, so the row can only have gone at the tap.
    XCTAssertTrue(row.waitForNonExistence(timeout: 2))
    try await wait { await peer.dismissals().count == 1 }
    closeSheet(app)
    XCTAssertTrue(strip.label.contains("1 needs you · 1 older request"), strip.label)
    let held = await peer.dismissals()
    XCTAssertEqual(held.map(\.waits), [[since(router)]])
    await peer.releaseDismissals()

    app.terminate()
    app.launch()
    XCTAssertTrue(app.textViews["Message the coordinator"].waitForExistence(timeout: 10))
    try await wait { await peer.observationCount() > 1 }
    openSheet(app)
    XCTAssertTrue(element("activeWorkRow", "o2", in: app).waitForExistence(timeout: 5))
    XCTAssertTrue(element("activeWorkRow", "f1", in: app).exists)
    XCTAssertFalse(element("activeWorkRow", "o1", in: app).exists)
    let sent = await peer.dismissals()
    XCTAssertEqual(sent.count, 1)
  }

  func testAFullSwipeDismissesAnOlderRequestAndAFreshOneNeedsASwipeThenATap() async throws {
    let fresh = Self.request(
      "f1", "Pick a vendor for log storage", age: 20 * Self.minute, stale: false)
    let older = Self.request("o1", "Greenhouse supplies invoice", age: 20 * Self.day, stale: true)
    let (app, peer) = try await launch([fresh, older])
    openSheet(app)
    let olderRow = element("activeWorkRow", "o1", in: app)
    XCTAssertTrue(olderRow.waitForExistence(timeout: 5))
    fullSwipeLeft(olderRow)
    XCTAssertTrue(olderRow.waitForNonExistence(timeout: 5))
    try await wait { await peer.dismissals().count == 1 }
    let first = await peer.dismissals()
    XCTAssertEqual(first.map(\.waits), [[since(older)]])

    let freshRow = element("activeWorkRow", "f1", in: app)
    fullSwipeLeft(freshRow)
    let swipeDismiss = app.buttons.matching(
      NSPredicate(format: "label == 'Dismiss' AND NOT (identifier BEGINSWITH 'activeWorkDismiss:')")
    ).firstMatch
    XCTAssertTrue(swipeDismiss.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(freshRow.exists)
    let afterFullSwipe = await peer.dismissals()
    XCTAssertEqual(afterFullSwipe.count, 1, "A full swipe must not dismiss a fresh request")
    swipeDismiss.tap()
    XCTAssertTrue(freshRow.waitForNonExistence(timeout: 5))
    try await wait { await peer.dismissals().count == 2 }
    let second = await peer.dismissals()
    XCTAssertEqual(second.last?.waits, [since(fresh)])
  }

  func testTheDismissButtonOnAFreshRequestAsksFirstAndCancelKeepsIt() async throws {
    let fresh = Self.request(
      "f1", "Approve canary window", age: 15 * Self.minute, stale: false,
      detail: "Confirm the Thursday 09:00 start")
    let (app, peer) = try await launch([fresh])
    openSheet(app)
    let row = element("activeWorkRow", "f1", in: app)
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    let dismiss = element("activeWorkDismiss", "f1", in: app)
    dismiss.tap()
    let confirm = app.buttons["Dismiss Request"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(app.staticTexts["Dismiss this request?"].exists)
    cancelDialog(app)
    XCTAssertTrue(confirm.waitForNonExistence(timeout: 5))
    XCTAssertTrue(row.exists)
    let afterCancel = await peer.dismissals()
    XCTAssertTrue(afterCancel.isEmpty)

    dismiss.tap()
    XCTAssertTrue(confirm.waitForExistence(timeout: 5))
    confirm.tap()
    XCTAssertTrue(row.waitForNonExistence(timeout: 5))
    try await wait { await peer.dismissals().count == 1 }
    let sent = await peer.dismissals()
    XCTAssertEqual(sent.map(\.waits), [[since(fresh)]])
  }

  func testPartialListOffersIndividualDismissalButNotClearAll() async throws {
    let older = Self.request("o1", "Review the lease", age: 9 * Self.day, stale: true)
    let (app, _) = try await launch([older]) { peer in
      await peer.serveActiveWork(
        .init(conversations: [], nodes: [], omitted: 0, omittedWork: 1, work: [older]))
    }
    openSheet(app)
    XCTAssertTrue(app.staticTexts["activeWorkPartialList"].waitForExistence(timeout: 5))
    XCTAssertTrue(element("activeWorkDismiss", "o1", in: app).exists)
    XCTAssertFalse(app.buttons["activeWorkClearOlder"].exists)
  }

  func testClearAllDismissesExactlyTheOlderRequests() async throws {
    let fresh = [
      Self.request("f1", "Approve canary window", age: 15 * Self.minute, stale: false),
      Self.request("f2", "Pick a vendor for log storage", age: 20 * Self.minute, stale: false),
    ]
    let older = [
      Self.request("o1", "Assess router firmware", age: 20 * Self.day, stale: true),
      Self.request("o2", "Address review on the failover patch", age: 17 * Self.day, stale: true),
      Self.request("o3", "Port the sensor reader", age: 9 * Self.day, stale: true),
    ]
    let running = ActiveWorkItem(
      conversationId: "c-run", detail: "exec: make smoke-test", id: "task:run", isJob: false,
      startedAt: Int(Date().timeIntervalSince1970 * 1000) - 5 * Self.minute, status: .running,
      taskId: "run", title: "Staging smoke tests")
    let (app, peer) = try await launch(fresh + older + [running])
    openSheet(app)
    let clear = app.buttons["activeWorkClearOlder"]
    XCTAssertTrue(clear.waitForExistence(timeout: 5))
    XCTAssertGreaterThanOrEqual(clear.frame.height, 44)
    clear.tap()
    let confirm = app.buttons["Dismiss 3 Requests"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(app.staticTexts["Dismiss 3 older requests?"].exists)
    capture(app, "needs-you-clear-all-confirmation")
    confirm.tap()
    for item in older {
      XCTAssertTrue(
        element("activeWorkRow", item.taskId ?? "", in: app).waitForNonExistence(timeout: 5))
    }
    for item in fresh {
      XCTAssertTrue(element("activeWorkRow", item.taskId ?? "", in: app).exists)
    }
    XCTAssertTrue(element("activeWorkRow", "run", in: app).exists)
    XCTAssertFalse(clear.exists)
    try await wait { await peer.dismissals().count == 1 }
    let sent = await peer.dismissals()
    XCTAssertEqual(sent.count, 1)
    XCTAssertEqual(
      Set((sent.first?.waits ?? []).map { "\($0.taskId)@\($0.since ?? -1)" }),
      Set(older.map { "\($0.taskId ?? "")@\($0.ownerWait?.since ?? 0)" }))
  }

  func testAFailedDismissalBringsTheRowBackAndShowsTheError() async throws {
    let older = Self.request("o1", "Greenhouse supplies invoice", age: 20 * Self.day, stale: true)
    let (app, peer) = try await launch([older]) { peer in
      await peer.holdDismissals()
      await peer.failDismissals("Invented: the task store is offline")
    }
    openSheet(app)
    let row = element("activeWorkRow", "o1", in: app)
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    XCTAssertTrue(
      app.staticTexts["These requests have waited at least a week for your reply."].exists)
    element("activeWorkDismiss", "o1", in: app).tap()
    XCTAssertTrue(row.waitForNonExistence(timeout: 2))
    try await wait { await peer.dismissals().count == 1 }
    await peer.releaseDismissals()
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    let notice = app.descendants(matching: .any)["activeWorkDismissalNotice"]
    XCTAssertTrue(notice.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(notice.label.contains("Invented: the task store is offline"), notice.label)
    XCTAssertTrue(notice.label.contains("Greenhouse supplies invoice"), notice.label)
    capture(app, "needs-you-dismissal-failed")
  }

  func testAGraphWithoutOwnerWaitShowsNoDismiss() async throws {
    let legacy = [
      Self.request("l1", "Orchard visit", age: 20 * Self.day, stale: true, ownerWait: false),
      Self.request("l2", "Parcel review", age: 5 * Self.minute, stale: false, ownerWait: false),
    ]
    let (app, peer) = try await launch(legacy)
    let strip = app.buttons["activeWorkStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10))
    XCTAssertTrue(strip.label.contains("2 need you"), strip.label)
    XCTAssertFalse(strip.label.contains("older"), strip.label)
    openSheet(app)
    let row = element("activeWorkRow", "l1", in: app)
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    XCTAssertTrue(element("activeWorkRespond", "l1", in: app).exists)
    XCTAssertFalse(app.staticTexts["Older requests"].exists)
    XCTAssertFalse(app.buttons["activeWorkClearOlder"].exists)
    let anyDismiss = app.buttons.matching(NSPredicate(format: "label == 'Dismiss'"))
    XCTAssertEqual(anyDismiss.count, 0, app.debugDescription)
    row.swipeLeft()
    try await Task.sleep(for: .milliseconds(800))
    XCTAssertEqual(anyDismiss.count, 0, app.debugDescription)
    let sent = await peer.dismissals()
    XCTAssertTrue(sent.isEmpty)
  }

  func testActionsKeepTheirTargetsAndStackAtAccessibilitySizes() async throws {
    let work = [
      Self.request(
        "f1", "Approve canary window", age: 15 * Self.minute, stale: false,
        detail: "Confirm the Thursday 09:00 start"),
      Self.request(
        "o1", "Assess router firmware 4.2 for the lab and attic", age: 20 * Self.day,
        stale: true,
        detail:
          "Impact review complete through 4.2.1. Pending your joint assessment of the rollback window."
      ),
    ]
    let configurations: [(name: String, arguments: [String], stacked: Bool)] = [
      ("light", ["-appearance", "light"], false),
      ("dark", ["-appearance", "dark"], false),
      (
        "ax2",
        [
          "-appearance", "light", "-UIPreferredContentSizeCategoryName",
          "UICTContentSizeCategoryAccessibilityL",
        ],
        true
      ),
      (
        "ax5",
        [
          "-appearance", "dark", "-UIPreferredContentSizeCategoryName",
          "UICTContentSizeCategoryAccessibilityXXXL",
        ],
        true
      ),
    ]
    for configuration in configurations {
      let (app, _) = try await launch(work, arguments: configuration.arguments)
      openSheet(app)
      XCTAssertTrue(element("activeWorkRow", "f1", in: app).waitForExistence(timeout: 5))
      try await Task.sleep(for: .milliseconds(800))
      capture(app, "needs-you-\(configuration.name)")
      for id in ["f1", "o1"] {
        let respond = element("activeWorkRespond", id, in: app)
        let dismiss = element("activeWorkDismiss", id, in: app)
        for _ in 0..<6 where !dismiss.isHittable { app.swipeUp() }
        XCTAssertTrue(respond.exists && dismiss.isHittable, "\(configuration.name) \(id)")
        XCTAssertGreaterThanOrEqual(respond.frame.height, 44)
        XCTAssertGreaterThanOrEqual(dismiss.frame.height, 44)
        if configuration.stacked {
          XCTAssertGreaterThanOrEqual(
            dismiss.frame.minY, respond.frame.maxY - 1, configuration.name)
        } else {
          XCTAssertEqual(dismiss.frame.midY, respond.frame.midY, accuracy: 2, configuration.name)
          XCTAssertGreaterThan(dismiss.frame.minX, respond.frame.maxX, configuration.name)
        }
      }
      app.terminate()
    }
  }
}
