import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AnswerAccess } from "../../src/coding/answers.js";
import { codingDigest } from "../../src/coding/records.js";

type Subject = Parameters<AnswerAccess["prepare"]>[0];
type Challenge = NonNullable<Awaited<ReturnType<AnswerAccess["prepare"]>>>;
type Target = NonNullable<ReturnType<AnswerAccess["currentTarget"]>>;
export type Resolution = NonNullable<Awaited<ReturnType<AnswerAccess["inspect"]>>>;
export type Command = { type: "bind"; expected: Subject; target: Target; now: number } | { type: "prepare"; subject: Subject } |
  { type: "apply"; frame: Challenge; loseReply: boolean };
export type Response = { type: "ready"; receiverBoot: string } | { type: "prepared"; challenge: Challenge } |
  { type: "consumed" | "refused" | "bound" };

const receiverBoot = randomUUID();
const unspent = new Map<string, { challenge: Challenge; until: number }>();
let question: Extract<Command, { type: "bind" }> | undefined;
let consumed = false;

function receive(command: Command): Response {
  if (command.type === "bind") {
    assert.ok(!question && command.target.receiverBoot === receiverBoot);
    question = command;
    return { type: "bound" };
  }
  assert.ok(question);
  const { expected, target, now } = question;
  if (command.type === "prepare") {
    if (consumed || unspent.size >= 2 || !isDeepStrictEqual(expected, command.subject)) return { type: "refused" };
    const challenge = { subject: expected, receiverBoot, channelId: target.channelId, grantDigest: codingDigest(target),
      nonce: randomUUID(), expiresAt: now + 5_000 };
    unspent.set(challenge.nonce, { challenge, until: performance.now() + 5_000 });
    return { type: "prepared", challenge };
  }
  const { frame } = command;
  const issued = unspent.get(frame.nonce);
  if (consumed || !issued || performance.now() >= issued.until || !isDeepStrictEqual(frame, issued.challenge)) return { type: "refused" };
  unspent.delete(frame.nonce);
  consumed = true;
  unspent.clear();
  const resolution: Resolution = { subject: expected, challengeDigest: codingDigest(frame), resolutionRef: codingDigest(randomUUID()) };
  appendFileSync("consumed.jsonl", JSON.stringify(resolution) + "\n", { flush: true });
  if (command.loseReply) process.kill(process.pid, "SIGKILL");
  return { type: "consumed" };
}

process.on("message", ({ id, command }: { id: number; command: Command }) => {
  process.send?.({ id, response: receive(command) });
});
process.send?.({ id: 0, response: { type: "ready", receiverBoot } });
