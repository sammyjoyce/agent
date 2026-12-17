import { readFileSync } from "node:fs";
import type { SourceRead } from "../../src/generated/SourceRead.js";
import { UserNoticeEntry } from "../../src/transcript.js";
import { openScheduled } from "./scheduled-runtime.js";

const directory = process.argv[2];
if (!directory) throw new Error("Missing isolated session directory");
const { batch, expected_checkpoint, reviews }: SourceRead = JSON.parse(readFileSync(0, "utf8"));
const app = await openScheduled(directory);
app.session.observeCommits({
  advance({ changes }) {
    if (changes.some(change => change.type === "entry" && UserNoticeEntry.is(change.value))) process.kill(process.pid, "SIGKILL");
  },
  end() {},
});
await app.sources.admitPoll(batch, expected_checkpoint, undefined, reviews);
throw new Error("Main did not publish a notice");
