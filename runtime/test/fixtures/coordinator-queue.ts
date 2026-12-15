import assert from "node:assert/strict";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ModelStep } from "./coordinator-runtime.js";

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }

function withQueueWriterLock<T>(path: string, use: (queue: Record<string, unknown>) => T): T {
  using lock = new DatabaseSync(path + ".lock", { timeout: 5_000 });
  lock.exec("BEGIN IMMEDIATE");
  const queue: unknown = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(object(queue));
  return use(queue);
}

function publish(path: string, queue: Record<string, unknown>) {
  writeFileSync(path + ".next", JSON.stringify(queue));
  renameSync(path + ".next", path);
}

export function modelScript(path: string) {
  return async (key: string, steps: ModelStep[]) => withQueueWriterLock(path, (queue) => {
    queue[key] = steps;
    publish(path, queue);
  });
}

export function takeModelStep(path: string, text: string, body: unknown) {
  return withQueueWriterLock(path, (queue) => {
    const key = Object.keys(queue).find((key) => text.includes(key)); assert.ok(key, `Unexpected synthetic input: ${text}`);
    const steps = queue[key]; assert.ok(Array.isArray(steps) && steps.length > 0);
    const step: unknown = steps.shift(); assert.ok(object(step));
    publish(path, queue);
    appendFileSync(path + ".requests", JSON.stringify({ key, body }) + "\n");
    return step;
  });
}
