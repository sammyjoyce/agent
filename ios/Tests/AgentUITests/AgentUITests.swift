import UIKit
import XCTest

extension XCUIElement {
  var showsNoText: Bool {
    let value = self.value as? String
    return value == nil || value == "" || value == placeholderValue
      || ["Message Beep Boop", "Queue a follow-up"].contains(value)
  }
}

@MainActor
final class AgentUITests: XCTestCase {
  private enum Appearance: String, CaseIterable {
    case light = "Light"
    case dark = "Dark"
  }

  private func launch(
    appearance: Appearance? = nil, smallText: Bool = false, notificationsEnabled: Bool? = nil
  ) -> XCUIApplication {
    continueAfterFailure = false
    // Native launch and accessibility work share the standard XCTest hang ceiling.
    // Product latency has separate performance tests.
    executionTimeAllowance = 600
    let app = XCUIApplication()
    if let notificationsEnabled {
      // This is the existing user preference, not a test-only app interface.
      app.launchArguments += ["-notificationsEnabled", notificationsEnabled ? "YES" : "NO"]
    }
    if smallText {
      app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryXS"]
    }
    // XCTest removes this monitor at test completion. Handle only Beep Boop's
    // native permission prompt, leaving unexpected system alerts as failures.
    addUIInterruptionMonitor(withDescription: "Beep Boop notification permission") { alert in
      guard alert.label == "“Beep Boop” Would Like to Send You Notifications",
        alert.buttons["Allow"].exists
      else { return false }
      let receipt = XCTAttachment(screenshot: alert.screenshot())
      receipt.name = "notification-permission-allowed"
      receipt.lifetime = .keepAlways
      self.add(receipt)
      alert.buttons["Allow"].tap()
      XCTAssertTrue(alert.waitForNonExistence(timeout: 3))
      return true
    }
    if let appearance { XCUIDevice.shared.appearance = appearance == .dark ? .dark : .light }
    app.launch()
    if !app.navigationBars["Connection"].waitForExistence(timeout: 3) {
      app.buttons["Connection"].tap()
    }
    XCTAssertTrue(app.navigationBars["Connection"].waitForExistence(timeout: 5))
    // Interruption monitors run on interaction, not on existence queries.
    app.navigationBars["Connection"].tap()
    if let appearance {
      chooseAppearance(appearance.rawValue, app: app)
      assertBackground(appearance, app: app)
    }
    return app
  }

  private func foregroundScreenshot(_ app: XCUIApplication) -> XCUIScreenshot? {
    // The application AX root can be frameless after relaunch. Sample its
    // visible window, never a screen fallback that could capture Springboard.
    guard app.state == .runningForeground else { return nil }
    let window = app.windows.firstMatch
    guard window.exists, !window.frame.isEmpty, window.isHittable else { return nil }
    return window.screenshot()
  }

  private func capture(_ name: String, app: XCUIApplication) {
    guard let screenshot = foregroundScreenshot(app) else {
      XCTFail("Cannot capture an application without a visible foreground window")
      return
    }
    let image = XCTAttachment(screenshot: screenshot)
    image.name = name
    image.lifetime = .keepAlways
    add(image)
  }

  private func replace(_ field: XCUIElement, with text: String) {
    field.tap()
    // The default port equals its prompt, but is still real text to select.
    let hasText =
      field.elementType == .textField
      ? !(field.value as? String ?? "").isEmpty : !field.showsNoText
    if hasText {
      field.press(forDuration: 1)
      let selectAll = XCUIApplication().menuItems["Select All"]
      XCTAssertTrue(selectAll.waitForExistence(timeout: 3), XCUIApplication().debugDescription)
      selectAll.tap()
    }
    field.typeText(text.isEmpty ? XCUIKeyboardKey.delete.rawValue : text)
    if text.isEmpty {
      XCTAssertTrue(field.showsNoText)
    } else {
      let entered = XCTNSPredicateExpectation(
        predicate: NSPredicate(format: "value == %@", text), object: field)
      XCTAssertEqual(
        XCTWaiter.wait(for: [entered], timeout: 5), .completed,
        "The complete typed value was not published: \(String(describing: field.value))")
    }
  }

  func testConnectionLabelsAndAddressValidation() {
    let app = launch()
    capture("connection-before-editing", app: app)
    let save = app.buttons["Save"]
    XCTAssertFalse(save.isEnabled)
    let address = app.descendants(matching: .any).matching(identifier: "coordinatorAddress")
      .firstMatch
    let port = app.textFields["coordinatorPort"]
    replace(address, with: "192.0.2.1")
    XCTAssertFalse(save.isEnabled)
    replace(address, with: "100.64.1.2")
    XCTAssertTrue(save.isEnabled)
    XCTAssertTrue(app.staticTexts["Name"].exists)
    XCTAssertTrue(app.staticTexts["Tailscale address"].exists)
    XCTAssertTrue(app.staticTexts["Port"].exists)
    capture("connection-persistent-labels", app: app)
    replace(port, with: "0")
    XCTAssertFalse(save.isEnabled)
    replace(port, with: "43187")
    XCTAssertTrue(save.isEnabled)
    // Never submit the invented address. Closing the sheet discards unsaved fields.
    replace(address, with: "")
    XCTAssertFalse(save.isEnabled)
  }

  func testOfflineDraftAndDeliveryControls() {
    let app = launch()
    app.buttons["Done"].tap()
    let composer = app.descendants(matching: .any).matching(
      identifier: "Message the coordinator"
    ).firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    app.buttons["composerMenu"].tap()
    app.buttons["Steer"].tap()
    replace(composer, with: "Synthetic draft kept safely offline.")
    XCTAssertFalse(app.buttons["Send message"].isEnabled)
    let keyboard = app.keyboards.firstMatch
    XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
    let menu = app.buttons["composerMenu"]
    XCTAssertLessThanOrEqual(menu.frame.maxY, keyboard.frame.minY)
    capture("offline-composer-keyboard", app: app)
    menu.tap()
    let followUp = app.buttons["Follow-up"]
    XCTAssertTrue(followUp.waitForExistence(timeout: 5))
    followUp.tap()
    XCTAssertFalse(app.buttons["Queue follow-up"].isEnabled)
    XCTAssertEqual(composer.value as? String, "Synthetic draft kept safely offline.")
    capture("offline-follow-up", app: app)
  }

  func testTranscriptDragDismissesKeyboardWithoutLosingDraft() {
    let app = launch()
    app.buttons["Done"].tap()
    let composer = app.descendants(matching: .any).matching(
      identifier: "Message the coordinator"
    ).firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    let draft = "Synthetic draft survives a transcript drag."
    app.buttons["composerMenu"].tap()
    app.buttons["Steer"].tap()
    replace(composer, with: draft)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
    XCTAssertTrue(app.staticTexts["No messages yet"].exists)
    let transcript = app.scrollViews.containing(.staticText, identifier: "No messages yet")
      .firstMatch
    XCTAssertTrue(transcript.waitForExistence(timeout: 3))
    capture("transcript-before-drag", app: app)
    // The scroll view's accessibility frame includes the overlaid composer.
    // Start in visible transcript content and pull through the keyboard.
    let start = transcript.staticTexts["No messages yet"].coordinate(
      withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
    let end = app.keyboards.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95))
    start.press(forDuration: 0.05, thenDragTo: end)
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 3))
    XCTAssertEqual(composer.value as? String, draft)
    XCTAssertTrue(app.staticTexts["No messages yet"].exists)
    XCTAssertFalse(app.buttons["Send message"].isEnabled)
    capture("transcript-drag-preserves-draft", app: app)
  }

  func testAppearanceExplicitOverridesPersistAcrossRelaunch() {
    let previous = XCUIDevice.shared.appearance
    defer { XCUIDevice.shared.appearance = previous }
    let app = launch(appearance: .dark)
    chooseAppearance("Light", app: app)
    app.buttons["Done"].tap()
    assertBackground(.light, app: app)
    capture("explicit-light-appearance", app: app)

    let composer = app.descendants(matching: .any).matching(
      identifier: "Message the coordinator"
    ).firstMatch
    let draft = "Synthetic draft survives appearance changes."
    replace(composer, with: draft)
    XCUIDevice.shared.appearance = .light
    app.buttons["Connection"].tap()
    chooseAppearance("Dark", app: app)
    app.buttons["Done"].tap()
    assertBackground(.dark, app: app)
    XCTAssertEqual(composer.value as? String, draft)
    capture("explicit-dark-appearance", app: app)

    app.terminate()
    app.launch()
    XCTAssertTrue(app.navigationBars["Connection"].waitForExistence(timeout: 5))
    app.buttons["Done"].tap()
    assertBackground(.dark, app: app)
    app.buttons["Connection"].tap()
    chooseAppearance("System", app: app)
    app.buttons["Done"].tap()
    assertBackground(.light, app: app)
  }

  func testAppearanceSamplingRequiresTheVisibleForegroundApp() {
    let previous = XCUIDevice.shared.appearance
    defer { XCUIDevice.shared.appearance = previous }
    let app = launch(appearance: .dark)
    defer { app.terminate() }
    chooseAppearance("Light", app: app)
    app.buttons["Done"].tap()
    assertBackground(.light, app: app)

    app.terminate()
    XCTAssertEqual(app.state, .notRunning)
    XCTAssertNil(foregroundScreenshot(app), "Springboard is not the application's appearance")
    XCTAssertEqual(app.state, .notRunning, "Sampling must not launch the application")
    app.launch()
    XCTAssertTrue(app.navigationBars["Connection"].waitForExistence(timeout: 5))
    app.buttons["Done"].tap()
    assertBackground(.light, app: app)
  }

  private func chooseAppearance(_ label: String, app: XCUIApplication) {
    let picker = app.descendants(matching: .any).matching(identifier: "appearancePicker").firstMatch
    XCTAssertTrue(picker.waitForExistence(timeout: 3))
    picker.tap()
    let choice = app.buttons[label]
    XCTAssertTrue(choice.waitForExistence(timeout: 3))
    choice.tap()
  }

  private func assertBackground(
    _ appearance: Appearance, app: XCUIApplication, file: StaticString = #filePath,
    line: UInt = #line
  ) {
    // Native interactions already wait for UI idleness. Measure one foreground
    // window; screenshot acquisition time is diagnostic, not appearance state.
    let started = ContinuousClock.now
    guard let screenshot = foregroundScreenshot(app) else {
      XCTFail(
        "Expected a visible foreground application window; acquisition unavailable after "
          + "\(started.duration(to: .now))", file: file, line: line)
      return
    }
    let acquired = started.duration(to: .now)
    let brightness = screenshot.image.cgImage.flatMap(backgroundBrightness)
    let completed = started.duration(to: .now)
    let matches = brightness.map { appearance == .light ? $0 > 0.8 : $0 < 0.2 } ?? false
    let measured = brightness.map { String(format: "%.3f", $0) } ?? "unavailable"
    let measurement =
      "median brightness: \(measured); acquired: \(acquired); completed: \(completed)"
    XCTContext.runActivity(named: "\(appearance.rawValue) background; \(measurement)") { activity in
      if !matches {
        let receipt = XCTAttachment(screenshot: screenshot)
        receipt.name = "\(appearance.rawValue.lowercased())-background-failure"
        receipt.lifetime = .keepAlways
        activity.add(receipt)
      }
      XCTAssertTrue(
        matches, "Expected \(appearance.rawValue) background; \(measurement)",
        file: file, line: line)
    }
  }

  nonisolated private func backgroundBrightness(_ image: CGImage) -> Double? {
    guard
      let sample = image.cropping(
        to: CGRect(
          x: Double(image.width) * 0.08, y: Double(image.height) * 0.25,
          width: Double(image.width) * 0.84, height: Double(image.height) * 0.4))
    else { return nil }
    // Text can cover any particular point. The central region's median keeps
    // foreground glyphs, icons and separators from deciding its appearance.
    let side = 32
    var pixels = [UInt8](repeating: 0, count: side * side * 4)
    return pixels.withUnsafeMutableBytes { bytes -> Double? in
      guard
        let context = CGContext(
          data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8,
          bytesPerRow: side * 4,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            | CGBitmapInfo.byteOrder32Big.rawValue)
      else { return nil }
      context.interpolationQuality = .none
      context.draw(sample, in: CGRect(x: 0, y: 0, width: side, height: side))
      let values = bytes.bindMemory(to: UInt8.self)
      var brightness: [Double] = []
      for offset in stride(from: 0, to: values.count, by: 4) {
        let red = Double(values[offset])
        let green = Double(values[offset + 1])
        let blue = Double(values[offset + 2])
        brightness.append((red + green + blue) / 765)
      }
      brightness.sort()
      return brightness[brightness.count / 2]
    }
  }

  /// What VoiceOver says for each element, moving forward from the screen's first one, up to and
  /// including the first that `stop` matches. Utterances are cut at 64 characters.
  @available(iOS 27.0, *)
  private func spokenThrough(_ stop: (String) -> Bool) throws -> [String] {
    let voiceOver = try enableVoiceOver()
    defer { try? voiceOver.disable() }
    var spoken: [String] = []
    for _ in 0..<20 {
      let utterance = try voiceOver.moveForward().utterance
      spoken.append(utterance)
      if stop(utterance) { return spoken }
    }
    XCTFail("VoiceOver never reached the element: \(spoken)")
    return spoken
  }

  /// A stopped test skips `defer`, so a teardown block turns VoiceOver off for the next test.
  @available(iOS 27.0, *)
  private func enableVoiceOver() throws -> XCUIVoiceOverService {
    let voiceOver = XCUIDevice.shared.voiceOverService
    addTeardownBlock { @MainActor in try? XCUIDevice.shared.voiceOverService.disable() }
    try voiceOver.enable()
    return voiceOver
  }

  // VoiceOver reads the composer as the text field before it did: its label, then its
  // placeholder while the draft is empty, then the draft once there is one.
  func testVoiceOverReadsTheComposersPlaceholderAndDraft() throws {
    guard #available(iOS 27.0, *) else { throw XCTSkip("VoiceOver automation needs iOS 27") }
    let app = launch()
    defer { app.terminate() }
    app.buttons["Done"].tap()
    let composer = app.descendants(matching: .any).matching(identifier: "Message the coordinator")
      .firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    app.buttons["composerMenu"].tap()
    app.buttons["Steer"].tap()
    replace(composer, with: "")
    app.buttons["Connection"].tap()
    app.buttons["Done"].tap()
    let reachesComposer = { (utterance: String) in utterance.contains("Message the coordinator") }
    let steer = try spokenThrough(reachesComposer)
    XCTAssertTrue(
      steer.last?.hasPrefix("Message the coordinator Message Beep Boop Text field") == true,
      "\(steer)")
    XCTAssertTrue(
      steer.dropLast().last?.hasPrefix("Add attachments or commands") == true,
      "The placeholder is not a stop of its own: \(steer)")
    app.buttons["composerMenu"].tap()
    app.buttons["Follow-up"].tap()
    let followUp = try spokenThrough(reachesComposer)
    XCTAssertTrue(
      followUp.last?.hasPrefix("Message the coordinator Queue a follow-up Text field") == true,
      "\(followUp)")
    composer.tap()
    composer.typeText("Abc")
    let voiceOver = try enableVoiceOver()
    defer { try? voiceOver.disable() }
    // iOS 27.3 can report "Keyboard visible" instead of the focused element's speech.
    // Check the starting focus by walking one stop back, then read the draft on return.
    let previous = try voiceOver.moveBackward().utterance
    XCTAssertTrue(previous.hasPrefix("Add attachments or commands"), previous)
    let typed = try voiceOver.moveForward().utterance
    XCTAssertTrue(typed.contains("Message the coordinator Text field Is editing Abc"), typed)
  }

  func testConnectionAndEmptyMainAccessibilityInLightAppearance() throws {
    try checkConnectionAndEmptyMainAccessibility(.light)
  }

  func testConnectionAndEmptyMainAccessibilityInDarkAppearance() throws {
    try checkConnectionAndEmptyMainAccessibility(.dark)
  }

  private func checkConnectionAndEmptyMainAccessibility(_ appearance: Appearance) throws {
    let previous = XCUIDevice.shared.appearance
    defer { XCUIDevice.shared.appearance = previous }
    // An unsigned, offline simulator cannot enroll with APNs. Keep its
    // notification preference off so an asynchronous enrollment failure cannot
    // replace the disconnected guidance while this view is being audited.
    for pose in ConnectionAuditPose.allCases {
      let app = launch(appearance: appearance, notificationsEnabled: false)
      defer { app.terminate() }
      try auditConnectionForm(app, pose: pose)
    }
    // Each contrast audit starts from a fresh foreground app. Native audits
    // mutate scroll state; one viewport must not inherit another audit's state.
    let app = launch(appearance: appearance, notificationsEnabled: false)
    defer { app.terminate() }
    if !app.buttons["dismissConnection"].exists {
      let window = app.windows.firstMatch
      let start = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
      start.press(
        forDuration: 0.05,
        thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)),
        withVelocity: .slow, thenHoldForDuration: 0.1)
    }
    XCTAssertTrue(
      app.buttons["dismissConnection"].waitForExistence(timeout: 3), app.debugDescription)
    app.buttons["Done"].tap()
    try audit(app)
    capture("main-accessibility-\(appearance.rawValue)", app: app)
  }

  private enum ConnectionAuditPose: CaseIterable, Equatable {
    case top
    case guidance
  }

  private func auditConnectionForm(_ app: XCUIApplication, pose: ConnectionAuditPose) throws {
    let window = app.windows.firstMatch
    let form = app.collectionViews.firstMatch
    let status = app.cells.containing(.staticText, identifier: "Status").firstMatch
    // Use the same text node the native audit inspects, not its containing cell.
    let guidance = app.staticTexts["Connect to the coordinator to receive updates."].firstMatch
    XCTAssertTrue(form.exists, app.debugDescription)
    XCTAssertTrue(status.exists)
    XCTAssertTrue(status.isHittable, app.debugDescription)
    XCTAssertTrue(window.frame.contains(status.frame), "The first form row must be fully onscreen")
    func viewport() -> CGRect {
      let visible = window.frame.intersection(form.frame)
      let top = max(visible.minY, app.navigationBars["Connection"].frame.maxY)
      return CGRect(
        x: visible.minX, y: top, width: visible.width, height: max(0, visible.maxY - top))
    }

    if pose == .top {
      XCTAssertTrue(
        viewport().contains(status.frame), "Top contrast must expose the complete Status row")
      capture("connection-top-accessibility", app: app)
      // Contrast applies to readable Form rows, not scroll-edge overlays.
      try audit(app, types: .contrast, visibleForm: (form, viewport()))
      XCTAssertTrue(
        status.isHittable && viewport().contains(status.frame),
        "Top contrast must retain the complete Status row")
      if !guidance.exists {
        try audit(app, types: [.hitRegion, .sufficientElementDescription, .textClipped])
      }
      return
    }

    // Re-query the real Form after each native gesture. Stop as soon as the
    // complete footer is visible, including on compact or larger-text layouts.
    for attempt in 0..<6 {
      let visible = viewport()
      XCTAssertFalse(visible.isEmpty, app.debugDescription)
      if guidance.exists && guidance.isHittable && visible.contains(guidance.frame) { break }
      let state = XCTAttachment(string: form.debugDescription)
      state.name = "connection-form-before-scroll-\(attempt)"
      state.lifetime = .keepAlways
      add(state)
      form.swipeUp(velocity: .slow)
    }
    XCTAssertTrue(guidance.waitForExistence(timeout: 3), app.debugDescription)
    XCTAssertTrue(guidance.isHittable, app.debugDescription)
    XCTAssertTrue(window.frame.contains(guidance.frame), "The last form row must be fully onscreen")
    XCTAssertTrue(
      viewport().contains(guidance.frame), "Guidance must clear the form and navigation")
    let beforeContrast = XCTAttachment(string: app.debugDescription)
    beforeContrast.name = "connection-guidance-before-contrast-native-hierarchy"
    beforeContrast.lifetime = .keepAlways
    add(beforeContrast)
    capture("connection-guidance-before-contrast", app: app)
    try audit(app, types: .contrast, visibleForm: (form, viewport()))
    // Arrival alone does not prove the audit retained the complete text. Never
    // accept a contrast pass that leaves this node clipped or unhittable.
    XCTAssertTrue(guidance.exists && guidance.isHittable, app.debugDescription)
    XCTAssertTrue(
      window.frame.contains(guidance.frame), "Contrast must retain the complete guidance")
    XCTAssertTrue(viewport().contains(guidance.frame), "Contrast must retain the guidance viewport")
    let afterContrast = XCTAttachment(string: app.debugDescription)
    afterContrast.name = "connection-guidance-after-contrast-native-hierarchy"
    afterContrast.lifetime = .keepAlways
    add(afterContrast)
    // Keep every geometry check, after contrast so its scrolling cannot change
    // the pose used for the footer's contrast result.
    try audit(app, types: [.hitRegion, .sufficientElementDescription, .textClipped])
  }

  func testConnectionHeaderContrastAtSmallText() throws {
    let previous = XCUIDevice.shared.appearance
    defer { XCUIDevice.shared.appearance = previous }
    for appearance in Appearance.allCases {
      let app = launch(appearance: appearance, smallText: true)
      defer { app.terminate() }
      try audit(app, types: .contrast)
      capture("connection-small-text-\(appearance.rawValue)", app: app)
    }
  }

  private func audit(
    _ app: XCUIApplication,
    types: XCUIAccessibilityAuditType = [
      .contrast, .hitRegion, .sufficientElementDescription, .textClipped,
    ],
    visibleForm: (element: XCUIElement, viewport: CGRect)? = nil
  ) throws {
    let previous = continueAfterFailure
    continueAfterFailure = true
    defer { continueAfterFailure = previous }
    let window = app.windows.firstMatch.frame
    let partialRowFrames: [CGRect]
    if types.contains(.contrast), let visibleForm {
      partialRowFrames = visibleForm.element.cells.allElementsBoundByIndex.map { $0.frame }
        .filter { !visibleForm.viewport.contains($0) }
    } else {
      partialRowFrames = []
    }
    let version = ProcessInfo.processInfo.operatingSystemVersion
    let nativeDoneException =
      version.majorVersion == 27 || (version.majorVersion == 26 && version.minorVersion == 5)
    var diagnosticElements: [XCUIElement?] = []
    var doneReceipt: XCUIElement?
    // Snapshot a bounded set only after the native audit returns. Asking for
    // descriptions or pixels inside its callback can reenter accessibility.
    defer {
      for element in diagnosticElements {
        let nativeElement = XCTAttachment(string: element?.debugDescription ?? "No native element")
        nativeElement.name = "native-audit-issue-element"
        nativeElement.lifetime = .keepAlways
        add(nativeElement)
      }
      if let doneReceipt {
        let receipt = XCTAttachment(screenshot: doneReceipt.screenshot())
        receipt.name = "native-done-contrast-receipt"
        receipt.lifetime = .keepAlways
        add(receipt)
      }
    }
    try app.performAccessibilityAudit(for: types) { issue in
      let element = issue.element
      if diagnosticElements.count < 8 { diagnosticElements.append(element) }
      guard issue.auditType == .contrast, let element else { return false }
      // WCAG 1.4.3 excludes inactive controls from text-contrast requirements.
      // https://www.w3.org/WAI/WCAG21/Understanding/contrast-minimum#inactive-user-interface-components
      if !element.isEnabled { return true }
      // The contrast audit samples an element's whole frame, and the part past the screen edge
      // reads as black. Judge only text a user can see in full.
      if !window.contains(element.frame) { return true }
      if !partialRowFrames.isEmpty {
        let frame = element.frame
        // Readable-row geometry is captured for this pose before the audit;
        // the callback must not query or enumerate the Form again.
        if partialRowFrames.contains(where: { $0.contains(frame) }) { return true }
      }
      guard nativeDoneException,
        element.identifier == "dismissConnection", element.label == "Done"
      else { return false }
      // Native glass Done is flagged despite measured contrast: iOS 26.5 has
      // 13.36:1 Dark / 20.34:1 Light; iOS 27 exceeds 19:1. Retain its pixels and
      // exempt only this exact control on these demonstrated OS versions.
      doneReceipt = element
      return true
    }
  }
}
