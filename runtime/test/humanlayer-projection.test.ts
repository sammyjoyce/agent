import assert from "node:assert/strict";
import { test } from "node:test";
import type { ActiveWorkItem } from "../src/generated/ActiveWorkItem.js";
import { HumanLayerProjection, PULL_REQUEST_RECHECK_MS, pullRequestOpened } from "../src/humanlayer/projection.js";
import type { ShapeChange, ShapeName, ShapeRow } from "../src/humanlayer/shapes.js";

const OWNER = "user_01EXAMPLEOWNER", OTHER = "user_01EXAMPLEOTHER";
const APP = "https://humanlayer.example.invalid";
const DESKTOP = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", LAPTOP = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PROJECT = "01a00000-0000-7000-8000-00000000000a";
let sequence = 0;
const id = () => `01a00000-0000-7000-8000-${String(++sequence).padStart(12, "0")}`;

function inserts<N extends ShapeName>(rows: ShapeRow<N>[], key: (row: ShapeRow<N>) => string): ShapeChange<ShapeRow<N>>[] {
  return rows.map((value) => ({ type: "insert", key: key(value), value }));
}
function task(rest: Partial<ShapeRow<"tasks">> = {}): ShapeRow<"tasks"> {
  return { id: id(), name: "Fix the README", slug: "fix-the-readme", project_id: PROJECT, workflow_type: "freeform", archived: false, is_draft: false,
    resource_owner_user_id: OWNER, slack_notifications_muted: true, created_at: "1000", updated_at: "1000", ...rest };
}
function session(taskId: string, status: string, rest: Partial<ShapeRow<"sessions">> = {}): ShapeRow<"sessions"> {
  return { id: id(), task_id: taskId, host_id: DESKTOP, status, title: null, permissions_mode: "auto", error_message: null, archived: false,
    num_events: 1, created_at: "2000", updated_at: "2000", ...rest };
}

function projection(rows: { tasks?: ShapeRow<"tasks">[]; sessions?: ShapeRow<"sessions">[]; approvals?: ShapeRow<"approvals">[]; artifacts?: ShapeRow<"artifacts">[] }) {
  const view = new HumanLayerProjection(APP);
  view.apply("hosts", inserts<"hosts">([{ host_id: DESKTOP, host_name: "desktop", user_id: OWNER, status: "online", last_seen: "1" },
    { host_id: LAPTOP, host_name: null, user_id: OWNER, status: "online", last_seen: "1" }], (row) => `${row.host_id}/${row.user_id}`));
  view.apply("tasks", inserts<"tasks">(rows.tasks ?? [], (row) => row.id));
  view.apply("sessions", inserts<"sessions">(rows.sessions ?? [], (row) => row.id));
  view.apply("approvals", inserts<"approvals">(rows.approvals ?? [], (row) => row.id));
  view.apply("artifacts", inserts<"artifacts">(rows.artifacts ?? [], (row) => row.id));
  return view;
}
const shown = (items: ActiveWorkItem[]) => items.map((item) => [item.title, item.status, item.detail ?? null]);

test("a running freeform task is a HumanLayer row with its host, project, workflow and link; an idle one has left", () => {
  const running = task({ name: "Fix the README" }), idle = task({ name: "Add a health check" });
  const view = projection({ tasks: [running, idle], sessions: [session(running.id, "running", { title: "Fix the README" }), session(idle.id, "ready_for_input")] });
  view.setProjects([{ id: PROJECT, name: "web-app" }]);
  const [row, ...rest] = view.activeWork(OWNER);
  assert.deepEqual(rest, [], "A freeform task idle with no approval waiting is done");
  assert.deepEqual(row, { id: `humanlayer:${running.id}`, conversation_id: `humanlayer:${running.id}`, title: "Fix the README", status: "running", is_job: false,
    host: "desktop", started_at: 2000,
    source: { type: "humanlayer", task_id: running.id, deep_link: `${APP}/tasks/${running.id}`, workflow: "freeform", project_name: "web-app" } });
  assert.deepEqual(view.missingProjects(OWNER), []);
});

test("an approval waiting on the owner is needs-you with the command it would run, on any workflow, and names the approval", () => {
  for (const workflow of ["freeform", "outline_only", "oneshot", "prd_tdd"]) {
    const work = task({ workflow_type: workflow }), asking = session(work.id, "needs_approval", { host_id: LAPTOP });
    const approval = { id: id(), session_id: asking.id, task_id: work.id, status: "pending", tool_name: "Bash",
      tool_input: { command: "xcodebuild test -scheme AgentCore\nsecond line", description: "Run the tests" }, created_at: "3000" };
    const answered = { ...approval, id: id(), status: "approved", created_at: "4000" };
    const [row] = projection({ tasks: [work], sessions: [asking], approvals: [approval, answered] }).activeWork(OWNER);
    assert.deepEqual([row?.status, row?.detail, row?.host], ["waiting_owner", "Approval pending: Bash: xcodebuild test -scheme AgentCore", LAPTOP], workflow);
    assert.equal(row?.source?.type === "humanlayer" ? row.source.pending_approval_id : undefined, approval.id, workflow);
  }
});

test("a failed or lost newest session is needs-you; a session still starting, resuming or waiting on a usage limit is not", () => {
  const failed = task({ name: "Failed" }), lost = task({ name: "Lost" }), starting = task({ name: "Starting" }), limited = task({ name: "Limited" });
  const retried = task({ name: "Retried" });
  const view = projection({ tasks: [failed, lost, starting, limited, retried], sessions: [
    session(failed.id, "failed", { error_message: "The coding agent exited with 1" }),
    session(lost.id, "lost"),
    session(starting.id, "waiting_for_workspace"),
    session(limited.id, "waiting_for_usage_limit"),
    session(retried.id, "failed", { created_at: "2000" }), session(retried.id, "running", { created_at: "2500", title: "Retry the build" }),
  ] });
  assert.deepEqual(shown(view.activeWork(OWNER)).sort(), [
    ["Failed", "waiting_owner", "Session failed: The coding agent exited with 1"],
    ["Limited", "waiting_external", "Waiting for the coding agent's usage limit to reset"],
    ["Lost", "waiting_owner", "Session lost: HumanLayer stopped hearing from its host"],
    ["Retried", "running", "Retry the build"],
    ["Starting", "running", "Preparing its workspace"],
  ]);
});

test("an idle structured task stays until a pull request is open, and is needs-you while its idle session left a reviewable artifact", () => {
  let now = 10_000;
  const work = task({ name: "Design the setup", workflow_type: "outline_only" });
  const research = session(work.id, "ready_for_input", { created_at: "2000", updated_at: "2600", title: "research: Design the setup" });
  const view = projection({ tasks: [work], sessions: [research], artifacts: [
    { id: id(), task_id: work.id, file_name: "task.md", content_hash: "a", frontmatter: {}, is_deleted: false, last_updated_at: "1500" },
    { id: id(), task_id: work.id, file_name: "02-research.md", content_hash: "b", frontmatter: { type: "research" }, is_deleted: false, last_updated_at: "2500" },
  ] });
  assert.deepEqual(shown(view.activeWork(OWNER)), [["Design the setup", "waiting_owner", "Research ready for review"]],
    "Until its pull requests are read, the task stays");
  const lookups = view.pullRequestLookups(OWNER, now);
  assert.deepEqual(lookups.map((item) => item.task_id), [work.id], "The idle session asks for its pull request state once");
  const [lookup] = lookups;
  assert.ok(lookup !== undefined);
  assert.ok(lookup.key.startsWith(`${research.id}:`));
  view.recordPullRequests(lookup, { opened: false }, now);
  assert.deepEqual(view.pullRequestLookups(OWNER, now += 60_000), [], "A fresh answer is not asked again");
  assert.equal(view.activeWork(OWNER)[0]?.status, "waiting_owner");
  assert.equal(view.pullRequestLookups(OWNER, now += PULL_REQUEST_RECHECK_MS).length, 1, "No pull request yet is read again later");

  // The next stage runs, then idles without a new reviewable artifact: the task waits, not on the owner.
  const design = session(work.id, "running", { created_at: "5000", updated_at: "5000", title: "design: Design the setup" });
  view.apply("sessions", [{ type: "insert", key: design.id, value: design }]);
  assert.deepEqual(shown(view.activeWork(OWNER)), [["Design the setup", "running", "design: Design the setup"]]);
  assert.deepEqual(view.pullRequestLookups(OWNER, now), [], "A running task is not asked about");
  const idle = { ...design, status: "ready_for_input", updated_at: "5600" };
  view.apply("sessions", [{ type: "update", key: design.id, value: idle, previous: design }]);
  assert.deepEqual(shown(view.activeWork(OWNER)), [["Design the setup", "waiting_external", "Idle, no pull request yet"]]);

  const [again] = view.pullRequestLookups(OWNER, now);
  assert.ok(again !== undefined && again.task_id === work.id && again.key.startsWith(`${design.id}:`), "Each idle spell is asked about again");
  view.recordPullRequests(again, { opened: true }, now);
  assert.deepEqual(view.activeWork(OWNER), [], "A structured task with an open pull request has left");
  assert.equal(view.state(work).status, "done");
});

test("prd_tdd and legacy rpi complete as outline_only does, oneshot as freeform does", () => {
  const structured = ["prd_tdd", "rpi"].map((workflow) => task({ name: workflow, workflow_type: workflow }));
  const oneshot = task({ name: "oneshot", workflow_type: "oneshot" });
  const view = projection({ tasks: [...structured, oneshot], sessions: [...structured, oneshot].map((row) => session(row.id, "interrupted")) });
  assert.deepEqual(shown(view.activeWork(OWNER)).map(([title]) => title).sort(), ["prd_tdd", "rpi"]);
});

test("only the owner's open tasks with a session show; another member's, archived, draft and session-less tasks do not", () => {
  const mine = task({ name: "Mine" }), theirs = task({ name: "Theirs", resource_owner_user_id: OTHER });
  const archived = task({ name: "Archived", archived: true }), draft = task({ name: "Draft", is_draft: true }), empty = task({ name: "Empty" });
  const drafted = task({ name: "Drafted session" }), unprojected = task({ name: "No project", project_id: null });
  const view = projection({ tasks: [mine, theirs, archived, draft, empty, drafted, unprojected], sessions: [
    ...[mine, theirs, archived, draft, unprojected].map((row) => session(row.id, "running")),
    session(drafted.id, "draft"), session(mine.id, "running", { archived: true }),
  ] });
  assert.deepEqual(view.activeWork(OWNER).map((row) => row.title).sort(), ["Mine", "No project"]);
  assert.deepEqual(view.activeWork(undefined), [], "Without a sign-in nothing is anyone's");
  assert.deepEqual(view.missingProjects(OWNER), [PROJECT]);
  const row = view.activeWork(OWNER).find((item) => item.title === "No project");
  assert.equal(row?.source?.type === "humanlayer" ? row.source.project_name : "", undefined, "A task outside any project names none");
});

test("a pull request counts once it is open or merged on any branch, including an earlier round of a reused branch", () => {
  const pull = (state: string) => ({ number: 1, url: "https://github.example.invalid/example/web-app/pull/1", state });
  const branch = (pullRequest: ReturnType<typeof pull> | null, earlier: ReturnType<typeof pull>[] = []) =>
    ({ repoFullName: "example/web-app", branch: "fix-the-readme", pullRequest, earlierPullRequests: earlier });
  assert.equal(pullRequestOpened({ branches: [] }), false);
  assert.equal(pullRequestOpened({ branches: [branch(null)] }), false);
  assert.equal(pullRequestOpened({ branches: [branch(pull("closed"))] }), false, "A pull request closed without merging is not the work done");
  assert.equal(pullRequestOpened({ branches: [branch(null), branch(pull("open"))] }), true);
  assert.equal(pullRequestOpened({ branches: [branch(pull("closed"), [pull("merged")])] }), true);
});

test("HumanLayer's writes to an idle session keep its pull request answer; only a new idle spell is asked about again", () => {
  const work = task({ name: "Outline the change", workflow_type: "outline_only" });
  const idle = session(work.id, "ready_for_input", { created_at: "2000", updated_at: "2600" });
  const view = projection({ tasks: [work], sessions: [idle] });
  const [lookup] = view.pullRequestLookups(OWNER, 10_000);
  assert.ok(lookup !== undefined);
  view.recordPullRequests(lookup, { opened: true }, 10_000);
  assert.deepEqual(view.activeWork(OWNER), []);

  // The next-step extraction lands after ready_for_input, and every write moves updated_at.
  let current = idle;
  for (const updated of ["2700", "2800"]) {
    const next = { ...current, updated_at: updated };
    view.apply("sessions", [{ type: "update", key: idle.id, value: next, previous: current }]);
    current = next;
    assert.deepEqual(view.activeWork(OWNER), [], "The finished task does not come back");
    assert.deepEqual(view.pullRequestLookups(OWNER, 10_000), [], "Nothing is asked again");
  }
  // A snapshot that sends the idle row again, after a 409 or a spell of polling, is the same spell too.
  view.apply("sessions", [{ type: "update", key: idle.id, value: { ...current }, previous: current }]);
  assert.deepEqual(view.pullRequestLookups(OWNER, 10_000), []);

  // Continued, it runs and goes idle again: a new spell, asked about once.
  const running = { ...current, status: "running", updated_at: "3000" };
  view.apply("sessions", [{ type: "update", key: idle.id, value: running, previous: current }]);
  assert.equal(view.activeWork(OWNER)[0]?.status, "running");
  view.apply("sessions", [{ type: "update", key: idle.id, value: { ...running, status: "ready_for_input", updated_at: "3600" }, previous: running }]);
  const [next] = view.pullRequestLookups(OWNER, 10_000);
  assert.ok(next !== undefined && next.key !== lookup.key, "A new idle spell has its own key");
  assert.equal(view.activeWork(OWNER).length, 1, "Until that spell is read, the task shows");
});

test("transitions: the owner's pending approvals whenever they began; failures, reviews and completions after the horizon; settled keys are not news again", () => {
  const asking = task({ name: "Asking" }), failed = task({ name: "Failed" }), done = task({ name: "Done" }), stale = task({ name: "Stale" });
  const review = task({ name: "Review", workflow_type: "outline_only" }), theirs = task({ name: "Theirs", resource_owner_user_id: OTHER });
  const waiting = session(asking.id, "needs_approval", { updated_at: "500" });
  const theirSession = session(theirs.id, "needs_approval", { updated_at: "6000" });
  const approval = (sessionRow: ShapeRow<"sessions">, at: string) => ({ id: id(), session_id: sessionRow.id, task_id: sessionRow.task_id, status: "pending",
    tool_name: "Bash", tool_input: { command: "npm test" }, created_at: at });
  const old = approval(waiting, "400"), others = approval(theirSession, "6000");
  const failing = session(failed.id, "failed", { updated_at: "6000" }), finished = session(done.id, "ready_for_input", { updated_at: "6000" });
  const staleSession = session(stale.id, "failed", { updated_at: "4000" });
  const reviewing = session(review.id, "ready_for_input", { created_at: "2000", updated_at: "6000" });
  const document = { id: id(), task_id: review.id, file_name: "02-research.md", content_hash: "h1", frontmatter: { type: "research" }, is_deleted: false, last_updated_at: "5500" };
  const view = projection({ tasks: [asking, failed, done, stale, review, theirs], sessions: [waiting, theirSession, failing, finished, staleSession, reviewing],
    approvals: [old, others], artifacts: [document] });

  assert.deepEqual(view.apply("tasks", []), [], "Without a scope nothing is news");
  const scope = { owner: OWNER, since: 5_000 };
  const news = view.apply("tasks", [], scope);
  assert.deepEqual(news.map((transition) => [transition.kind, transition.task.name, transition.key]), [
    ["approval_pending", "Asking", `approval:${old.id}`],
    ["session_failed", "Failed", `session:${failing.id}:failed:1`],
    ["task_completed", "Done", `task:${done.id}:completed:${finished.id}:1`],
    ["artifact_reviewable", "Review", `artifact:${document.id}:h1`],
  ], "An approval that began before the horizon still waits; a failure before it does not; another member's tasks are never news");
  for (const transition of news) view.settle(transition.key);
  assert.deepEqual(view.transitions(scope), [], "Settled keys are not news again in this process");

  const rewritten = { ...document, content_hash: "h2", last_updated_at: "6500" };
  assert.deepEqual(view.apply("artifacts", [{ type: "update", key: document.id, value: rewritten, previous: document }], scope).map((transition) => transition.key),
    [`artifact:${document.id}:h2`], "A rewritten document is news again");
  const answered = { ...old, status: "approved" };
  assert.deepEqual(view.apply("approvals", [{ type: "update", key: old.id, value: answered, previous: old }], scope).map((transition) => transition.key),
    [`artifact:${document.id}:h2`], "An answered approval is no longer news; the unsettled document still is");

  // Continued, the finished task runs again: its next completion is that run's, and news; so is a second failure.
  const rerun = { ...finished, status: "ready_for_input", num_events: 4, updated_at: "7000" };
  const refailed = { ...failing, num_events: 3, updated_at: "7000" };
  assert.deepEqual(view.apply("sessions", [{ type: "update", key: finished.id, value: rerun, previous: finished },
    { type: "update", key: failing.id, value: refailed, previous: failing }], scope).map((transition) => transition.key).sort(),
  [`artifact:${document.id}:h2`, `session:${failing.id}:failed:3`, `task:${done.id}:completed:${finished.id}:4`].sort());
});
