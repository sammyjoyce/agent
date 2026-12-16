import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { EmbeddingSpace } from "../../src/generated/EmbeddingSpace.js";
import { SearchIndex } from "../../src/search.js";
import { mutatePublished, type StagedChunk } from "../../src/search-mutations.js";

const CHUNKER = "message-utf8-2048-overlap-256-v4";

export async function seedPublishedConversation(options: {
  path: string;
  conversationId: string;
  watermark: string;
  space: EmbeddingSpace;
  count: number;
  text: (ordinal: number) => string;
  sourceRefs?: string[];
  embedding: (ordinal: number) => Uint8Array;
}): Promise<void> {
  const index = new SearchIndex(options.path);
  await index.close();
  const extension = process.env.AGENT_SQLITE_VEC;
  assert.ok(extension);
  const database = new DatabaseSync(options.path, { allowExtension: true });
  try {
    database.loadExtension(extension);
    database.enableLoadExtension(false);
    database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL");
    if (database.prepare("SELECT 1 FROM metadata WHERE key='space'").get() === undefined) {
      mutatePublished(database, { type: "space", space: options.space });
    }
    mutatePublished(database, { type: "dirty", conversation_id: options.conversationId });
    const row = database.prepare("SELECT revision FROM conversations WHERE id=?").get(options.conversationId);
    assert.ok(typeof row?.revision === "number");
    const sourceRefs = [...new Set(options.sourceRefs ?? [])].sort();
    const chunks: StagedChunk[] = Array.from({ length: options.count }, (_, ordinal) => {
      const text = options.text(ordinal);
      return {
        entry_id: `entry-${ordinal}`,
        ordinal,
        part: 0,
        hash: createHash("sha256").update(`${CHUNKER}\0${text}`).digest("hex"),
        text,
        source_refs: sourceRefs,
        embedding: options.embedding(ordinal),
      };
    });
    mutatePublished(database, { type: "stage", conversation_id: options.conversationId, run: "seed", chunks });
    mutatePublished(database, {
      type: "publish",
      conversation_id: options.conversationId,
      run: "seed",
      watermark: options.watermark,
      revision: row.revision,
      gaps: [],
      vectors: true,
    });
  } finally {
    database.close();
  }
}
