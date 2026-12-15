import { writeSync } from "node:fs";
import { recordCodingFact } from "../../src/coding/facts.js";
import { codingKind, parseCoding } from "../../src/coding/records.js";
import { fact, openCoding, request } from "./coding-runtime.js";

const directory = process.argv[2], boundary = process.argv[3];
if (!directory || (boundary !== "seed" && boundary !== "wake")) throw new Error("Missing crash boundary");
const app = await openCoding(directory);
let created = 0;
app.session.observeCommits({ advance({ changes }) {
  for (const change of changes) {
    if (change.type !== "task" || change.value.kind !== codingKind) continue;
    const state = change.value.state;
    if (state.status === "pending") created++;
    if ((boundary === "seed" && created === 2) || (boundary === "wake" && state.status === "running" && state.wake?.reason === "signal")) {
      writeSync(1, boundary);
      process.kill(process.pid, "SIGKILL");
    }
  }
}, end() {} });
const parent = await app.parent(await app.admit(request("batch", "first", "second", "third", "fourth")));
if (boundary === "wake") {
  const first = parent.assignments[0];
  if (!first) throw new Error("Missing first assignment");
  const supervisor = await app.parked(first.id);
  const { assignmentId } = parseCoding("input", supervisor.input);
  await recordCodingFact(app.session, fact(assignmentId, 1));
}
await new Promise<void>(() => process.stdin.resume());
