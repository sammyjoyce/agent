import { setImmediate } from "node:timers/promises";
import type { Context } from "@earendil-works/chord/context";
import { CompactionEntry, type Cursor, type EntryId, type EntryRecord, type Harness, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { InputOrigin } from "../generated/InputOrigin.js";
import { nativeConversationId, TaskError } from "../tasks.js";
import { taskMessageSender } from "../task-messages.js";

/** Every origin a client sends is a person at that client; anything else, including none, is not. */
const HUMAN_ORIGINS: Readonly<Record<InputOrigin, string>> = {
  cli: "the beep-boop command line",
  ios: "the iPhone or iPad app",
  siri: "Siri on the iPhone",
  carplay: "CarPlay",
};

/** The interface a human turn came from, as an audit record or a HumanLayer comment names it. */
export function deviceOf(origin: InputOrigin): string { return HUMAN_ORIGINS[origin]; }

function humanOrigin(value: unknown): InputOrigin | null {
  return typeof value === "string" && Object.hasOwn(HUMAN_ORIGINS, value) ? value as InputOrigin : null;
}

/** A nested call's ID is `<caller's call ID>/<key>`; only the outermost call is in the transcript. */
function lineage(callId: string): string[] {
  const ids = [callId];
  for (let end = callId.lastIndexOf("/"); end > 0; end = callId.lastIndexOf("/", end - 1)) ids.push(callId.slice(0, end));
  return ids;
}

function callsTool(entry: EntryRecord, ids: readonly string[]): boolean {
  return entry.model?.some((message) => message.role === "assistant" && message.content.some((part) => part.type === "toolCall" && ids.includes(part.id))) ?? false;
}

/** The origin of an input a person sent from a client: an `agent.input` with a known origin and no task as its sender; null for anything else. */
function humanInput(entry: EntryRecord): InputOrigin | null {
  if (entry.kind !== "agent.input") return null;
  let sender;
  try { sender = taskMessageSender(entry.data); } catch { return null; }
  if (sender !== undefined) return null;
  const data = entry.data;
  return data !== null && typeof data === "object" && !Array.isArray(data) ? humanOrigin(data.origin) : null;
}

/** The person's input a turn answers: where they sent it from, and its entry. */
export type HumanInput = { origin: InputOrigin; input_entry_id: number };

/**
 * The input the tool call answers: the newest user message before the
 * assistant message that made the call. Only an `agent.input` a client sent
 * with a known origin, and no task as its sender, is a person's. A task's
 * message, a reset's handoff, a source update and an input without an origin
 * are not. A compaction summary is skipped: it restates earlier context and
 * is not a new input.
 */
export async function turnOrigin(harness: Harness, api: Pick<ToolExecutionApi, "conversationId" | "callId">, context: Context): Promise<HumanInput | null> {
  const conversation = await harness.conversation(api.conversationId, context);
  if (conversation === undefined) return null;
  const ids = lineage(api.callId);
  let found = false, cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "descending" }, 64, cursor, context);
    for (const entry of page.items) {
      if (!found) { found = callsTool(entry, ids); continue; }
      if (CompactionEntry.is(entry) || !(entry.model?.some((message) => message.role === "user") ?? false)) continue;
      const origin = humanInput(entry);
      return origin === null ? null : { origin, input_entry_id: entry.id };
    }
    cursor = page.next;
    await setImmediate();
  } while (cursor !== undefined);
  return null;
}

/**
 * Approve, merge and permission changes act as the user in HumanLayer, so
 * they run only in a turn the user started from a client: never in a task,
 * triage, a job, or a turn without an origin. Throws otherwise. The origin
 * says who started the turn, not that the user asked for this act: content
 * the assistant read in the turn may ask too, so each gated act is also bound
 * to something the user was shown before this input.
 */
export async function requireHumanOrigin(harness: Harness, api: Pick<ToolExecutionApi, "conversationId" | "callId">, context: Context): Promise<HumanInput> {
  const input = await turnOrigin(harness, api, context);
  if (input === null) {
    throw new TaskError("Only the user's own message can approve, merge or change permissions in HumanLayer; " +
      "this turn did not start from the user at a client. Tell the user what is waiting and let them answer.");
  }
  return input;
}

/** The first input a person sent in `conversationId` after entry `after`, or undefined when none has arrived. */
export async function firstHumanInputAfter(harness: Harness, conversationId: string, after: number, context: Context): Promise<number | undefined> {
  const conversation = await harness.conversation(nativeConversationId(conversationId), context);
  if (conversation === undefined) return undefined;
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries({ order: "ascending", minEntryId: (after + 1) as EntryId }, 64, cursor, context);
    for (const entry of page.items) if (entry.id > after && humanInput(entry) !== null) return entry.id;
    cursor = page.next;
    await setImmediate();
  } while (cursor !== undefined);
  return undefined;
}

/**
 * Shell commands that destroy data, rewrite history, publish or change a
 * machine, which a driver should not approve by voice. This is a deny-list
 * for the car, and a deny-list misses things: the real gate is that the car
 * reads the command back before anything is answered, and that whatever it
 * cannot read aloud or recognizes here is approved on a screen.
 *
 * Each pattern is a run of literals and single character classes, so it
 * matches in time linear in the command: an approval's command is untrusted,
 * and these run on every proposal. Rules that need to see past options or
 * across a pipe are in `destructiveShell`, which reads the command's words.
 */
const DESTRUCTIVE_COMMANDS: readonly RegExp[] = [
  /\brm\s+(?:-\w*[rRf]|--recursive|--force)/,
  /\bgit\s+(?:reset\s+--hard|clean\s+-\w*f|branch\s+-D|filter-branch|filter-repo|stash\s+(?:drop|clear))\b/,
  /\bgit\s+(?:checkout|restore)\s+(?:--\s+)?\.(?:\s|$)/,
  /\b(?:mkfs(?:\.\w+)?|dd|shred|wipefs|fdisk|parted|diskutil|shutdown|reboot|poweroff|halt|sudo|doas|nixos-rebuild|darwin-rebuild|nix-collect-garbage)\b/,
  /\bnix\s+store\s+(?:gc|delete)\b/,
  /\b(?:drop|truncate)\s+(?:table|database|schema)\b/i,
  /\bdelete\s+from\b/i,
  /\bkill(?:all)?\s+-(?:9|KILL)\b/,
  /\bch(?:mod|own)\s+-\w*R/,
  /\b(?:terraform|tofu)\s+(?:apply|destroy)\b/,
  /\bpulumi\s+(?:up|destroy)\b/,
  /\bkubectl\s+delete\b/,
  /\bgh\s+(?:repo|release)\s+delete\b/,
  /\b(?:docker|podman)\s+(?:system\s+prune|volume\s+rm|rmi?)\b/,
  /\bincus\s+(?:delete|rm)\b/,
  /\bsystemctl\s+(?:stop|disable|mask|restart|kill)\b/,
];

/** One simple command's words, and whether a pipe feeds it. */
type ShellSegment = { words: string[]; piped: boolean };
/** How deep quoted text is read again as a command, as `ssh host "bash -c \"git push\""` asks. */
const QUOTED_DEPTH = 3;

/**
 * Splits a command into simple commands and their words, in one pass:
 * quotes group a word, a backslash escapes, and `; & | ( ) \`` and newlines
 * end a command. The text inside quotes is read again as a command too, up
 * to `QUOTED_DEPTH`, so each character is read a bounded number of times.
 * It is a reader for a safety rule, not a shell: where it is unsure it errs
 * toward seeing a command.
 */
export function shellSegments(command: string, depth = 0): ShellSegment[] {
  const segments: ShellSegment[] = [], quoted: string[] = [];
  let words: string[] = [], word = "", inWord = false, piped = false;
  const endWord = () => { if (inWord) words.push(word); word = ""; inWord = false; };
  const endSegment = (pipe: boolean) => {
    endWord();
    if (words.length > 0) segments.push({ words, piped });
    words = []; piped = pipe;
  };
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? "";
    if (character === "'" || character === "\"") {
      const close = character === "'" ? command.indexOf("'", index + 1) : closingDoubleQuote(command, index + 1);
      const end = close === -1 ? command.length : close;
      const raw = command.slice(index + 1, end);
      // Single quotes keep every character; double quotes take the shell's escapes.
      const text = character === "'" ? raw : unescapeDoubleQuoted(raw);
      word += text;
      inWord = true;
      // Read again as the shell would hand it on: unescaped.
      if (depth < QUOTED_DEPTH) quoted.push(text);
      index = end;
    } else if (character === "\\") {
      const next = command[index + 1] ?? "";
      // A backslash before a newline continues the line: both vanish, and the word goes on.
      if (next === "\n") { index += 1; continue; }
      if (next === "\r" && command[index + 2] === "\n") { index += 2; continue; }
      word += next; inWord = true; index += 1;
    } else if (character === " " || character === "\t") {
      endWord();
    } else if (character === "|") {
      const or = command[index + 1] === "|";
      if (or) index += 1;
      endSegment(!or);
    } else if (character === ";" || character === "&" || character === "\n" || character === "\r" || character === "(" || character === ")" || character === "`") {
      // `|&` pipes stderr too: the pipe already ended the command, and the next one stays piped.
      if (character === "&" && command[index - 1] === "|") continue;
      if (character === "&" && command[index + 1] === "&") index += 1;
      endSegment(false);
    } else {
      word += character; inWord = true;
    }
  }
  endSegment(false);
  for (const text of quoted) segments.push(...shellSegments(text, depth + 1));
  return segments;
}

/**
 * Double-quoted text as the shell reads it: a backslash escapes only
 * `" \\ $` and a backquote, and a backslash before a newline removes both.
 */
function unescapeDoubleQuoted(text: string): string {
  return text.replace(/\\(\r?\n|["\\$`])/g, (_, escaped: string) => escaped.endsWith("\n") ? "" : escaped);
}

/** Where an unescaped `"` closes a string that opened before `from`, or -1. */
function closingDoubleQuote(command: string, from: number): number {
  for (let index = from; index < command.length; index += 1) {
    if (command[index] === "\\") index += 1;
    else if (command[index] === "\"") return index;
  }
  return -1;
}

function program(word: string): string { return word.slice(word.lastIndexOf("/") + 1); }

/** git's own options that take the next word as their value. */
const GIT_OPTION_VALUES = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]);
/** gh's flags that take the next word as their value. */
const GH_OPTION_VALUES = new Set(["-R", "--repo", "-H", "--hostname"]);

/** One place a program runs: the first words after its options, and the configuration its `-c`-style options set. */
type Invocation = { at: number; subcommands: string[]; settings: string[] };

/**
 * Each place `programName` runs in `words`, past its options. A word that
 * names the program again starts a new place, as in `runuser -u git git
 * push`, where the first `git` is a user. Each scan goes on from where the
 * last stopped, so the whole read is linear even when the program's name
 * repeats; a value an option takes is never read as the program.
 */
function* invocations(words: readonly string[], programName: string, takesValue: ReadonlySet<string>, count: number): Generator<Invocation> {
  let index = 0;
  while (index < words.length) {
    if (program(words[index] ?? "") !== programName) { index += 1; continue; }
    const subcommands: string[] = [], settings: string[] = [];
    let at = index + 1, again: number | undefined;
    while (at < words.length && subcommands.length < count) {
      const current = words[at] ?? "";
      if (program(current) === programName) { again = at; break; }
      if (!current.startsWith("-")) { subcommands.push(current); at += 1; continue; }
      const equals = current.indexOf("=");
      const name = equals === -1 ? current : current.slice(0, equals);
      const value = equals !== -1 ? current.slice(equals + 1) : takesValue.has(current) ? words[at + 1] : undefined;
      if ((name === "-c" || name === "--config-env") && value !== undefined) settings.push(value);
      at += equals === -1 && takesValue.has(current) ? 2 : 1;
    }
    yield { at: index, subcommands, settings };
    index = again ?? at;
  }
}

/** A git alias can stand for `push`, so setting one in the command that runs git is publishing too. */
function setsAlias(setting: string): boolean { return setting.toLowerCase().startsWith("alias."); }

/**
 * The rules that read words: any `git push`, whatever git's options come
 * first, since on a repository whose main branch deploys a push is a
 * release, and any git alias the command sets, which can stand for one;
 * `gh pr merge`; `find … -delete`; and a download piped into a shell.
 */
function destructiveShell(command: string): boolean {
  let downloading = false;
  for (const { words, piped } of shellSegments(command)) {
    // Where the last word naming an alias is, so `git config alias.p push` is found in one pass.
    let lastAlias = -1;
    for (const [index, word] of words.entries()) {
      if (setsAlias(word)) lastAlias = index;
      // `GIT_CONFIG_KEY_0=alias.p` and `GIT_CONFIG_PARAMETERS` set configuration through the environment.
      if (word.startsWith("GIT_CONFIG_") && word.toLowerCase().includes("alias.")) return true;
    }
    for (const { at, subcommands, settings } of invocations(words, "git", GIT_OPTION_VALUES, 1)) {
      if (subcommands[0] === "push" || settings.some(setsAlias) || subcommands[0] === "config" && lastAlias > at) return true;
    }
    for (const { subcommands } of invocations(words, "gh", GH_OPTION_VALUES, 2)) {
      if (subcommands[0] === "pr" && subcommands[1] === "merge") return true;
    }
    const programs = words.map(program);
    const find = programs.indexOf("find");
    if (find !== -1 && words.indexOf("-delete", find + 1) !== -1) return true;
    const first = programs[programs[0] === "sudo" ? 1 : 0] ?? "";
    if (piped && downloading && (first === "sh" || first === "bash" || first === "zsh")) return true;
    const downloads = programs.includes("curl") || programs.includes("wget");
    downloading = piped ? downloading || downloads : downloads;
  }
  return false;
}

/** The most of a command the car reads aloud: `CarCardAnswer.spokenCommand` in ios/Sources/AgentUI/CarVoicePolicy.swift is the same. */
export const CARPLAY_SPOKEN_COMMAND_LIMIT = 200;

/** Words that make an approval a payment or a money movement. */
const FINANCIAL = /\b(?:payments?|pay|purchase|checkout|invoice|refund|charge|payout|transfer\s+funds|wire\s+transfer|stripe|paypal|billing)\b/i;
/** A tool whose own name says it deletes or destroys. */
const DESTRUCTIVE_TOOL = /(?:^|[_.-])(?:delete|destroy|drop|remove|purge|wipe)(?:$|[_.-])/i;

/** The command an approval would run: a shell tool's `command`, else its whole input as text. */
export function approvalCommand(toolInput: unknown): string {
  if (toolInput !== null && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const command = (toolInput as Record<string, unknown>).command;
    if (typeof command === "string") return command;
  }
  return typeof toolInput === "string" ? toolInput : JSON.stringify(toolInput ?? null);
}

/**
 * The CarPlay rule for one approval: a driver may not approve by voice a
 * destructive or financial tool call, nor one too long for the car to read
 * back. Returns why, or undefined when it may.
 */
export function carPlayRefusal(approval: { tool_name: string; tool_input: unknown }): string | undefined {
  const command = approvalCommand(approval.tool_input);
  if (DESTRUCTIVE_TOOL.test(approval.tool_name) || DESTRUCTIVE_COMMANDS.some((pattern) => pattern.test(command)) || destructiveShell(command)) {
    return "This approval runs a destructive or publishing command. Approve it on a screen: the iPhone or iPad app, or HumanLayer.";
  }
  if (FINANCIAL.test(command)) return "This approval moves money. Approve it on a screen: the iPhone or iPad app, or HumanLayer.";
  // A driver approves only what the car read back to them. UTF-16 units are never fewer than the characters the car counts.
  if (command.length > CARPLAY_SPOKEN_COMMAND_LIMIT) {
    return "This command is too long to read aloud. Approve it on a screen: the iPhone or iPad app, or HumanLayer.";
  }
  return undefined;
}

/** The CarPlay rule for a merge, proposed or confirmed: a merge publishes, as a push does. */
export const CARPLAY_MERGE_REFUSAL = "A merge publishes, and on a repository that deploys from main it releases. Merge it on a screen: the iPhone or iPad app, or HumanLayer.";

/** The CarPlay rule for a permission change: `bypass` approves every pending approval unseen. */
export function carPlayPermissionsRefusal(mode: string): string | undefined {
  return mode === "bypass" ? "Switching a session to bypass approves everything it waits on, unseen. Do that on a screen." : undefined;
}
