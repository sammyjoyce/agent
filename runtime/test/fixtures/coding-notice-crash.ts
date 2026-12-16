import { parseCoding } from "../../src/coding/records.js";
import { offerCodingNotice } from "../../src/coding/notices.js";
import { FakeClock } from "./background-runtime.js";
import { openCoding } from "./coding-runtime.js";

const [directory, who, question, boundary] = process.argv.slice(2);
if (!directory || !who || !question || (boundary !== "episode" && boundary !== "notice")) throw new Error("Missing notice fixture");
const audience = parseCoding("audience", JSON.parse(who)), offer = parseCoding("offer", JSON.parse(question));
const app = await openCoding(directory, new FakeClock(Date.now()));
const access = { authority: app.authority, current: () => audience, currentOffer: () => offer };
app.session.observeCommits({ advance({ changes }) {
  if (changes.some(change => boundary === "episode" ? change.type === "document" && change.record.kind === "agent.coding.assignment.records"
    : change.type === "entry" && change.value.kind === "agent.user_notice")) process.kill(process.pid, "SIGKILL");
}, end() {} });
await offerCodingNotice(app.tasks, access, offer);
throw new Error("Notice boundary was not reached");
