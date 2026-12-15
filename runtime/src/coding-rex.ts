import { Effect, Layer, Option, Queue, Schema } from "effect";
import type { Invalidation } from "./generated/Invalidation.js";
import type { ObservationUpdate } from "./generated/ObservationUpdate.js";
import { SessionDescribeBlockResult, TerminalProcessResult } from "./vendor/rex-sdk/src/generated/rex-wire-schemas.js";
import { rexConfigLayerFromOptions } from "./vendor/rex-sdk/src/rex-config.js";
import { RexEventsLost } from "./vendor/rex-sdk/src/rex-errors.js";
import { RexControl, rexControlLayerWithoutDependencies } from "./vendor/rex-sdk/src/rex-control.js";
import { decodeRexEvent, takeRexEvent, type RexEvent } from "./vendor/rex-sdk/src/rex-events.js";

const status = Schema.decodeUnknownEffect(Schema.Struct({ host_id: Schema.String, instance_id: Schema.String }));
const attached = Schema.decodeUnknownEffect(Schema.Struct({ view: Schema.Struct({ session_id: Schema.String }) }));
const describe = Schema.decodeUnknownEffect(SessionDescribeBlockResult);
const terminal = Schema.decodeUnknownEffect(TerminalProcessResult);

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
    "session.describe_block" | "com.superlogical.terminal.process", payload: Schema.Json) {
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
  const [session, window, block] = ids;
  if (!session || !window || !block || ids.length !== 3) return "placement";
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
  const state = yield* terminal((yield* request("com.superlogical.terminal.process", { ...target, args: {} })).payload);
  if (!(yield* placed)) return "placement";
  if (!(yield* current)) return "endpoint";
  for (const frame of yield* Queue.clear(events)) {
    if (frame.seq <= attachment.seq) continue;
    const reason = invalidation(yield* decodeRexEvent(frame), session, window, block);
    if (reason !== undefined) return reason;
  }
  if (events.state._tag !== "Open") return "gap";
  const live = Option.getOrUndefined(state.foreground) ?? Option.getOrUndefined(state.child);
  emit({ type: "snapshot", process: live && live.pid > 0
    ? { type: "running", pid: live.pid }
    : Option.isSome(state.lastExit) ? { type: "exited", exit_code: state.lastExit.value.exitCode } : { type: "unknown" } });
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
