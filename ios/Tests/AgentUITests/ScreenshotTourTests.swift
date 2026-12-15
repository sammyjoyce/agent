import AgentCore
import Foundation
import UIKit
import XCTest

/// An opt-in tour that captures every screen as a named screenshot attachment. It runs only with
/// AGENT_SCREENSHOT_TOUR=1, which ios/scripts/screenshot-tour.sh sets.
@MainActor
final class ScreenshotTourTests: XCTestCase {
  override func setUp() async throws {
    continueAfterFailure = false
    executionTimeAllowance = 600
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["AGENT_SCREENSHOT_TOUR"] == "1",
      "Run the tour with ios/scripts/screenshot-tour.sh, which sets AGENT_SCREENSHOT_TOUR=1.")
  }

  // MARK: Normal tour

  func testChatTranscript() async throws {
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
    let keyboard = app.keyboards.firstMatch
    let send = app.buttons["Send message"]
    try await capture("05-composer-multiline", after: [banner, keyboard, send])
    XCTAssertTrue(send.isHittable)
    let assistant = app.otherElements["SystemInputAssistantView"]
    let top =
      assistant.exists && !assistant.frame.isEmpty
      ? min(assistant.frame.minY, keyboard.frame.minY) : keyboard.frame.minY
    XCTAssertLessThanOrEqual(send.frame.maxY, top)
  }

  func testDictationListening() async throws {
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
    let status = app.descendants(matching: .any).matching(identifier: "dictationStatus").firstMatch
    try await capture("08-dictation-listening", after: [mic, status])
    mic.tap()
    let field = app.textViews["Message the coordinator"]
    let expected = NSPredicate(
      format: "value == %@", "Add oat milk, two lemons and a bag of coffee beans")
    await fulfillment(
      of: [XCTNSPredicateExpectation(predicate: expected, object: field)], timeout: 5)
    let submitted = await peer.submits()
    XCTAssertTrue(submitted.isEmpty)
  }

  func testActiveWorkSheet() async throws {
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
      after: [app.navigationBars["Sources"], text(containing: "family-calendar", in: app)])
    let account = text(containing: "family-calendar", in: app).frame
    let status = text(containing: "Unavailable", in: app).frame
    let checked = text(containing: "Last checked", in: app).frame
    XCTAssertLessThan(
      checked.midY - status.midY, 2 * (status.midY - account.midY),
      "The warning should not leave a blank row before the check time")
    let diagnostic = text(beginning: "Calendar export returned 403", in: app)
    let window = app.windows.firstMatch
    for _ in 0..<4 where !onScreen(diagnostic, app: app) {
      drag(window, by: window.frame.height * 0.3)
    }
    XCTAssertTrue(onScreen(diagnostic, app: app))
    try await capture("17b-sources-error", after: [diagnostic])
    back(from: "Sources", app: app)
    app.buttons["dismissConnection"].tap()
    try await capture(
      "18-chat-source-warning",
      after: [app.buttons["sourceCoverageWarning"], text(beginning: "Moving the freeze", in: app)])
  }

  func testDreams() async throws {
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "dr-1", finalChunk: true, role: .final,
        text: "Last night's dream run has a proposal waiting for review."))
    await peer.serveDreams(summaries: Self.dreamSummaries, details: [Self.dreamDetail])
    let app = try await launch([peer])
    try await capture(
      "19a-dreams-entry-chat",
      after: [app.buttons["dreamsStrip"], text(beginning: "Last night's dream run", in: app)])
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    try await capture("19b-dreams-entry-connection", after: [link])
    link.tap()
    let row = app.buttons["dreamsRunRow:2026-12-13T02-00-00Z"]
    try await capture(
      "19-dreams-list", after: [row, app.buttons["dreamsRunRow:2026-12-10T02-00-00Z"]])

    row.tap()
    let apply = app.buttons["dreamsApplyButton"]
    try await capture("20-dreams-detail-top", after: [apply, app.staticTexts["Why"]])
    let details = identified("dreamsTechnicalDetails", in: app)
    app.swipeUp()
    try await capture("20a-dreams-detail-middle", after: [apply])
    for _ in 0..<10 where !details.exists { app.swipeUp() }
    app.swipeUp()
    try await capture("21-dreams-detail-bottom", after: [details, apply])

    apply.tap()
    let confirm = app.buttons.matching(
      NSPredicate(format: "label == %@ AND identifier != %@", "Apply", "dreamsApplyButton")
    ).firstMatch
    try await capture("21a-dreams-apply-confirm", after: [confirm])
    confirm.tap()
    try await capture("21b-dreams-applied", after: [identified("dreamsApplyReceipt", in: app)])
  }

  func testDreamsCaughtUp() async throws {
    let peer = InteractionPeer()
    await peer.history(
      .init(
        continuation: false, entryId: "dr-2", finalChunk: true, role: .final,
        text: "Nothing new from last night's dream run."))
    await peer.serveDreams(
      summaries: Self.dreamSummaries.filter { $0.proposalStatus != .pending },
      details: [Self.dreamDetail])
    let app = try await launch([peer])
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    try await capture("19d-dreams-entry-connection-caught-up", after: [link])
    link.tap()
    try await capture(
      "19e-dreams-list-caught-up", after: [app.buttons["dreamsRunRow:2026-12-12T02-00-00Z"]])
    back(from: "Dreams", app: app)
    app.buttons["dismissConnection"].tap()
    try await capture(
      "19c-dreams-entry-chat-caught-up", after: [text(beginning: "Nothing new", in: app)])
  }

  func testJobsAndWork() async throws {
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

    await peer.holdObservations()
    await peer.dropObserver()
    try await capture(
      "28-single-connection-banner", after: [app.otherElements["connectionStatusBanner"]])
    await peer.releaseObservations()
  }

  func testTwoCoordinators() async throws {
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
    let peer = InteractionPeer()
    await peer.history()
    await peer.serveSidechats([])
    let app = try await launch([peer])
    let button = app.buttons["sidechatsButton"]
    XCTAssertTrue(button.waitForExistence(timeout: 10), app.debugDescription)
    button.tap()
    try await capture(
      "s04-sidechats-empty",
      after: [
        app.navigationBars["Side chats"], app.buttons["newSidechatButton"],
        app.staticTexts["No side chats yet"],
      ])
  }

  func testStressNoDreams() async throws {
    let peer = InteractionPeer()
    await peer.history()
    // A detail with no listed run advertises Dreams while the list stays empty.
    await peer.serveDreams(summaries: [], details: [Self.dreamDetail])
    let app = try await launch([peer])
    try await capture(
      "s05a-dreams-entry-chat-none", after: [app.textViews["Message the coordinator"]])
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    try await capture("s05b-dreams-entry-connection-none", after: [link])
    link.tap()
    try await capture("s05-dreams-empty", after: [app.staticTexts["No dreams yet"]])
  }

  func testStressNoJobs() async throws {
    let peer = InteractionPeer()
    await peer.history()
    await peer.serve(jobs: [])
    let app = try await launch([peer])
    app.buttons["Connection"].tap()
    let link = app.buttons["Jobs and work"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    link.tap()
    try await capture("s06-jobs-empty", after: [app.staticTexts["No applied scheduled jobs."]])
    XCTAssertFalse(app.descendants(matching: .any)["workReadError"].exists)
  }

  func testStressLongNames() async throws {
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
    let app = XCUIApplication(bundleIdentifier: "dev.example.AgentScreenshotTour")
    app.launchEnvironment["AGENT_INTERACTION_PORT"] = ports.joined(separator: ",")
    app.launchEnvironment["AGENT_INTERACTION_COORDINATOR"] = peers.map(\.coordinator.uuidString)
      .joined(separator: ",")
    app.launchEnvironment.merge(environment) { $1 }
    app.launchArguments += ["-notificationsEnabled", "NO"]
    addTeardownBlock { @MainActor in app.terminate() }
    app.launch()
    XCTAssertTrue(app.textViews["Message the coordinator"].waitForExistence(timeout: 15))
    // A notification prompt left by an earlier run keeps the scene inactive and offline.
    let prompt = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts[
      "“Beep Boop” Would Like to Send You Notifications"]
    if prompt.exists { prompt.buttons["Allow"].tap() }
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

  private func identified(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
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
    XCTAssertTrue(
      element.exists && container.frame.intersects(element.frame), element.debugDescription)
  }
}
