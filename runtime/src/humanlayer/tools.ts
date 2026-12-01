import { randomUUIDv7 } from "node:crypto";
import { defineExtension, defineTool, ROOT_CONVERSATION_ID, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { output } from "../host-output.js";
import { TaskError } from "../tasks.js";
import type { Executions } from "../tools.js";
import { ARTIFACT_TEXT_LIMIT, type HumanLayerBridge } from "./bridge.js";
import type { LaunchIds } from "./launches.js";
import { HumanLayerError } from "./rpc.js";

/** HumanLayer keeps up to 10 MB of text per artifact; a tool argument stays far smaller. */
const UPLOAD_TEXT_LIMIT = 1_000_000;

export const CODING_TASK_TOOLS: readonly string[] = ["coding_task_launch", "coding_task_status", "coding_task_continue", "coding_task_interrupt",
  "coding_task_artifacts", "coding_task_upload"];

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
      description: "Read a Coding task and its newest HumanLayer sessions, or omit task_id for the user's open Coding tasks, most recently changed first. " +
        "active_work says what Active Work shows for each task and why. The answer follows HumanLayer live.",
      parameters: Type.Object({ task_id: Type.Optional(Type.String({ minLength: 1 })) }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        try { return output({ ...await humanlayer.status(args.task_id, context.abortSignal), humanlayer: humanlayer.health() }); }
        catch (error) { return failure(humanlayer, error); }
      } }),
    defineTool({ name: "coding_task_continue",
      description: "Send the user's follow-up to a Coding task's newest HumanLayer session, in their words. Use it when the user answers or steers a Coding task, " +
        "including a reply to a quoted HumanLayer work item. intent: send (default) delivers it now, or queues it until a running turn ends; " +
        "interrupt_and_send stops the running turn first. session_id picks another session of the task.",
      parameters: Type.Object({
        task_id: Type.String({ minLength: 1, description: "The HumanLayer task ID." }),
        message: Type.String({ minLength: 1, description: "What the session receives, in the user's words." }),
        intent: Type.Optional(Type.Union([Type.Literal("send"), Type.Literal("queue"), Type.Literal("interrupt_and_send")])),
        session_id: Type.Optional(Type.String({ minLength: 1 })),
      }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        // HumanLayer keys the queued message and its event by these, so a recovered call cannot queue the same words under new ones.
        const ids = await api.memo<{ message_id: string; event_id: string }>("coding_task_message_ids", { message_id: randomUUIDv7(), event_id: randomUUIDv7() }, context);
        try {
          return output(await humanlayer.continueTask({ task_id: args.task_id, message: args.message, intent: args.intent ?? "send", session_id: args.session_id },
            ids, context.abortSignal));
        } catch (error) { return failure(humanlayer, error); }
      } }),
    defineTool({ name: "coding_task_interrupt",
      description: "Stop a Coding task's running HumanLayer session, or the named one. It stays stopped until the user continues it; " +
        "to stop the turn and give new instructions at once, use coding_task_continue with intent interrupt_and_send.",
      parameters: Type.Object({
        task_id: Type.String({ minLength: 1, description: "The HumanLayer task ID." }),
        session_id: Type.Optional(Type.String({ minLength: 1 })),
      }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        try { return output(await humanlayer.interrupt({ task_id: args.task_id, session_id: args.session_id }, context.abortSignal)); }
        catch (error) { return failure(humanlayer, error); }
      } }),
    defineTool({ name: "coding_task_artifacts", replay: "safe",
      description: "List a Coding task's artifacts, newest first, with the text of one: the named file, else the newest RPI document (research, design, PRD, TDD, " +
        "outline, plan), else the newest artifact. Use it to summarize a task's work here, as \"Summarize here\" asks; summarize in your own words. " +
        `At most ${ARTIFACT_TEXT_LIMIT} characters of the text come back; a file kept in object storage is named with the task's link instead.`,
      parameters: Type.Object({
        task_id: Type.String({ minLength: 1, description: "The HumanLayer task ID." }),
        file_name: Type.Optional(Type.String({ minLength: 1, description: "An artifact's file name, as listed." })),
      }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        try { return output(await humanlayer.artifacts({ task_id: args.task_id, file_name: args.file_name }, context.abortSignal)); }
        catch (error) { return failure(humanlayer, error); }
      } }),
    defineTool({ name: "coding_task_upload",
      description: "Save text the user gave, such as notes, a document's text or a log, as an artifact of a Coding task, where its sessions can read it. " +
        "It is saved under uploads/ (notes.md becomes uploads/notes.md), so it never replaces the task's own documents. Text only; for a binary file, give the user the task's link.",
      parameters: Type.Object({
        task_id: Type.String({ minLength: 1, description: "The HumanLayer task ID." }),
        file_name: Type.String({ minLength: 1, maxLength: 255 }),
        content: Type.String({ minLength: 1, maxLength: UPLOAD_TEXT_LIMIT }),
      }),
      async execute(args, api, context) {
        requireConversationOwner(executions, api.conversationId.toString());
        const humanlayer = connected();
        const { artifact_id: artifactId } = await api.memo<{ artifact_id: string }>("coding_task_artifact_id", { artifact_id: randomUUIDv7() }, context);
        try { return output(await humanlayer.upload({ task_id: args.task_id, file_name: args.file_name, content: args.content }, artifactId, context.abortSignal)); }
        catch (error) { return failure(humanlayer, error); }
      } }),
  ] });
}
