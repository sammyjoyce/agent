import AgentCore
import Foundation
import XCTest

@MainActor
final class DiscardInteractionTests: XCTestCase {
  private let unsent = "Invented: send the summary as one document"
  private let delivered = [
    HistoryMessage(
      continuation: false, entryId: "1", finalChunk: true, role: .user,
      text: "Invented: is the summary ready?"),
    HistoryMessage(
      continuation: false, entryId: "2", finalChunk: true, role: .final,
      text: "Invented: the summary is ready."),
  ]

  private func prepare(_ arguments: [String] = []) async throws -> (
    app: XCUIApplication, peer: InteractionPeer
  ) {
    continueAfterFailure = false
    executionTimeAllowance = 600
    let peer = InteractionPeer()
    addTeardownBlock { await peer.stop() }
    let page = NativeEventHistory(messages: delivered, nextCursor: nil, pageComplete: true)
    await peer.history(initial: page, pages: [:], latest: page)
    await peer.failSubmits("Invented: the execution host is offline")
    let app = XCUIApplication()
    let storage = UUID().uuidString
    app.launchEnvironment["AGENT_INTERACTION_PORT"] = String(try await peer.start())
    app.launchEnvironment["AGENT_INTERACTION_COORDINATOR"] = peer.coordinator.uuidString
    app.launchEnvironment["AGENT_INTERACTION_ID"] = storage
    app.launchArguments += ["-notificationsEnabled", "NO"] + arguments
    addTeardownBlock { @MainActor in
      if app.state != .notRunning { app.terminate() }
      app.launchEnvironment["AGENT_INTERACTION_CLEANUP"] = "1"
      app.launch()
      XCTAssertTrue(app.staticTexts["Interaction fixture cleaned"].waitForExistence(timeout: 5))
      app.terminate()
    }
    return (app, peer)
  }

  private func composer(_ app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: "Message the coordinator").firstMatch
  }

  private func sendUnconfirmed(_ app: XCUIApplication) {
    let composer = composer(app)
    XCTAssertTrue(composer.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(composer.wait(for: \.isEnabled, toEqual: true, timeout: 10))
    composer.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    composer.typeText(unsent)
    let send = app.buttons["Send message"]
    XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 10))
    XCTAssertTrue(send.wait(for: \.isHittable, toEqual: true, timeout: 5))
    send.tap()
    XCTAssertTrue(
      app.staticTexts["Delivery unconfirmed"].waitForExistence(timeout: 10), app.debugDescription)
  }

  /// Closes an open message menu with a tap on the dimmed feed beside it, which the menu consumes.
  private func dismissMenu(_ app: XCUIApplication) {
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.2)).tap()
  }

  private func attach(_ name: String, _ app: XCUIApplication) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  private func eventually(_ what: String, _ condition: () async -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while !(await condition()) {
      guard ContinuousClock.now < deadline else { return XCTFail("Timed out waiting for \(what)") }
      try await Task.sleep(for: .milliseconds(50))
    }
  }

  private func cancelDiscard(_ app: XCUIApplication) {
    let cancel = app.buttons["Cancel"]
    if cancel.exists {
      cancel.tap()
    } else {
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
    }
    XCTAssertTrue(app.buttons["Discard message"].waitForNonExistence(timeout: 5))
  }

  func testDiscardRemovesAnUnconfirmedMessageFromAnEarlierLaunchForGood() async throws {
    let (app, peer) = try await prepare()
    app.launch()
    sendUnconfirmed(app)
    app.terminate()

    app.launch()
    let unconfirmed = app.staticTexts["Delivery unconfirmed"]
    XCTAssertTrue(unconfirmed.waitForExistence(timeout: 10), "A relaunch keeps the queued message")
    XCTAssertTrue(app.staticTexts[unsent].exists)
    let retry = app.buttons["Check / retry"]
    let discard = app.buttons["Discard"]
    XCTAssertTrue(retry.exists && discard.exists, "Discard sits beside Check / retry")
    XCTAssertEqual(retry.frame.midY, discard.frame.midY, accuracy: 1, "They share a line")
    XCTAssertGreaterThanOrEqual(discard.frame.height, 44)
    XCTAssertGreaterThanOrEqual(discard.frame.width, 44)
    attach("unconfirmed-message-offers-discard", app)

    discard.tap()
    XCTAssertTrue(app.staticTexts["Discard this message?"].waitForExistence(timeout: 5))
    let consequence = NSPredicate(
      format: "label CONTAINS 'removed from this iPhone' AND label CONTAINS 'already received it'")
    XCTAssertTrue(app.staticTexts.matching(consequence).firstMatch.exists, app.debugDescription)
    attach("discard-asks-once", app)
    cancelDiscard(app)
    XCTAssertTrue(app.staticTexts[unsent].exists, "A cancelled Discard keeps the message")
    XCTAssertTrue(unconfirmed.exists)

    discard.tap()
    let confirm = app.buttons["Discard message"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 5))
    confirm.tap()
    XCTAssertTrue(app.staticTexts[unsent].waitForNonExistence(timeout: 5), "The bubble stayed")
    XCTAssertFalse(unconfirmed.exists)
    XCTAssertFalse(retry.exists)
    XCTAssertFalse(discard.exists, "A delivered message offers Discard")
    for message in delivered { XCTAssertTrue(app.staticTexts[message.text].exists, message.text) }
    XCTAssertNotEqual(composer(app).value as? String, unsent, "Its text returned to the composer")
    attach("unconfirmed-message-discarded", app)

    await peer.failSubmits(nil)
    let attempts = await peer.submitAttempts()
    let observed = await peer.observationCount()
    app.terminate()
    app.launch()
    XCTAssertTrue(app.staticTexts[delivered[1].text].waitForExistence(timeout: 10))
    try await eventually("the relaunch to observe") { await peer.observationCount() > observed }
    XCTAssertFalse(app.staticTexts[unsent].exists, "A relaunch brought the message back")
    XCTAssertFalse(app.staticTexts["Delivery unconfirmed"].exists)
    XCTAssertFalse(app.buttons["Discard"].exists)
    XCTAssertNotEqual(composer(app).value as? String, unsent)
    let after = await peer.submitAttempts()
    XCTAssertEqual(after, attempts, "A discarded message was sent after the relaunch")
    let accepted = await peer.submits()
    XCTAssertEqual(accepted, [], "The peer never accepted it")
  }

  func testTheMessageMenuDiscardsAnUnconfirmedMessageAndNeverADeliveredOne() async throws {
    let (app, peer) = try await prepare()
    app.launch()
    sendUnconfirmed(app)
    let copy = app.buttons["Copy message"]
    let inMenu = app.buttons.matching(NSPredicate(format: "label == 'Discard'"))

    app.staticTexts[delivered[0].text].press(forDuration: 1.0)
    XCTAssertTrue(copy.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertEqual(
      inMenu.allElementsBoundByIndex.filter(\.isHittable).count, 0,
      "A delivered message's menu offers Discard")
    dismissMenu(app)
    XCTAssertTrue(copy.waitForNonExistence(timeout: 5))

    app.staticTexts[unsent].press(forDuration: 1.0)
    XCTAssertTrue(copy.waitForExistence(timeout: 5), app.debugDescription)
    let item = inMenu.allElementsBoundByIndex.first(where: \.isHittable)
    attach("message-menu-offers-discard", app)
    try XCTUnwrap(item, "The menu of an unconfirmed message offers no Discard").tap()
    let confirm = app.buttons["Discard message"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    confirm.tap()
    XCTAssertTrue(app.staticTexts[unsent].waitForNonExistence(timeout: 5))
    XCTAssertFalse(app.staticTexts["Delivery unconfirmed"].exists)
    for message in delivered { XCTAssertTrue(app.staticTexts[message.text].exists, message.text) }
    let attempts = await peer.submitAttempts()
    XCTAssertEqual(attempts, 1, "Discard sent the message again")
  }

  func testDiscardRemovesAnUnconfirmedSideChatMessageForGood() async throws {
    let (app, peer) = try await prepare()
    await peer.serveSidechats([
      SidechatSummary(
        archivedAt: nil, charter: nil, conversationId: "sc-7", createdAt: 1_798_797_600_000,
        isolated: false, notifications: .inherit, pinned: false, seed: nil, slug: "garden",
        title: "Garden", updatedAt: 1_798_797_605_000)
    ])
    await peer.serveSidechatHistory(
      "sc-7",
      messages: [
        .init(
          continuation: false, entryId: "sc-1", finalChunk: true, role: .final,
          text: "Invented: the ferns are watered.")
      ])
    app.launch()
    let sidechats = app.buttons["sidechatsButton"]
    XCTAssertTrue(sidechats.waitForExistence(timeout: 10), app.debugDescription)
    sidechats.tap()
    let row = app.descendants(matching: .any).matching(identifier: "sidechat-garden").firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 10), app.debugDescription)
    row.tap()
    let reply = app.staticTexts["Invented: the ferns are watered."]
    XCTAssertTrue(reply.waitForExistence(timeout: 10), app.debugDescription)

    sendUnconfirmed(app)
    let unconfirmed = app.staticTexts["Delivery unconfirmed"]
    let discard = app.buttons["Discard"]
    XCTAssertTrue(discard.exists && app.buttons["Check / retry"].exists)
    attach("side-chat-unconfirmed-message-offers-discard", app)
    discard.tap()
    let confirm = app.buttons["Discard message"]
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    confirm.tap()
    XCTAssertTrue(app.staticTexts[unsent].waitForNonExistence(timeout: 5))
    XCTAssertFalse(unconfirmed.exists)
    XCTAssertTrue(reply.exists, "The side chat's delivered history stays")
    attach("side-chat-unconfirmed-message-discarded", app)

    await peer.failSubmits(nil)
    let back = app.buttons["BackButton"]
    (back.exists ? back : app.navigationBars.buttons.element(boundBy: 0)).tap()
    XCTAssertTrue(row.waitForExistence(timeout: 10), app.debugDescription)
    row.tap()
    XCTAssertTrue(reply.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertFalse(app.staticTexts[unsent].exists, "Reopening the side chat brought it back")
    XCTAssertFalse(app.staticTexts["Delivery unconfirmed"].exists)
    let attempts = await peer.sidechatInputAttempts()
    XCTAssertEqual(attempts, 1, "A discarded side chat message was sent again")
    let accepted = await peer.sidechatInputs()
    XCTAssertTrue(accepted.isEmpty)
    let toMain = await peer.submitAttempts()
    XCTAssertEqual(toMain, 0, "A side chat message went to Main")
  }

  func testCheckAndDiscardStayWholeAndTappableInEveryAppearanceAndAtLargeText() async throws {
    let large = ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL"]
    for (name, arguments) in [
      ("light", ["-appearance", "light"]), ("dark", ["-appearance", "dark"]),
      ("ax2-light", ["-appearance", "light"] + large),
      ("ax2-dark", ["-appearance", "dark"] + large),
    ] {
      let (app, _) = try await prepare(arguments)
      app.launch()
      sendUnconfirmed(app)
      app.terminate()
      app.launch()
      let retry = app.buttons["Check / retry"]
      let discard = app.buttons["Discard"]
      XCTAssertTrue(retry.waitForExistence(timeout: 10), "\(name): \(app.debugDescription)")
      XCTAssertTrue(discard.exists, "\(name): \(app.debugDescription)")
      if !discard.isHittable { app.scrollViews["transcript"].swipeUp() }
      attach("unsent-footer-\(name)", app)
      let window = app.windows.firstMatch.frame
      for button in [retry, discard] {
        XCTAssertTrue(button.isHittable, "\(name): \(button.label) cannot be tapped")
        XCTAssertGreaterThanOrEqual(button.frame.height, 44, "\(name): \(button.label)")
        XCTAssertGreaterThanOrEqual(button.frame.width, 44, "\(name): \(button.label)")
        XCTAssertGreaterThanOrEqual(button.frame.minX, window.minX, "\(name): \(button.label)")
        XCTAssertLessThanOrEqual(button.frame.maxX, window.maxX, "\(name): \(button.label)")
      }
      XCTAssertFalse(retry.frame.intersects(discard.frame), "\(name): the two overlap")

      discard.tap()
      XCTAssertTrue(
        app.buttons["Discard message"].waitForExistence(timeout: 5), "\(name): no question")
      attach("discard-asks-once-\(name)", app)
      app.buttons["Discard message"].tap()
      XCTAssertTrue(app.staticTexts[unsent].waitForNonExistence(timeout: 5), name)
      attach("unsent-discarded-\(name)", app)
      app.terminate()
    }
  }
}
