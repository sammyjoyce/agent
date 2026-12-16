import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingHolder } from "../generated/CodingHolder.js";
import type { CodingOutside } from "../generated/CodingOutside.js";
import type { CodingReservation } from "../generated/CodingReservation.js";
import type { CodingScopeInventory } from "../generated/CodingScopeInventory.js";
import type { CodingScope } from "../generated/CodingScope.js";
import type { TaskStore } from "../tasks.js";
import type { CodingAuthority } from "./authority.js";
import { CodingError, codingClaims, codingDigest, codingOpen, parseCoding, quotaPrefix } from "./records.js";

export function canonicalName(name: string): string {
  if (name !== name.trim() || /\p{Cc}/u.test(name)) throw new CodingError("Invalid coding scope");
  return name.normalize("NFKC").toLowerCase();
}

export function normalizedScope(scope: CodingScope): CodingScope {
  if (scope.type !== "repository") return { type: scope.type, key: canonicalName(scope.key) };
  const paths = scope.paths.map(path => {
    const components = canonicalName(path).replaceAll("\\", "/").split("/");
    if (components.some(part => !part || part === "." || part === "..")) throw new CodingError("Expected canonical relative scope paths");
    return components.join("/");
  });
  if (scope.pulls.includes(0)) throw new CodingError("Invalid pull number");
  return { type: "repository", forge: canonicalName(scope.forge), repositoryId: canonicalName(scope.repositoryId),
    branch: canonicalName(scope.branch), paths: [...new Set(paths)].sort(), pulls: [...new Set(scope.pulls)].sort((a, b) => a - b) };
}

/** The repository partition contains all branches, PR aliases and path sets on every host. */
export function claimKey(scope: CodingScope): string {
  const key = scope.type === "repository" ? [scope.forge, scope.repositoryId] : [scope.key];
  return scope.type + ":" + codingDigest(key);
}

export function conflicts(saved: CodingReservation, scope: CodingScope, holder: CodingHolder): boolean {
  const existing = saved.scope;
  if (existing.type !== "repository" || scope.type !== "repository") return true;
  if (saved.holder.type === "assignment" && holder.type === "assignment" &&
      ((saved.holder.role === "review" && saved.holder.readOnlyRef) || (holder.role === "review" && holder.readOnlyRef))) return false;
  if (existing.branch === scope.branch || existing.pulls.some(pull => scope.pulls.includes(pull))) return true;
  return !existing.paths.length || !scope.paths.length || existing.paths.some(path => scope.paths.some(other =>
    path === other || path.startsWith(other + "/") || other.startsWith(path + "/")));
}

export function checkScopeClaim(key: string, claim: CodingClaim) {
  const gate = claim.gate;
  if (gate && (claimKey(gate.scope) !== key || codingDigest(normalizedScope(gate.scope)) !== codingDigest(gate.scope))) {
    throw new CodingError("Inconsistent coding scope identity");
  }
  if (gate && (claim.releasedBy || !/^[0-9a-f]{64}$/u.test(gate.batch) || !claim.revision || (gate.type === "managed" && gate.observedAt < gate.since))) {
    throw new CodingError("Invalid coding inventory");
  }
  if (claim.key !== key || claim.link || claim.quota || key.startsWith(quotaPrefix) || claim.revision < claim.reservations.length || claim.reservations.some(entry =>
    claimKey(entry.scope) !== key || codingDigest(normalizedScope(entry.scope)) !== codingDigest(entry.scope) ||
    (entry.holder.type === "assignment" && entry.holder.readOnlyRef && (entry.holder.role !== "review" || entry.scope.type !== "repository")))) {
    throw new CodingError("Inconsistent coding claim");
  }
  return claim;
}

async function scopeIn(tx: Tx, key: string) {
  const slot = await codingClaims.insertIn(tx, key, { version: 1, key, revision: 0, reservations: [] });
  if (!slot.inserted && !(await codingClaims.valueIn(tx, key))) throw new CodingError("Unindexed coding claim");
  return checkScopeClaim(key, parseCoding("claim", slot.value));
}

export async function reserve(tx: Tx, holder: CodingHolder, scopes: CodingScope[], mode: "managed" | "legacy" | "outside",
  operationKeys: string[] = []): Promise<string[]> {
  const keys = new Set<string>();
  for (const scope of scopes) {
    const key = claimKey(scope);
    if (keys.has(key)) throw new CodingError("Combine aliases in one coding partition");
    keys.add(key);
    const claim = await scopeIn(tx, key);
    if (mode !== "outside" && (claim.gate?.type ?? "legacy") !== mode) throw new CodingError("Coding scope is not available");
    if (claim.reservations.some(entry => conflicts(entry, scope, holder))) throw new CodingError("Coding scope is already protected");
    claim.reservations.push({ holder, scope, operationKeys: [...operationKeys], releaseEvidence: [] });
    claim.revision++;
    parseCoding("claim", claim);
  }
  return [...keys];
}

type Launch = { tx: Tx; action: "reserve" | "check" };

async function protect(session: Harness, request: CodingOutside,
  legacy?: { tasks: TaskStore; authority: CodingAuthority; launch: Launch | undefined }): Promise<"reserved" | "replayed"> {
  const outside = parseCoding("outside", structuredClone(request));
  if (legacy && !outside.scopes.some(scope => scope.type === "repository")) throw new CodingError("Missing legacy repository partition");
  const holder = { type: "outside", principal: outside.principal, provenance: outside.provenance, ...(legacy ? { legacy: true } : {}) } as const;
  const scopes = outside.scopes.map(normalizedScope);
  const id = codingDigest(holder), fingerprint = codingDigest(outside), scopeDigest = codingDigest(scopes);
  const apply = async (tx: Tx): Promise<"reserved" | "replayed"> => {
    const open = parseCoding("open", await tx.doc(codingOpen));
    if (legacy) legacy.authority.requireSupervisor(legacy.tasks);
    const previous = open.outside.find(item => item.id === id);
    if (previous !== undefined) {
      if (previous.fingerprint !== fingerprint || (legacy?.launch && previous.scopeDigest !== scopeDigest) ||
          codingDigest(previous.claimKeys) !== codingDigest(scopes.map(claimKey))) {
        throw new CodingError("Outside reservation changed under the same identity");
      }
      for (const scope of scopes) {
        const key = claimKey(scope), claim = checkScopeClaim(key, parseCoding("claim", await codingClaims.valueIn(tx, key)));
        if ((legacy && claim.gate) || !claim.reservations.some(item => codingDigest(item.holder) === id && codingDigest(item.scope) === codingDigest(scope))) {
          throw new CodingError("Outside reservation is not available");
        }
      }
      return "replayed";
    }
    if (legacy?.launch?.action === "check") throw new CodingError("Missing legacy launch reservation");
    if (open.outside.length >= 128) throw new CodingError("Outside coding reservation limit reached");
    const claimKeys = await reserve(tx, holder, scopes, legacy ? "legacy" : "outside");
    open.outside.push({ id, fingerprint, scopeDigest, claimKeys });
    parseCoding("open", open);
    return "reserved";
  };
  return legacy?.launch ? apply(legacy.launch.tx) : session.commit(apply, BACKGROUND_CONTEXT);
}

/** Inventory an existing authenticated outside owner. This never authorizes a launch. */
export async function protectOutside(session: Harness, request: CodingOutside): Promise<void> {
  await protect(session, request);
}

/** Reserve every partition before a new legacy writer. Never use outside inventory as a permit. */
export async function reserveLegacy(tasks: TaskStore, authority: CodingAuthority, request: CodingOutside, launch?: Launch): Promise<"reserved" | "replayed"> {
  return protect(tasks.session, request, { tasks, authority, launch });
}

const MAX_DRAIN_SCOPES = 128;
const INVENTORY_MAX_AGE_MS = 60_000;

export type Drain = { keys: string[]; token: string; since: number };
export type Inventory = Omit<CodingScopeInventory, "since">;

function partitions(scopes: CodingScope[]) {
  const entries = new Map<string, CodingScope>();
  for (const scope of scopes) {
    const normalized = normalizedScope(parseCoding("scope", scope));
    entries.set(claimKey(normalized), normalized);
  }
  if (!entries.size || entries.size > MAX_DRAIN_SCOPES) throw new CodingError("Invalid scope inventory size");
  return entries;
}

export function scopeKeys(scopes: CodingScope[]) { return [...partitions(scopes).keys()].sort(); }

export function beginCutoverDrain(tasks: TaskStore, authority: CodingAuthority, scopes: CodingScope[]) {
  return beginDrain(tasks, authority, scopes, "cutover");
}

export function beginFenceDrain(tasks: TaskStore, authority: CodingAuthority, scopes: CodingScope[]) {
  return beginDrain(tasks, authority, scopes, "fence");
}

async function beginDrain(tasks: TaskStore, authority: CodingAuthority, scopes: CodingScope[], purpose: "cutover" | "fence"): Promise<Drain> {
  const entries = partitions(scopes), keys = [...entries.keys()].sort();
  return tasks.commitScopeDrain(entries.values(), async tx => {
    authority.requireSupervisor(tasks);
    const token = randomUUID(), since = Date.now(), batch = codingDigest(keys);
    for (const [key, scope] of entries) {
      const claim = await scopeIn(tx, key);
      if (purpose === "cutover" && claim.gate?.type === "managed") throw new CodingError("Coding scope is already managed");
      delete claim.releasedBy;
      claim.gate = { type: "draining", since, token, batch, scope };
      claim.revision++;
      parseCoding("claim", claim);
    }
    return { keys, token, since };
  });
}

function requireInventory(drain: Drain, proof: Inventory): void {
  const { observedAt, inventoryRef } = proof, now = Date.now();
  if (!drain.keys.length || drain.keys.length > MAX_DRAIN_SCOPES) throw new CodingError("Invalid scope inventory size");
  if (proof.token !== drain.token) throw new CodingError("Missing fresh scope inventory for this drain");
  if (proof.quiescent !== true) throw new CodingError("Inventory does not prove quiescence");
  if (!inventoryRef.trim()) throw new CodingError("Missing scope inventory reference");
  if (!Number.isSafeInteger(observedAt)) throw new CodingError("Invalid scope inventory timestamp");
  if (observedAt > now) throw new CodingError("Scope inventory is from the future");
  if (now - observedAt > INVENTORY_MAX_AGE_MS) throw new CodingError("Missing fresh scope inventory: observation expired");
  if (observedAt < drain.since) throw new CodingError("Scope inventory predates the drain");
}

export async function withFreshInventory(tasks: TaskStore, authority: CodingAuthority, source: Drain, inventory: Inventory,
  transition: (tx: Tx, drain: Drain, proof: Inventory) => Promise<void>) {
  const drain = structuredClone(source), proof = structuredClone(inventory);
  await tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    requireInventory(drain, proof);
    await transition(tx, drain, proof);
    requireInventory(drain, proof);
  }, BACKGROUND_CONTEXT, { persistence: { kind: "immediate" } });
}

/** The trusted inventory reader must attest to this entire drained set, including old flights. */
export function completeCodingDrain(tasks: TaskStore, authority: CodingAuthority, source: Drain, inventory: Inventory) {
  return withFreshInventory(tasks, authority, source, inventory, async (tx, drain, proof) => {
    const { keys, token, since } = drain, { inventoryRef, observedAt } = proof;
    const batch = codingDigest(keys);
    const open = parseCoding("open", await tx.doc(codingOpen));
    for (const key of keys) {
      const claim = checkScopeClaim(key, parseCoding("claim", await codingClaims.valueIn(tx, key)));
      const gate = claim.gate;
      if (!gate || gate.token !== token || gate.batch !== batch || gate.since !== since) throw new CodingError("Stale coding drain");
      if (gate.type === "managed" && gate.observedAt === observedAt && gate.inventoryRef === inventoryRef) continue;
      if (gate.type !== "draining") throw new CodingError("Coding scope is already managed");
      if (open.outside.some(item => item.claimKeys.includes(key))) throw new CodingError("Coding scope has an outside reservation");
      if (open.leads?.some(lead => lead.claimKeys.includes(key))) throw new CodingError("Coding scope has a protected lead");
      if (claim.reservations.length) throw new CodingError("Coding scope has outstanding reservations");
      claim.gate = { ...gate, type: "managed", observedAt, inventoryRef };
      claim.revision++;
      parseCoding("claim", claim);
    }
  });
}
