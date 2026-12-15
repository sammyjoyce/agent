import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface AuthorityGrant {
  readonly coordinator: string;
  readonly holder: string | null;
}

export interface LocalCredential extends AuthorityGrant {
  readonly token: string;
}

export interface LocalAuthority {
  readonly url: string;
  readonly credentials: readonly LocalCredential[];
  stop(): Promise<void>;
  restart(): Promise<void>;
}

const runtimeRoot = fileURLToPath(new URL("../../../", import.meta.url));
const MISSING_WRANGLER = "wrangler is not on PATH. Run the failover tests inside the flake's ci shell: nix develop .#ci";
/**
 * Runs wrangler as the leader of its own process group, beside a watcher that
 * kills the group when this test process's end of stdin closes. A runner that
 * kills the test process with a signal then leaves no workerd behind.
 * File descriptor 3 carries Wrangler's IPC messages.
 */
const GROUP_WITH_WATCHER = `command -v wrangler >/dev/null || exit 127
exec 4<&0
{ read -r _ <&4; kill -KILL -- -$$; } &
exec wrangler "$@" </dev/null 4<&-`;

/**
 * Signals a process group and says whether any member was still there. macOS
 * answers EPERM while the only members left are exiting, so that counts as present.
 */
function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-group, signal);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function stopGroup(group: number): Promise<void> {
  signalGroup(group, "SIGTERM");
  const force = Date.now() + 5_000, deadline = force + 10_000;
  while (signalGroup(group, 0)) {
    if (Date.now() > deadline) throw new Error(`Process group ${group} of wrangler dev outlived SIGKILL`);
    if (Date.now() > force) signalGroup(group, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Every `CLOUDFLARE_*` and `CF_*` variable is removed and HOME points at the
 * temporary directory, so wrangler can find no login. It also skips the
 * banner's npm update check and the download of request.cf data from
 * Cloudflare.
 */
export async function startAuthority(options: {
  readonly context: { after(hook: () => Promise<void>): void };
  readonly grants: readonly AuthorityGrant[];
  readonly maxDatabaseBytes?: number;
  readonly trimBatchRows?: number;
}): Promise<LocalAuthority> {
  const directory = await mkdtemp(join(tmpdir(), "beep-boop-authority-"));
  const home = join(directory, "home");
  await mkdir(home);
  const config = JSON.parse(await readFile(join(runtimeRoot, "failover/wrangler.jsonc"), "utf8")) as { main: string };
  await writeFile(join(directory, "wrangler.json"), JSON.stringify({ ...config, main: join(runtimeRoot, "failover", config.main) }));

  const credentials = options.grants.map((grant) => ({ ...grant, token: randomBytes(32).toString("hex") }));
  const secret = JSON.stringify(credentials.map(({ coordinator, holder, token }) =>
    ({ coordinator, holder, token_sha256: createHash("sha256").update(token).digest("hex") })));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("CLOUDFLARE_") && !name.startsWith("CF_")));
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), WRANGLER_SEND_METRICS: "false",
    WRANGLER_HIDE_BANNER: "true", CLOUDFLARE_CF_FETCH_ENABLED: "false" });

  let group: number | undefined;
  let boundUrl: string;

  async function launch(): Promise<string> {
    const vars = [`AUTHORITY_CREDENTIALS:${secret}`];
    if (options.maxDatabaseBytes !== undefined) vars.push(`AUTHORITY_MAX_DATABASE_BYTES:${options.maxDatabaseBytes}`);
    if (options.trimBatchRows !== undefined) vars.push(`AUTHORITY_TRIM_BATCH_ROWS:${options.trimBatchRows}`);
    const started = spawn("bash", ["-c", GROUP_WITH_WATCHER, "wrangler", "dev", "--local", "--config", join(directory, "wrangler.json"),
      "--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0",
      "--persist-to", join(directory, "state"), "--show-interactive-dev-session=false", "--log-level", "warn",
      ...vars.flatMap((entry) => ["--var", entry])], { cwd: directory, env, detached: true, stdio: ["pipe", "pipe", "pipe", "ipc"] });
    group = started.pid;
    let output = "";
    const collect = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-20_000); };
    started.stdout?.on("data", collect);
    started.stderr?.on("data", collect);
    const startup = new AbortController();
    const timer = setTimeout(() => startup.abort(new Error(`wrangler dev did not answer within 90 s:\n${output}`)), 90_000);
    started.once("error", (error) => startup.abort(error));
    started.once("exit", (code, signal) => startup.abort(new Error(code === 127 ? MISSING_WRANGLER :
      `wrangler dev exited (${code ?? signal}) before it answered:\n${output}`)));
    try {
      // Wrangler reports the port its proxy actually bound.
      const [message] = await once(started, "message", { signal: startup.signal });
      const ready = JSON.parse(message);
      assert.equal(ready.event, "DEV_SERVER_READY");
      assert.equal(ready.ip, "127.0.0.1");
      assert.ok(Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535);
      const url = `http://127.0.0.1:${ready.port}`;
      for (;;) {
        startup.signal.throwIfAborted();
        const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(1_000)]);
        const response = await fetch(url, { signal, redirect: "manual" }).catch(() => undefined);
        if (response !== undefined) {
          assert.equal(response.status, 400, `Unexpected response from ${url}`);
          try {
            assert.deepEqual(await response.json(), { error: "The path is not one the authority serves." });
            return url;
          } catch (error) {
            if (error !== signal.reason) throw error;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } catch (error) {
      const failure = startup.signal.reason ?? error;
      await halt();
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  async function halt(): Promise<void> {
    if (group !== undefined) await stopGroup(group);
  }

  let stopped = false;
  const authority: LocalAuthority = {
    get url() { return boundUrl; },
    credentials,
    async stop() {
      if (stopped) return;
      stopped = true;
      await halt();
      await rm(directory, { recursive: true, force: true });
    },
    async restart() {
      await halt();
      boundUrl = await launch();
    },
  };
  options.context.after(() => authority.stop());
  boundUrl = await launch();
  return authority;
}
