import AgentCore
import Foundation

extension InteractionPeer {
  func history(_ messages: HistoryMessage...) {
    let page = NativeEventHistory(messages: messages, nextCursor: nil, pageComplete: true)
    history(initial: page, pages: [:], latest: page)
  }

  func history(_ messages: [HistoryMessage]) {
    let page = NativeEventHistory(messages: messages, nextCursor: nil, pageComplete: true)
    history(initial: page, pages: [:], latest: page)
  }
}

extension ScreenshotTourTests {
  static let now = 1_797_206_400_000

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

  /// Owner waits take their age from the real clock, since `now` is fixed and ages drift from it.
  private static func ownerWait(
    _ number: Int, _ title: String, detail: String? = nil, age: Int, stale: Bool
  ) -> ActiveWorkItem {
    let since = Int(Date().timeIntervalSince1970 * 1000) - age
    return ActiveWorkItem(
      conversationId: "c-wait-\(number)", detail: detail, id: "task:\(number)", isJob: false,
      ownerWait: .init(since: since, stale: stale), startedAt: since, status: .waitingOwner,
      taskId: "task-\(number)", title: title)
  }

  static var activeWork: TaskGraphSnapshot {
    let minute = 60_000
    let day = 86_400_000
    return TaskGraphSnapshot(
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
        ownerWait(
          2, "Approve canary window", detail: "Confirm the Thursday 09:00 start", age: 15 * minute,
          stale: false),
        ownerWait(3, "Pick a vendor for log storage", age: 20 * minute, stale: false),
        ActiveWorkItem(
          conversationId: "c-32", detail: "Waiting on CI", id: "task:4", isJob: false,
          startedAt: now - 400_000, status: .waitingExternal, title: "Release branch checks"),
        ownerWait(
          5, "Assess router firmware 4.2 for the lab and attic",
          detail:
            "Impact review complete through 4.2.1. Pending your joint assessment of the rollback window.",
          age: 20 * day, stale: true),
        ownerWait(
          6, "Greenhouse supplies invoice GH-1042",
          detail:
            "Nothing in the mailbox shows the November bill was paid or the order was cancelled.",
          age: 20 * day, stale: true),
        ownerWait(
          7, "Address review on the failover patch",
          detail: "The task still can't be closed. The reviewer's final result has now arrived.",
          age: 17 * day, stale: true),
        ownerWait(
          8, "Port the sensor reader to the new toolchain",
          detail: "That review arrived late. Its points were already handled.", age: 9 * day,
          stale: true),
      ])
  }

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
      coverageComplete: false, outcomeLabel: "proposed", proposalStatus: .pending,
      run: "2026-12-13T02-00-00Z", windowEndMs: now - 86_400_000,
      windowStartMs: now - 2 * 86_400_000),
    DreamsRunSummary(
      coverageComplete: true, outcomeLabel: "proposed", proposalStatus: .applied,
      run: "2026-12-12T02-00-00Z", windowEndMs: now - 2 * 86_400_000,
      windowStartMs: now - 3 * 86_400_000),
    DreamsRunSummary(
      coverageComplete: true, outcomeLabel: "proposed", proposalStatus: .stale,
      run: "2026-12-11T02-00-00Z", windowEndMs: now - 3 * 86_400_000,
      windowStartMs: now - 4 * 86_400_000),
    DreamsRunSummary(
      coverageComplete: true, outcomeLabel: "abstained: quiet", run: "2026-12-10T02-00-00Z",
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
    outcomeLabel: "proposed",
    outcomeSha256: String(repeating: "c", count: 64),
    patch: """
      --- a/notes/reminders.md
      +++ b/notes/reminders.md
      @@ -3,3 +3,2 @@
       ## Weekly
      -- Monday 08:00: check the garden valve
       - Friday 17:00: send the weekly status report
      --- a/jobs/weekly-report.toml
      +++ b/jobs/weekly-report.toml
      @@ -12 +11,2 @@
       retries = 2
      +skip_sources = ["family-calendar"]
      """,
    patchSha256: String(repeating: "d", count: 64), proposalStatus: .pending,
    rationaleOrNote:
      "Drop the garden reminder you asked to stop, and let the weekly report skip the calendar "
      + "while its export is failing.",
    receiptsCount: 4, run: "2026-12-13T02-00-00Z",
    statusDetail: "Ready for confirmation and apply.",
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
