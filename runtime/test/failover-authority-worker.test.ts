import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createSecureServer as createHttp2SecureServer } from "node:http2";
import { createServer, type Server, type Socket } from "node:net";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { AuthorityClient, AuthorityDenied, AuthorityProtocolError, AuthorityRejected, AuthorityStorageFull } from "../src/failover/authority-client.js";
import { AuthorityUnreachable, repeatUntilAnswered } from "../src/failover/authority-link.js";
import { CoordinatorAuthority } from "../src/failover/authority-worker.js";
import { authorityPath, commandHolder, parseAuthorityReply } from "../src/failover/authority-wire.js";
import { LEGACY_READER, READER_VERSION } from "../src/generated/failover-operator.js";
import type { AuthorityCommand } from "../src/generated/AuthorityCommand.js";
import type { AuthorityReply } from "../src/generated/AuthorityReply.js";
import type { LogEntry } from "../src/generated/LogEntry.js";
import { cellCheckpoint, cellCommand, cellLog, cells, cellStates, digested, digests, entry, holders, manifest, manifestBytes, standbyHolder, scriptedSequences, primaryHolder,
  type Outcome, type Script } from "./fixtures/failover-authority-cells.js";
import { startAuthority } from "./fixtures/failover-workerd.js";

const coordinatorIds = Array.from({ length: 140 }, (_, index) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
const readOnlyCoordinator = coordinatorIds[0]!;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const outcome = (reply: AuthorityReply): Outcome => reply.result === "accepted" ? "accepted" : reply.reason;
const enroll: AuthorityCommand = { op: "enroll", holder: primaryHolder, checkpoint: { through: 0, manifest } };
/** An append by primaryHolder. `content` picks one of several entries for the position, and the other fields replace the entry's own. */
function append(at: number, change: Partial<Omit<LogEntry, "digest">> & { content?: string } = {}, epoch = 1): Extract<AuthorityCommand, { op: "append" }> {
  const { content = digests[0], ...fields } = change;
  return { op: "append", holder: primaryHolder, entry: digested({ ...entry(epoch, at, content), ...fields }) };
}
const batchOf = (bytes: number) => JSON.stringify(["x".repeat(bytes - 4)]);
const status = (expected: number, type: typeof AuthorityRejected | typeof AuthorityDenied) => (error: unknown) =>
  error instanceof type && error.status === expected;

test("the authority Worker on local workerd", { timeout: 180_000 }, async (t) => {
  const authority = await startAuthority({ context: t, grants: [
    ...coordinatorIds.flatMap((coordinator) => holders.map((holder) => ({ coordinator, holder }))),
    { coordinator: readOnlyCoordinator, holder: null },
  ] });
  let used = 1;
  const token = (coordinator: string, holder: string | null) =>
    authority.credentials.find((credential) => credential.coordinator === coordinator && credential.holder === holder)!.token;
  const link = (coordinator: string, holder: string | null = primaryHolder) =>
    new AuthorityClient({ url: authority.url, coordinatorId: coordinator, token: token(coordinator, holder) });
  const bare = () => coordinatorIds[used++] ?? assert.fail("the test ran out of coordinator ids");
  const fresh = async () => {
    const coordinator = bare();
    await link(coordinator).putBlob(manifest, manifestBytes);
    return coordinator;
  };
  const play = async (coordinator: string, script: Script) => {
    for (const [command, expected] of script) {
      assert.equal(outcome(await link(coordinator, commandHolder(command)).command(command)), expected, JSON.stringify(command));
    }
  };
  const pages = async (coordinator: string, limit = 64) => {
    const result: LogEntry[][] = [];
    for (let after = 0; ;) {
      const { entries } = await link(coordinator).log(after, limit);
      if (entries.length === 0) return result;
      result.push(entries);
      after = entries[entries.length - 1]!.at;
    }
  };
  const logDigests = async (coordinator: string) =>
    Object.fromEntries((await pages(coordinator)).flat().map((logged) => [logged.at, logged.digest]));
  const head = async (coordinator: string) => (await link(coordinator).record())?.state.head;

  await t.test("every cell of the rules' table gives the same answer through HTTP", async () => {
    const active: Script = [
      [{ op: "enroll", holder: primaryHolder, checkpoint: cellCheckpoint }, "accepted"],
      [{ op: "claim", holder: primaryHolder, expected_epoch: 1 }, "accepted"],
      [{ op: "claim", holder: primaryHolder, expected_epoch: 2 }, "accepted"],
      [append(1, { content: digests[0] }, 3), "accepted"],
      [append(2, { content: digests[1] }, 3), "accepted"],
    ];
    const sealed: Script = [...active, [{ op: "promote", candidate: standbyHolder, expected_epoch: 3, attestation: null }, "accepted"]];
    const vacant: Script = [...sealed, [{ op: "release", holder: primaryHolder, epoch: 3, evidence: "released" }, "accepted"]];
    const setups = [active, sealed, vacant];
    const answer = async (setup: Script | undefined, name: string, caller: string) => {
      const coordinator = await fresh();
      if (setup !== undefined) {
        await play(coordinator, setup);
        assert.deepEqual(await link(coordinator).record(), { minimum_reader: READER_VERSION, state: cellStates[setups.indexOf(setup)], checkpoint: cellCheckpoint });
        assert.deepEqual(await logDigests(coordinator), cellLog);
      }
      return outcome(await link(coordinator, caller).command(cellCommand(name, caller)));
    };
    // One operation at a time: wrangler dev's proxy drops connections when every cell's coordinator is set up at once.
    const observed: Record<string, unknown> = {};
    for (const name of Object.keys(cells)) {
      observed[name] = [
        await answer(undefined, name, primaryHolder),
        ...await Promise.all(setups.map((setup) => Promise.all(holders.map((caller) => answer(setup, name, caller))))),
      ];
    }
    assert.deepEqual(observed, cells);
  });

  await t.test("the old owner can release, but cannot claim, seal or activate after a reader upgrade", async () => {
    const coordinator = await fresh();
    const legacy = async (command: AuthorityCommand) => {
      const response = await fetch(`${authority.url}${authorityPath(LEGACY_READER, coordinator)}/commands`, {
        method: "POST", headers: { authorization: `Bearer ${token(coordinator, commandHolder(command))}` }, body: JSON.stringify(command),
      });
      assert.equal(response.status, 200);
      return parseAuthorityReply(await response.json());
    };
    assert.equal((await legacy(enroll)).result, "accepted");
    const candidate = link(coordinator, standbyHolder);
    await candidate.command({ op: "promote", candidate: standbyHolder, expected_epoch: 1, attestation: null });
    assert.equal((await candidate.record())?.minimum_reader, undefined);
    assert.equal((await legacy({ op: "release", holder: primaryHolder, epoch: 1, evidence: "released" })).result, "accepted");
    const activate = { op: "activate", candidate: standbyHolder, applied: 0 } as const;
    assert.equal((await candidate.command(activate)).result, "accepted");
    const record = await candidate.record();
    assert.equal(record?.minimum_reader, READER_VERSION);
    for (const command of [activate, { op: "claim", holder: standbyHolder, expected_epoch: 2 },
      { op: "promote", candidate: primaryHolder, expected_epoch: 2, attestation: "The old owner stopped" }] as const) {
      assert.deepEqual(await legacy(command), { result: "refused", reason: "unsupported_reader", state: record.state });
    }
    assert.deepEqual(await candidate.record(), record);
  });

  await t.test("the rules' scripted sequences end in the same record and log", async () => {
    for (const [name, sequence] of Object.entries(scriptedSequences)) {
      const coordinator = await fresh();
      await play(coordinator, sequence.steps);
      assert.deepEqual(await link(coordinator).record(), sequence.record && { ...sequence.record, minimum_reader: READER_VERSION }, name);
      if (sequence.record === undefined) await assert.rejects(link(coordinator).log(0, 64), status(404, AuthorityRejected), name);
      else assert.deepEqual(await logDigests(coordinator), sequence.log, name);
    }
  });

  await t.test("of appends for one position sent at the same time, one is accepted and the rest are conflicts", async () => {
    const coordinator = await fresh();
    const bytes = Buffer.from("invented bytes that make each append wait on the blob store");
    await link(coordinator).putBlob(sha256(bytes), bytes);
    await play(coordinator, [[enroll, "accepted"]]);
    const files = [{ path: "attachments/a1/content", sha256: sha256(bytes), size: bytes.length }];
    const winners: Record<number, string> = {};
    for (let at = 1; at <= 20; at += 1) {
      const contenders = Array.from({ length: 6 }, (_, index) => append(at, { content: `invented entry ${at}.${index}`, files }));
      const replies = await Promise.all(contenders.map((contender) => link(coordinator).command(contender)));
      assert.deepEqual(replies.map(outcome).sort(), ["accepted", ...Array<Outcome>(5).fill("conflict")], `position ${at}`);
      winners[at] = contenders[replies.findIndex((reply) => reply.result === "accepted")]!.entry.digest;
    }
    assert.equal(await head(coordinator), 20);
    assert.deepEqual(await logDigests(coordinator), winners);
  });

  await t.test("one hundred sequential appends leave the head at 100 with no gap", async () => {
    const coordinator = await fresh();
    await play(coordinator, [[enroll, "accepted"], ...Array.from({ length: 100 }, (_, index) => [append(index + 1), "accepted"] as const)]);
    assert.equal(await head(coordinator), 100);
    assert.deepEqual((await pages(coordinator)).flat().map((logged) => logged.at), Array.from({ length: 100 }, (_, index) => index + 1));
  });

  await t.test("a repeat of an append whose reply was lost is accepted and writes nothing", async () => {
    const coordinator = await fresh();
    await play(coordinator, [[enroll, "accepted"], [append(1), "accepted"]]);
    const before = await link(coordinator).log(0, 64);
    const repeat = await link(coordinator).command(append(1));
    assert.deepEqual(repeat, { result: "accepted", state: { kind: "active", epoch: 1, holder: primaryHolder, head: 1 } });
    assert.deepEqual(await link(coordinator).log(0, 64), before);
    assert.equal(outcome(await link(coordinator).command(append(1, { content: digests[1] }))), "conflict");
  });

  await t.test("an entry that no standby could apply is refused before the log takes it: a digest that does not match its fields, or an inline batch that is not a JSON list", async () => {
    const coordinator = await fresh();
    await play(coordinator, [[enroll, "accepted"]]);
    const sound = append(1);
    const unappliable = [
      { ...sound.entry, digest: digests[1] },
      digested({ ...sound.entry, batch: { pi_seq: 1, body: { kind: "inline", json: "not json at all" } } }),
      digested({ ...sound.entry, batch: { pi_seq: 1, body: { kind: "inline", json: '{"a":"list is what a standby applies"}' } } }),
    ];
    for (const entry of unappliable) {
      await assert.rejects(link(coordinator).command({ op: "append", holder: primaryHolder, entry }), status(422, AuthorityRejected), JSON.stringify(entry.batch));
    }
    assert.equal(await head(coordinator), 0, "the log took none of them");
    await play(coordinator, [[sound, "accepted"], [{ op: "promote", candidate: standbyHolder, expected_epoch: 1, attestation: "Invented: the old host is powered off" }, "accepted"],
      [{ op: "activate", candidate: standbyHolder, applied: 1 }, "accepted"]]);
  });

  await t.test("an append naming a missing blob is refused until the blob is stored", async () => {
    const coordinator = await fresh();
    const attachment = Buffer.from("invented attachment bytes");
    const batch = Buffer.from(JSON.stringify([{ invented: "batch" }]));
    const withFile = append(1, { files: [{ path: "attachments/a1/content", sha256: sha256(attachment), size: attachment.length }] });
    const withBatch = append(2, { batch: { pi_seq: 2, body: { kind: "blob", sha256: sha256(batch), size: batch.length } } });
    await play(coordinator, [[enroll, "accepted"], [withFile, "missing_blob"]]);
    assert.equal(await head(coordinator), 0);
    await link(coordinator).putBlob(sha256(attachment), attachment);
    await play(coordinator, [[withFile, "accepted"], [withBatch, "missing_blob"]]);
    assert.equal(await head(coordinator), 1);
    await link(coordinator).putBlob(sha256(batch), batch);
    await play(coordinator, [[withBatch, "accepted"]]);
    assert.equal(await head(coordinator), 2);
  });

  await t.test("an enrollment or a checkpoint naming a manifest the blob store lacks is refused until the manifest is stored", async () => {
    const coordinator = bare();
    await play(coordinator, [[enroll, "missing_blob"]]);
    assert.equal(await link(coordinator).record(), undefined);
    await link(coordinator).putBlob(manifest, manifestBytes);
    await play(coordinator, [[enroll, "accepted"], [append(1), "accepted"], [append(2), "accepted"]]);

    const later = Buffer.from("invented backup manifest through entry 2");
    const checkpoint: AuthorityCommand = { op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: 2, manifest: sha256(later) } };
    const before = await link(coordinator).log(0, 64);
    await play(coordinator, [[checkpoint, "missing_blob"]]);
    assert.deepEqual(await link(coordinator).log(0, 64), before, "the record, the head and the log entries are unchanged");
    await link(coordinator).putBlob(sha256(later), later);
    await play(coordinator, [[checkpoint, "accepted"]]);
    assert.deepEqual(await link(coordinator).log(0, 64), { record: { ...before.record, checkpoint: { through: 2, manifest: sha256(later) } }, entries: [] });
  });

  await t.test("a 12 MiB blob round-trips and bytes that do not match their hash are refused", async () => {
    const coordinator = await fresh();
    const large = randomBytes(12 * 1024 * 1024);
    await link(coordinator).putBlob(sha256(large), large);
    const back = await link(coordinator).getBlob(sha256(large));
    assert.equal(back.byteLength, large.length);
    assert.ok(Buffer.from(back).equals(large), "the blob came back with different bytes");

    const claimed = sha256(Buffer.from("invented original"));
    await assert.rejects(link(coordinator).putBlob(claimed, Buffer.from("invented substitute")), status(422, AuthorityRejected));
    await assert.rejects(link(coordinator).getBlob(claimed), status(404, AuthorityRejected));
    const probe = (sha: string) => fetch(`${authority.url}${authorityPath(LEGACY_READER, coordinator)}/blobs/${sha}`,
      { method: "HEAD", headers: { authorization: `Bearer ${token(coordinator, primaryHolder)}` } });
    assert.equal((await probe(sha256(large))).status, 200);
    assert.equal((await probe(claimed)).status, 404);
  });

  await t.test("a command body over 1 MiB is refused and an inline batch of 256 KiB is accepted", async () => {
    const coordinator = await fresh();
    await play(coordinator, [[enroll, "accepted"]]);
    const oversized = append(1, { batch: { pi_seq: 1, body: { kind: "inline", json: batchOf(1024 * 1024) } } });
    await assert.rejects(link(coordinator).command(oversized), status(413, AuthorityRejected));
    assert.equal(await head(coordinator), 0);
    const largest = append(1, { batch: { pi_seq: 1, body: { kind: "inline", json: batchOf(256 * 1024) } } });
    await play(coordinator, [[largest, "accepted"]]);
    const [stored] = (await link(coordinator).log(0, 64)).entries;
    assert.deepEqual(stored, largest.entry);
  });

  await t.test("two coordinator ids are two objects with separate credentials and blobs", async () => {
    const first = await fresh(), second = await fresh();
    const bytes = Buffer.from("invented bytes of the first coordinator");
    await play(first, [[enroll, "accepted"], [append(1), "accepted"]]);
    await link(first).putBlob(sha256(bytes), bytes);
    assert.equal(await link(second).record(), undefined);
    await assert.rejects(link(second).getBlob(sha256(bytes)), status(404, AuthorityRejected));
    await play(second, [[{ op: "enroll", holder: standbyHolder, checkpoint: { through: 0, manifest } }, "accepted"]]);
    assert.deepEqual(await link(first).record(), { minimum_reader: READER_VERSION, state: { kind: "active", epoch: 1, holder: primaryHolder, head: 1 }, checkpoint: { through: 0, manifest } });
    const borrowed = new AuthorityClient({ url: authority.url, coordinatorId: second, token: token(first, primaryHolder) });
    await assert.rejects(borrowed.record(), status(401, AuthorityDenied));
    await assert.rejects(borrowed.command({ op: "claim", holder: primaryHolder, expected_epoch: 1 }), status(401, AuthorityDenied));
  });

  await t.test("credentials: tokens are checked, holders run only their own commands, and read-only reads only the record", async () => {
    const coordinator = readOnlyCoordinator;
    const anonymous = await fetch(`${authority.url}${authorityPath(LEGACY_READER, coordinator)}/record`);
    assert.equal(anonymous.status, 401);
    assert.equal(typeof (await anonymous.json() as { error: unknown }).error, "string");
    const wrong = new AuthorityClient({ url: authority.url, coordinatorId: coordinator, token: "invented-wrong-token" });
    await assert.rejects(wrong.record(), status(401, AuthorityDenied));

    await link(coordinator).putBlob(manifest, manifestBytes);
    await play(coordinator, [[enroll, "accepted"]]);
    await assert.rejects(link(coordinator, primaryHolder).command({ op: "claim", holder: standbyHolder, expected_epoch: 1 }), status(403, AuthorityDenied));
    await assert.rejects(link(coordinator, primaryHolder).command({ op: "activate", candidate: standbyHolder, applied: 0 }), status(403, AuthorityDenied));

    const reader = link(coordinator, null);
    assert.deepEqual(await reader.record(), await link(coordinator).record());
    await assert.rejects(reader.log(0, 64), status(403, AuthorityDenied));
    await assert.rejects(reader.command({ op: "confirm", holder: primaryHolder, epoch: 1 }), status(403, AuthorityDenied));
    await assert.rejects(reader.getBlob(digests[0]), status(403, AuthorityDenied));
    await assert.rejects(reader.putBlob(sha256(Buffer.from("x")), Buffer.from("x")), status(403, AuthorityDenied));
    assert.equal(outcome(await link(coordinator).command({ op: "confirm", holder: primaryHolder, epoch: 1 })), "accepted");
  });

  await t.test("following the log page by page returns every entry once, in order, in bounded pages", async () => {
    const coordinator = await fresh();
    await play(coordinator, [[enroll, "accepted"], ...Array.from({ length: 150 }, (_, index) => [append(index + 1), "accepted"] as const)]);
    const capped = await pages(coordinator, 1_000);
    assert.deepEqual(capped.map((page) => page.length), [64, 64, 22]);
    assert.deepEqual(capped.flat().map((logged) => logged.at), Array.from({ length: 150 }, (_, index) => index + 1));
    assert.deepEqual((await pages(coordinator, 7)).flat(), capped.flat());

    const heavy = await fresh();
    const large = (at: number) => append(at, { batch: { pi_seq: at, body: { kind: "inline", json: batchOf(900 * 1024) } } });
    await play(heavy, [[enroll, "accepted"], ...[1, 2, 3, 4, 5].map((at) => [large(at), "accepted"] as const)]);
    const sized = await pages(heavy);
    assert.ok(sized.length > 1, "five entries of 900 KiB came back in one page");
    for (const page of sized) assert.ok(JSON.stringify(page).length <= 4 * 1024 * 1024 + 64 * 1024, "a page holds more than about 4 MiB");
    assert.deepEqual(sized.flat().map((logged) => logged.at), [1, 2, 3, 4, 5]);
  });

  await t.test("malformed requests are refused with 400 and a sentence", async () => {
    const coordinator = await fresh();
    const authorization = { authorization: `Bearer ${token(coordinator, primaryHolder)}` };
    const refusal = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(`${authority.url}${path}`, { ...init, headers: { ...authorization, ...init.headers } });
      assert.equal(response.status, 400, path);
      const { error } = await response.json() as { error: unknown };
      assert.equal(typeof error, "string", path);
      return String(error);
    };
    const base = authorityPath(LEGACY_READER, coordinator);
    await refusal(`${authorityPath(READER_VERSION + 1, coordinator)}/record`);
    await refusal("/not-an-authority-path");
    await refusal(`${authorityPath(LEGACY_READER, "not-a-uuid")}/record`);
    await refusal(`${authorityPath(LEGACY_READER, "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")}/record`);
    await refusal(`${base}/blobs/not-a-digest`);
    await refusal(`${base}/log?after=-1&limit=5`);
    await refusal(`${base}/log?after=0`);
    await refusal(`${base}/log?after=0&limit=0`);
    await refusal(`${base}/log?after=0&limit=5&extra=1`);
    await refusal(`${base}/commands`, { method: "POST", body: "{ not json" });
    assert.match(await refusal(`${base}/commands`, { method: "POST", body: JSON.stringify({ op: "claim", holder: primaryHolder, expected_epoch: 1, extra: 1 }) }), /extra/);
  });

  await t.test("the record, the log and a blob survive a restart of workerd", async () => {
    const coordinator = await fresh();
    const bytes = Buffer.from("invented bytes that must outlive a restart");
    await link(coordinator).putBlob(sha256(bytes), bytes);
    await play(coordinator, [[enroll, "accepted"],
      [append(1, { files: [{ path: "feedback/latest", sha256: sha256(bytes), size: bytes.length }] }), "accepted"], [append(2), "accepted"]]);
    const record = await link(coordinator).record();
    const log = await link(coordinator).log(0, 64);
    await authority.restart();
    assert.deepEqual(await link(coordinator).record(), record);
    assert.deepEqual(await link(coordinator).log(0, 64), log);
    assert.ok(Buffer.from(await link(coordinator).getBlob(sha256(bytes))).equals(bytes));
    assert.equal(outcome(await link(coordinator).command(append(3))), "accepted");
  });
});

async function listening(server: Server | ReturnType<typeof createHttpServer>, t: TestContext): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => sockets.add(socket));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    for (const socket of sockets) socket.destroy();
  }));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address.port;
}

const clientAt = (port: number, timeoutMs?: number) => new AuthorityClient({
  url: `http://127.0.0.1:${port}`, coordinatorId: coordinatorIds[1]!, token: "invented-token", ...(timeoutMs === undefined ? {} : { timeoutMs }) });

test("the client reports a closed port as unreachable", async (t) => {
  const server = createServer();
  const port = await listening(server, t);
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(clientAt(port).record(), AuthorityUnreachable);
  await assert.rejects(clientAt(port).command(enroll), AuthorityUnreachable);
});

test("the client gives up on a port that accepts and never answers after its timeout", async (t) => {
  let connections = 0;
  const server = createServer(() => { connections += 1; });
  const port = await listening(server, t);
  const started = Date.now();
  await assert.rejects(clientAt(port, 300).command(enroll), AuthorityUnreachable);
  const waited = Date.now() - started;
  assert.ok(waited >= 290 && waited < 5_000, `the client waited ${waited} ms`);
  assert.ok(connections >= 1, "the client never connected");
});

test("the client reports a server error as unreachable and never retries", async (t) => {
  let requests = 0;
  const server = createHttpServer((_, response) => {
    requests += 1;
    response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "The invented authority is overloaded." }));
  });
  const port = await listening(server, t);
  await assert.rejects(clientAt(port).command(enroll), (error: unknown) =>
    error instanceof AuthorityUnreachable && error.message.includes("The invented authority is overloaded."));
  assert.equal(requests, 1);
});

test("the client refuses a 2xx body that is not the answer it asked for, and does not repeat the request", async (t) => {
  let requests = 0;
  const server = createHttpServer((request, response) => {
    requests += 1;
    const body = request.url?.endsWith("/record") ? "<html>Invented captive portal</html>" : JSON.stringify({ result: "accepted" });
    response.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  const port = await listening(server, t);
  await assert.rejects(clientAt(port).command(enroll), (error: unknown) => error instanceof AuthorityProtocolError && error.message.includes("state"));
  await assert.rejects(clientAt(port).record(), (error: unknown) => error instanceof AuthorityProtocolError && error.message.includes("not JSON"));
  assert.equal(requests, 2);
});

test("HTTP 507 raises AuthorityStorageFull and repeatUntilAnswered stops immediately", async (t) => {
  let requests = 0;
  const server = createHttpServer((_, response) => {
    requests += 1;
    response.writeHead(507, { "content-type": "application/json" }).end(JSON.stringify({
      error: "The failover authority database is full. Run `beep-boop failover checkpoint` to trim the replication log.",
    }));
  });
  const port = await listening(server, t);
  await assert.rejects(
    repeatUntilAnswered(() => clientAt(port).command(enroll)),
    (error: unknown) => error instanceof AuthorityStorageFull && !(error instanceof AuthorityUnreachable)
      && error.message.includes("database is full") && error.message.includes("beep-boop failover checkpoint"),
  );
  assert.equal(requests, 1);
});

test("CoordinatorAuthority returns HTTP 507 when SQLite reports the database size limit", async () => {
  const stored = JSON.stringify({ state: { kind: "active", epoch: 1, holder: primaryHolder, head: 0 }, checkpoint: { through: 0, manifest } });
  const emptyCursor = { toArray: () => [], [Symbol.iterator]: function* () {} };
  const object = new CoordinatorAuthority({
    storage: {
      sql: {
        exec(query: string) {
          if (query.startsWith("SELECT json FROM record")) return { toArray: () => [{ json: stored }], [Symbol.iterator]: function* () { yield { json: stored }; } };
          if (query.startsWith("INSERT INTO log")) throw new Error("Exceeded the maximum database size.");
          return emptyCursor;
        },
      },
      transactionSync<T>(closure: () => T) { return closure(); },
    },
  }, {
    AUTHORITY: { idFromName: () => ({ toString: () => "id" }), get: () => ({ fetch: () => Promise.reject(new Error("unused")) }) },
    BLOBS: { head: async () => ({ size: 1 }), get: async () => null, put: async () => ({ size: 1 }) },
    AUTHORITY_CREDENTIALS: "[]",
  });
  const response = await object.fetch(new Request("https://authority.internal/", {
    method: "POST",
    body: JSON.stringify({ name: "command", coordinator: coordinatorIds[1], command: append(1) }),
  }));
  assert.equal(response.status, 507);
  const body = await response.json() as { error: string };
  assert.match(body.error, /database is full/i);
  assert.match(body.error, /beep-boop failover checkpoint/);
});

test("CoordinatorAuthority deletes trimmed log rows before updating record on checkpoint", async () => {
  const stored = JSON.stringify({ state: { kind: "active", epoch: 1, holder: primaryHolder, head: 5 }, checkpoint: { through: 0, manifest } });
  const emptyCursor = { toArray: () => [], [Symbol.iterator]: function* () {} };
  let freedPages = false;
  const object = new CoordinatorAuthority({
    storage: {
      sql: {
        exec(query: string) {
          if (query.startsWith("SELECT json FROM record")) return { toArray: () => [{ json: stored }], [Symbol.iterator]: function* () { yield { json: stored }; } };
          if (query.startsWith("DELETE FROM log")) { freedPages = true; return emptyCursor; }
          if (query.startsWith("INSERT INTO record") && !freedPages) throw new Error("Exceeded the maximum database size.");
          return emptyCursor;
        },
      },
      transactionSync<T>(closure: () => T) { return closure(); },
    },
  }, {
    AUTHORITY: { idFromName: () => ({ toString: () => "id" }), get: () => ({ fetch: () => Promise.reject(new Error("unused")) }) },
    BLOBS: { head: async () => ({ size: 1 }), get: async () => null, put: async () => ({ size: 1 }) },
    AUTHORITY_CREDENTIALS: "[]",
  });
  const response = await object.fetch(new Request("https://authority.internal/", {
    method: "POST",
    body: JSON.stringify({
      name: "command",
      coordinator: coordinatorIds[1],
      command: { op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: 5, manifest } },
    }),
  }));
  assert.equal(response.status, 200);
  const reply = await response.json() as AuthorityReply;
  assert.equal(reply.result, "accepted");
  assert.equal(freedPages, true);
});

test("a full local workerd authority returns 507 without advancing head, and accepts appends again after checkpoint", { timeout: 60_000 }, async (t) => {
  const coordinator = coordinatorIds[1]!;
  const authority = await startAuthority({ context: t, grants: [{ coordinator, holder: primaryHolder }], maxDatabaseBytes: 32_768 });
  const client = new AuthorityClient({ url: authority.url, coordinatorId: coordinator, token: authority.credentials[0]!.token });
  await client.putBlob(manifest, manifestBytes);
  assert.equal(outcome(await client.command(enroll)), "accepted");

  let head = 0;
  let fullError: unknown;
  for (let at = 1; at <= 40; at += 1) {
    try {
      assert.equal(outcome(await client.command(append(at, { batch: { pi_seq: at, body: { kind: "inline", json: batchOf(2048) } } }))), "accepted");
      head = at;
    } catch (error) {
      fullError = error;
      break;
    }
  }
  assert.ok(fullError instanceof AuthorityStorageFull, `expected AuthorityStorageFull, got ${String(fullError)}`);
  assert.ok(head >= 1, "at least one entry landed before reaching the ceiling");
  assert.equal((await client.record())?.state.head, head, "the failed append rolled back without advancing head");

  const later = Buffer.from("invented checkpoint manifest after full database");
  await client.putBlob(sha256(later), later);
  assert.equal(outcome(await client.command({ op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: head, manifest: sha256(later) } })), "accepted");
  assert.equal(outcome(await client.command(append(head + 1, { batch: { pi_seq: head + 1, body: { kind: "inline", json: batchOf(2048) } } }))), "accepted");
  assert.equal((await client.record())?.state.head, head + 1);
});

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const der = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
const derSeq = (...items: Buffer[]) => der(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => der(0x31, Buffer.concat(items));
const derOid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const derBitString = (content: Buffer) => der(0x03, Buffer.concat([Buffer.from([0]), content]));

/** Ephemeral self-signed P-256 certificate valid for 127.0.0.1, with no external openssl binary. */
function loopbackTlsIdentity(): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const ecdsaSha256 = derSeq(derOid(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
  const cn = derSeq(derSet(derSeq(derOid(0x55, 0x04, 0x03), der(0x0c, Buffer.from("127.0.0.1")))));
  const validity = derSeq(der(0x17, Buffer.from("240101000000Z")), der(0x17, Buffer.from("350101000000Z")));
  const basicConstraints = derSeq(derOid(0x55, 0x1d, 0x13), der(0x01, Buffer.from([0xff])), der(0x04, derSeq(der(0x01, Buffer.from([0xff])))));
  const san = derSeq(derOid(0x55, 0x1d, 0x11), der(0x04, derSeq(der(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = derSeq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ecdsaSha256,
    cn,
    validity,
    cn,
    spki,
    der(0xa3, derSeq(basicConstraints, san)),
  );
  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, ecdsaSha256, derBitString(signature));
  const base64 = certDer.toString("base64").replace(/(.{64})/g, "$1\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
  };
}

test("the client negotiates HTTP/1.1 rather than HTTP/2 over TLS", async (t) => {
  const { key, cert } = loopbackTlsIdentity();
  const previous = getCACertificates("default");
  setDefaultCACertificates([...previous, cert]);
  t.after(() => setDefaultCACertificates(previous));

  const versions: string[] = [];
  const sockets = new Set<Socket>();
  const server = createHttp2SecureServer({ key, cert, allowHTTP1: true }, (request, response) => {
    versions.push(request.httpVersion);
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "This coordinator is not enrolled." }));
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  }));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");

  const client = new AuthorityClient({ url: `https://127.0.0.1:${address.port}`, coordinatorId: coordinatorIds[1]!, token: "invented-token" });
  assert.equal(await client.record(), undefined);
  assert.deepEqual(versions, ["1.1"]);
});

test("the client fails promptly on HTTP 101 upgrade close and includes inner errors on refused dual-stack connects", async (t) => {
  const server = createServer((socket) => {
    socket.once("data", () => {
      socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
  });
  const port = await listening(server, t);
  const started = Date.now();
  await assert.rejects(
    new AuthorityClient({ url: `http://127.0.0.1:${port}`, coordinatorId: coordinatorIds[1]!, token: "invented-token", timeoutMs: 10_000 }).record(),
    (error: unknown) => error instanceof AuthorityUnreachable && error.message.includes("closed the connection"),
  );
  assert.ok(Date.now() - started < 2_000, "HTTP 101 upgrade close must fail immediately rather than waiting for timeoutMs");

  const dead = createServer();
  const closedPort = await listening(dead, t);
  await new Promise((resolve) => dead.close(resolve));
  await assert.rejects(
    new AuthorityClient({ url: `http://localhost:${closedPort}`, coordinatorId: coordinatorIds[1]!, token: "invented-token", timeoutMs: 2_000 }).record(),
    (error: unknown) => error instanceof AuthorityUnreachable && !error.message.endsWith(": .") && error.message.includes("ECONNREFUSED"),
  );
});

test("CoordinatorAuthority trims checkpointed log rows in bounded batches across alarms without exposing trimmed rows", async () => {
  const db = new DatabaseSync(":memory:");
  let alarms = 0;
  const object = new CoordinatorAuthority({
    storage: {
      sql: {
        exec(query: string, ...bindings: (string | number | null)[]) {
          const statement = db.prepare(query);
          const rows = /^\s*SELECT\b/i.test(query)
            ? statement.all(...bindings) as Record<string, string | number | null>[]
            : (statement.run(...bindings), []);
          return {
            toArray: () => rows,
            [Symbol.iterator]: function* () { yield* rows; },
          };
        },
      },
      transactionSync<T>(closure: () => T) {
        db.exec("BEGIN");
        try {
          const result = closure();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      async setAlarm() { alarms += 1; },
    },
  }, {
    AUTHORITY: { idFromName: () => ({ toString: () => "id" }), get: () => ({ fetch: () => Promise.reject(new Error("unused")) }) },
    BLOBS: { head: async () => ({ size: 1 }), get: async () => null, put: async () => ({ size: 1 }) },
    AUTHORITY_CREDENTIALS: "[]",
    AUTHORITY_TRIM_BATCH_ROWS: "3",
  });
  const call = (body: unknown) => object.fetch(new Request("https://authority.internal/", { method: "POST", body: JSON.stringify(body) }));
  const rowCount = () => Number((db.prepare("SELECT COUNT(*) AS count FROM log").get() as { count: number }).count);

  await call({ name: "command", coordinator: coordinatorIds[1], command: enroll });
  for (let at = 1; at <= 10; at += 1) {
    const reply = await (await call({ name: "command", coordinator: coordinatorIds[1], command: append(at) })).json() as AuthorityReply;
    assert.equal(reply.result, "accepted");
  }
  assert.equal(rowCount(), 10);

  const checkpointed = await (await call({
    name: "command",
    coordinator: coordinatorIds[1],
    command: { op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: 10, manifest } },
  })).json() as AuthorityReply;
  assert.equal(checkpointed.result, "accepted");
  assert.equal(rowCount(), 7, "the checkpoint transaction deletes only one bounded batch of 3 rows");
  assert.equal(alarms, 1, "remaining stale rows schedule an alarm");

  const logPage = await (await call({ name: "log", after: 0, limit: 64 })).json() as { entries: LogEntry[] };
  assert.deepEqual(logPage.entries, [], "rows at or below checkpoint.through are hidden immediately before alarms drain");
  const repeatedOld = await (await call({ name: "command", coordinator: coordinatorIds[1], command: append(1) })).json() as AuthorityReply;
  assert.equal(outcome(repeatedOld), "conflict", "digestAt ignores rows at or below checkpoint.through before physical deletion");

  await object.alarm();
  assert.equal(rowCount(), 4);
  assert.equal(alarms, 2);
  await object.alarm();
  assert.equal(rowCount(), 1);
  assert.equal(alarms, 3);
  await object.alarm();
  assert.equal(rowCount(), 0);
  assert.equal(alarms, 3, "no further alarm is scheduled once all stale rows are gone");

  for (let at = 11; at <= 15; at += 1) {
    const reply = await (await call({ name: "command", coordinator: coordinatorIds[1], command: append(at) })).json() as AuthorityReply;
    assert.equal(reply.result, "accepted");
  }
  const failingAlarmObject = new CoordinatorAuthority({
    storage: {
      sql: {
        exec(query: string, ...bindings: (string | number | null)[]) {
          const statement = db.prepare(query);
          const rows = /^\s*SELECT\b/i.test(query)
            ? statement.all(...bindings) as Record<string, string | number | null>[]
            : (statement.run(...bindings), []);
          return {
            toArray: () => rows,
            [Symbol.iterator]: function* () { yield* rows; },
          };
        },
      },
      transactionSync<T>(closure: () => T) {
        db.exec("BEGIN");
        try {
          const result = closure();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      async setAlarm() { throw new Error("Exceeded the maximum database size."); },
    },
  }, {
    AUTHORITY: { idFromName: () => ({ toString: () => "id" }), get: () => ({ fetch: () => Promise.reject(new Error("unused")) }) },
    BLOBS: { head: async () => ({ size: 1 }), get: async () => null, put: async () => ({ size: 1 }) },
    AUTHORITY_CREDENTIALS: "[]",
    AUTHORITY_TRIM_BATCH_ROWS: "2",
  });
  const afterAlarmError = await failingAlarmObject.fetch(new Request("https://authority.internal/", {
    method: "POST",
    body: JSON.stringify({
      name: "command",
      coordinator: coordinatorIds[1],
      command: { op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: 15, manifest } },
    }),
  }));
  assert.equal(afterAlarmError.status, 200, "a post-commit setAlarm failure must not turn a committed checkpoint into an error");
  assert.equal((await afterAlarmError.json() as AuthorityReply).result, "accepted");
  db.close();
});

test("CoordinatorAuthority append catch-up trim returns 503 while stale rows remain, 200 once space frees, and 507 when no stale rows remain", async () => {
  const db = new DatabaseSync(":memory:");
  const rowCount = () => Number((db.prepare("SELECT COUNT(*) AS count FROM log").get() as { count: number }).count);
  let enforceCap = false;
  let extraBytes = 0;
  let alarms = 0;
  const object = new CoordinatorAuthority({
    storage: {
      sql: {
        exec(query: string, ...bindings: (string | number | null)[]) {
          const statement = db.prepare(query);
          const rows = /^\s*SELECT\b/i.test(query)
            ? statement.all(...bindings) as Record<string, string | number | null>[]
            : (statement.run(...bindings), []);
          return {
            toArray: () => rows,
            [Symbol.iterator]: function* () { yield* rows; },
          };
        },
        get databaseSize() {
          return enforceCap ? rowCount() * 1_000 + extraBytes : 1_000;
        },
      },
      transactionSync<T>(closure: () => T) {
        db.exec("BEGIN");
        try {
          const result = closure();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      async setAlarm() { alarms += 1; },
    },
  }, {
    AUTHORITY: { idFromName: () => ({ toString: () => "id" }), get: () => ({ fetch: () => Promise.reject(new Error("unused")) }) },
    BLOBS: { head: async () => ({ size: 1 }), get: async () => null, put: async () => ({ size: 1 }) },
    AUTHORITY_CREDENTIALS: "[]",
    AUTHORITY_MAX_DATABASE_BYTES: "4000",
    AUTHORITY_TRIM_BATCH_ROWS: "2",
  });
  const call = (body: unknown) => object.fetch(new Request("https://authority.internal/", { method: "POST", body: JSON.stringify(body) }));

  await call({ name: "command", coordinator: coordinatorIds[1], command: enroll });
  for (let at = 1; at <= 14; at += 1) {
    assert.equal(((await (await call({ name: "command", coordinator: coordinatorIds[1], command: append(at) })).json()) as AuthorityReply).result, "accepted");
  }
  enforceCap = true;

  // Checkpoint trims 1 batch (2 rows -> 12 stale rows remain) and schedules alarm #1.
  const checkpointed = await call({
    name: "command",
    coordinator: coordinatorIds[1],
    command: { op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: 14, manifest } },
  });
  assert.equal(checkpointed.status, 200);
  assert.equal(rowCount(), 12);
  assert.equal(alarms, 1);

  // Branch (a): append catch-up trims 4 batches (8 rows -> 4 stale rows still remain), retry exceeds 4000 -> HTTP 503 + alarm #2.
  const draining = await call({ name: "command", coordinator: coordinatorIds[1], command: append(15) });
  assert.equal(draining.status, 503);
  assert.equal(rowCount(), 4);
  assert.equal(alarms, 2);

  // Branch (b): next append catch-up trims the remaining 4 stale rows -> retry succeeds with HTTP 200.
  const unblocked = await call({ name: "command", coordinator: coordinatorIds[1], command: append(15) });
  assert.equal(unblocked.status, 200);
  assert.equal(((await unblocked.json()) as AuthorityReply).result, "accepted");
  assert.equal(rowCount(), 1);

  // Branch (c): when catch-up drains all remaining stale rows (`moreToTrim === false`) and space is still full -> HTTP 507.
  for (let at = 16; at <= 18; at += 1) {
    assert.equal(((await (await call({ name: "command", coordinator: coordinatorIds[1], command: append(at) })).json()) as AuthorityReply).result, "accepted");
  }
  const secondCheckpoint = await call({
    name: "command",
    coordinator: coordinatorIds[1],
    command: { op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: 18, manifest } },
  });
  assert.equal(secondCheckpoint.status, 200);
  assert.equal(rowCount(), 2, "two stale rows remain after checkpoint batch");
  extraBytes = 4_000;
  const stillFull = await call({ name: "command", coordinator: coordinatorIds[1], command: append(19) });
  assert.equal(stillFull.status, 507);
  assert.equal(rowCount(), 0, "all stale rows were drained before returning 507");
  db.close();
});

test("batched checkpoint trim on local workerd drains via alarms without returning 507 and reclaims full capacity", { timeout: 60_000 }, async (t) => {
  const coordinator = coordinatorIds[1]!;
  const authority = await startAuthority({
    context: t,
    grants: [{ coordinator, holder: primaryHolder }],
    maxDatabaseBytes: 65_536,
    trimBatchRows: 1,
  });
  const client = new AuthorityClient({ url: authority.url, coordinatorId: coordinator, token: authority.credentials[0]!.token });
  await client.putBlob(manifest, manifestBytes);
  assert.equal(outcome(await client.command(enroll)), "accepted");

  let head = 0;
  for (let at = 1; at <= 120; at += 1) {
    try {
      assert.equal(outcome(await client.command(append(at, { batch: { pi_seq: at, body: { kind: "inline", json: batchOf(1024) } } }))), "accepted");
      head = at;
    } catch (error) {
      assert.ok(error instanceof AuthorityStorageFull, String(error));
      break;
    }
  }
  assert.ok(head >= 15, `expected many batches before full, got ${head}`);

  const later = Buffer.from("invented checkpoint manifest for batched trim");
  await client.putBlob(sha256(later), later);
  assert.equal(outcome(await client.command({ op: "checkpoint", holder: primaryHolder, epoch: 1, record: { through: head, manifest: sha256(later) } })), "accepted");
  assert.deepEqual((await client.log(0, 64)).entries, [], "log is empty immediately after checkpoint");
  assert.equal((await client.record())?.checkpoint.through, head, "record answers immediately after checkpoint");

  // While alarms drain remaining stale rows, appends either succeed or receive retryable HTTP 503 (never final 507).
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      assert.equal(outcome(await client.command(append(head + 1, { batch: { pi_seq: head + 1, body: { kind: "inline", json: batchOf(16_384) } } }))), "accepted");
      break;
    } catch (error) {
      assert.ok(error instanceof AuthorityUnreachable && error.status === 503, `expected 503 while alarms drain, got ${String(error)}`);
      assert.ok(Date.now() < deadline, "alarms did not finish reclaiming space within 15s");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  for (let offset = 2; offset <= Math.min(head, 15); offset += 1) {
    assert.equal(outcome(await client.command(append(head + offset, { batch: { pi_seq: head + offset, body: { kind: "inline", json: batchOf(1024) } } }))), "accepted");
  }
  assert.equal((await client.log(0, 64)).entries[0]?.at, head + 1);
});
