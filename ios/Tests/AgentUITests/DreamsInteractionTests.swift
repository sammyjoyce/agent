import AgentCore
import XCTest

@MainActor
final class DreamsInteractionTests: XCTestCase {
  private struct Night {
    let summary: DreamsRunSummary
    let detail: DreamsRunDetail
    var run: String { summary.run }
  }

  private static let digest = String(repeating: "a", count: 64)
  private static let rationale = "The weekday reminder fired at the wrong hour twice this week."

  private static func night(
    _ day: Int, status: DreamsProposalStatus? = .pending, outcome: String = "proposed"
  ) -> Night {
    let run = String(format: "2027-01-%02dT02-00-00Z", day)
    let end = 1_798_768_800_000 + (day - 1) * 86_400_000
    let proposes = status != nil
    let summary = DreamsRunSummary(
      coverageComplete: false, outcomeLabel: outcome, proposalStatus: status, run: run,
      windowEndMs: end, windowStartMs: end - 86_400_000)
    let detail = DreamsRunDetail(
      attemptsUsed: 1,
      baseRevision: "0123456789abcdef0123456789abcdef01234567",
      canApply: status == .pending,
      checks: proposes
        ? [
          DreamsCheckItem(
            durationMs: 42, name: "unit", output: "72 passed", passed: true, phase: "after",
            verdict: "ok")
        ] : [],
      citedEvidence: proposes
        ? [
          DreamsEvidenceCite(
            body: "The reminder ran at 21:00 on Tuesday and Thursday.", id: "rec-1",
            kind: "receipt", title: "Reminder receipt")
        ] : [],
      coverageComplete: false,
      files: proposes ? ["docs/notes.md"] : [],
      gaps: ["chat/workspace-example: token expired"],
      outcomeLabel: outcome,
      outcomeSha256: proposes ? digest : nil,
      patch: proposes
        ? "--- a/docs/notes.md\n+++ b/docs/notes.md\n@@ -1 +1 @@\n-Remind at 9pm.\n+Remind at 9am.\n"
        : nil,
      patchSha256: proposes ? String(repeating: "b", count: 64) : nil,
      proposalStatus: status,
      rationaleOrNote: proposes ? rationale : "Nothing in the day's work needed a change.",
      receiptsCount: 1,
      run: run,
      statusDetail: status == .pending ? "Ready for confirmation and apply." : nil,
      summariesCapturedAtMs: end + 5_000,
      summariesCount: 2,
      windowEndMs: end,
      windowStartMs: end - 86_400_000)
    return Night(summary: summary, detail: detail)
  }

  private func serving(_ nights: [Night]) async -> InteractionPeer {
    let peer = InteractionPeer()
    await peer.serveDreams(summaries: nights.map(\.summary), details: nights.map(\.detail))
    return peer
  }

  private func launch(
    _ peers: [InteractionPeer], textSize: String? = nil
  ) async throws -> XCUIApplication {
    continueAfterFailure = false
    executionTimeAllowance = 600
    let history = NativeEventHistory(
      messages: [
        .init(
          continuation: false, entryId: "main-1", finalChunk: true, role: .assistant,
          text: "Ready.")
      ], nextCursor: nil, pageComplete: true)
    var ports: [String] = []
    for peer in peers {
      addTeardownBlock { await peer.stop() }
      await peer.history(initial: history, pages: [:], latest: history)
      ports.append(String(try await peer.start()))
    }
    let app = XCUIApplication()
    app.launchEnvironment["AGENT_INTERACTION_PORT"] = ports.joined(separator: ",")
    app.launchEnvironment["AGENT_INTERACTION_ID"] = UUID().uuidString
    app.launchEnvironment["AGENT_INTERACTION_COORDINATOR"] =
      peers.map { $0.coordinator.uuidString }.joined(separator: ",")
    app.launchArguments += ["-notificationsEnabled", "NO"]
    if let textSize {
      app.launchArguments += ["-UIPreferredContentSizeCategoryName", textSize]
    }
    app.launch()
    addTeardownBlock { @MainActor in app.terminate() }
    return app
  }

  private func element(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(identifier: identifier).firstMatch
  }

  private func labelled(_ label: String, in app: XCUIApplication) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
  }

  private func spoken(_ element: XCUIElement) -> String {
    [element.label, element.value as? String ?? ""].joined(separator: " ")
  }

  private func row(_ night: Night, in app: XCUIApplication) -> XCUIElement {
    app.buttons["dreamsRunRow:\(night.run)"]
  }

  private func back(_ app: XCUIApplication) {
    let back = app.buttons["BackButton"]
    XCTAssertTrue(back.waitForExistence(timeout: 5), app.debugDescription)
    back.tap()
  }

  private func confirmApply(_ app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(
      NSPredicate(format: "label == %@ AND identifier != %@", "Apply", "dreamsApplyButton")
    ).firstMatch
  }

  private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
    var swipes = 8
    while !element.exists && swipes > 0 {
      app.swipeUp()
      swipes -= 1
    }
    XCTAssertTrue(element.waitForExistence(timeout: 3), app.debugDescription)
  }

  func testAWaitingDreamOpensFromTheChatAndApplyingItClearsEveryCount() async throws {
    let night = Self.night(15)
    let peer = await serving([night])
    let app = try await launch([peer])

    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertEqual(strip.label, "1 dream to review")
    strip.tap()

    let apply = app.buttons["dreamsApplyButton"]
    let dismiss = app.buttons["dreamsDismissButton"]
    XCTAssertTrue(apply.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(apply.isHittable, "Apply is in reach before any scroll")
    XCTAssertTrue(dismiss.isHittable)

    let summary = element("dreamsReviewSummary", in: app)
    let why = app.staticTexts[Self.rationale]
    let file = app.staticTexts["docs/notes.md"]
    XCTAssertTrue(summary.label.contains("Waiting for your review"), summary.label)
    XCTAssertTrue(summary.label.contains("Coverage has gaps"), summary.label)
    XCTAssertTrue(why.exists, app.debugDescription)
    XCTAssertTrue(file.exists, app.debugDescription)
    XCTAssertLessThan(summary.frame.minY, why.frame.minY, "The verdict comes before the reason")
    XCTAssertLessThan(why.frame.minY, file.frame.minY, "The reason comes before the changes")

    reveal(labelled("Removed: Remind at 9pm.", in: app), in: app)
    reveal(labelled("Added: Remind at 9am.", in: app), in: app)
    reveal(app.staticTexts["Reminder receipt"], in: app)
    reveal(app.staticTexts["With the change · ok"], in: app)
    reveal(app.staticTexts["chat/workspace-example: token expired"], in: app)
    XCTAssertTrue(apply.isHittable, "Apply stays in reach at the end of the page")

    apply.tap()
    let confirm = confirmApply(app)
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(
      app.staticTexts["This commits the changes to docs/notes.md on your coordinator."].exists,
      app.debugDescription)
    let before = await peer.dreamsApplies()
    XCTAssertEqual(before, [], "Nothing is sent before the owner confirms")
    confirm.tap()

    let receipt = element("dreamsApplyReceipt", in: app)
    XCTAssertTrue(receipt.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertEqual(receipt.label, "Applied as commit 111122223333")
    XCTAssertFalse(apply.exists)
    XCTAssertFalse(dismiss.exists)
    let applies = await peer.dreamsApplies()
    XCTAssertEqual(applies, [.init(approve: Self.digest, run: night.run)])

    back(app)
    XCTAssertTrue(element("dreamsCaughtUp", in: app).waitForExistence(timeout: 5))
    XCTAssertTrue(spoken(row(night, in: app)).contains("Applied"), spoken(row(night, in: app)))
    back(app)
    XCTAssertTrue(app.staticTexts["Ready."].waitForExistence(timeout: 5))
    XCTAssertFalse(strip.exists, "Nothing waits, so the chat shows no Dreams line")

    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertFalse(spoken(link).contains("to review"), spoken(link))
  }

  func testDismissTakesADreamOffTheCountOnThisIPhoneAndARelaunchKeepsItOff() async throws {
    let night = Self.night(15)
    let peer = await serving([night])
    let app = try await launch([peer])
    addTeardownBlock { @MainActor in
      if app.state != .notRunning { app.terminate() }
      app.launchEnvironment["AGENT_INTERACTION_CLEANUP"] = "1"
      app.launch()
      XCTAssertTrue(app.staticTexts["Interaction fixture cleaned"].waitForExistence(timeout: 5))
    }

    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    strip.tap()
    let dismiss = app.buttons["dreamsDismissButton"]
    XCTAssertTrue(dismiss.waitForExistence(timeout: 10), app.debugDescription)
    dismiss.tap()

    XCTAssertTrue(element("dreamsCaughtUp", in: app).waitForExistence(timeout: 5))
    XCTAssertTrue(
      spoken(row(night, in: app)).contains("Dismissed on this iPhone"), app.debugDescription)
    back(app)
    XCTAssertTrue(app.staticTexts["Ready."].waitForExistence(timeout: 5))
    XCTAssertFalse(strip.exists)
    let applies = await peer.dreamsApplies()
    XCTAssertEqual(applies, [], "Dismiss tells the coordinator nothing")

    app.terminate()
    app.launch()
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    link.tap()
    XCTAssertTrue(row(night, in: app).waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(
      spoken(row(night, in: app)).contains("Dismissed on this iPhone"), app.debugDescription)
    XCTAssertTrue(element("dreamsCaughtUp", in: app).exists)
    XCTAssertFalse(strip.exists, "The dismissed dream does not come back to the chat")

    row(night, in: app).tap()
    XCTAssertTrue(
      app.buttons["dreamsApplyButton"].waitForExistence(timeout: 10),
      "A dismissed dream can still be applied")
    XCTAssertFalse(dismiss.exists)
  }

  func testLostReceiptRechecksTheCommitBeforeOfferingAnotherApply() async throws {
    let night = Self.night(15)
    let peer = await serving([night])
    await peer.dropDreamsReceipt()
    let app = try await launch([peer])
    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    strip.tap()
    let apply = app.buttons["dreamsApplyButton"]
    XCTAssertTrue(apply.waitForExistence(timeout: 10), app.debugDescription)
    apply.tap()
    let confirm = confirmApply(app)
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    confirm.tap()
    let receipt = element("dreamsApplyReceipt", in: app)
    XCTAssertTrue(receipt.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(receipt.label.contains("Applied as commit 111122223333"))
    XCTAssertFalse(apply.exists)
    let attempts = await peer.dreamsApplies()
    XCTAssertEqual(attempts.count, 1)
  }

  func testARefusedApplyExplainsWhyAndLeavesTheDreamWaiting() async throws {
    let night = Self.night(15)
    let peer = await serving([night])
    let refusal = "Another Dreams apply is running. Wait for it to finish, then apply again"
    await peer.refuseDreamsApplies(refusal)
    let app = try await launch([peer])

    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    strip.tap()
    let apply = app.buttons["dreamsApplyButton"]
    XCTAssertTrue(apply.waitForExistence(timeout: 10), app.debugDescription)
    apply.tap()
    let confirm = confirmApply(app)
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    confirm.tap()

    let alert = app.alerts["Couldn’t apply this dream"]
    XCTAssertTrue(alert.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(alert.staticTexts[refusal].exists, alert.debugDescription)
    alert.buttons["OK"].tap()

    XCTAssertTrue(apply.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(apply.isEnabled)
    XCTAssertFalse(element("dreamsApplyReceipt", in: app).exists)
    back(app)
    XCTAssertTrue(row(night, in: app).waitForExistence(timeout: 5), app.debugDescription)
    back(app)
    XCTAssertTrue(strip.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertEqual(strip.label, "1 dream to review")
  }

  func testSeveralDreamsOpenTheListAndAnApplyMakesTheOtherProposalStale() async throws {
    let (older, newer) = (Self.night(14), Self.night(15))
    let peer = await serving([newer, older])
    let app = try await launch([peer])

    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertEqual(strip.label, "2 dreams to review")
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(spoken(link).contains("2 to review"), spoken(link))
    app.buttons["Done"].tap()

    strip.tap()
    XCTAssertTrue(row(newer, in: app).waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(row(older, in: app).exists)
    XCTAssertFalse(app.buttons["dreamsApplyButton"].exists, "Two dreams open the list, not one")
    XCTAssertLessThan(
      row(newer, in: app).frame.minY, row(older, in: app).frame.minY, "Newest first")

    row(newer, in: app).tap()
    let apply = app.buttons["dreamsApplyButton"]
    XCTAssertTrue(apply.waitForExistence(timeout: 10), app.debugDescription)
    apply.tap()
    let confirm = confirmApply(app)
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    confirm.tap()
    XCTAssertTrue(element("dreamsApplyReceipt", in: app).waitForExistence(timeout: 10))

    back(app)
    XCTAssertTrue(row(older, in: app).waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(spoken(row(older, in: app)).contains("Out of date"))
    XCTAssertTrue(spoken(row(newer, in: app)).contains("Applied"))
    XCTAssertTrue(element("dreamsCaughtUp", in: app).exists)
    back(app)
    XCTAssertTrue(app.buttons["Connection"].waitForExistence(timeout: 5))
    XCTAssertFalse(strip.exists)
  }

  func testDreamsFromEveryCoordinatorShareOneRowAndOneCount() async throws {
    let (work, personal) = (Self.night(15), Self.night(15))
    let peers = [await serving([work]), await serving([personal])]
    let app = try await launch(peers)

    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    try await eventually("both coordinators' dreams") { strip.label == "2 dreams to review" }

    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(link.isHittable, "Dreams is on the first Connection page")
    XCTAssertTrue(spoken(link).contains("2 to review"), spoken(link))
    link.tap()

    func proposal(_ name: String) -> XCUIElement {
      app.buttons.matching(
        NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "dreamsRunRow:", name)
      ).firstMatch
    }
    let workRow = proposal("Work")
    let personalRow = proposal("Personal")
    XCTAssertTrue(workRow.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(personalRow.exists, app.debugDescription)
    XCTAssertNotEqual(workRow.identifier, personalRow.identifier)
    personalRow.tap()
    let apply = app.buttons["dreamsApplyButton"]
    XCTAssertTrue(apply.waitForExistence(timeout: 10), app.debugDescription)
    apply.tap()
    let confirm = confirmApply(app)
    XCTAssertTrue(confirm.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertTrue(
      app.staticTexts["This commits the changes to docs/notes.md on Personal."].exists,
      app.debugDescription)
    confirm.tap()
    XCTAssertTrue(element("dreamsApplyReceipt", in: app).waitForExistence(timeout: 10))
    let workApplies = await peers[0].dreamsApplies()
    let personalApplies = await peers[1].dreamsApplies()
    XCTAssertEqual(workApplies, [], "Only the dream's own coordinator is asked to apply it")
    XCTAssertEqual(personalApplies, [.init(approve: Self.digest, run: personal.run)])
    back(app)
    XCTAssertTrue(workRow.waitForExistence(timeout: 5))
    XCTAssertTrue(spoken(workRow).contains("Waiting for your review"))
    back(app)
    XCTAssertTrue(link.waitForExistence(timeout: 5))
    XCTAssertTrue(spoken(link).contains("1 to review"), spoken(link))
    app.buttons["Done"].tap()
    XCTAssertTrue(strip.waitForExistence(timeout: 5))
    XCTAssertEqual(strip.label, "1 dream to review")
  }

  func testWithNothingWaitingTheChatIsQuietAndConnectionStillOpensDreams() async throws {
    let applied = Self.night(15, status: .applied)
    let quiet = Self.night(14, status: nil, outcome: "abstained: quiet")
    let peer = await serving([applied, quiet])
    let app = try await launch([peer])

    XCTAssertTrue(app.staticTexts["Ready."].waitForExistence(timeout: 10))
    app.buttons["Connection"].tap()
    let link = app.buttons["dreamsLink"]
    XCTAssertTrue(link.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertFalse(spoken(link).contains("to review"), spoken(link))
    link.tap()

    XCTAssertTrue(row(applied, in: app).waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(element("dreamsCaughtUp", in: app).exists, app.debugDescription)
    XCTAssertTrue(spoken(row(applied, in: app)).contains("Applied"))
    XCTAssertTrue(spoken(row(quiet, in: app)).contains("Quiet night"))
    XCTAssertFalse(app.buttons["dreamsStrip"].exists)

    row(quiet, in: app).tap()
    let summary = element("dreamsReviewSummary", in: app)
    XCTAssertTrue(summary.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertTrue(summary.label.contains("Quiet night"), summary.label)
    XCTAssertFalse(app.buttons["dreamsApplyButton"].exists, "Nothing was proposed to apply")
  }

  func testDreamsControlsStayFullSizeAndOnScreenAtAccessibilityTextSizes() async throws {
    let night = Self.night(15)
    let peer = await serving([night])
    let app = try await launch([peer], textSize: "UICTContentSizeCategoryAccessibilityL")
    let screen = app.windows.firstMatch.frame

    let strip = app.buttons["dreamsStrip"]
    XCTAssertTrue(strip.waitForExistence(timeout: 10), app.debugDescription)
    XCTAssertGreaterThanOrEqual(strip.frame.height, 44)
    strip.tap()

    let apply = app.buttons["dreamsApplyButton"]
    let dismiss = app.buttons["dreamsDismissButton"]
    XCTAssertTrue(apply.waitForExistence(timeout: 10), app.debugDescription)
    for control in [apply, dismiss] {
      XCTAssertTrue(control.isHittable, control.debugDescription)
      XCTAssertGreaterThanOrEqual(control.frame.height, 44, control.debugDescription)
      XCTAssertTrue(screen.contains(control.frame), "\(control.frame) leaves \(screen)")
    }
    XCTAssertGreaterThanOrEqual(
      dismiss.frame.minY, apply.frame.maxY, "Large text stacks the two actions")

    back(app)
    let row = row(night, in: app)
    XCTAssertTrue(row.waitForExistence(timeout: 5), app.debugDescription)
    XCTAssertGreaterThanOrEqual(row.frame.height, 44)
    XCTAssertTrue(screen.contains(row.frame), "\(row.frame) leaves \(screen)")
  }

  private func eventually(_ description: String, _ predicate: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(10)
    while !predicate() {
      guard ContinuousClock.now < deadline else {
        XCTFail("Expected \(description) did not arrive")
        return
      }
      try await Task.sleep(for: .milliseconds(50))
    }
  }
}
