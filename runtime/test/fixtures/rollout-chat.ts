import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeEventKind } from "../../src/generated/RuntimeEventKind.js";
import { sessionPath } from "./failover-state.js";
import { admissions, answers, type CoordinatorHost, type FailoverWorld } from "./failover-world.js";

type Turn = { id: string; input: string; answer: string; entry: string };

function completed(events: RuntimeEventKind[], id: string) {
  const receipts = events.flatMap(event => event.type === "input_accepted" && event.input_id === id && event.work?.type === "completed"
    ? [event.work.answer_entry_id] : []);
  const [entry] = receipts;
  assert.ok(entry && receipts.length === 1, JSON.stringify(events));
  return entry;
}

function unavailable(error: unknown) {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED");
}

/** One outstanding input, including across transport retries. A redirect drains the old socket but not the sender. */
export class ChatLoad {
  private readonly turns: Turn[] = [];
  private readonly timings: number[] = [];
  private readonly gaps: number[] = [];
  private target: CoordinatorHost;
  private stopped = false;
  private readonly running: Promise<void>;
  private misses = 0;
  private cwd?: string;

  constructor(private readonly world: FailoverWorld) {
    this.target = world.owner;
    this.running = this.run();
    this.running.catch(() => {});
  }

  async progress(count: number) {
    const goal = this.turns.length + count;
    await Promise.race([this.running, this.world.until(async () => this.turns.length >= goal || this.stopped, "legacy chat", undefined, 60_000)]);
  }

  async redirect(target: CoordinatorHost) {
    const before = this.misses;
    this.target = target;
    await Promise.race([this.running, this.world.until(async () => this.misses > before || this.stopped, "retry at handover", undefined, 60_000)]);
  }

  async stop() {
    this.stopped = true;
    await this.running;
  }

  async legacy(cwd: string) {
    this.cwd = cwd;
    await this.progress(5);
  }

  private async run() {
    while (!this.stopped) {
      const id = randomUUID(), input = "question-" + id, answer = "answer-" + id;
      await this.world.script(input, [{ text: answer }]);
      const started = performance.now(), before = this.misses;
      for (;;) {
        const host = this.target;
        const context = { instructions: "Brief answers.", origin_host_id: null, cwd: this.cwd ?? host.home, hosts: [] };
        const command = { type: "main_input", input_id: id, input, mode: "follow_up", context } as const;
        const attempt = performance.now();
        if (!this.turns.length) {
          const lost = new Error("Client disconnected before the answer");
          const received: RuntimeEventKind[] = [];
          await assert.rejects(this.world.request(host, command, event => {
            received.push(event);
            if (event.type === "input_accepted" && event.work?.type === "completed") throw lost;
          }), error => error === lost);
          assert.equal(admissions(received, id), 1);
          assert.deepEqual(answers(received), []);
          const first = { id, input, answer, entry: completed(received, id) };
          await this.replay(host, first);
          this.turns.push(first);
          break;
        }
        const events = await this.world.request(host, command).catch((error: unknown) => {
          if (!unavailable(error)) throw error;
          this.misses++;
        });
        if (events) {
          this.timings.push(performance.now() - attempt);
          assert.equal(admissions(events, id), 1, JSON.stringify(events));
          assert.deepEqual(answers(events), [answer]);
          this.turns.push({ id, input, answer, entry: completed(events, id) });
          if (this.misses > before) this.gaps.push(attempt - started);
          break;
        }
        if (this.stopped) return;
        await delay(50);
      }
      await delay(100);
    }
  }

  async replay(host: CoordinatorHost, turn = this.turns[0]) {
    assert.ok(turn);
    const events = await this.world.send(host, turn.input, { id: turn.id });
    assert.equal(admissions(events, turn.id), 0);
    assert.equal(completed(events, turn.id), turn.entry);
  }

  async replayAll() {
    for (const turn of this.turns) await this.replay(this.target, turn);
  }

  async verify() {
    for (const host of [this.world.owner, this.world.standby]) {
      using database = new DatabaseSync(sessionPath(host.state), { readOnly: true });
      const rows = database.prepare(`SELECT s.status, json_extract(user.record, '$.model[0].content') AS input,
          CAST(reply.id AS TEXT) AS entry, json_extract(reply.record, '$.model[0].content[0].text') AS answer
        FROM submissions s
        LEFT JOIN entries user ON user.id = json_extract(s.record, '$.entry')
        LEFT JOIN entries reply ON reply.id = json_extract(s.record, '$.answer')
        WHERE request_id = ?`);
      for (const { id, ...expected } of this.turns) {
        assert.deepEqual(rows.all(id).map(row => ({ ...row })), [{ status: "done", ...expected }], id);
      }
      const entries = database.prepare("SELECT COUNT(*) AS n FROM entries WHERE json_extract(record, '$.kind') = ?");
      assert.equal(entries.get("pi.user")?.n, this.turns.length);
      assert.equal(entries.get("pi.assistant")?.n, this.turns.length);
    }
    const requests = (await readFile(this.world.queue + ".requests", "utf8")).trim().split("\n").map(line => {
      const row: unknown = JSON.parse(line);
      assert.ok(row && typeof row === "object" && "key" in row);
      return row.key;
    });
    assert.deepEqual(requests, this.turns.map(turn => turn.input));
    assert.equal(this.gaps.length, 4);
    assert.ok(this.timings.length >= 30);
    const sorted = this.timings.toSorted((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
    assert.ok(p95);
    return { turns: this.turns.length, timings: this.timings, p95, gaps: this.gaps, misses: this.misses };
  }
}
