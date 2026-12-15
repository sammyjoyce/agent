import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, type Harness, type JsonObject, type StoredDocument, type Tx } from "@earendil-works/pi-durable";
import { setImmediate } from "node:timers/promises";
import { createHash } from "node:crypto";
import type { Draft } from "@earendil-works/chord/delta";

const PAGE_SIZE = 128;
const MIGRATION_BATCH = 32;
const MIGRATION_BYTES = 4 * 1024 * 1024;

/** Small directory pages locate independently checkpointed Pi records. */
export class PartitionedRecords<T extends JsonObject> {
  readonly directory;
  readonly pages;
  readonly records;
  private readonly membership;
  private preparing: Promise<void> | undefined;
  private emptyLegacy = false;
  constructor(kind: string, checkpointRecords: boolean | number = true, legacy: "migrate" | "none" = "migrate") {
    this.directory = defineDoc<{ count: number; migrated: number; complete: boolean }>({ kind: kind + ".directory", scope: "session", version: 1,
      initial: () => ({ count: 0, migrated: 0, complete: legacy === "none" }), checkpointWhen: () => true });
    this.pages = defineDocFamily<{ keys: string[] }, null>({ kind: kind + ".pages", scope: "session", family: true, version: 1,
      initial: () => ({ keys: [] }), checkpointWhen: () => true });
    this.records = defineDocFamily<{ value: T | null; ordinal: number }, null>({ kind: kind + ".records", scope: "session", family: true, version: 1,
      initial: () => ({ value: null, ordinal: -1 }), checkpointWhen: (_value, _ops, info) =>
        typeof checkpointRecords === "number" ? info.deltasSinceBase >= checkpointRecords : checkpointRecords });
    this.membership = defineDocFamily<{ keys: string[] }, null>({ kind: kind + ".membership", scope: "session", family: true, version: 1,
      initial: () => ({ keys: [] }), checkpointWhen: () => false });
  }
  private bucket(key: string): string { return createHash("sha256").update(key).digest("hex").slice(0, 2); }
  async valueIn(tx: Tx, key: string): Promise<Draft<T> | undefined> {
    if (!(await tx.doc(this.membership, this.bucket(key), null)).keys.includes(key)) return undefined;
    return (await tx.doc(this.records, key, null)).value ?? undefined;
  }
  async insertIn(tx: Tx, key: string, value: T): Promise<{ value: Draft<T>; inserted: boolean }> {
    const slot = await tx.doc(this.records, key, null);
    const inserted = slot.value === null;
    if (inserted) {
      const directory = await tx.doc(this.directory);
      if (this.emptyLegacy) directory.complete = true;
      (await tx.doc(this.pages, String(Math.floor(directory.count / PAGE_SIZE)), null)).keys.push(key);
      (await tx.doc(this.membership, this.bucket(key), null)).keys.push(key);
      slot.ordinal = directory.count; directory.count += 1;
      Object.assign(slot, { value });
    }
    if (slot.value === null) throw new Error("Partitioned record was not admitted");
    return { value: slot.value, inserted };
  }
  /** Offline inventory. Visit even records missing from the directory; never iterate to a stored count. */
  async inspect(read: (definition: { kind: string; version: number; family?: true }) => AsyncIterable<StoredDocument>,
    visit: (key: string, value: JsonObject) => void): Promise<boolean> {
    let count = 0, consistent = true;
    for await (const { value } of read(this.directory.definition)) {
      const { count: size, migrated, complete } = value;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof migrated !== "number" ||
          !Number.isSafeInteger(migrated) || migrated < 0 || typeof complete !== "boolean") throw new Error("Malformed record directory");
      count = size;
      consistent = complete && migrated <= size && (!this.directory.definition.initial().complete || migrated === 0);
    }
    const listed = new Map<number, string>(), indexed = new Set<string>();
    for (const family of [this.pages, this.membership]) {
      for await (const { record: { key }, value: { keys } } of read(family.definition)) {
        if (key === undefined || !Array.isArray(keys)) throw new Error("Malformed record index");
        const page = Number(key);
        if (family === this.pages && (!Number.isSafeInteger(page * PAGE_SIZE) || page < 0 || String(page) !== key || keys.length > PAGE_SIZE)) consistent = false;
        if (family === this.membership && !/^[a-f0-9]{2}$/u.test(key)) consistent = false;
        for (const [offset, item] of keys.entries()) {
          if (typeof item !== "string") throw new Error("Malformed record index key");
          if (family === this.pages) listed.set(page * PAGE_SIZE + offset, item);
          else {
            if (key !== this.bucket(item) || indexed.has(item)) consistent = false;
            indexed.add(item);
          }
        }
      }
    }
    let size = 0;
    for await (const { record: { key }, value: { value, ordinal } } of read(this.records.definition)) {
      if (value === null && ordinal === -1) continue;
      if (key === undefined || typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) ||
          !value || typeof value !== "object" || Array.isArray(value)) throw new Error("Malformed record slot");
      if (ordinal < 0 || ordinal >= count || listed.get(ordinal) !== key || !indexed.delete(key)) consistent = false;
      size++;
      visit(key, value);
    }
    return consistent && size === count && listed.size === count && !indexed.size;
  }
  /** Transactional inventory for atomic ownership-generation transitions. */
  async *valuesIn(tx: Tx): AsyncIterable<Draft<T>> {
    const { count } = await tx.doc(this.directory);
    for (let page = 0; page < Math.ceil(count / PAGE_SIZE); page++) {
      for (const key of (await tx.doc(this.pages, String(page), null)).keys) {
        const value = await this.valueIn(tx, key);
        if (value !== undefined) yield value;
      }
    }
  }
  async get(session: Harness, key: string): Promise<T | undefined> {
    return (await session.snapshot(this.records, key, BACKGROUND_CONTEXT))?.value ?? undefined;
  }
  async selected(session: Harness, keys: readonly string[]): Promise<T[]> {
    const slots = await Promise.all([...new Set(keys)].map(key => session.snapshot(this.records, key, BACKGROUND_CONTEXT)));
    const selected: { ordinal: number; value: T }[] = [];
    for (const slot of slots) if (slot !== undefined && slot.value !== null) selected.push({ ordinal: slot.ordinal, value: slot.value });
    return selected.sort((left, right) => right.ordinal - left.ordinal).map(slot => slot.value);
  }
  async *values(session: Harness, reverse = false): AsyncIterable<T> {
    const directory = await session.snapshot(this.directory, BACKGROUND_CONTEXT);
    const count = directory?.count ?? 0, pages = Math.ceil(count / PAGE_SIZE);
    for (let offset = 0; offset < pages; offset += 1) {
      const page = reverse ? pages - 1 - offset : offset;
      const saved = await session.snapshot(this.pages, String(page), BACKGROUND_CONTEXT);
      const keys = [...saved?.keys ?? []];
      if (reverse) keys.reverse();
      for (const key of keys) {
        const value = await this.get(session, key);
        if (value === undefined) throw new Error("Partitioned record directory is incomplete");
        yield value;
      }
    }
  }
  prepare(session: Harness, legacy: () => Promise<readonly T[]>, key: (value: T) => string,
    indexed?: (tx: Tx, value: Draft<T>, inserted: boolean) => Promise<void>): Promise<void> {
    return this.preparing ??= this.migrate(session, legacy, key, indexed).catch((error: unknown) => { this.preparing = undefined; throw error; });
  }
  private async migrate(session: Harness, legacy: () => Promise<readonly T[]>, key: (value: T) => string,
    indexed?: (tx: Tx, value: Draft<T>, inserted: boolean) => Promise<void>): Promise<void> {
    const saved = await session.snapshot(this.directory, BACKGROUND_CONTEXT);
    if (saved?.complete) return;
    const values = await legacy();
    if (values.length === 0 && saved === undefined) { this.emptyLegacy = true; return; }
    for (;;) {
      const finished = await session.commit(async (tx) => {
        const directory = await tx.doc(this.directory);
        if (directory.complete) return true;
        let end = directory.migrated, bytes = 0;
        while (end < values.length && end - directory.migrated < MIGRATION_BATCH) {
          const value = values[end], size = value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value));
          // An old oversized original still makes progress as its own batch.
          if (end > directory.migrated && bytes + size > MIGRATION_BYTES) break;
          bytes += size; end += 1;
        }
        for (let index = directory.migrated; index < end; index += 1) {
          const value = values[index];
          if (value !== undefined) {
            const saved = await this.insertIn(tx, key(value), structuredClone(value));
            await indexed?.(tx, saved.value, saved.inserted);
          }
        }
        directory.migrated = end; directory.complete = end === values.length;
        return directory.complete;
      }, BACKGROUND_CONTEXT);
      if (finished) return;
      await setImmediate();
    }
  }
}
