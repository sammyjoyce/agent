import Foundation
import Testing

@testable import AgentCore
@testable import AgentUI

private let day = 86_400_000
private let now = Int(Date().timeIntervalSince1970 * 1000)

private func request(
  _ id: String, age: Int, stale: Bool, startedAge: Int? = nil, title: String? = nil
) -> ActiveWorkItem {
  ActiveWorkItem(
    conversationId: "c-\(id)", id: "task:\(id)", isJob: false,
    ownerWait: ActiveWorkOwnerWait(since: now - age, stale: stale),
    startedAt: now - (startedAge ?? age), status: .waitingOwner, taskId: id,
    title: title ?? "Request \(id)")
}

private func summary(_ items: [ActiveWorkItem], omitted: Int = 0) -> ActiveWorkSummary {
  let lane = ProfileID()
  return ActiveWorkSummary(
    omittedCount: omitted,
    items: items.map {
      ActiveWorkRow(id: $0.id, lane: lane, laneEpoch: 1, laneName: "Work", item: $0)
    })
}

private func graph(_ work: [ActiveWorkItem]) -> TaskGraphSnapshot {
  TaskGraphSnapshot(conversations: [], nodes: [], omitted: 0, work: work)
}

@MainActor private func eventually(
  _ description: String, _ condition: () async -> Bool
) async throws {
  let deadline = ContinuousClock.now + .seconds(10)
  while await !condition() {
    guard ContinuousClock.now < deadline else {
      Issue.record("Timed out waiting for: \(description)")
      throw CancellationError()
    }
    try await Task.sleep(for: .milliseconds(10))
  }
}

@Test(arguments: [(0, 1), (0, 3), (1, 1), (2, 0), (3, 5)])
func freshAndOlderRequestsAreCountedApart(_ counts: (fresh: Int, older: Int)) {
  let fresh = (0..<counts.fresh).map { request("f\($0)", age: 60_000, stale: false) }
  let older = (0..<counts.older).map { request("o\($0)", age: 9 * day, stale: true) }
  let running = ActiveWorkItem(
    conversationId: "c-run", id: "task:run", isJob: false, status: .running, title: "Build")
  let shown = summary([running] + older + fresh)
  let freshText: String? =
    switch counts.fresh {
    case 0: nil
    case 1: "1 needs you"
    default: "\(counts.fresh) need you"
    }
  let olderText = counts.older == 0 ? nil : "\(counts.older) older"
  let olderSpoken: String? =
    switch counts.older {
    case 0: nil
    case 1: "1 older request"
    default: "\(counts.older) older requests"
    }
  #expect(
    shown.stripText
      == ["1 running", freshText, olderText].compactMap { $0 }.joined(separator: " · "))
  #expect(
    shown.stripAccessibilityLabel
      == ["1 running", freshText, olderSpoken].compactMap { $0 }.joined(separator: " · "))
  #expect(shown.stripParts.filter(\.needsOwner).map(\.text) == [freshText].compactMap { $0 })
  #expect(shown.leadingSection == (counts.fresh > 0 ? .needsYou : .running))
  #expect(shown.rows(.needsYou).map(\.item.id).sorted() == fresh.map(\.id).sorted())
  #expect(shown.rows(.olderRequests).map(\.item.id).sorted() == older.map(\.id).sorted())
}

@Test func olderRequestsAloneNeverDrawAttention() {
  let shown = summary([request("o1", age: 20 * day, stale: true)])
  #expect(shown.stripText == "1 older")
  #expect(shown.stripAccessibilityLabel == "1 older request")
  #expect(shown.stripParts.allSatisfy { !$0.needsOwner })
  #expect(shown.leadingSection == .olderRequests)
}

@Test func onlyARowWaitingOnTheOwnerWithAWaitAndATaskCanBeDismissed() {
  let lane = ProfileID()
  func row(_ item: ActiveWorkItem) -> ActiveWorkRow {
    ActiveWorkRow(id: item.id, lane: lane, laneEpoch: 0, laneName: "Work", item: item)
  }
  let waiting = request("t1", age: 20 * day, stale: true)
  #expect(row(waiting).ownerWaitKey?.taskID == "t1")
  #expect(row(waiting).ownerWaitKey?.since == waiting.ownerWait?.since)
  #expect(row(waiting).ownerWaitKey?.lane == lane)

  var legacy = waiting
  legacy.ownerWait = nil
  #expect(row(legacy).ownerWaitKey == nil)
  #expect(row(legacy).section == .needsYou)

  var noTask = waiting
  noTask.taskId = nil
  #expect(row(noTask).ownerWaitKey == nil)

  var running = waiting
  running.status = .running
  #expect(row(running).ownerWaitKey == nil)
  #expect(row(running).section == .running)
}

@Test func requestsSortNewestWaitFirstAndCountFromTheWait() {
  // b waited longest but started most recently: its wait, not its start, places it.
  let a = request("a", age: 10 * 60_000, stale: false, startedAge: 2 * day)
  let b = request("b", age: 30 * 60_000, stale: false, startedAge: 60_000)
  var c = request("c", age: 0, stale: false)
  c.ownerWait = nil
  c.startedAt = now - 20 * 60_000
  let d = request("d", age: 9 * day, stale: true)
  let e = request("e", age: 20 * day, stale: true)
  let f = request("f", age: 17 * day, stale: true)
  let shown = summary([b, e, a, d, c, f])
  #expect(shown.rows(.needsYou).map(\.item.id) == ["task:a", "task:c", "task:b"])
  #expect(shown.rows(.olderRequests).map(\.item.id) == ["task:d", "task:f", "task:e"])
  #expect(
    shown.rows(.needsYou).map(\.since) == [a.ownerWait?.since, c.startedAt, b.ownerWait?.since])
}

@Test(.timeLimit(.minutes(1)))
func sessionSendsTheWaitsAndDecodesEachOutcome() async throws {
  try await withCoordinator { session, fixture, _ in
    let open = request("open", age: 9 * day, stale: true)
    let moved = request("moved", age: 9 * day, stale: true)
    await fixture.advertiseInputOrigins(true)
    await fixture.serveActiveWork(graph([open, moved]))
    await session.connect()
    for await snapshot in session.updates where snapshot.taskGraph != nil { break }
    let waits = [
      OwnerWaitRef(since: open.ownerWait?.since, taskId: "open"),
      OwnerWaitRef(since: (moved.ownerWait?.since ?? 0) - 1, taskId: "moved"),
      OwnerWaitRef(since: now, taskId: "gone"),
    ]
    let results = try await session.dismissOwnerWaits(waits)
    #expect(
      results == [
        .init(outcome: .dismissed, taskId: "open"), .init(outcome: .changed, taskId: "moved"),
        .init(outcome: .notWaiting, taskId: "gone"),
      ])
    let received = await fixture.dismissalRequests()
    #expect(received == [NativeRequestDismissOwnerWaits(origin: .ios, waits: waits)])
  }
}

@MainActor private func withActiveWork(
  _ work: [ActiveWorkItem],
  _ body: (ChatModel, FixtureCoordinator, ProfileID) async throws -> Void
) async throws {
  let model = ChatModel()
  try await withConnectedCoordinator(model) { fixture, directory in
    await fixture.serveActiveWork(graph(work))
    await model.reconnect(directory.profile)
    try await eventually("the graph is shown") {
      model.activeWorkSummary.items.count == work.count
    }
    try await body(model, fixture, directory.profile)
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func dismissingHidesTheWaitAtTheTapAndForgetsItOnceTheGraphDropsIt() async throws {
  let fresh = request("fresh", age: 15 * 60_000, stale: false)
  let older = request("older", age: 20 * day, stale: true)
  try await withActiveWork([fresh, older]) { model, fixture, lane in
    #expect(model.activeWorkSummary.stripText == "1 needs you · 1 older")
    let row = try #require(model.activeWorkSummary.rows(.olderRequests).first)
    await fixture.holdNextDismissalReply()
    let dismissal = Task { await model.dismiss([row]) }
    try await eventually("the request arrives") { await fixture.dismissalRequests().count == 1 }
    // The reply is still held, so only the optimistic state can hide the row.
    #expect(model.activeWorkSummary.items.map(\.item.id) == ["task:fresh"])
    #expect(model.activeWorkSummary.stripText == "1 needs you")
    let sent = await fixture.dismissalRequests()
    #expect(sent.first?.waits == [OwnerWaitRef(since: older.ownerWait?.since, taskId: "older")])
    await fixture.releaseDismissalReply()
    #expect(await dismissal.value == 1)
    #expect(model.dismissalNotice == nil)
    #expect(model.activeWorkSummary.items.map(\.item.id) == ["task:fresh"])

    // The pushed graph dropped the wait. Should the coordinator send it again, it shows again.
    try await eventually("the coordinator pushes a graph without the wait") {
      model.snapshots[lane]?.taskGraph?.work.map(\.id) == ["task:fresh"]
    }
    try await fixture.emitOnObserver(.taskGraph(.init(graph: graph([fresh, older]))))
    try await eventually("the same wait shows again") {
      model.activeWorkSummary.items.count == 2
    }
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func workRowsOmittedByTheCoordinatorMakeTheListPartialEvenWithoutOmittedNodes() async throws {
  let older = request("older", age: 9 * day, stale: true)
  try await withActiveWork([older]) { model, fixture, _ in
    var partial = graph([older])
    partial.omittedWork = 1
    try await fixture.emitOnObserver(.taskGraph(.init(graph: partial)))
    try await eventually("the strip reports a partial list") {
      model.activeWorkSummary.omittedWorkCount == 1
    }
    #expect(model.activeWorkSummary.omittedCount == 0)
    #expect(model.activeWorkSummary.stripAccessibilityLabel == "1 older request · Partial list")
    partial.work = []
    try await fixture.emitOnObserver(.taskGraph(.init(graph: partial)))
    try await eventually("only the omission remains") { model.activeWorkSummary.items.isEmpty }
    #expect(!model.activeWorkSummary.isEmpty)
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func aFailedDismissalBringsTheRowsBackAndSaysWhy() async throws {
  let older = [request("o1", age: 20 * day, stale: true), request("o2", age: 9 * day, stale: true)]
  try await withActiveWork(older) { model, fixture, _ in
    await fixture.failDismissals("Invented: the task store is offline")
    let closed = await model.dismiss(model.activeWorkSummary.rows(.olderRequests))
    #expect(closed == 0)
    #expect(model.activeWorkSummary.count(.olderRequests) == 2)
    #expect(model.activeWorkSummary.stripText == "2 older")
    let notice = try #require(model.dismissalNotice)
    #expect(notice.contains("2 requests"))
    #expect(notice.contains("Invented: the task store is offline"))
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func aChangedOrBusyTaskKeepsItsRowWithAReason() async throws {
  let work = [
    request("asked", age: 20 * day, stale: true, title: "Router firmware"),
    request("live", age: 17 * day, stale: true, title: "Failover patch"),
    request("done", age: 9 * day, stale: true, title: "Sensor reader"),
    request("gone", age: 8 * day, stale: true, title: "Window already closed"),
  ]
  try await withActiveWork(work) { model, fixture, _ in
    await fixture.answerDismissals(["asked": .changed, "live": .busy, "gone": .notWaiting])
    let closed = await model.dismiss(model.activeWorkSummary.rows(.olderRequests))
    #expect(closed == 1)
    try await eventually("the dismissed row leaves") {
      model.activeWorkSummary.items.map(\.item.id).sorted() == ["task:asked", "task:live"]
    }
    let notice = try #require(model.dismissalNotice)
    #expect(notice.contains("\u{201C}Router firmware\u{201D}. It asks something newer now."))
    #expect(notice.contains("\u{201C}Failover patch\u{201D}. It has work running."))
    #expect(!notice.contains("Sensor reader"))
    #expect(!notice.contains("Window already closed"))
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func moreThanSixtyFourWaitsGoAsSeveralRequests() async throws {
  let work = (0..<70).map { request("w\($0)", age: 8 * day + $0 * 60_000, stale: true) }
  try await withActiveWork(work) { model, fixture, _ in
    let closed = await model.dismiss(model.activeWorkSummary.rows(.olderRequests))
    #expect(closed == 70)
    let sent = await fixture.dismissalRequests()
    #expect(sent.map(\.waits.count) == [64, 6])
    let named = sent.flatMap(\.waits)
    #expect(Set(named.map(\.taskId)) == Set(work.compactMap(\.taskId)))
    #expect(
      named.allSatisfy { wait in
        wait.since == work.first { $0.taskId == wait.taskId }?.ownerWait?.since
      })
    try await eventually("every row leaves") { model.activeWorkSummary.isEmpty }
  }
}

@MainActor @Test(.timeLimit(.minutes(1)))
func aRowFromAnEarlierSessionIsNotSentAndComesBack() async throws {
  try await withActiveWork([request("o1", age: 20 * day, stale: true)]) { model, fixture, _ in
    let shown = try #require(model.activeWorkSummary.items.first)
    let stale = ActiveWorkRow(
      id: shown.id, lane: shown.lane, laneEpoch: shown.laneEpoch - 1, laneName: shown.laneName,
      item: shown.item)
    #expect(await model.dismiss([stale]) == 0)
    #expect(await fixture.dismissalRequests().isEmpty)
    #expect(model.activeWorkSummary.count(.olderRequests) == 1)
    #expect(model.dismissalNotice != nil)
  }
}

@MainActor @Test func aRowWithoutAWaitSendsNothing() async throws {
  var legacy = request("legacy", age: 20 * day, stale: false)
  legacy.ownerWait = nil
  try await withActiveWork([legacy]) { model, fixture, _ in
    #expect(model.activeWorkSummary.items.allSatisfy { $0.ownerWaitKey == nil })
    #expect(await model.dismiss(model.activeWorkSummary.items) == 0)
    #expect(await fixture.dismissalRequests().isEmpty)
    #expect(model.activeWorkSummary.count(.needsYou) == 1)
  }
}
