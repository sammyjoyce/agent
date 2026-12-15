import Foundation
import Testing

@testable import AgentCore
@testable import AgentUI

private func until(
  _ session: CoordinatorSession, _ predicate: @Sendable (ChatSnapshot) -> Bool
) async throws -> ChatSnapshot {
  for await snapshot in session.updates where predicate(snapshot) { return snapshot }
  throw ConnectionError.closed
}

@MainActor private func eventually(
  _ description: String, within limit: Duration = .seconds(15), _ predicate: () async -> Bool
) async throws {
  let deadline = ContinuousClock.now + limit
  while !(await predicate()) {
    try #require(ContinuousClock.now < deadline, "Timed out waiting for \(description)")
    try await Task.sleep(for: .milliseconds(5))
  }
}

private func submits(_ fixture: FixtureCoordinator) async -> [NativeRequestSubmit] {
  await fixture.received().compactMap { if case .submit(let input) = $0 { input } else { nil } }
}

private func message(_ entry: String, _ role: HistoryRole, _ text: String) -> HistoryMessage {
  HistoryMessage(continuation: false, entryId: entry, finalChunk: true, role: role, text: text)
}

private func offersDiscard(_ row: ChatRow) -> Bool {
  UnsentCopy(delivery: row.delivery, inputID: row.inputID) != nil
}

// MARK: - Which messages offer Discard, and what confirming says

@Test func onlyAMessageItsCoordinatorHasNotAcceptedOffersDiscard() {
  #expect(UnsentCopy(delivery: .uncertain, inputID: "a")?.unconfirmed == true)
  #expect(UnsentCopy(delivery: .rejected, inputID: "a")?.unconfirmed == false)
  for delivery in [Delivery.sending, .saved, .withdrawn, nil] {
    #expect(UnsentCopy(delivery: delivery, inputID: "a") == nil, "\(String(describing: delivery))")
  }
  #expect(UnsentCopy(delivery: .uncertain, inputID: nil) == nil, "A delivered entry has no input")
}

@Test func confirmingADiscardSaysWhatItRemovesAndWhatItCannotRecall() throws {
  let unconfirmed = try #require(UnsentCopy(delivery: .uncertain, inputID: "a"))
  #expect(unconfirmed.action == "Discard")
  #expect(unconfirmed.question == "Discard this message?")
  #expect(unconfirmed.confirmation == "Discard message")
  #expect(
    unconfirmed.consequence
      == "It is removed from this iPhone and not sent again. If the coordinator already received it, it stays in the conversation."
  )
  let refused = try #require(UnsentCopy(delivery: .rejected, inputID: "a"))
  #expect(refused.consequence == "It is removed from this iPhone and not sent again.")

  let work = ProfileID()
  let copy = try #require(
    Receipt(lane: work, status: .pending(.uncertain, inputID: "w")).unsentCopy(named: "Work"))
  #expect(copy.action == "Discard Work's copy")
  #expect(copy.question == "Discard Work's copy?")
  #expect(copy.confirmation == "Discard copy")
  #expect(copy.consequence.hasSuffix("If Work already received it, it stays in the conversation."))
  for status in [
    Receipt.Status.placed, .notSent, .discarded, .unknown, .pending(.saved, inputID: "w"),
    .pending(.uncertain, inputID: nil),
  ] {
    #expect(Receipt(lane: work, status: status).unsentCopy(named: "Work") == nil, "\(status)")
  }
}

// MARK: - Discard removes an unconfirmed message for good

@Test(.timeLimit(.minutes(1)))
func discardRemovesAnUnconfirmedMessageFromAnEarlierLaunchForGood() async throws {
  try await withProfile { fixture, directory, launch in
    let stale = NativeRequestSubmit(
      inputId: "stale-1", mode: .steer, text: "Invented: send the summary as one document")
    try saveOutbox([stale], in: directory)
    let sendID = try #require(try queuedItems(directory.outbox).first?.sendID)
    await fixture.replyToHistory(
      initial: .init(
        messages: [
          message("1", .user, "Invented: a delivered question"),
          message("2", .final, "Invented: its answer"),
        ], nextCursor: nil, pageComplete: true),
      pages: [:])

    let first = try await launch()
    await first.connect()
    let shown = try await until(first) { snapshot in
      snapshot.connection == .connected
        && snapshot.rows.contains { $0.inputID == stale.inputId && $0.delivery == .uncertain }
        && snapshot.rows.contains { $0.entryID == "2" }
    }
    let delivered = shown.rows.filter { $0.entryID != nil }.map(\.id)
    #expect(delivered.count == 2)
    #expect(shown.rows.filter(offersDiscard).map(\.inputID) == [stale.inputId])

    await first.discard(stale.inputId)
    let discarded = try await until(first) { !$0.rows.contains { $0.inputID == stale.inputId } }
    #expect(discarded.rows.map(\.id) == delivered, "Delivered history stays")
    #expect(!discarded.rows.contains { $0.text == stale.text })
    #expect(try queuedItems(directory.outbox).isEmpty)
    #expect(try savedLedger(directory).sends[sendID]?.withdrawn == true)

    await first.retry(stale.inputId)
    await first.disconnect()
    await first.connect()
    let reconnected = try await until(first) { $0.connection == .connected }
    #expect(reconnected.rows.map(\.id) == delivered, "A reconnect brings nothing back")

    await first.disconnect()
    let second = try await launch()
    await second.connect()
    let relaunched = try await until(second) { snapshot in
      snapshot.connection == .connected && snapshot.rows.contains { $0.entryID == "2" }
    }
    #expect(relaunched.rows.map(\.id) == delivered, "A relaunch brings nothing back")
    #expect(try queuedItems(directory.outbox).isEmpty)
    #expect(await fixture.count() == 0, "A discarded message is never sent")
  }
}

@Test(
  .timeLimit(.minutes(1)),
  arguments: ["while Check / retry dials", "while it waits for its lane"])
func discardStopsASendThatHasNotWrittenTheMessage(_ when: String) async throws {
  try await withProfile { fixture, directory, launch in
    let session = try await launch()
    let inputID: String
    if when == "while Check / retry dials" {
      let stale = NativeRequestSubmit(
        inputId: "stale-2", mode: .steer, text: "Invented: book the ferry for Friday")
      try saveOutbox([stale], in: directory)
      inputID = stale.inputId
      await session.connect()
      _ = try await until(session) { snapshot in
        snapshot.connection == .connected
          && snapshot.rows.contains { $0.inputID == inputID && $0.delivery == .uncertain }
      }
      await fixture.holdNextIdentity()
      #expect(await session.retry(inputID) != nil)
      while await !fixture.identityHeld { try await Task.sleep(for: .milliseconds(5)) }
      await session.discard(inputID)
      await fixture.releaseIdentity()
      while await fixture.identityHeld { try await Task.sleep(for: .milliseconds(5)) }
    } else {
      await session.connect()
      _ = try await until(session) { $0.connection == .connected }
      let staged = try #require(
        await session.stage(
          "Invented: book the ferry for Friday", sendID: "send-1",
          recipients: [directory.profile]))
      inputID = staged.inputID
      await session.disconnect()
      #expect(await session.start(staged) == .started, "It waits for its lane to connect")
      await session.discard(inputID)
      await session.connect()
    }
    _ = try await until(session) { snapshot in
      snapshot.connection == .connected && !snapshot.rows.contains { $0.inputID == inputID }
    }
    #expect(await fixture.count() == 0, "The discarded message was written")
    #expect(try queuedItems(directory.outbox).isEmpty)
  }
}

@Test(.timeLimit(.minutes(1)), arguments: [false, true])
func aPlacementSurvivesAStaleOutboxAndDiscard(locked: Bool) async throws {
  try await withProfile { _, directory, launch in
    let request = NativeRequestSubmit(inputId: "placed", mode: .steer, text: "Invented: late reply")
    try saveOutbox([request], in: directory)
    let item = try #require(try queuedItems(directory.outbox).first)
    let placement = Ledger.Send(
      inputID: request.inputId, entryID: "entry", recipients: item.recipients)
    let ledger = Ledger(sends: [item.sendID: placement])
    try writePrivately(JSONEncoder().encode(ledger), to: directory.ledger)
    let path = directory.ledger.path
    if locked {
      try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: path)
    }
    let session = try await launch()
    await session.connect()
    var shown = try await until(session) { $0.connection == .connected }
    if locked {
      #expect(shown.rows.first?.delivery == .uncertain)
      try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
      #expect(await session.retry(request.inputId) == nil)
      shown = try await until(session) { $0.sends[item.sendID]?.progress == .placed }
    }
    #expect(shown.rows.first?.delivery == .saved)
    #expect(await session.retry(request.inputId) == nil)
    await session.discard(request.inputId)
    #expect(try savedLedger(directory).sends[item.sendID] == placement)
  }
}

@Test(.timeLimit(.minutes(1)))
func anInterruptedDiscardLeavesTheQueuedCopyActionable() async throws {
  try await withProfile { _, directory, launch in
    let request = NativeRequestSubmit(inputId: "interrupted", mode: .steer, text: "Invented: note")
    try saveOutbox([request], in: directory)
    let item = try #require(try queuedItems(directory.outbox).first)
    let withdrawal = Ledger.Send(
      inputID: request.inputId, recipients: item.recipients, withdrawn: true, unconfirmed: true)
    let ledger = Ledger(sends: [item.sendID: withdrawal])
    try writePrivately(JSONEncoder().encode(ledger), to: directory.ledger)
    let session = try await launch()
    await session.connect()
    let shown = try await until(session) { $0.connection == .connected }
    #expect(shown.sends[item.sendID]?.progress == .pending(.uncertain))
    await session.discard(request.inputId)
    #expect(try queuedRequests(directory.outbox).isEmpty)
    #expect(try savedLedger(directory).sends[item.sendID]?.withdrawn == true)
  }
}

@Test(.timeLimit(.minutes(1)))
func aFailedWithdrawalKeepsTheOriginalUntilDiscardCanBeSaved() async throws {
  try await withProfile { _, directory, launch in
    let request = NativeRequestSubmit(inputId: "stale", mode: .steer, text: "Invented: the summary")
    try saveOutbox([request], in: directory)
    let item = try #require(try queuedItems(directory.outbox).first)
    let session = try await launch()
    await session.connect()
    _ = try await until(session) { $0.connection == .connected }
    try FileManager.default.createDirectory(
      at: directory.ledger, withIntermediateDirectories: false)
    await session.discard(request.inputId)
    #expect(try queuedRequests(directory.outbox) == [request])
    let failed = try await until(session) { $0.error != nil }
    #expect(failed.rows.contains { $0.inputID == request.inputId })
    try FileManager.default.removeItem(at: directory.ledger)
    await session.discard(request.inputId)
    #expect(try queuedRequests(directory.outbox).isEmpty)
    #expect(try savedLedger(directory).sends[item.sendID]?.withdrawn == true)
  }
}

@Test(.timeLimit(.minutes(1)))
func discardLeavesAMessageItsCoordinatorAccepted() async throws {
  try await withProfile { fixture, directory, launch in
    await fixture.holdPlacements()
    let session = try await launch()
    await session.connect()
    _ = try await until(session) { $0.connection == .connected }
    #expect(await session.submit("Invented: the gate code is 4410"))
    let accepted = try await until(session) { snapshot in
      snapshot.rows.contains { $0.inputID != nil && $0.delivery == .saved }
    }
    let row = try #require(accepted.rows.first { $0.inputID != nil })
    let inputID = try #require(row.inputID)
    #expect(!offersDiscard(row))

    await session.discard(inputID)
    #expect(try queuedItems(directory.outbox).map(\.request.inputId) == [inputID])
    try await fixture.finishTurn()
    let placed = try await until(session) { snapshot in
      snapshot.rows.contains { $0.inputID == inputID && $0.entryID != nil }
    }
    #expect(placed.rows.filter { $0.text == row.text }.count == 1)
    #expect(await fixture.count() == 1)
  }
}

@Test(.timeLimit(.minutes(1)))
func aDiscardedMessageItsCoordinatorReceivedComesBackOnlyAsDeliveredHistory() async throws {
  try await withProfile { fixture, directory, launch in
    let session = try await launch()
    await session.connect()
    _ = try await until(session) { $0.connection == .connected }
    await fixture.holdNextSubmitReply()
    let staged = try #require(
      await session.stage(
        "Invented: water the ferns on Friday", sendID: "send-1", recipients: [directory.profile]))
    #expect(await session.start(staged) == .started)
    while await fixture.count() == 0 { try await Task.sleep(for: .milliseconds(5)) }
    await session.disconnect()
    _ = try await until(session) { snapshot in
      snapshot.connection == .disconnected
        && snapshot.rows.contains { $0.inputID == staged.inputID && $0.delivery == .uncertain }
    }

    await session.discard(staged.inputID)
    _ = try await until(session) { $0.rows.isEmpty }
    #expect(try queuedItems(directory.outbox).isEmpty)

    await session.connect()
    let entry = "placed-\(staged.inputID)"
    let reconciled = try await until(session) { snapshot in
      snapshot.connection == .connected && snapshot.rows.contains { $0.entryID == entry }
        && snapshot.sends["send-1"]?.progress == .placed
    }
    let delivered = reconciled.rows.filter { $0.text == "Invented: water the ferns on Friday" }
    #expect(delivered.map(\.entryID) == [entry], "It shows once, as its delivered entry")
    #expect(!delivered.contains(where: offersDiscard))
    #expect(try queuedItems(directory.outbox).isEmpty)
    #expect(await fixture.count() == 1, "It was never sent a second time")
  }
}

// MARK: - Side chats keep their own outbox

@Test(.timeLimit(.minutes(1)))
func discardInASideChatLeavesTheMainConversationsOutboxAlone() async throws {
  try await withCoordinator { main, fixture, mainOutbox in
    await fixture.advertiseSidechats(true)
    let inMain = NativeRequestSubmit(
      inputId: "main-1", mode: .steer, text: "Invented: a main message")
    let inSidechat = NativeRequestSubmit(
      inputId: "side-1", mode: .steer, text: "Invented: a side chat message")
    func save(_ request: NativeRequestSubmit, to outbox: URL) throws {
      let item = OutboxItem(
        request: request, sendID: UUID().uuidString, recipients: [main.profile],
        queuedAt: Date().timeIntervalSince1970)
      try writePrivately(JSONEncoder().encode([item]), to: outbox)
    }
    try save(inMain, to: mainOutbox)
    await main.connect()
    _ = try await until(main) { snapshot in
      snapshot.connection == .connected
        && snapshot.rows.contains { $0.inputID == inMain.inputId && $0.delivery == .uncertain }
    }
    let created = try await main.createSidechat(.init(slug: "garden", title: "Garden"))
    let sidechat = try #require(await main.sidechatSession(created))
    try save(inSidechat, to: sidechat.outboxURL)
    await sidechat.connect()
    _ = try await until(sidechat) { snapshot in
      snapshot.connection == .connected
        && snapshot.rows.contains { $0.inputID == inSidechat.inputId && $0.delivery == .uncertain }
    }

    await sidechat.discard(inSidechat.inputId)
    _ = try await until(sidechat) { !$0.rows.contains { $0.inputID == inSidechat.inputId } }
    #expect(try queuedItems(sidechat.outboxURL).isEmpty)
    #expect(try queuedRequests(mainOutbox) == [inMain], "Main's message stays queued")

    await sidechat.retry(inSidechat.inputId)
    await sidechat.disconnect()
    await sidechat.connect()
    let reconnected = try await until(sidechat) { $0.connection == .connected }
    #expect(!reconnected.rows.contains { $0.inputID == inSidechat.inputId })
    #expect(await fixture.sidechatSubmissions().isEmpty, "A discarded message is never sent")
    #expect(await fixture.count() == 0)
  }
}

// MARK: - Discard through the feed

@MainActor @Test(.timeLimit(.minutes(1)))
func discardTakesAnUnconfirmedMessageOutOfTheFeed() async throws {
  try await withTwoFixtures { coordinators, workFixture, _, root in
    try await coordinators.add(
      name: TagName("Work"), address: CoordinatorAddress(host: "100.64.1.2", port: 4001))
    let work = try #require(coordinators.profiles.first?.id)
    let chat = coordinators.chat
    try await eventually("Work connected") { chat.snapshots[work]?.connection == .connected }
    await workFixture.failSubmits("Invented: the execution host is offline")
    let text = "Invented: send the summary as one document"
    chat.draft = text
    await chat.send()
    try await eventually("the message reads Delivery unconfirmed") {
      chat.rows.contains { $0.row.text == text && $0.row.delivery == .uncertain }
    }
    let inputID = try #require(chat.rows.first { $0.row.text == text }?.row.inputID)
    let outbox = ProfileDirectory(work, applicationSupport: root, caches: root).outbox
    #expect(try queuedRequests(outbox).map(\.inputId) == [inputID])
    let attempts = await submits(workFixture).count

    await chat.discard(inputID)
    try await eventually("the message left the feed") {
      !chat.rows.contains { $0.row.text == text }
    }
    #expect(try queuedRequests(outbox).isEmpty)
    #expect(chat.draft.isEmpty, "Its text does not return to the composer")

    await workFixture.failSubmits(nil)
    let latest = message("latest", .final, "Invented: the fresh history page")
    await workFixture.replyToLatest(.init(messages: [latest], nextCursor: nil, pageComplete: true))
    await chat.latestHistory(in: .all)
    #expect(await workFixture.historyRequests().last == "<latest>")
    try await eventually("the fresh history page arrived") {
      chat.rows.contains { $0.row.entryID == latest.entryId }
    }
    #expect(!chat.rows.contains { $0.row.text == text }, "A history page brings nothing back")
    #expect(await submits(workFixture).count == attempts, "A discarded message is never sent")
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func discardOfOneRecipientsUnconfirmedCopyLeavesTheOthersCopy() async throws {
  try await withTwoFixtures { coordinators, workFixture, personalFixture, root in
    await workFixture.holdPlacements()
    let (work, personal) = try await addWorkAndPersonal(coordinators)
    let chat = coordinators.chat
    await personalFixture.failSubmits("Invented: the execution host is offline")
    let text = "Invented: the ferry leaves at nine for both of you"
    chat.draft = text
    await chat.send()
    func accepted(_ receipt: Receipt?) -> Bool {
      switch receipt?.status {
      case .placed, .pending(.saved, _): true
      default: false
      }
    }
    var unconfirmed: UnsentCopy?
    try await eventually("Work accepted it and Personal's copy is unconfirmed") {
      let receipts = chat.rows.first { $0.row.text == text }?.receipts ?? []
      guard receipts.count == 2, accepted(receipts[0]) else { return false }
      unconfirmed = receipts[1].unsentCopy(named: "Personal")
      return unconfirmed?.unconfirmed == true
    }
    let copy = try #require(unconfirmed)
    let bubble = try #require(chat.rows.first { $0.row.text == text })
    #expect(bubble.receipts.first?.unsentCopy(named: "Work") == nil, "Work's offers no Discard")

    await chat.discard(copy.id)
    try await eventually("Personal's copy reads Discarded locally") {
      chat.rows.first { $0.id == bubble.id }?.receipts.last
        == Receipt(lane: personal, status: .discarded)
    }
    let after = try #require(chat.rows.first { $0.id == bubble.id })
    #expect(after.receipts.first?.lane == work)
    #expect(accepted(after.receipts.first), "Work's copy is untouched")
    #expect(after.receipts.last?.line("Personal") == "Personal · Discarded locally")
    #expect(chat.rows.filter { $0.row.text == text }.count == 1, "The bubble stays for Work")
    let personalOutbox = ProfileDirectory(personal, applicationSupport: root, caches: root).outbox
    #expect(try queuedRequests(personalOutbox).isEmpty)
    let workOutbox = ProfileDirectory(work, applicationSupport: root, caches: root).outbox
    #expect(try queuedRequests(workOutbox).map(\.text) == [text], "Work still holds its copy")

    #expect(await submits(personalFixture).count == 1, "Discard must not retry the failed copy")
  }
}
