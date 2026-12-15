import Foundation
import Testing

@testable import AgentCore
@testable import AgentUI

private let night = 1_798_797_600_000
private let day = 86_400_000

private func run(
  _ id: String, _ status: DreamsProposalStatus?, nightsAgo: Int = 0, label: String? = nil
) -> DreamsRunSummary {
  DreamsRunSummary(
    coverageComplete: true,
    outcomeLabel: label ?? (status == nil ? "abstained: quiet" : "proposed"),
    proposalStatus: status, run: id, windowEndMs: night - nightsAgo * day,
    windowStartMs: night - (nightsAgo + 1) * day)
}

private func list(_ runs: [DreamsRunSummary]) -> NativeEventDreamsList {
  NativeEventDreamsList(
    pendingCount: runs.count { $0.proposalStatus == .pending }, runs: runs)
}

@MainActor private func inbox(
  _ runs: [DreamsRunSummary], lane: ProfileID, dismissals: DreamDismissals = .memory
) -> DreamsInbox {
  let inbox = DreamsInbox(dismissals: dismissals)
  inbox.receive(list(runs), lane: lane, ticket: inbox.beginRefresh(lane))
  return inbox
}

@MainActor @Test func onlyPendingRunsThatWereNotDismissedWaitForReview() {
  let lane = ProfileID()
  let dreams = inbox(
    [
      run("waiting", .pending), run("applied", .applied, nightsAgo: 1),
      run("stale", .stale, nightsAgo: 2), run("quiet", nil, nightsAgo: 3),
    ], lane: lane)
  #expect(
    dreams.entries(in: [lane]).map(\.state) == [
      .toReview, .applied, .unavailable(.stale), .noProposal(.quiet),
    ])
  #expect(dreams.toReview(in: [lane]).map(\.run) == ["waiting"])

  dreams.dismiss(DreamRef(lane: lane, run: "waiting"))
  #expect(dreams.toReview(in: [lane]).isEmpty)
  #expect(dreams.entries(in: [lane]).first?.state == .dismissed)
}

@MainActor @Test func aDismissalIsKeptForTheDeviceAndBelongsToOneCoordinator() {
  let work = ProfileID()
  let personal = ProfileID()
  let preferences = TestPreferences()
  let first = inbox(
    [run("shared-id", .pending)], lane: work, dismissals: DreamDismissals(defaults: preferences))
  first.dismiss(DreamRef(lane: work, run: "shared-id"))

  let relaunched = DreamsInbox(dismissals: DreamDismissals(defaults: preferences))
  relaunched.receive(
    list([run("shared-id", .pending)]), lane: work, ticket: relaunched.beginRefresh(work))
  relaunched.receive(
    list([run("shared-id", .pending)]), lane: personal, ticket: relaunched.beginRefresh(personal))
  #expect(relaunched.entries(in: [work]).map(\.state) == [.dismissed])
  #expect(relaunched.entries(in: [personal]).map(\.state) == [.toReview])
  #expect(DreamsInbox(dismissals: .memory).entries(in: [work]).isEmpty)
}

@MainActor @Test func aDismissedRunShowsTheCoordinatorsStatusWhileItIsNotPending() {
  let lane = ProfileID()
  let dreams = inbox([run("r", .pending)], lane: lane)
  dreams.dismiss(DreamRef(lane: lane, run: "r"))

  dreams.receive(list([run("r", .targetLocked)]), lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.entries(in: [lane]).map(\.state) == [.unavailable(.targetLocked)])
  // The lock clears. The owner already said no, so the run does not ask again.
  dreams.receive(list([run("r", .pending)]), lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.entries(in: [lane]).map(\.state) == [.dismissed])
  dreams.receive(list([run("r", .applied)]), lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.entries(in: [lane]).map(\.state) == [.applied])
}

@MainActor @Test func aFailedRefreshKeepsTheLastKnownRunsAndReportsWhy() {
  let lane = ProfileID()
  let dreams = DreamsInbox()
  #expect(dreams.load(of: lane) == .loading)
  dreams.fail("Work did not answer.", lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.load(of: lane) == .failed("Work did not answer."))
  #expect(dreams.entries(in: [lane]).isEmpty)

  dreams.receive(list([run("r", .pending)]), lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.load(of: lane) == .loaded)
  dreams.fail("Work did not answer.", lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.load(of: lane) == .failed("Work did not answer."))
  #expect(dreams.toReview(in: [lane]).map(\.run) == ["r"])
}

@MainActor @Test func anApplyReceiptClearsTheCountEvenWhenTheListIsUnavailable() {
  let lane = ProfileID()
  let dreams = inbox([run("r", .pending)], lane: lane)
  let old = dreams.beginRefresh(lane)
  dreams.update(DreamRef(lane: lane, run: "r"), status: .applied)
  dreams.receive(list([run("r", .pending)]), lane: lane, ticket: old)
  dreams.fail("Offline", lane: lane, ticket: dreams.beginRefresh(lane))
  #expect(dreams.entries(in: [lane]).map(\.state) == [.applied])
  #expect(dreams.toReview(in: [lane]).isEmpty)
}

@MainActor @Test func openingADreamCorrectsItsStatusEvenWhenTheFullListFails() {
  let lane = ProfileID()
  let dreams = inbox([run("one", .pending), run("two", .pending)], lane: lane)
  dreams.fail("Unreadable run", lane: lane, ticket: dreams.beginRefresh(lane))
  let slow = dreams.beginRefresh(lane)
  dreams.update(DreamRef(lane: lane, run: "one"), status: .applied)
  dreams.receive(list([run("one", .pending)]), lane: lane, ticket: slow)
  #expect(dreams.entries(in: [lane]).map(\.state) == [.applied, .toReview])
  #expect(dreams.load(of: lane) == .failed("Unreadable run"))
}

@MainActor @Test(.timeLimit(.minutes(1)))
func aListThatClosesWhileLoadingDoesNotCancelTheChatsRead() async {
  let lane = ProfileID()
  let session = DreamSession(lane: lane, epoch: 1)
  let dreams = DreamsInbox()
  let gate = AsyncStream<Void>.makeStream()
  let started = AsyncStream<Void>.makeStream()
  let chat = Task {
    await dreams.refresh(session) {
      started.continuation.finish()
      for await _ in gate.stream {}
      return list([run("r", .pending)])
    }
  }
  for await _ in started.stream {}
  let joined = AsyncStream<Void>.makeStream()
  let page = Task {
    joined.continuation.finish()
    await dreams.refresh(session) {
      Issue.record("The list started a second request for the same session")
      return list([])
    }
  }
  for await _ in joined.stream {}
  page.cancel()
  gate.continuation.finish()
  await chat.value
  await page.value
  #expect(dreams.toReview(in: [lane]).map(\.run) == ["r"])
}

@MainActor @Test func onlyTheLatestRefreshOfACoordinatorIsKept() {
  let lane = ProfileID()
  let dreams = DreamsInbox()
  let beforeApply = dreams.beginRefresh(lane)
  let afterApply = dreams.beginRefresh(lane)
  dreams.receive(list([run("r", .applied)]), lane: lane, ticket: afterApply)
  dreams.receive(list([run("r", .pending)]), lane: lane, ticket: beforeApply)
  dreams.fail("late", lane: lane, ticket: beforeApply)
  #expect(dreams.entries(in: [lane]).map(\.state) == [.applied])
  #expect(dreams.load(of: lane) == .loaded)
}

@MainActor @Test func entriesCoverTheGivenCoordinatorsNewestFirst() {
  let work = ProfileID()
  let personal = ProfileID()
  let dreams = inbox([run("w-old", .applied, nightsAgo: 2), run("w-new", .pending)], lane: work)
  dreams.receive(
    list([run("p-mid", .pending, nightsAgo: 1), run("p-new", nil)]), lane: personal,
    ticket: dreams.beginRefresh(personal))

  #expect(
    dreams.entries(in: [work, personal]).map(\.ref.run) == ["w-new", "p-new", "p-mid", "w-old"])
  #expect(
    dreams.entries(in: [personal, work]).map(\.ref.run) == ["p-new", "w-new", "p-mid", "w-old"])
  #expect(dreams.entries(in: [personal]).map(\.ref.lane) == [personal, personal])
  #expect(dreams.toReview(in: [work, personal]).map(\.run) == ["w-new", "p-mid"])
}

@MainActor @Test func aRemovedCoordinatorsRunsAndDismissalsAreForgotten() {
  let kept = ProfileID()
  let removed = ProfileID()
  let preferences = TestPreferences()
  let dreams = inbox(
    [run("r", .pending)], lane: removed, dismissals: DreamDismissals(defaults: preferences))
  dreams.receive(list([run("k", .pending)]), lane: kept, ticket: dreams.beginRefresh(kept))
  dreams.dismiss(DreamRef(lane: removed, run: "r"))
  dreams.dismiss(DreamRef(lane: kept, run: "k"))

  let inFlight = dreams.beginRefresh(removed)
  dreams.retain([kept])
  dreams.receive(list([run("r", .pending)]), lane: removed, ticket: inFlight)
  #expect(dreams.entries(in: [removed]).isEmpty)
  #expect(DreamDismissals(defaults: preferences).load() == [kept: ["k"]])
}

@Test func everyCoordinatorStatusAndOutcomeHasAPlainTitle() {
  let titles: [(DreamsProposalStatus?, String, String)] = [
    (.pending, "proposed", "Waiting for your review"),
    (.applied, "proposed", "Applied"),
    (.stale, "proposed", "Out of date"),
    (.targetDirty, "proposed", "Blocked by local changes"),
    (.targetLocked, "proposed", "Blocked by a Git lock"),
    (.patchChanged, "proposed", "Patch no longer matches"),
    (.policyChanged, "proposed", "Dreams policy changed"),
    (nil, "abstained: quiet", "Quiet night"),
    (nil, "abstained: insufficient_coverage", "Not enough coverage to decide"),
    (nil, "abstained: no_supported_change", "No change proposed"),
    (nil, "abstained: attempts_exhausted", "No valid proposal"),
    (nil, "undecided", "Still deciding"),
    (nil, "abstained: a_reason_added_later", "Abstained: a reason added later"),
  ]
  for (status, label, title) in titles {
    let state = DreamReviewState(status: status, outcomeLabel: label, dismissed: false)
    #expect(state.title == title, "\(label)")
  }
  #expect(
    DreamReviewState(status: .pending, outcomeLabel: "proposed", dismissed: true).title
      == "Dismissed on this iPhone")
  #expect(
    DreamReviewState(status: .applied, outcomeLabel: "proposed", dismissed: true) == .applied)
}

@Test func dreamCountsAgreeInNumber() {
  #expect(DreamsCopy.toReview(1) == "1 dream to review")
  #expect(DreamsCopy.toReview(3) == "3 dreams to review")
  #expect(DreamsCopy.files(1) == "1 file")
  #expect(DreamsCopy.files(4) == "4 files")
}

@Test func aDreamIsNamedForTheNightItsReviewEnded() {
  let style = DreamsCopy.nightStyle(
    locale: Locale(identifier: "en_AU"), timeZone: TimeZone(identifier: "UTC")!)
  // 2027-01-01 10:00:00 UTC, a Friday. The locale owns the order and the punctuation.
  let name = DreamsCopy.night(endingAtMs: night, style: style)
  for part in ["Fri", "1", "Jan"] { #expect(name.contains(part), "\(name) lacks \(part)") }
  #expect(!name.contains("2027"))
  #expect(!name.contains(":"))
}

@Test func theApplyConfirmationNamesWhatItCommitsAndWhere() {
  func prompt(_ files: [String]) -> String {
    DreamsCopy.applyPrompt(files: files, coordinator: "Work")
  }
  #expect(prompt(["a.md"]) == "This commits the changes to a.md on Work.")
  #expect(prompt(["a.md", "b.md"]) == "This commits the changes to a.md and b.md on Work.")
  #expect(prompt(["a.md", "b.md", "c.md"]) == "This commits the changes to 3 files on Work.")
  #expect(prompt([]) == "This commits the proposed changes on Work.")
}

@Test func aCheckSaysWhichSideOfTheChangeItRanOn() {
  #expect(DreamsCopy.checkPhase("before") == "Before the change")
  #expect(DreamsCopy.checkPhase("after") == "With the change")
  #expect(DreamsCopy.checkPhase("baseline") == "Baseline")
}

@Test func patchLinesAreClassifiedByTheirHunkNotTheirPrefix() {
  let patch = """
    diff --git a/notes.md b/notes.md
    --- a/notes.md
    +++ b/notes.md
    @@ -1,4 +1,4 @@
     ## Weekly
    --- a removed line that starts with two dashes
    +++ an added line that starts with two pluses

     unchanged
    \\ No newline at end of file
    @@ -9 +9,2 @@ retries
    -old
    +new
    +newer
    trailing text after the last hunk

    """
  let lines = UnifiedDiff.lines(patch)
  #expect(
    lines.map(\.kind) == [
      .meta, .meta, .meta, .hunk, .context, .removed, .added, .context, .context, .meta, .hunk,
      .removed, .added, .added, .meta,
    ])
  #expect(lines[5].text == "-- a removed line that starts with two dashes")
  #expect(lines[6].text == "++ an added line that starts with two pluses")
  #expect(lines[7].text == "")
  #expect(lines[3].text == "@@ -1,4 +1,4 @@")
  #expect(lines[1].text == "--- a/notes.md")
  #expect(lines.map(\.id) == Array(0..<15))
}

@Test func aHunkThatEndsEarlyDoesNotSwallowTheNextOne() {
  let lines = UnifiedDiff.lines(
    "@@ -3,7 +3,6 @@\n ## Weekly\n-- Monday\n@@ -12,3 +11,4 @@\n+skip\n")
  #expect(lines.map(\.kind) == [.hunk, .context, .removed, .hunk, .added])
  #expect(lines[2].text == "- Monday")
  #expect(UnifiedDiff.lines("").isEmpty)
}

@MainActor @Test(.timeLimit(.minutes(1)))
func everySurfaceReadsOneCountThatFollowsApplyAndDismiss() async throws {
  func detail(_ id: String, digest: String) -> DreamsRunDetail {
    DreamsRunDetail(
      attemptsUsed: 1, baseRevision: "0123456789abcdef0123456789abcdef01234567", canApply: true,
      checks: [], citedEvidence: [], coverageComplete: true, files: ["notes.md"], gaps: [],
      outcomeLabel: "proposed", outcomeSha256: digest, patch: "@@ -1 +1 @@\n-old\n+new\n",
      patchSha256: String(repeating: "b", count: 64), proposalStatus: .pending,
      receiptsCount: 1, run: id, statusDetail: "Ready for confirmation and apply.",
      summariesCapturedAtMs: night, summariesCount: 1, windowEndMs: night,
      windowStartMs: night - day)
  }
  let first = String(repeating: "a", count: 64)
  let second = String(repeating: "c", count: 64)
  let model = ChatModel()
  try await withConnectedCoordinator(model) { fixture, directory in
    let lane = directory.profile
    #expect(model.dreamLanes.isEmpty)
    #expect(model.dreamsToReview.isEmpty)

    await fixture.serveDreams(
      summaries: [run("one", .pending), run("two", .pending, nightsAgo: 1)],
      details: [detail("one", digest: first), detail("two", digest: second)])
    await fixture.holdSnapshot()
    await fixture.advertiseDreams(true)
    await model.reconnect(lane)
    while model.snapshots[lane]?.dreamsSupported != true {
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(model.dreamLanes.isEmpty, "The session cannot list runs until history arrives")
    await fixture.releaseSnapshot()
    while model.dreamLanes != [lane] { try await Task.sleep(for: .milliseconds(5)) }
    await model.refreshDreams()
    #expect(model.dreamsToReview.map(\.run) == ["one", "two"])

    do {
      _ = try await model.applyDream(DreamRef(lane: lane, run: "one"), approving: "wrong")
      Issue.record("A digest the coordinator did not seal must be refused")
    } catch is CoordinatorRejection {}
    #expect(model.dreamsToReview.count == 2)

    let applied = try await model.applyDream(DreamRef(lane: lane, run: "one"), approving: first)
    #expect(!applied.alreadyApplied)
    #expect(await fixture.appliedDreams().last == .init(approve: first, run: "one"))
    #expect(model.dreamsToReview.map(\.run) == ["two"])
    #expect(model.dreamEntries.map(\.state) == [.applied, .toReview])

    let applies = await fixture.appliedDreams()
    model.dreams.dismiss(DreamRef(lane: lane, run: "two"))
    #expect(model.dreamsToReview.isEmpty)
    #expect(model.dreamEntries.map(\.state) == [.applied, .dismissed])
    await model.refreshDreams()
    #expect(model.dreamsToReview.isEmpty, "A fresh list does not bring a dismissed run back")
    #expect(await fixture.appliedDreams() == applies, "Dismiss asks the coordinator for nothing")

    await fixture.advertiseDreams(false)
    await model.reconnect(lane)
    while !model.dreamLanes.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
    #expect(model.dreamEntries.isEmpty)
  }
}
