import AgentCore
import Foundation
import UIKit
import XCTest

/// An opt-in tour that captures every screen as a named screenshot attachment. It runs only with
/// AGENT_SCREENSHOT_TOUR=1, which ios/scripts/screenshot-tour.sh sets.
@MainActor
final class ScreenshotTourTests: XCTestCase {
  private static let now = 1_797_206_400_000

  override func setUp() async throws {
    continueAfterFailure = false
    executionTimeAllowance = 600
  }

  // MARK: Normal tour

  func testChatTranscript() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    try await Self.seedMainChat(peer, working: true)
    let app = try await launch([peer])
    let transcript = app.scrollViews["transcript"]
    try await capture(
      "01-chat-latest",
      after: [
        app.staticTexts["Beep Boop is working"], app.buttons["activeWorkStrip"],
        text(beginning: "Moving the freeze is possible", in: app),
      ])

    drag(transcript, by: -transcript.frame.height * 0.6)
    drag(transcript, by: -transcript.frame.height * 0.6)
    try await capture("02-chat-scrolled-up", after: [app.buttons["latest-messages"]])

    let code = text(beginning: "let rolloutWindow", in: app)
    reveal(code, in: transcript, at: 0.45)
    try await capture("03-chat-code-and-table", after: [code, text(beginning: "Canary", in: app)])

    let group = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'activity:'"))
      .firstMatch
    reveal(group, in: transcript, at: 0.15)
    group.tap()
    let shell = feedButton("activity-item", row: "tool:smoke", app: app)
    XCTAssertTrue(shell.waitForExistence(timeout: 5), app.debugDescription)
    shell.tap()
    let success = app.staticTexts["Success"]
    XCTAssertTrue(success.waitForExistence(timeout: 5), app.debugDescription)
    reveal(group, in: transcript, at: 0.05)
    try await capture("04-chat-activity-expanded", after: [shell])
  }

  func testChatInteractions() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    try await Self.seedMainChat(peer, working: false)
    let app = try await launch([peer])
    let answer = text(beginning: "Moving the freeze is possible", in: app)
    XCTAssertTrue(answer.waitForExistence(timeout: 10), app.debugDescription)
    try await settle()
    answer.press(forDuration: 1.0)
    let reply = action("Reply", app: app)
    try await capture("07-message-context-menu", after: [reply, action("Copy message", app: app)])
    dismissMenu(app)
    XCTAssertTrue(reply.waitForNonExistence(timeout: 5), app.debugDescription)

    // Type before Reply: with the reply banner and the keyboard both up, the app never reports
    // idle, and every later XCUITest action waits a minute for it.
    let composer = app.textViews["Message the coordinator"]
    composer.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
    composer.typeText(
      "Fine, keep Wednesday 18:00.\nPlease draft the freeze announcement for the release channel."
        + "\nMention the 4.2.1 patch window.\nKeep it under five sentences.")
    app.buttons["composerMenu"].tap()
    let files = action("Choose files", app: app)
    try await capture("06-composer-menu", after: [files])
    dismissMenu(app)
    XCTAssertTrue(files.waitForNonExistence(timeout: 5), app.debugDescription)

    answer.press(forDuration: 1.0)
    XCTAssertTrue(reply.waitForExistence(timeout: 5), app.debugDescription)
    reply.tap()
    let banner = app.otherElements["replyTargetBanner"]
    XCTAssertTrue(banner.waitForExistence(timeout: 5), app.debugDescription)
    if !app.keyboards.firstMatch.waitForExistence(timeout: 2) { composer.tap() }
    try await capture("05-composer-multiline", after: [banner, app.keyboards.firstMatch])
  }

  func testDictationListening() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "d-1", finalChunk: true, role: .final,
        text: "The grocery order is ready. Do you want to add anything before I place it?"))
    let script = #"""
      {"takes": ["Add oat milk, two lemons and a bag of coffee beans"], "stepMilliseconds": 500,
       "partials": ["Add oat milk", "Add oat milk, two lemons",
         "Add oat milk, two lemons and a bag of coffee beans"]}
      """#
    let app = try await launch([peer], environment: ["AGENT_INTERACTION_DICTATION": script])
    let mic = app.otherElements["messageComposer"].buttons["dictation"]
    XCTAssertTrue(mic.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(mic.wait(for: \.label, toEqual: "Dictate", timeout: 10), mic.label)
    mic.tap()
    XCTAssertTrue(mic.wait(for: \.label, toEqual: "Stop dictating", timeout: 10), mic.label)
    let field = app.textViews["Message the coordinator"]
    for _ in 0..<50 where !((field.value as? String) ?? "").contains("coffee beans") {
      try await Task.sleep(for: .milliseconds(100))
    }
    try await capture("08-dictation-listening", after: [mic])
    mic.tap()
  }

  func testActiveWorkSheet() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "aw-1", finalChunk: true, role: .final,
        text: "Three tasks are running. Two of them need a decision from you."))
    await peer.serveActiveWork(Self.activeWork)
    let app = try await launch([peer])
    let strip = app.buttons["activeWorkStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    strip.tap()
    try await capture(
      "09-active-work-sheet",
      after: [app.navigationBars["Active work"], app.staticTexts["Approve canary window"]])
  }

  func testSidechats() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "sc-main", finalChunk: true, role: .final,
        text: "Side chats keep the garden and the release apart from this feed."))
    await peer.serveSidechats(Self.sidechats, autoReply: "Noted. I will check the valve tonight.")
    await peer.serveSidechatHistory("sc-garden", messages: Self.gardenHistory)
    let app = try await launch([peer])
    let button = app.buttons["sidechatsButton"]
    XCTAssertTrue(button.waitForExistence(timeout: 10), app.debugDescription)
    button.tap()
    XCTAssertTrue(app.staticTexts["Pinned"].waitForExistence(timeout: 10), app.debugDescription)
    let archived = app.staticTexts["Archived (2)"]
    scroll(to: archived, app: app, up: true)
    archived.tap()
    try await capture(
      "10-sidechats-list",
      after: [app.navigationBars["Side chats"], archived])

    app.buttons["newSidechatButton"].tap()
    let title = app.textFields["sidechatTitleField"]
    XCTAssertTrue(title.waitForExistence(timeout: 5), app.debugDescription)
    title.tap()
    title.typeText("Kitchen renovation")
    try await capture("11-sidechat-create-sheet", after: [app.navigationBars["New side chat"]])
    app.navigationBars["New side chat"].buttons.element(boundBy: 0).tap()
    XCTAssertTrue(app.navigationBars["New side chat"].waitForNonExistence(timeout: 5))

    let garden = app.staticTexts["Garden irrigation"]
    scroll(to: garden, app: app, up: false)
    garden.tap()
    try await capture(
      "12-sidechat-chat",
      after: [
        text(beginning: "Bed 3 is still dripping", in: app), app.buttons["sidechatSettingsButton"],
      ]
    )

    app.buttons["sidechatSettingsButton"].tap()
    try await capture(
      "13-sidechat-settings-sheet",
      after: [app.switches["editSidechatPinnedToggle"], app.buttons["saveSidechatSettings"]])
  }

  func testConnectionSettingsAndSources() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    try await Self.seedFullCoordinator(peer)
    let app = try await launch([peer])
    XCTAssertTrue(app.buttons["sourceCoverageWarning"].waitForExistence(timeout: 10))
    app.buttons["Connection"].tap()
    try await capture(
      "14-connection-sheet-top",
      after: [app.navigationBars["Connection"], app.buttons["Conversation settings"]])

    let alerts = app.switches["Main-chat updates"]
    scroll(to: alerts, app: app, up: true)
    try await capture("15-connection-sheet-bottom", after: [alerts])

    let settings = app.buttons["Conversation settings"]
    scroll(to: settings, app: app, up: false)
    settings.tap()
    try await capture(
      "16-conversation-settings",
      after: [app.buttons["conversationProviderPicker"]])
    back(from: "Conversation settings", app: app)

    let sources = app.buttons["Sources"]
    scroll(to: sources, app: app, up: false)
    sources.tap()
    try await capture(
      "17-sources",
      after: [app.navigationBars["Sources"], text(containing: "household-mail", in: app)])
    let diagnostic = text(beginning: "Calendar export returned 403", in: app)
    let window = app.windows.firstMatch.frame
    for _ in 0..<6 where !diagnostic.exists || diagnostic.frame.maxY > window.midY {
      app.swipeUp()
    }
    try await capture("17b-sources-error", after: [diagnostic])
    back(from: "Sources", app: app)
    app.buttons["dismissConnection"].tap()
    try await capture(
      "18-chat-source-warning",
      after: [app.buttons["sourceCoverageWarning"], text(beginning: "Moving the freeze", in: app)])
  }

  func testDreams() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "dr-1", finalChunk: true, role: .final,
        text: "Last night's dream run has a proposal waiting for review."))
    await peer.serveDreams(summaries: Self.dreamSummaries, details: [Self.dreamDetail])
    let app = try await launch([peer])
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsControlsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    link.tap()
    let row = app.buttons["dreamsRunRow:2026-12-13T02-00-00Z"]
    try await capture("19-dreams-list", after: [row, app.staticTexts["Coverage incomplete"]])

    row.tap()
    try await capture(
      "20-dreams-detail-top", after: [app.staticTexts["ready for operator review"]])
    let apply = app.buttons["dreamsApplyButton"]
    for _ in 0..<10 where !apply.isHittable { app.swipeUp() }
    try await capture("21-dreams-detail-bottom", after: [apply])
  }

  func testJobsAndWork() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "jobs-1", finalChunk: true, role: .final,
        text: "The weekly status report is blocked on a missing calendar export."))
    await peer.serve(jobs: Self.jobs)
    let app = try await launch([peer])
    app.buttons["Connection"].tap()
    let link = app.buttons["Jobs and work"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    link.tap()
    let job = app.buttons["job-weekly:status-report"]
    try await capture("22-jobs-and-work", after: [job, app.buttons["job-nightly:deps-audit"]])
    job.tap()
    try await capture("23-job-detail", after: [app.navigationBars["Weekly status report"]])
  }

  func testEmptyChat() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history()
    let app = try await launch([peer])
    try await capture("24-chat-empty", after: [app.staticTexts["No messages yet"]])
    // These are the simulator's settings as the test runner sees them, not traits read from the app.
    let settings = XCTAttachment(
      string: """
        appearance=\(UIScreen.main.traitCollection.userInterfaceStyle == .dark ? "dark" : "light")
        content_size=\(UIApplication.shared.preferredContentSizeCategory.rawValue)
        increase_contrast=\(UIAccessibility.isDarkerSystemColorsEnabled)
        reduce_transparency=\(UIAccessibility.isReduceTransparencyEnabled)
        reduce_motion=\(UIAccessibility.isReduceMotionEnabled)
        """)
    settings.name = "accessibility-settings"
    settings.lifetime = .keepAlways
    add(settings)
  }

  func testTwoCoordinators() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let work = InteractionPeer()
    let personal = InteractionPeer()
    await work.history(
      .init(
        continuation: false, entryId: "w-1", finalChunk: true, role: .user,
        text: "Is the Juniper canary still on for Thursday?"),
      .init(
        continuation: false, entryId: "w-2", finalChunk: true, role: .final,
        text: "Yes. Canary starts at **09:00** with 5% of tenants."))
    await personal.history(
      .init(
        continuation: false, entryId: "p-1", finalChunk: true, role: .user,
        text: "Remind me to book the dentist before Friday."),
      .init(
        continuation: false, entryId: "p-2", finalChunk: true, role: .final,
        text: "Reminder set for Wednesday at 10:00. The clinic opens at 08:30."))
    let app = try await launch([work, personal])
    let menu = app.buttons["scopeMenu"]
    try await capture(
      "25-two-coordinators",
      after: [menu, text(beginning: "Reminder set for Wednesday", in: app)])

    menu.tap()
    let personalChoice = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Personal'"))
      .firstMatch
    try await capture("26-scope-menu", after: [personalChoice])
    action("All coordinators", app: app).tap()
    XCTAssertTrue(personalChoice.waitForNonExistence(timeout: 5), app.debugDescription)

    await work.holdObservations()
    await work.dropObserver()
    let banner = app.otherElements["connectionStatusBanner"]
    try await capture("27-connection-banner", after: [banner])
    await work.releaseObservations()
  }

  // MARK: Stress tour

  func testStressLongChatContent() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(Self.longContent)
    let app = try await launch([peer])
    let transcript = app.scrollViews["transcript"]
    try await capture("s01-chat-long-content", after: [app.staticTexts["Thanks"]])
    let heading = text(beginning: "Every invented subsystem", in: app)
    reveal(heading, in: transcript, at: 0.1)
    try await capture("s01c-chat-long-content-top", after: [heading])
  }

  func testStressManyActiveWorkRows() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "many-1", finalChunk: true, role: .final,
        text: "The batch import fanned out into many parallel tasks."))
    await peer.serveActiveWork(Self.manyActiveWork)
    let app = try await launch([peer])
    let strip = app.buttons["activeWorkStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    try await capture("s02-active-work-strip", after: [strip])
    strip.tap()
    try await capture("s02-active-work-many", after: [app.navigationBars["Active work"]])
  }

  func testStressManySidechats() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history()
    await peer.serveSidechats(Self.manySidechats)
    let app = try await launch([peer])
    let button = app.buttons["sidechatsButton"]
    XCTAssertTrue(button.waitForExistence(timeout: 10), app.debugDescription)
    button.tap()
    try await capture(
      "s03-sidechats-many", after: [app.navigationBars["Side chats"], app.staticTexts["Pinned"]])
  }

  func testStressNoSidechats() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history()
    await peer.serveSidechats([])
    let app = try await launch([peer])
    let button = app.buttons["sidechatsButton"]
    XCTAssertTrue(button.waitForExistence(timeout: 10), app.debugDescription)
    button.tap()
    try await capture(
      "s04-sidechats-empty",
      after: [app.navigationBars["Side chats"], app.buttons["newSidechatButton"]])
  }

  func testStressNoDreams() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history()
    // A detail with no listed run advertises Dreams while the list stays empty.
    await peer.serveDreams(summaries: [], details: [Self.dreamDetail])
    let app = try await launch([peer])
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsControlsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    link.tap()
    try await capture("s05-dreams-empty", after: [app.navigationBars.firstMatch])
  }

  func testStressNoJobs() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history()
    // An inspectable conversation advertises Jobs and work while no job is served.
    await peer.serveInspection("conv-unused", messages: [])
    let app = try await launch([peer])
    app.buttons["Connection"].tap()
    let link = app.buttons["Jobs and work"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    link.tap()
    try await capture("s06-jobs-empty", after: [app.navigationBars.firstMatch])
  }

  func testStressLongNames() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "ln-1", finalChunk: true, role: .final,
        text: "Switched to the extended-context research model for this conversation."))
    await peer.serve(jobs: Self.jobs)
    let app = try await launch([peer])
    try await peer.publish(
      .ready(
        .init(
          conversationId: "fixture-root",
          model:
            "openai-codex/gpt-research-preview-2026-11-30-extended-context-long-horizon-reasoning",
          workInspection: true, working: false)))
    try await capture(
      "s07b-chat-long-model", after: [text(containing: "long-horizon-reasoning", in: app)])
    app.buttons["Connection"].tap()
    XCTAssertTrue(app.navigationBars["Connection"].waitForExistence(timeout: 10))
    let name = app.textFields["coordinatorName"]
    scroll(to: name, app: app, up: true)
    name.tap()
    if !app.keyboards.firstMatch.waitForExistence(timeout: 3) {
      // At accessibility sizes the field's frame also covers its stacked label; tap the value.
      name.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).tap()
    }
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
    name.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 8))
    name.typeText("Basement rack coordinator for the whole household and the garden sensors")
    try await capture("s07-connection-long-names", after: [app.navigationBars["Connection"]])
  }

  func testStressLongDraft() async throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1")
    let peer = InteractionPeer()
    try await Self.seedMainChat(peer, working: false)
    let app = try await launch([peer])
    let composer = app.textViews["Message the coordinator"]
    XCTAssertTrue(composer.waitForExistence(timeout: 10))
    composer.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), app.debugDescription)
    composer.typeText(
      (1...10).map { "Line \($0) of the freeze announcement draft for the release channel." }
        .joined(separator: "\n"))
    try await capture("s08-composer-long-draft", after: [composer])
  }

  // MARK: Capture and navigation

  private func capture(_ slug: String, after elements: [XCUIElement]) async throws {
    for element in elements where !element.waitForExistence(timeout: 15) {
      attach("FAILED-\(slug)")
      XCTFail("\(slug): \(element) never appeared")
      return
    }
    try await settle()
    attach(slug)
  }

  private func attach(_ name: String) {
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  private func settle() async throws { try await Task.sleep(for: .milliseconds(1200)) }

  private func launch(_ peers: [InteractionPeer], environment: [String: String] = [:])
    async throws -> XCUIApplication
  {
    var ports: [String] = []
    for peer in peers {
      addTeardownBlock { await peer.stop() }
      ports.append(String(try await peer.start()))
    }
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERACTION_PORT"] = ports.joined(separator: ",")
    app.launchEnvironment["AGENT_INTERACTION_COORDINATOR"] = peers.map(\.coordinator.uuidString)
      .joined(separator: ",")
    app.launchEnvironment.merge(environment) { $1 }
    app.launchArguments += ["-notificationsEnabled", "NO"]
    addTeardownBlock { @MainActor in app.terminate() }
    app.launch()
    XCTAssertTrue(app.textViews["Message the coordinator"].waitForExistence(timeout: 15))
    // A notification prompt left by an earlier run keeps the scene inactive and offline.
    let prompt = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
    if prompt.exists, prompt.buttons["Allow"].exists { prompt.buttons["Allow"].tap() }
    let deadline = ContinuousClock.now + .seconds(15)
    for peer in peers {
      while await peer.observationCount() == 0 {
        guard ContinuousClock.now < deadline else {
          XCTFail("The app never connected to its peer")
          return app
        }
        try await Task.sleep(for: .milliseconds(50))
      }
    }
    return app
  }

  private func text(beginning prefix: String, in app: XCUIApplication) -> XCUIElement {
    app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
  }

  private func text(containing part: String, in app: XCUIApplication) -> XCUIElement {
    app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch
  }

  private func action(_ label: String, app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
  }

  private func feedButton(_ kind: String, row: String, app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(
      NSPredicate(
        format: "identifier BEGINSWITH %@ AND identifier ENDSWITH %@", "\(kind):", "/\(row)")
    ).firstMatch
  }

  /// A lazy list builds a row only once a swipe brings it near the screen.
  private func scroll(to element: XCUIElement, app: XCUIApplication, up: Bool) {
    for _ in 0..<12 where !onScreen(element, app: app) {
      if up { app.swipeUp() } else { app.swipeDown() }
    }
    XCTAssertTrue(onScreen(element, app: app), app.debugDescription)
  }

  /// A row under a translucent bar reports itself hittable, but a tap there reaches the bar.
  private func onScreen(_ element: XCUIElement, app: XCUIApplication) -> Bool {
    guard element.exists, element.isHittable else { return false }
    let window = app.windows.firstMatch.frame
    let bars = app.navigationBars.allElementsBoundByIndex.map(\.frame).filter { !$0.isEmpty }
    let top = bars.map(\.maxY).max() ?? window.minY
    return element.frame.minY >= top && element.frame.maxY <= window.maxY - 20
  }

  /// Closes an open menu with a tap on the dimmed feed beside it, which the menu consumes.
  private func dismissMenu(_ app: XCUIApplication) {
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.2)).tap()
  }

  private func back(from title: String, app: XCUIApplication) {
    let back = app.buttons["BackButton"]
    if back.exists {
      back.tap()
    } else {
      app.navigationBars[title].buttons.element(boundBy: 0).tap()
    }
    XCTAssertTrue(app.navigationBars["Connection"].waitForExistence(timeout: 5))
  }

  /// A positive distance moves the content up. The slow drag and the hold at its end keep the
  /// content from flinging.
  private func drag(_ container: XCUIElement, by distance: CGFloat) {
    let limit = container.frame.height * 0.6
    let step = max(-limit, min(limit, distance))
    let start = container.coordinate(
      withNormalizedOffset: CGVector(dx: 0.5, dy: step > 0 ? 0.8 : 0.2))
    start.press(
      forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -step)),
      withVelocity: .slow, thenHoldForDuration: 0.3)
  }

  /// The tour starts at the latest message, so a row the lazy transcript has not built yet lies
  /// above the visible rows.
  private func reveal(_ element: XCUIElement, in container: XCUIElement, at fraction: CGFloat) {
    for _ in 0..<20 {
      let view = container.frame
      guard element.exists, !element.frame.isEmpty else {
        drag(container, by: -view.height * 0.5)
        continue
      }
      let delta = element.frame.minY - (view.minY + view.height * fraction)
      if abs(delta) < 30 { return }
      drag(container, by: delta)
    }
  }
}

// MARK: Fixtures. Every name, host, account and figure below is invented.

extension InteractionPeer {
  fileprivate func history(_ messages: HistoryMessage...) {
    let page = NativeEventHistory(messages: messages, nextCursor: nil, pageComplete: true)
    history(initial: page, pages: [:], latest: page)
  }

  fileprivate func history(_ messages: [HistoryMessage]) {
    let page = NativeEventHistory(messages: messages, nextCursor: nil, pageComplete: true)
    history(initial: page, pages: [:], latest: page)
  }
}

extension ScreenshotTourTests {
  private static func message(
    _ id: String, _ role: HistoryRole, _ text: String, attachments: [AttachmentRef]? = nil,
    replyTo: ReplyReference? = nil
  ) -> HistoryMessage {
    .init(
      attachments: attachments, continuation: false, entryId: id, finalChunk: true,
      replyTo: replyTo, role: role, text: text)
  }

  private static func tool(
    _ id: String, call: String, name: String, command: String? = nil, text: String,
    status: ToolStatus = .finished
  ) -> HistoryMessage {
    .init(
      continuation: false, entryId: id, finalChunk: true,
      presentation: command.map { .command(.init(command: $0, durationMs: 48_210, exitCode: 0)) },
      role: .tool, text: text, tool: .init(callId: call, name: name, status: status))
  }

  private static func attachment(_ name: String, type: String, size: Int) -> AttachmentRef {
    .init(
      id: UUID().uuidString.lowercased(), mediaType: type, name: name,
      sha256: String(repeating: "ab", count: 32), sizeBytes: size)
  }

  static let richAnswer = """
    ## Juniper 4.2 rollout plan

    Staging is **green** and the smoke suite passed in *48 seconds*. The full checklist is in \
    [the release runbook](https://runbooks.example.com/juniper/4.2).

    Open risks:

    - The billing webhook retries **twice** before it gives up
    - Search reindexing takes about *40 minutes* on the largest tenant
    - Two feature flags still default to on

    Rollout order:

    1. Canary to 5% of tenants at 09:00
    2. Hold for one hour and watch the error budget
    3. Expand to 50%, then 100% after lunch

    > Freeze starts Wednesday at 18:00. Anything not merged by then waits for 4.3.

    ```swift
    let rolloutWindow = DateInterval(start: canaryStart, duration: 3 * 3600)
    guard errorBudget.remaining > 0.2 else { return .hold }
    ```

    | Stage | Tenants | Owner | Status |
    | --- | --- | --- | --- |
    | Canary | 5% | Release desk | Ready |
    | Wide | 50% | On-call | Waiting |
    | Full | 100% | Release desk | Waiting |
    """

  static func seedMainChat(_ peer: InteractionPeer, working: Bool) async throws {
    struct Input: Encodable {
      let program = "make"
      let args = ["smoke-test", "TARGET=staging"]
      let cwd = "/workspace/juniper"
    }
    struct Output: Encodable {
      let type = "process"
      let exitCode = 0
      enum CodingKeys: String, CodingKey {
        case type, stdout, stderr, truncated
        case exitCode = "exit_code"
      }
      let stdout = "Ran 214 smoke checks against staging\n214 passed, 0 failed in 48.2s"
      let stderr = ""
      let truncated = false
    }
    let encoder = JSONEncoder()
    let smoke = ToolDetails.available(
      .init(
        callId: "smoke",
        input: .text(
          .init(
            text: String(decoding: try encoder.encode(Input()), as: UTF8.self), truncated: false)),
        name: "exec",
        output: .text(
          .init(
            text: String(decoding: try encoder.encode(Output()), as: UTF8.self), truncated: false)),
        status: .finished))
    let checklist = ToolDetails.available(
      .init(
        callId: "checklist",
        input: .text(.init(text: #"{"path": "release/CHECKLIST.md"}"#, truncated: false)),
        name: "read_file",
        output: .text(
          .init(
            text:
              "# Release checklist\n- [x] Changelog\n- [x] Migration dry run\n- [ ] Freeze notice",
            truncated: false)),
        status: .finished))
    await peer.toolDetails(["smoke": smoke, "checklist": checklist])
    await peer.commands([
      SlashCommand(description: "Show coordinator status", usage: "/status"),
      SlashCommand(description: "Report a problem", usage: "/feedback <note>"),
    ])
    let freeze = "Freeze starts Wednesday at 18:00. Anything not merged by then waits for 4.3."
    await peer.history(
      message("e-1", .user, "Did the nightly backup of the wiki finish?"),
      message("e-2", .final, "Yes. It finished at 02:14 and the archive is 3.2 GB."),
      message(
        "e-3", .user,
        "Morning. Can you get the Juniper 4.2 rollout ready for Thursday? I need the open risks "
          + "and the staging numbers."),
      .init(
        continuation: false, entryId: "e-4", finalChunk: true, role: .thinking,
        text: "**Planning the rollout check**\n\nRead the checklist, then run the smoke tests."),
      tool(
        "e-5", call: "checklist", name: "read_file", text: "release/CHECKLIST.md (412 lines)"),
      tool(
        "e-6", call: "smoke", name: "exec", command: "make smoke-test TARGET=staging",
        text: "Ran 214 smoke checks against staging\n214 passed, 0 failed in 48.2s"),
      message("e-7", .final, richAnswer),
      message(
        "e-8", .user, "Here is the staging dashboard from this morning.",
        attachments: [attachment("staging-dashboard.png", type: "image/png", size: 482_133)]),
      .init(
        continuation: false, entryId: "e-9", finalChunk: true,
        noticeOrigin: .init(jobId: "nightly:deps-audit", title: "Nightly dependency audit"),
        role: .notice,
        text: "Nightly dependency audit finished. Three packages have patch updates and none "
          + "are security fixes."),
      message(
        "e-10", .user, "Can we move the freeze to Thursday morning instead?",
        replyTo: .init(entryId: "e-7", excerpt: freeze, role: .final)),
      message(
        "e-11", .final,
        "Moving the freeze is possible, but it shortens the canary window to *four hours*. I "
          + "would keep Wednesday 18:00 and let late fixes ride the 4.2.1 patch."))
    await peer.serveActiveWork(activeWork)
    await peer.setWorking(working)
  }

  static func seedFullCoordinator(_ peer: InteractionPeer) async throws {
    try await seedMainChat(peer, working: false)
    func option(_ provider: ModelProvider, _ id: String, _ name: String) -> ModelOption {
      .init(fast: true, modelId: id, name: name, provider: provider, reasoning: [.low, .high])
    }
    await peer.settings(
      .init(
        configured: .init(
          catalog: [
            option(.anthropic, "claude-example-large", "Example Large"),
            option(.openai, "example-mini", "Example Mini"),
            option(.google, "example-flash", "Example Flash"),
          ],
          conversationId: "fixture-root",
          model: .init(
            fast: false, modelId: "claude-example-large", provider: .anthropic, reasoning: .high)),
        effective: nil))
    try await peer.coverage([
      SourceState(
        checkedAt: now - 120_000, coverage: .complete, lastCompletedAt: now - 3_600_000,
        source: .init(account: "household-mail", provider: "google")),
      SourceState(
        checkedAt: now - 60_000,
        coverage: .unavailable(
          .init(
            message: "Calendar export returned 403 for the shared family calendar. "
              + "Reconnect the account on the coordinator to resume scanning.")),
        progress: .init(
          completed: 4, phase: .reading, total: 9, unit: .calendars,
          windowEnd: now / 1000, windowStart: (now - 30 * 86_400_000) / 1000),
        source: .init(account: "family-calendar", provider: "google_calendar")),
    ])
    await peer.serve(jobs: jobs)
    await peer.serveDreams(summaries: dreamSummaries, details: [dreamDetail])
    await peer.serveSidechats(sidechats)
  }

  static let activeWork = TaskGraphSnapshot(
    conversations: [], nodes: [], omitted: 3,
    work: [
      ActiveWorkItem(
        children: [
          ActiveWorkChild(
            agentId: "review", conversationId: "c-12", detail: "read: migrations/0042.sql",
            host: "build-01", status: .running, title: "Review migration 0042",
            tools: ["read: migrations/0042.sql"]),
          ActiveWorkChild(
            agentId: "changelog", conversationId: "c-13", detail: "write: CHANGELOG.md",
            host: "build-01", status: .running, title: "Changelog writer",
            tools: ["write: CHANGELOG.md"]),
        ],
        conversationId: "c-10", detail: "exec: make smoke-test", host: "build-01", id: "task:1",
        isJob: false, startedAt: now - 600_000, status: .running,
        title: "Juniper 4.2 staging smoke tests", tools: ["exec: make smoke-test"]),
      ActiveWorkItem(
        conversationId: "c-20", detail: "exec: npm audit --omit=dev", id: "job:audit",
        isJob: true, startedAt: now - 300_000, status: .running,
        title: "Nightly dependency audit", tools: ["exec: npm audit --omit=dev"]),
      ActiveWorkItem(
        conversationId: "sc-garden", detail: "read: sensors/bed-3.csv", id: "sidechat:sc-garden",
        isJob: false, sidechatSlug: "garden-irrigation", startedAt: now - 200_000,
        status: .running, title: "Garden irrigation", tools: ["read: sensors/bed-3.csv"]),
      ActiveWorkItem(
        conversationId: "c-30", detail: "Confirm the Thursday 09:00 start", id: "task:2",
        isJob: false, startedAt: now - 900_000, status: .waitingOwner,
        title: "Approve canary window"),
      ActiveWorkItem(
        conversationId: "c-31", id: "task:3", isJob: false, startedAt: now - 1_200_000,
        status: .waitingOwner, title: "Pick a vendor for log storage"),
      ActiveWorkItem(
        conversationId: "c-32", detail: "Waiting on CI", id: "task:4", isJob: false,
        startedAt: now - 400_000, status: .waitingExternal, title: "Release branch checks"),
    ])

  private static func sidechat(
    _ id: String, _ title: String, slug: String, charter: String? = nil, pinned: Bool = false,
    isolated: Bool = false, alerts: SidechatNotificationPreference = .inherit,
    archived: Bool = false, age: Int = 0
  ) -> SidechatSummary {
    .init(
      archivedAt: archived ? now - age : nil, charter: charter, conversationId: id,
      createdAt: now - age - 86_400_000, isolated: isolated, notifications: alerts,
      pinned: pinned, slug: slug, title: title, updatedAt: now - age)
  }

  static let sidechats = [
    sidechat(
      "sc-release", "Release desk", slug: "release-desk",
      charter: "Track Juniper release blockers and sign-offs.", pinned: true, alerts: .on),
    sidechat(
      "sc-network", "Home network", slug: "home-network",
      charter: "Router firmware, Wi-Fi dead spots and the NAS backup schedule.", pinned: true,
      isolated: true, age: 3_600_000),
    sidechat(
      "sc-garden", "Garden irrigation", slug: "garden-irrigation",
      charter: "Watering schedule and the leaking valve in bed 3.", age: 600_000),
    sidechat(
      "sc-lisbon", "Trip to Lisbon", slug: "trip-to-lisbon",
      charter: "Flights, the apartment and a day trip to Sintra.", alerts: .off,
      age: 7_200_000),
    sidechat("sc-taxes", "Quarterly taxes", slug: "quarterly-taxes", age: 86_400_000),
    sidechat(
      "sc-laptop", "Old laptop migration", slug: "old-laptop-migration", archived: true,
      age: 9 * 86_400_000),
    sidechat(
      "sc-talk", "Conference talk draft", slug: "conference-talk-draft",
      charter: "Slides for the spring meetup.", archived: true, age: 20 * 86_400_000),
  ]

  static let gardenHistory = [
    message("g-1", .user, "Bed 3 is still dripping after I replaced the washer."),
    message(
      "g-2", .final,
      "Bed 3 is still dripping because the solenoid seat is worn, not the washer. The flow "
        + "sensor reads **0.4 L/min** with the valve closed.\n\n- Shut the zone at the manifold\n"
        + "- Order a 3/4 inch solenoid kit\n- Move bed 3 to the drip line until it arrives"),
    message("g-3", .user, "Order the kit and remind me Saturday morning."),
  ]

  static let dreamSummaries = [
    DreamsRunSummary(
      coverageComplete: false, outcomeLabel: "Proposed", proposalStatus: .pending,
      run: "2026-12-13T02-00-00Z", windowEndMs: now - 86_400_000,
      windowStartMs: now - 2 * 86_400_000),
    DreamsRunSummary(
      coverageComplete: true, outcomeLabel: "Proposed (applied)", proposalStatus: .applied,
      run: "2026-12-12T02-00-00Z", windowEndMs: now - 2 * 86_400_000,
      windowStartMs: now - 3 * 86_400_000),
    DreamsRunSummary(
      coverageComplete: true, outcomeLabel: "Proposed", proposalStatus: .stale,
      run: "2026-12-11T02-00-00Z", windowEndMs: now - 3 * 86_400_000,
      windowStartMs: now - 4 * 86_400_000),
    DreamsRunSummary(
      coverageComplete: true, outcomeLabel: "No changes", run: "2026-12-10T02-00-00Z",
      windowEndMs: now - 4 * 86_400_000, windowStartMs: now - 5 * 86_400_000),
  ]

  static let dreamDetail = DreamsRunDetail(
    attemptsUsed: 1, baseRevision: "4f9c2a7e1b3d5f6a8c0e2b4d6f8a0c2e4b6d8f0a", canApply: true,
    checks: [
      DreamsCheckItem(
        durationMs: 18, name: "format", output: "", passed: true, phase: "before", verdict: "ok"),
      DreamsCheckItem(
        durationMs: 42, name: "unit", output: "72 passed", passed: true, phase: "after",
        verdict: "ok"),
    ],
    citedEvidence: [
      DreamsEvidenceCite(
        body: "The weekly report job failed twice on the calendar export.", id: "rec-7",
        kind: "receipt", title: "Job receipt"),
      DreamsEvidenceCite(
        body: "You asked to stop the Monday reminder once the garden valve was fixed.",
        id: "msg-31", kind: "message", title: "Garden side chat"),
    ],
    coverageComplete: false, files: ["notes/reminders.md", "jobs/weekly-report.toml"],
    gaps: ["family-calendar: export returned 403"],
    outcomeLabel: "Proposed",
    outcomeSha256: String(repeating: "c", count: 64),
    patch: """
      @@ -3,7 +3,6 @@
       ## Weekly
      -- Monday 08:00: check the garden valve
       - Friday 17:00: send the weekly status report
      @@ -12,3 +11,4 @@
       retries = 2
      +skip_sources = ["family-calendar"]
      """,
    patchSha256: String(repeating: "d", count: 64), proposalStatus: .pending,
    rationaleOrNote:
      "Drop the garden reminder you asked to stop, and let the weekly report skip the calendar "
      + "while its export is failing.",
    receiptsCount: 4, run: "2026-12-13T02-00-00Z", statusDetail: "ready for operator review",
    summariesCapturedAtMs: now - 80_000_000, summariesCount: 6,
    windowEndMs: now - 86_400_000, windowStartMs: now - 2 * 86_400_000)

  private static func job(
    _ id: String, _ title: String, _ state: JobExecutionState, scheduleError: String? = nil
  ) -> ScheduledJobStatus {
    ScheduledJobStatus(
      job: .init(
        cwd: "/workspace/household", id: id,
        model: .init(fast: false, modelId: "example-mini", provider: .openai),
        prompt: "Summarize what changed since the last run and flag anything that needs a reply.",
        revision: "r-\(id.count)",
        schedules: [
          .init(
            id: "\(id)/daily",
            recurrence: "DTSTART;TZID=UTC:20261201T070000\nRRULE:FREQ=DAILY;BYHOUR=7;BYMINUTE=0")
        ],
        timezone: "Europe/Lisbon", title: title),
      lastRun: JobExecution(
        finishedAt: now - 3_500_000, output: "Checked 41 items. Nothing needs a reply.",
        outputTruncated: false, revision: "r-\(id.count)", scheduleId: "\(id)/daily",
        scheduledAt: now - 3_600_000, startedAt: now - 3_590_000, state: state),
      schedules: [
        .init(
          error: scheduleError, lastAt: now - 3_600_000, nextAt: now + 82_800_000,
          scheduleId: "\(id)/daily")
      ])
  }

  static let jobs = [
    job("nightly:deps-audit", "Nightly dependency audit", .completed),
    job(
      "weekly:status-report", "Weekly status report",
      .blocked(.init(message: "Calendar export returned 403")),
      scheduleError: "The family calendar source is unavailable"),
    job("hourly:inbox-triage", "Inbox triage", .running),
  ]

  // MARK: Stress fixtures

  static let longContent: [HistoryMessage] = {
    let url =
      "https://artifacts.example.com/releases/juniper/4.2.0-rc.7/builds/"
      + String(repeating: "a1b2c3d4e5f6", count: 10)
    let codeLine =
      "curl --fail --retry 5 --header 'Authorization: Bearer $TOKEN' "
      + "'https://api.example.com/v2/tenants?fields=id,name,region,plan,created_at,updated_at,"
      + "owner,seats,usage,billing_status&limit=500&order=created_at.desc' | jq -r "
      + "'.items[] | [.id, .name, .region, .plan, .seats, .usage, .billing_status] | @tsv' "
      + "> tenants.tsv"
    let columns = [
      "Region", "Tenants", "Seats", "Plan", "p50 ms", "p95 ms", "p99 ms", "Errors", "Retries",
      "Owner", "Window", "Status",
    ]
    let rows = [
      [
        "eu-west", "1,204", "88,310", "Business", "41", "180", "420", "0.02%", "12", "Release desk",
        "09:00", "Ready",
      ],
      [
        "us-east", "2,918", "211,045", "Enterprise", "38", "165", "512", "0.05%", "31", "On-call",
        "11:00", "Waiting",
      ],
      [
        "ap-south", "377", "19,882", "Team", "64", "240", "690", "0.11%", "7", "Release desk",
        "14:00", "Waiting",
      ],
    ]
    let table =
      ([
        "| " + columns.joined(separator: " | ") + " |",
        "|" + String(repeating: " --- |", count: columns.count),
      ]
      + rows.map { "| " + $0.joined(separator: " | ") + " |" }).joined(separator: "\n")
    let heading =
      "## Every invented subsystem that must be verified before the Juniper 4.2 rollout can "
      + "proceed past the canary stage on Thursday morning"
    let nested = """
      - Billing
        - Webhooks
          - Retries
            - Exponential backoff with jitter capped at five minutes
        - Invoices
      - Search
        1. Reindex the largest tenant first
        2. Then the rest in parallel

      > The migration owner said:
      > > The last rehearsal noted:
      > > > Keep the old index until the new one has served traffic for a day.
      """
    return [
      message("l-1", .user, "Show me everything that could go wrong with the rollout."),
      message("l-2", .final, heading + "\n\n" + nested),
      message("l-3", .final, "Tenant latency by region:\n\n" + table),
      message("l-4", .final, "The full build log is at " + url),
      message("l-5", .final, "Export the tenants with:\n\n```sh\n" + codeLine + "\n```"),
      message(
        "l-6", .user, "Attached the export.",
        attachments: [
          attachment(
            "tenant-export-juniper-4.2-rc7-all-regions-including-archived-and-trial-plans.tsv",
            type: "text/tab-separated-values", size: 18_402_331)
        ]),
      message("l-7", .user, "Thanks"),
    ]
  }()

  static let manyActiveWork: TaskGraphSnapshot = {
    let long =
      "Reconcile the invented billing ledger for every tenant in the eu-west region against the "
      + "exported invoices and flag"
    let work = (0..<25).map { index -> ActiveWorkItem in
      let status: ActiveWorkStatus =
        index % 5 == 1 ? .waitingOwner : index % 5 == 3 ? .waitingExternal : .running
      let title =
        index.isMultiple(of: 4)
        ? String(long.prefix(120)) : "Import batch \(index + 1) of the tenant archive"
      return ActiveWorkItem(
        children: index.isMultiple(of: 6)
          ? [
            ActiveWorkChild(
              agentId: "child-\(index)", conversationId: "cc-\(index)",
              detail: "read: exports/part-\(index).csv", host: "build-0\(index % 3 + 1)",
              status: .running, title: "Validate part \(index) of the export",
              tools: ["read: exports/part-\(index).csv"])
          ] : nil,
        conversationId: "cw-\(index)",
        detail: index == 2
          ? "exec: python3 scripts/reconcile.py --region eu-west --since 2026-11-01 --strict "
            + "--output reports/reconcile-eu-west-2026-11.json --verbose"
          : "exec: import --batch \(index + 1)",
        host: "build-0\(index % 3 + 1)", id: "task:many-\(index)", isJob: index % 7 == 0,
        startedAt: now - index * 60_000, status: status, title: title)
    }
    return TaskGraphSnapshot(conversations: [], nodes: [], omitted: 12, work: work)
  }()

  static let manySidechats: [SidechatSummary] = (0..<40).map { index in
    sidechat(
      "sc-many-\(index)",
      "Side chat \(index + 1) about the invented household project with a deliberately long title",
      slug: "household-project-\(index + 1)-with-an-unusually-long-slug-for-testing",
      charter: index.isMultiple(of: 3)
        ? nil
        : "Keep every decision, receipt and follow-up for project \(index + 1) in one place so "
          + "nothing gets lost between the weekly reviews.",
      pinned: index < 4, isolated: index.isMultiple(of: 5),
      alerts: index.isMultiple(of: 4) ? .on : index.isMultiple(of: 7) ? .off : .inherit,
      archived: index >= 34, age: index * 3_600_000)
  }
}
