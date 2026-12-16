import type { CodingOperatorAction } from "../generated/CodingOperatorAction.js";
import type { CodingOperatorOutcome } from "../generated/CodingOperatorOutcome.js";
import type { CodingScope } from "../generated/CodingScope.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { CodingError } from "./records.js";
import { releaseCodingScope } from "./release.js";
import { beginCutoverDrain, completeCodingDrain, scopeKeys } from "./scopes.js";

export async function operateCoding(tasks: TaskStore, authority: CodingAuthority, action: CodingOperatorAction,
  resolveScope: (requestId: string) => CodingScope[]): Promise<CodingOperatorOutcome> {
  const scopes = action.type === "disable" || action.type === "enable" ? [] : action.requestIds.flatMap(resolveScope);
  try {
    switch (action.type) {
      case "disable": case "enable":
        await authority.setAdmissions(action.type === "enable");
        return { type: action.type === "enable" ? "enabled" : "disabled" };
      case "beginDrain": {
        const { token, since } = await beginCutoverDrain(tasks, authority, scopes);
        return { type: "draining", token, since };
      }
      case "completeDrain": case "release": {
        const { token, since, ...inventory } = action.inventory;
        const drain = { keys: scopeKeys(scopes), token, since };
        if (action.type === "release") {
          await releaseCodingScope(tasks, authority, drain, { ...inventory, token });
          return { type: "legacy" };
        }
        await completeCodingDrain(tasks, authority, drain, { ...inventory, token });
        return { type: "managed" };
      }
      default: action satisfies never; throw new CodingError("Unsupported coding scope action");
    }
  } catch (error) {
    if (!(error instanceof CodingError)) throw error;
    return { type: "blocked", reason: error.message };
  }
}
