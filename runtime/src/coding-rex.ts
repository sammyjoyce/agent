import { Effect, Layer, Option, Queue, Schema } from "effect";
import type { AnomalyPage } from "./generated/AnomalyPage.js";
import type { Invalidation } from "./generated/Invalidation.js";
import type { ObservationUpdate } from "./generated/ObservationUpdate.js";
import { SessionDescribeBlockResult, TerminalBlobReadResult, TerminalFormatResult, TerminalProcessResult } from "./vendor/rex-sdk/src/generated/rex-wire-schemas.js";
import { rexConfigLayerFromOptions } from "./vendor/rex-sdk/src/rex-config.js";
import { RexEventsLost } from "./vendor/rex-sdk/src/rex-errors.js";
import { RexControl, rexControlLayerWithoutDependencies } from "./vendor/rex-sdk/src/rex-control.js";
import { decodeRexEvent, takeRexEvent, type RexEvent } from "./vendor/rex-sdk/src/rex-events.js";

const status = Schema.decodeUnknownEffect(Schema.Struct({ host_id: Schema.String, instance_id: Schema.String }));
const attached = Schema.decodeUnknownEffect(Schema.Struct({ view: Schema.Struct({ session_id: Schema.String }) }));
const describe = Schema.decodeUnknownEffect(SessionDescribeBlockResult);
const terminal = Schema.decodeUnknownEffect(TerminalProcessResult);
const format = Schema.decodeUnknownEffect(TerminalFormatResult);
const blob = Schema.decodeUnknownEffect(TerminalBlobReadResult);
const wireBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2;

function redacted(data: string, start: number, total: number, limit: number, eof: boolean, blob_id?: number) {
  const end = start + Buffer.byteLength(data);
  if (!Number.isInteger(total) || total < 0 || total > 0xffff_ffff || data.includes("\ufffd") || end > total || end - start > limit ||
      eof !== (end === total) || (!eof && end === start)) return;
  const lines = data.split("\n"), line_breaks = lines.length - 1;
  if (!lines.at(-1)) lines.pop();
  const first = Math.max(0, lines.length - 8);
  const tail: AnomalyPage["tail"] = lines.slice(first).map((line, index) => {
    if ((start > 0 && first + index === 0) || first + index === line_breaks) return "partial";
    if (/^error\b/iu.test(line)) return "error";
    if (/^warn(?:ing)?\b/iu.test(line)) return "warning";
    return "redacted";
  });
  const page: AnomalyPage = { start, end, total, line_breaks, tail };
  return { type: "anomaly", page, ...(blob_id !== undefined && { blob_id }) } as const;
}

function emit(message: ObservationUpdate | number): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function invalidation(event: RexEvent, session: string, window: string, block: string): Invalidation | undefined {
  if (event._tag === "ServerEvent") {
    if (event.type === "event_dropped") return "gap";
    if (event.type === "session_destroyed" && event.payload.sessionId === session) return "placement";
  } else if (event._tag === "UnknownEvent") {
    if (Option.getOrUndefined(event.sessionId) === session) return "gap";
  } else if (event.sessionId === session) {
    if (event._tag === "SessionEvent") {
      if ((event.type === "block_closed" || event.type === "block_owner_changed") && event.payload.blockId === block ||
          event.type === "window_closed" && event.payload.windowId === window) return "placement";
      if (event.type === "session_view_changed" || event.type === "creator_changed") return "changed";
    } else if (event.blockId === block && (event.name === "child_exited" || event.name === "process_changed")) return "changed";
  }
  return undefined;
}

const read = Effect.fn("Coding.read")(function* (host: string, instance: string, ids: readonly string[]) {
  const control = yield* RexControl;
  const events = yield* control.subscribe;
  const connection = yield* control.connection;
  // The SDK can redial for an unrelated request. A watch cannot continue on that connection.
  const request = Effect.fn("Coding.request")(function* (method: "server.status" | "session.attach" |
    "session.describe_block" | "com.superlogical.terminal.process" | "com.superlogical.terminal.format" |
    "com.superlogical.terminal.blob_read", payload: Schema.Json) {
    if (events.state._tag !== "Open" || (yield* control.connection).generation !== connection.generation) {
      return yield* new RexEventsLost("connection_ended");
    }
    return yield* control.request(method, payload);
  });
  const current = Effect.gen(function* () {
    const server = yield* status((yield* request("server.status", {})).payload);
    return server.host_id === host && server.instance_id === instance &&
      (yield* control.connection).generation === connection.generation;
  });
  if (!(yield* current)) return "endpoint";
  if (ids.length === 0) { emit(connection.apiRevision); return; }
  const [session, window, block, budget, from, continuation] = ids;
  if (!session || !window || !block || ![3, 5, 6].includes(ids.length)) return "placement";
  const target = { session_id: session, block_id: block };
  const attachment = yield* request("session.attach", { session_id: session });
  if ((yield* attached(attachment.payload)).view.session_id !== session) return "placement";
  const placed = Effect.gen(function* () {
    const result = yield* describe((yield* request("session.describe_block", target)).payload);
    const pane = result.block;
    return pane.blockId === block && pane.placement === "placed" && Option.getOrUndefined(pane.windowId) === window &&
      Option.getOrUndefined(pane.hostId) === host && Option.getOrUndefined(pane.creatorName) === "com.superlogical.terminal";
  });
  if (!(yield* placed)) return "placement";
  const view = yield* Effect.gen(function* () {
    if (budget === undefined) {
      const state = yield* terminal((yield* request("com.superlogical.terminal.process", { ...target, args: {} })).payload);
      const live = Option.getOrUndefined(state.foreground) ?? Option.getOrUndefined(state.child);
      return { type: "snapshot", process: live && live.pid > 0
        ? { type: "running", pid: live.pid }
        : Option.isSome(state.lastExit) ? { type: "exited", exit_code: state.lastExit.value.exitCode } : { type: "unknown" } } satisfies ObservationUpdate;
    }
    const limit = Number(budget), offset = from === "tail" ? null : Number(from);
    if (!Number.isInteger(limit) || limit < 16 || limit > 4096 ||
        (offset !== null && (!Number.isInteger(offset) || offset < 0 || offset > 0xffff_ffff))) return;
    let start: number, id: number, total: number | undefined;
    if (continuation === undefined) {
      const args = { format: "text", max_bytes: 16 };
      const first = yield* format((yield* request("com.superlogical.terminal.format", { ...target, args })).payload);
      total = Option.getOrUndefined(first.total) ?? (first.content === "" ? 0 : undefined);
      if (total === undefined || !Number.isInteger(total) || total < 0 || total > 0xffff_ffff || wireBytes(first.content) > args.max_bytes ||
          Option.getOrUndefined(first.eof) !== Option.isNone(first.id)) return;
      start = offset ?? Math.max(total - limit, 0);
      if (start > total) return;
      if (Option.isNone(first.id)) {
        const bytes = Buffer.from(first.content);
        if (bytes.length !== total) return;
        return redacted(bytes.subarray(start).toString(), start, total, limit, true);
      }
      if (Buffer.byteLength(first.content) >= total) return;
      id = first.id.value;
    } else {
      if (offset === null || offset === 0) return;
      start = offset;
      id = Number(continuation);
    }
    if (!Number.isSafeInteger(id) || id <= 0) return;
    const args = { id, offset: start, max_bytes: offset === null ? 6 * limit + 2 : limit };
    const part = yield* blob((yield* request("com.superlogical.terminal.blob_read", { ...target, args })).payload);
    if (part.id !== id || (total !== undefined && part.total !== total) || (offset === null && !part.eof) || wireBytes(part.data) > args.max_bytes) return;
    return redacted(part.data, start, part.total, limit, part.eof, id);
  });
  if (!view) return "gap";
  if (!(yield* placed)) return "placement";
  if (!(yield* current)) return "endpoint";
  for (const frame of yield* Queue.clear(events)) {
    if (frame.seq <= attachment.seq) continue;
    const reason = invalidation(yield* decodeRexEvent(frame), session, window, block);
    if (reason !== undefined) return reason;
  }
  if (events.state._tag !== "Open") return "gap";
  emit(view);
  if (view.type === "anomaly") return;
  while (true) {
    const reason = invalidation(yield* takeRexEvent(events), session, window, block);
    if (reason !== undefined) return reason;
  }
});

const [socket, host, instance, ...ids] = process.argv.slice(2);
if (!socket?.startsWith("/") || !host || !instance) {
  process.exitCode = 1;
} else {
  const layer = rexControlLayerWithoutDependencies.pipe(Layer.provide(rexConfigLayerFromOptions({ server: socket })));
  const reason = await Effect.runPromise(read(host, instance, ids).pipe(Effect.scoped, Effect.provide(layer),
    Effect.catch((error) => Effect.succeed<Invalidation>(error instanceof RexEventsLost && error.reason === "connection_ended"
      ? "disconnected" : "gap"))));
  if (reason !== undefined) emit({ type: "incomplete", reason });
}
