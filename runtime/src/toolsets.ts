import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { defineExtension, wrapSection, wrapTool, type Extension } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import type { createBrowserTools } from "./browser.js";
import type { createGoalTools } from "./goals.js";
import type { createGuidance } from "./guidance.js";
import type { createResourceTools } from "./resources.js";
import type { createSourceTools } from "./sources.js";
import type { createAppTools, createJobTools } from "./tools.js";
import type { Profile } from "./generated/Profile.js";

export type ToolRole = "main" | "sidechat" | "triage" | "worker" | "agent";
export type Toolsets = Record<ToolRole, readonly Extension[]>;
export const TOOL_ROLES: readonly ToolRole[] = ["main", "sidechat", "triage", "worker", "agent"];

/** Compose existing tools by actor ownership; execution guards remain on the tools. */
export function createToolsets({ guidance, tools, sourceTools, resourceTools, browserTools, jobTools, goalTools, sidechatTools, rexTools,
  profile = "full", humanlayerTools }: {
  guidance: ReturnType<typeof createGuidance>;
  tools: ReturnType<typeof createAppTools>;
  sourceTools: ReturnType<typeof createSourceTools>;
  resourceTools: ReturnType<typeof createResourceTools>;
  browserTools: ReturnType<typeof createBrowserTools>;
  jobTools: ReturnType<typeof createJobTools>;
  goalTools: ReturnType<typeof createGoalTools>;
  sidechatTools?: Extension;
  /** Task workers and their agents only; the tools check the caller's own Rex binding. */
  rexTools?: Extension | undefined;
  profile?: Profile;
  /** Coding task tools. The assistant profile offers them to main and side chats; `full` never does. */
  humanlayerTools?: Extension | undefined;
}): Toolsets {
  const sidechats = sidechatTools === undefined ? [] : [sidechatTools];
  const rex = rexTools === undefined ? [] : [rexTools];
  const coding = profile === "assistant" && humanlayerTools !== undefined ? [humanlayerTools] : [];
  return {
    main: [guidance, tools.host, tools.main, ...sidechats, sourceTools.main, resourceTools.main, browserTools, jobTools, ...coding],
    sidechat: [guidance, tools.host, tools.main, ...sidechats, sourceTools.main, resourceTools.main, browserTools, jobTools, ...coding],
    triage: [guidance, tools.host, tools.main, ...sidechats, sourceTools.main, browserTools, jobTools],
    worker: [guidance, tools.host, tools.worker, sourceTools.worker, resourceTools.worker, browserTools, goalTools, ...rex],
    agent: [guidance, tools.host, tools.agent, sourceTools.worker, resourceTools.worker, browserTools, ...rex],
  };
}

export function withActorPolicies(toolsets: Toolsets, { responsePolicy, inputOrigins, taskBudget }: {
  responsePolicy: Extension; inputOrigins: Extension; taskBudget?: Extension;
}): Toolsets {
  const budget = taskBudget === undefined ? [] : [taskBudget];
  return {
    ...toolsets,
    main: [...toolsets.main, responsePolicy, inputOrigins],
    sidechat: [...toolsets.sidechat, inputOrigins],
    worker: [...toolsets.worker, inputOrigins, ...budget],
    agent: [...toolsets.agent, inputOrigins, ...budget],
  };
}

export type ToolSurface = {
  readonly deferred?: readonly string[];
  readonly codemode?: { readonly keepDirect: readonly string[]; readonly inlineBudget?: number };
};
export type ToolSurfaces = Readonly<Partial<Record<ToolRole, ToolSurface>>>;

export const ROOT_FINAL_TOOLS: readonly string[] = ["finish_without_reply"];
export const IMAGE_RESULT_TOOLS: readonly string[] = ["read_attachment", "read_file", "browser_screenshot"];
export const ALWAYS_DIRECT: readonly string[] = [...ROOT_FINAL_TOOLS, ...IMAGE_RESULT_TOOLS];
export const BROWSER_TOOLS: readonly string[] = ["browser_user_tabs", "browser_claim_tab", "browser_open", "browser_status",
  "browser_action", "browser_run_code", "browser_release"];
export const CONTEXT_TOOLS: readonly string[] = ["read_context", "search_context"];

const MAIN_DEFERRED: readonly string[] = [...BROWSER_TOOLS, ...CONTEXT_TOOLS, "read_resources", "collect_worktrees", "revoke_allocation", "transfer_task",
  "read_source_events", "notify_user", "notify", "link_source_events", "dismiss_source_events"];
const CHILD_DEFERRED: readonly string[] = [...BROWSER_TOOLS, ...CONTEXT_TOOLS, "allocate_worktree", "read_resources", "read_source_events", "notify_user"];
export const WORKER_CODEMODE_INLINE_BUDGET = 350;
export const TOOL_SURFACES = {
  main: { deferred: MAIN_DEFERRED },
  sidechat: { deferred: MAIN_DEFERRED },
  triage: { deferred: [...BROWSER_TOOLS, ...CONTEXT_TOOLS, "revoke_allocation", "transfer_task"], codemode: { keepDirect: ["record_task"] } },
  worker: { deferred: CHILD_DEFERRED, codemode: { keepDirect: ["record_task", "complete_goal"], inlineBudget: WORKER_CODEMODE_INLINE_BUDGET } },
  agent: { deferred: CHILD_DEFERRED, codemode: { keepDirect: [] } },
} as const satisfies Record<ToolRole, ToolSurface>;

export function createToolDiscovery() {
  const sandbox = new CodemodeSandbox();
  return { toolSearch: createToolSearchExtension(), codemode: createCodemodeExtension({ sandbox, models: false }),
    codemodeForBudget: (inlineBudget: number) => createCodemodeExtension({ sandbox, models: false, inlineBudget }),
    close: () => sandbox.close() };
}
export type ToolDiscovery = ReturnType<typeof createToolDiscovery>;

export function applyToolSurfaces(toolsets: Toolsets, surfaces: ToolSurfaces, discovery: ToolDiscovery): { toolsets: Toolsets; installed: Extension[] } {
  const installed: Extension[] = [discovery.toolSearch, discovery.codemode];
  const offered = Object.fromEntries(TOOL_ROLES.map((role) => {
    const surface = surfaces[role];
    const base = toolsets[role];
    if (surface === undefined) return [role, base];
    const tools = base.flatMap((extension) => extension.tools ?? []);
    const named = (name: string) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`${role} has no tool named ${name}`);
      return tool;
    };
    const deferred = (surface.deferred ?? []).map(named);
    const pinned = deferred.filter((tool) => ALWAYS_DIRECT.includes(tool.name));
    if (pinned.length > 0) throw new Error(`${pinned.map((tool) => tool.name).join(", ")} must stay directly offered`);
    const direct = surface.codemode === undefined ? undefined : new Set([...ALWAYS_DIRECT, ...surface.codemode.keepDirect]);
    const scripted = direct === undefined ? [] : tools.filter((tool) => !direct.has(tool.name) && (tool.callers ?? ["model", "tools"]).includes("model"));
    const wrapped = new Map([...deferred, ...scripted].map((tool) => [tool.name, tool]));
    const budget = surface.codemode?.inlineBudget;
    const budgetSection = budget === undefined ? undefined : discovery.codemodeForBudget(budget).sections?.find((item) => item.key === "codemode");
    // Stored agent configuration names this extension, so the name must stay stable.
    const wrapper = defineExtension({ name: `tool-surface-${role}`, wraps: [
      ...[...wrapped.values()].map((tool) => wrapTool(tool, (selected) => ({ ...selected,
        ...(deferred.includes(tool) ? { deferred: true as const } : {}), ...(scripted.includes(tool) ? { callers: ["tools"] as const } : {}) }))),
      ...(budgetSection === undefined ? [] : [wrapSection("codemode", () => budgetSection)]),
    ] });
    installed.push(wrapper);
    const searchable = deferred.some((tool) => direct === undefined || direct.has(tool.name));
    return [role, [...base, wrapper, ...(searchable ? [discovery.toolSearch] : []), ...(direct === undefined ? [] : [discovery.codemode])]];
  })) as Toolsets;
  return { toolsets: offered, installed };
}
