import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import type { CodingClaim } from "../generated/CodingClaim.js";
import type { CodingHolder } from "../generated/CodingHolder.js";
import type { CodingOutside } from "../generated/CodingOutside.js";
import type { CodingReservation } from "../generated/CodingReservation.js";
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
  if (gate && (!/^[0-9a-f]{64}$/u.test(gate.batch) || !claim.revision || (gate.type === "managed" && gate.observedAt < gate.since))) {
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

type Drain = { keys: string[]; token: string; since: number };
type Inventory = { token: string; inventoryRef: string; observedAt: number; quiescent: true };

/** Freeze all origins before taking inventory. A later drain invalidates the previous proof. */
export async function beginCodingDrain(tasks: TaskStore, authority: CodingAuthority, scopes: CodingScope[]): Promise<Drain> {
  const keys = [...new Set(scopes.map(scope => claimKey(normalizedScope(parseCoding("scope", scope)))))].sort();
  if (!keys.length || keys.length > 128) throw new CodingError("Invalid scope inventory size");
  return tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    const token = randomUUID(), since = Date.now(), batch = codingDigest(keys);
    for (const key of keys) {
      const claim = await scopeIn(tx, key);
      claim.gate = { type: "draining", since, token, batch };
      claim.revision++;
      parseCoding("claim", claim);
    }
    return { keys, token, since };
  }, BACKGROUND_CONTEXT);
}

/** The trusted inventory reader must attest to this entire drained set, including old flights. */
export async function completeCodingDrain(tasks: TaskStore, authority: CodingAuthority, drain: Drain, proof: Inventory): Promise<void> {
  const { keys, token, since } = structuredClone(drain);
  const { inventoryRef, observedAt, quiescent, token: observedToken } = proof;
  const batch = codingDigest(keys);
  await tasks.session.commit(async tx => {
    authority.requireSupervisor(tasks);
    const now = Date.now();
    if (!keys.length || keys.length > 128 || observedToken !== token || quiescent !== true || !Number.isSafeInteger(observedAt) ||
        observedAt < since || observedAt > now || now - observedAt > 60_000) throw new CodingError("Missing fresh scope inventory");
    const open = parseCoding("open", await tx.doc(codingOpen));
    const occupied = new Set([...open.outside, ...open.leads ?? []].flatMap(item => item.claimKeys));
    for (const key of keys) {
      const claim = checkScopeClaim(key, parseCoding("claim", await codingClaims.valueIn(tx, key)));
      const gate = claim.gate;
      if (!gate || gate.token !== token || gate.batch !== batch || gate.since !== since) throw new CodingError("Stale coding drain");
      if (gate.type === "managed" && gate.observedAt === observedAt && gate.inventoryRef === inventoryRef) continue;
      if (gate.type !== "draining" || claim.reservations.length || occupied.has(key)) throw new CodingError("Coding scope is not quiescent");
      claim.gate = { type: "managed", token, since, batch, observedAt, inventoryRef };
      claim.revision++;
      parseCoding("claim", claim);
    }
  }, BACKGROUND_CONTEXT);
}
