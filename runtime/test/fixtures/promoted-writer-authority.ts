import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { arrayBuffer } from "node:stream/consumers";
import worker, { type AuthorityEnv } from "../../src/failover/authority-worker.js";
import { counter, object, parseAuthorityCommand, text, uuid } from "../../src/failover/authority-wire.js";
import { sha256Hex } from "../../src/failover/log-entry.js";
import { primaryHolder, standbyHolder } from "./failover-authority-cells.js";
import { MemoryAuthority } from "./failover-memory-authority.js";

function environment(coordinator: string, credentials: string): AuthorityEnv {
  const store = new MemoryAuthority();
  const key = (path: string) => {
    assert.ok(path.startsWith(coordinator + "/"));
    return path.slice(coordinator.length + 1);
  };
  return {
    AUTHORITY_CREDENTIALS: credentials,
    AUTHORITY: {
      idFromName: name => name,
      get(id) {
        assert.equal(id.toString(), coordinator);
        return { async fetch(request) {
          const message: unknown = await request.json();
          assert.ok(message && typeof message === "object" && "name" in message);
          if (message.name === "record") {
            const record = await store.record();
            return record ? Response.json(record) : new Response(null, { status: 404 });
          }
          if (message.name === "command" && "command" in message) return Response.json(await store.command(parseAuthorityCommand(message.command)));
          assert.ok(message.name === "log" && "after" in message && "limit" in message);
          return Response.json(await store.log(counter(message.after, "after"), counter(message.limit, "limit")));
        } };
      },
    },
    BLOBS: {
      async head(path) {
        const bytes = store.blobs.get(key(path));
        return bytes ? { size: bytes.byteLength } : null;
      },
      async put(path, bytes) {
        await store.putBlob(key(path), new Uint8Array(bytes));
        return { size: bytes.byteLength };
      },
      async get(path) {
        const bytes = store.blobs.get(key(path));
        return bytes ? { size: bytes.byteLength, body: new Blob([Uint8Array.from(bytes)]).stream() } : null;
      },
    },
  };
}

const parseRun = object<{ port: number; input: string; connection: string }>({ port: counter, input: text, connection: uuid });

export async function serveWriterAuthority(directory: string, coordinator: string, input: string, initialize: () => Promise<void>) {
  assert.deepEqual(await readdir(directory), []);
  const secrets = join(directory, "private");
  await mkdir(secrets, { mode: 0o700 });
  const credentials = [];
  for (const holder of [primaryHolder, standbyHolder]) {
    const token = randomUUID();
    await writeFile(join(secrets, holder), token, { flag: "wx", mode: 0o600 });
    credentials.push({ holder, coordinator, token_sha256: sha256Hex(token) });
  }
  const env = environment(coordinator, JSON.stringify(credentials));
  const server = createServer(async (request, response) => {
    const method = request.method;
    assert.ok(method && request.url);
    const headers = { authorization: request.headers.authorization ?? "" };
    const init: RequestInit = { method, headers };
    if (method === "POST" || method === "PUT") {
      try { init.body = await arrayBuffer(request); }
      catch (error) {
        if (request.destroyed && !request.complete) return;
        throw error;
      }
    }
    const result = await worker.fetch(new Request("http://127.0.0.1" + request.url, init), env);
    response.writeHead(result.status).end(Buffer.from(await result.arrayBuffer()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await writeFile(join(secrets, "run.json"), JSON.stringify({ port: address.port, input, connection: randomUUID() }), { flag: "wx", mode: 0o600 });
    await initialize();
    for await (const _ of process.stdin) assert.fail("The authority accepts only EOF");
  } finally { server.close(); }
}

export async function writerSessions(directory: string, coordinator_id: string, input: string) {
  const secrets = join(directory, "private");
  const run = parseRun(JSON.parse(await readFile(join(secrets, "run.json"), "utf8")), "run");
  assert.ok(run.port > 0 && run.port <= 65535 && run.input === input);
  const session = (holder: string) => ({ holder, coordinator_id, url: `http://127.0.0.1:${run.port}`, token_file: join(secrets, holder) });
  return { primary: session(primaryHolder), standby: session(standbyHolder), connection: run.connection };
}
