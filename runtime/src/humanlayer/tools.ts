import { randomUUIDv7 } from "node:crypto";
import { defineExtension, defineTool, ROOT_CONVERSATION_ID, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { output } from "../host-output.js";
import { TaskError } from "../tasks.js";
import type { Executions } from "../tools.js";
import type { HumanLayerBridge } from "./bridge.js";
import type { LaunchIds } from "./launches.js";
import { HumanLayerError } from "./rpc.js";

export const CODING_TASK_TOOLS: readonly string[] = ["coding_task_launch", "coding_task_status"];

/** Main and side chats only. A delegated task, triage turn or job never reaches HumanLayer through these tools. */
function requireConversationOwner(executions: Executions, conversationId: string): void {
  if (conversationId !== ROOT_CONVERSATION_ID.toString() && executions.get(conversationId).role !== "sidechat") {
    throw new TaskError("Coding tasks are started and read from the main conversation or a side chat");
  }
}

/** A HumanLayer failure becomes a result the model can act on; an expired sign-in carries the code to show the user. */
async function failure(bridge: HumanLayerBridge, error: unknown): Promise<ToolExecutionResult> {
  if (!(error instanceof HumanLayerError)) throw error;
  if (error.kind === "auth_expired") {
    const signIn = await bridge.signIn();
    return output({ status: "sign_in_needed", message: error.message,
      ...(signIn === undefined ? {} : { sign_in_url: signIn.url, code: signIn.code, expires_at: new Date(signIn.expires_at).toISOString() }),
      next_step: "Ask the user to open the sign-in URL and confirm the code, then try again." }, true);
  }
  return output({ status: error.kind, message: error.message, ...(error.code === undefined ? {} : { code: error.code }) }, true);
}

/**
 * Coding task tools for the assistant profile. The extension is always
 * registered so recovered calls resolve; toolsets offer it only to main and
 * side chats of an assistant coordinator with a `[humanlayer]` section.
 */
export function createHumanLayerTools(bridge: HumanLayerBridge | undefined, executions: Executions): Extension {
  function connected(): HumanLayerBridge {
    if (bridge === undefined) throw new TaskError("HumanLayer is not configured on this coordinator");
    return bridge;
  }
  return defineExtension({ name: "humanlayer-coding-tasks", tools: [
    defineTool({ name: "coding_task_launch", replay: "safe",
      description: "Start a HumanLayer Coding task for repository or code work the user asked for. Name the HumanLayer project and pass the user's request in their words. " +
        "workflow: freeform (default) for a clear fix; outline_only (RPI, research first) for larger or open-ended work. host: a HumanLayer host by name; omitted, the machine this coordinator runs on. " +
        "Reply with the project, host and workflow, and the link. When the result asks a question, ask the user; never guess or create a project.",
      parameters: Type.Object({
        project: Type.String({ minLength: 1, description: "The HumanLayer project's name." }),
        request: Type.String({ minLength: 1, description: "What the user asked for, in their words. It becomes the task's description and, for freeform, its first prompt." }),
        workflow: Type.Optional(Type.Union([Type.Literal("freeform"), Type.Literal("outline_only")])),
        host: Type.Optional(Type.String({ minLength: 1, description: "A HumanLayer host's name. Omitted, the machine this coordinator runs on." })),
      }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        // Chosen once per call, so a replay re-sends them and HumanLayer answers `already-exists` instead of creating a second task.
        const ids = await api.memo<LaunchIds>("coding_task_ids", { task_id: randomUUIDv7(), session_id: randomUUIDv7(), event_id: randomUUIDv7() }, context);
        try {
          return output(await humanlayer.launch({ project: args.project, request: args.request, workflow: args.workflow ?? "freeform",
            host: args.host ?? humanlayer.defaultHost }, ids, context.abortSignal));
        } catch (error) { return failure(humanlayer, error); }
      } }),
    defineTool({ name: "coding_task_status", replay: "safe",
      description: "Read a Coding task and its newest HumanLayer sessions, or omit task_id for the user's open Coding tasks, most recently changed first. Each call reads HumanLayer afresh.",
      parameters: Type.Object({ task_id: Type.Optional(Type.String({ minLength: 1 })) }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        try { return output({ ...await humanlayer.status(args.task_id, context.abortSignal), humanlayer: humanlayer.health() }); }
        catch (error) { return failure(humanlayer, error); }
      } }),
  ] });
}
