import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AuthorityUnreachable, repeatUntilAnswered, type AuthorityRetryFailure } from "../src/failover/authority-link.js";
import { FailoverDiagnostics, type FailoverRetryRecord } from "../src/failover/failover-diagnostics.js";
import { commands, startFaultProxy } from "./fixtures/failover-fault-proxy.js";
import { exists, HOLDERS, until, World, type EnrolledReceipt } from "./fixtures/failover-hosts.js";

const [OWNER] = HOLDERS;

test("repeatUntilAnswered reports attempt 1 immediately, rate-limits subsequent failures with suppressed count, and ignores reporter throws", async () => {
  const reported: AuthorityRetryFailure[] = [];
  let clock = 1_000;
  let calls = 0;
  const result = await repeatUntilAnswered(async () => {
    calls += 1;
    if (calls === 1) { clock = 1_000; throw new AuthorityUnreachable("The authority returned 503.", { status: 503 }); }
    if (calls === 2) { clock = 1_050; throw new AuthorityUnreachable("The authority returned 503.", { status: 503 }); }
    if (calls === 3) { clock = 1_150; throw new AuthorityUnreachable("The authority returned 503.", { status: 503 }); }
    if (calls === 4) { clock = 31_000; throw new AuthorityUnreachable("The authority returned 500.", { status: 500 }); }
    return "ok";
  }, {
    operation: "append",
    reportIntervalMs: 30_000,
    now: () => clock,
    onRetry(failure) {
      reported.push(failure);
      if (failure.attempt === 1) throw new Error("reporter failure must not break retries");
    },
  });
  assert.equal(result, "ok");
  assert.equal(calls, 5);
  assert.deepEqual(
    reported.map(({ operation, attempt, suppressed, nextWaitMs, error }) => ({ operation, attempt, suppressed, nextWaitMs, status: error.status })),
    [
      { operation: "append", attempt: 1, suppressed: 0, nextWaitMs: 50, status: 503 },
      { operation: "append", attempt: 4, suppressed: 2, nextWaitMs: 400, status: 500 },
    ],
  );
});

test("FailoverDiagnostics writes private bounded JSONL, records nested causes, redacts bearer tokens, and survives filesystem errors", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "agent-failover-diag-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const diagnostics = new FailoverDiagnostics(state);
  const root = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8787"), { code: "ECONNREFUSED" });
  const unreachable = new AuthorityUnreachable("The authority did not answer POST commands with Bearer secret-token-value\nnext line", { cause: root });
  await diagnostics.recordRetry({ operation: "append", attempt: 1, suppressed: 0, nextWaitMs: 50, error: unreachable });

  const directory = join(state, "diagnostics");
  const path = join(directory, "failover.jsonl");
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const [first] = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as FailoverRetryRecord);
  assert.ok(first);
  assert.equal(first.version, 1);
  assert.equal(first.kind, "authority_retry");
  assert.equal(first.operation, "append");
  assert.equal(first.attempt, 1);
  assert.equal(first.suppressed, 0);
  assert.equal(first.next_wait_ms, 50);
  assert.doesNotMatch(first.error, /secret-token-value/);
  assert.match(first.error, /Bearer \[REDACTED\]/);
  assert.doesNotMatch(first.error, /\n/);
  assert.match(first.cause ?? "", /ECONNREFUSED/);

  const aggregate = Object.assign(
    new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED ::1:8787"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8787"), { code: "ECONNREFUSED" }),
    ], ""),
    { code: "ECONNREFUSED" },
  );
  await diagnostics.recordRetry({
    operation: "append",
    attempt: 2,
    suppressed: 0,
    nextWaitMs: 100,
    error: new AuthorityUnreachable("The authority did not answer POST commands.", { cause: aggregate }),
  });
  const linesAfterAggregate = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as FailoverRetryRecord);
  const second = linesAfterAggregate[1];
  assert.ok(second);
  assert.match(second.cause ?? "", /::1:8787/);
  assert.match(second.cause ?? "", /127\.0\.0\.1:8787/);
  assert.doesNotMatch(second.cause ?? "", /:\s*$/);

  const cyclic = new AggregateError([], "");
  cyclic.errors.push(cyclic, new Error("connect EHOSTUNREACH"));
  await diagnostics.recordRetry({
    operation: "append",
    attempt: 3,
    suppressed: 0,
    nextWaitMs: 200,
    error: new AuthorityUnreachable("cyclic test", { cause: cyclic }),
  });
  const hostileCause = { get message() { throw new Error("boom"); } };
  await diagnostics.recordRetry({
    operation: "append",
    attempt: 4,
    suppressed: 0,
    nextWaitMs: 400,
    error: new AuthorityUnreachable("hostile cause test", { cause: hostileCause }),
  });
  const linesAfterHostile = (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as FailoverRetryRecord);
  assert.match(linesAfterHostile[2]?.cause ?? "", /EHOSTUNREACH/);
  assert.equal(linesAfterHostile[3]?.error, "hostile cause test");
  assert.equal(linesAfterHostile[3]?.cause, undefined);

  await writeFile(path, Buffer.alloc(70 * 1024, 120));
  await chmod(path, 0o666);
  await chmod(directory, 0o777);
  await diagnostics.recordRetry({ operation: "confirm", attempt: 5, suppressed: 3, nextWaitMs: 800, error: new AuthorityUnreachable("The authority failed.", { status: 500 }) });
  assert.ok((await stat(path)).size <= 64 * 1024);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);

  const blocked = await mkdtemp(join(tmpdir(), "agent-failover-diag-blocked-"));
  t.after(() => rm(blocked, { recursive: true, force: true }));
  await writeFile(join(blocked, "diagnostics"), "blocks directory creation");
  await new FailoverDiagnostics(blocked).recordRetry({ operation: "put_blob", attempt: 1, suppressed: 0, nextWaitMs: 50, error: new AuthorityUnreachable("offline") });
});

test("a stuck coordinator startup logs rate-limited authority retries to diagnostics/failover.jsonl", { timeout: 120_000 }, async (t) => {
  const world = await World.start(t);
  const coordinator = world.coordinator();
  const proxy = await startFaultProxy(t, world.authorityUrl);
  const owner = await world.host(coordinator, OWNER, proxy.url);
  await owner.create();
  await owner.receipt<EnrolledReceipt>("enroll");
  // Changing instructions makes `environment_configure` commit during startup before agent.sock binds.
  await writeFile(join(owner.home, "AGENTS.md"), "Use only invented test data. Updated for startup commit.\n");

  proxy.inject({ fault: { kind: "unavailable" }, match: commands("append") });
  const serving = owner.serve();
  const diagnosticsPath = join(owner.state, "diagnostics", "failover.jsonl");
  try {
    await until(
      () => proxy.seen.filter((request) => !request.forwarded && commands("append")(request)).length >= 4,
      "startup retries the failing append several times",
      20_000,
    );
    assert.equal(await exists(join(owner.state, "agent.sock")), false, "startup stays blocked while append fails");
    await until(
      () => readFile(diagnosticsPath, "utf8").then((text) => text.includes("\n"), () => false),
      "diagnostics/failover.jsonl is written while startup is stuck",
      5_000,
    );
    const lines = (await readFile(diagnosticsPath, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1, `retries must be rate-limited; got ${lines.length} lines: ${lines.join("\n")}`);
    const record = JSON.parse(lines[0]!) as FailoverRetryRecord;
    assert.equal(record.version, 1);
    assert.equal(record.kind, "authority_retry");
    assert.equal(record.operation, "append");
    assert.equal(record.attempt, 1);
    assert.equal(record.status, 503);
    assert.match(record.error, /fault proxy refused/);

    proxy.heal();
    await until(async () => {
      serving.assertRunning();
      return exists(join(owner.state, "agent.sock"));
    }, "coordinator finishes startup after the authority recovers", 30_000);
  } finally {
    serving.child.kill("SIGINT");
    await serving.done;
  }
});
