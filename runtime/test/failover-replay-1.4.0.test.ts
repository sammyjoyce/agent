import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { openReplicatedStorage } from "../src/failover/replicated-storage.js";
import { logEntryDigest } from "../src/failover/log-entry.js";
import { appliedPosition, lastPiSequence } from "../src/failover/state-directory.js";
import { APPLICATION_VERSION, LEGACY_APPLICATION_VERSION } from "../src/generated/failover-operator.js";
import type { LogEntry } from "../src/generated/LogEntry.js";
import { authorities, enroll, follow, logEntries, migrateStorage, openPi, openScoped, OWNER, restoredDirectory, retainedFiles, stateDirectory, tables, type TestAuthority } from "./fixtures/failover-state.js";

const context = BACKGROUND_CONTEXT;
type Writer = "1.4.0" | "1.7.0";
const fixture = (writer: Writer) => new URL(`../../test/fixtures/failover-log-${writer}/`, import.meta.url);
const fixtureJson = async (writer: Writer, name: string): Promise<unknown> => JSON.parse(await readFile(new URL(name, fixture(writer)), "utf8"));

async function writtenBy(writer: Writer, link: TestAuthority): Promise<LogEntry[]> {
  const entries = (await readFile(new URL("log.jsonl", fixture(writer)), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as LogEntry);
  for (const name of await readdir(new URL("blobs/", fixture(writer)))) await link.putBlob(name, await readFile(new URL(`blobs/${name}`, fixture(writer))));
  for (const entry of entries) assert.equal((await link.command({ op: "append", holder: OWNER, entry })).result, "accepted");
  return entries;
}

async function upgradedOwnerTables(t: TestContext, writer: Writer): Promise<Record<string, string[]>> {
  const directory = await restoredDirectory(t, await fixtureJson(writer, "owner-tables.json") as Record<string, string[]>);
  await migrateStorage(directory);
  return tables(directory);
}

for (const [name, connect] of Object.entries(authorities)) {
  for (const writer of ["1.4.0", "1.7.0"] as const) test(`${name}: a log that Pi Durable ${writer} wrote replays on 1.10.0 to the tables its upgraded owner holds, and an owner continues it`, async (t) => {
    const link = await connect(), epoch = await enroll(link);
    const written = await writtenBy(writer, link);
    assert.ok(written.every((entry) => entry.versions.application === LEGACY_APPLICATION_VERSION && entry.versions.pi_durable === writer && entry.versions.chord === writer));
    const ownerTables = await upgradedOwnerTables(t, writer), ownerFiles = await fixtureJson(writer, "owner-files.json");
    assert.deepEqual(ownerTables.durable_schema, ['{"singleton":1,"version":3}']);
    assert.ok(ownerTables.tasks?.some((row) => (JSON.parse(row) as { kind: string }).kind === "pi.tool"), "the upgraded owner holds a task kind as plain text");

    const upgraded = await stateDirectory(t);
    assert.equal(await follow(upgraded, link), written.length);
    assert.deepEqual(tables(upgraded), ownerTables, `a standby replays every ${writer} entry to the rows the ${writer} owner holds once Pi Durable 1.10.0 opened its database`);
    assert.deepEqual(await retainedFiles(upgraded), ownerFiles);

    const directory = await stateDirectory(t);
    const { storage, log } = await openReplicatedStorage({ database: await openScoped(directory), link, holder: OWNER, epoch, stateDirectory: directory, onFenced: () => {} });
    assert.equal(log.head, written.length, `the owner caught up with the ${writer} log before Pi opened`);
    assert.deepEqual(tables(directory), ownerTables);
    const { harness, root, faux } = await openPi(storage);
    faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Invented: water the beds at dawn.")));
    const watering = await root.submit({ type: "input", content: "Water the garden.", requestId: "request-water" }, context);
    await watering.wait(context);
    await harness.close(context);

    const continued = (await logEntries(link)).slice(written.length);
    assert.ok(continued.length > 0 && continued.every((entry) => entry.versions.application === APPLICATION_VERSION && entry.versions.pi_durable === "1.10.0"), "the owner continued the log on Pi Durable 1.10.0");
    const head = (await link.record())?.state.head;
    assert.equal(await follow(upgraded, link), head);
    assert.deepEqual(tables(upgraded), tables(directory), `a standby that replayed the ${writer} entries follows the 1.10.0 ones`);
    const joined = await stateDirectory(t);
    assert.equal(await follow(joined, link), head);
    assert.deepEqual(tables(joined), tables(directory), "a standby replays the whole mixed log");
    assert.equal(appliedPosition(joined), head);
    assert.equal(lastPiSequence(joined), (await logEntries(link)).findLast((entry) => entry.batch !== null)?.batch?.pi_seq,
      "promotion finds the Pi sequence of the last logged batch");
  });

  test(`${name}: a mixed 1.4.0, 1.5.2, 1.6.0, and 1.7.0 log replays on 1.10.0 and continues on 1.10.0`, async (t) => {
    const seed = await connect(), seedEpoch = await enroll(seed);
    const written = await writtenBy("1.4.0", seed);
    const seedDirectory = await stateDirectory(t);
    const seeded = await openReplicatedStorage({ database: await openScoped(seedDirectory), link: seed, holder: OWNER, epoch: seedEpoch, stateDirectory: seedDirectory, onFenced: () => {} });
    const seedPi = await openPi(seeded.storage);
    seedPi.faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Invented: prune the vines at dusk.")));
    await (await seedPi.root.submit({ type: "input", content: "Prune the vines.", requestId: "request-prune" }, context)).wait(context);
    const afterPrune = (await logEntries(seed)).length;
    seedPi.faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Invented: stake the peas at noon.")));
    await (await seedPi.root.submit({ type: "input", content: "Stake the peas.", requestId: "request-stake" }, context)).wait(context);
    const afterStake = (await logEntries(seed)).length;
    seedPi.faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Invented: thin the carrots after rain.")));
    await (await seedPi.root.submit({ type: "input", content: "Thin the carrots.", requestId: "request-thin" }, context)).wait(context);
    await seedPi.harness.close(context);
    const seedEntries = await logEntries(seed);
    const restamp = (entries: readonly LogEntry[], version: string) => entries.map(({ digest: _, ...rest }) => {
      const entry = { ...rest, versions: { application: LEGACY_APPLICATION_VERSION, pi_durable: version, chord: version } };
      return { ...entry, digest: logEntryDigest(entry) };
    });
    const middle152 = restamp(seedEntries.slice(written.length, afterPrune), "1.5.2");
    const middle160 = restamp(seedEntries.slice(afterPrune, afterStake), "1.6.0");
    const middle170 = restamp(seedEntries.slice(afterStake), "1.7.0");
    assert.ok(middle152.length > 0 && middle160.length > 0 && middle170.length > 0);

    const link = await connect(), epoch = await enroll(link);
    await writtenBy("1.4.0", link);
    for (const entry of [...middle152, ...middle160, ...middle170]) {
      for (const file of entry.files) await link.putBlob(file.sha256, await seed.getBlob(file.sha256));
      if (entry.batch?.body.kind === "blob") await link.putBlob(entry.batch.body.sha256, await seed.getBlob(entry.batch.body.sha256));
      assert.equal((await link.command({ op: "append", holder: OWNER, entry })).result, "accepted");
    }

    const upgraded = await stateDirectory(t);
    assert.equal(await follow(upgraded, link), seedEntries.length);
    assert.deepEqual(tables(upgraded), tables(seedDirectory), "a 1.10.0 standby replays 1.4.0, 1.5.2, 1.6.0, and 1.7.0 entries");

    const directory = await stateDirectory(t);
    const { storage, log } = await openReplicatedStorage({ database: await openScoped(directory), link, holder: OWNER, epoch, stateDirectory: directory, onFenced: () => {} });
    assert.equal(log.head, seedEntries.length, "the 1.10.0 owner caught up with 1.4.0, 1.5.2, 1.6.0, and 1.7.0 entries before Pi opened");
    const { harness, root, faux } = await openPi(storage);
    faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("Invented: mulch the beds before frost.")));
    await (await root.submit({ type: "input", content: "Mulch the beds.", requestId: "request-mulch" }, context)).wait(context);
    await harness.close(context);

    const continued = (await logEntries(link)).slice(seedEntries.length);
    assert.ok(continued.length > 0 && continued.every((entry) => entry.versions.pi_durable === "1.10.0"), "the owner continued the log on Pi Durable 1.10.0");
    const head = (await link.record())?.state.head;
    assert.equal(await follow(upgraded, link), head);
    assert.deepEqual(tables(upgraded), tables(directory));
    const joined = await stateDirectory(t);
    assert.equal(await follow(joined, link), head);
    assert.deepEqual(tables(joined), tables(directory), "a standby replays the whole 1.4.0, 1.5.2, 1.6.0, 1.7.0, and 1.10.0 log");
    assert.equal(appliedPosition(joined), head);
  });
}
