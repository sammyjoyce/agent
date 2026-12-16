# Setup

Install [Rex](https://www.superlogical.com/rex) and Tailscale on each execution
machine. Connect them to the same authorized tailnet. Provider CLIs keep their
own accounts and credentials; agent does not duplicate that setup.

## Coordinator

Choose one machine that stays on. It owns conversations, shared settings,
background intake and the main agent.

```sh
nix profile add github:jessfraz/beep-boop
beep-boop init
beep-boop serve
```

`beep-boop init` creates `~/.config/agent/config.toml` with private permissions
and refuses to overwrite an existing file.

`beep-boop serve` listens on the native Tailscale interface at port 43187 and a
private local Unix socket. Leave it running, then use another terminal:

```sh
beep-boop login
beep-boop status
beep-boop chat
```

Start the service before login. Otherwise the CLI starts a local-only daemon,
which owns the same database and prevents a second coordinator from starting. A
Nix service also satisfies this ordering. `beep-boop login` opens ChatGPT
sign-in; complete any identity check in the browser. Credentials are stored
privately and refreshed by the app. No Codex credential copying is required.

ChatGPT is the default provider. A signed-out chat reports
`Not signed in to ChatGPT. Run beep-boop login.` Other Pi providers can use
their supported environment or ambient credentials. Beep Boop does not provide
an interactive login flow for every provider.

## Worker or CLI client

On another execution machine:

```sh
nix profile add github:jessfraz/beep-boop
beep-boop init --coordinator tailscale://100.64.0.10
beep-boop serve
```

Replace the invented address with the coordinator's native Tailscale IPv4
address. The port is optional. The worker announces its native Rex identity
and local launch paths, and keeps a reverse connection to the coordinator.
Rex host labels and endpoints are reused when present in its shared host
inventory; a machine can also announce its own native Rex metadata. There is
no second host list to maintain in agent settings.

### Linux VM workers over SSH (without Tailscale)

On Linux worker VMs that reach Rex over SSH rather than Tailscale:

```sh
rex server install --yes --label worker-vm ssh://worker.example.invalid
rex hosts add worker-vm ssh://worker.example.invalid
```

Non-interactive SSH authentication (`ssh-agent` and an already accepted
`known_hosts` entry from running `ssh worker.example.invalid` once) must succeed
without terminal prompts. A worker started with
`beep-boop --rex-server ssh://worker.example.invalid serve` or registered with an
`ssh://` entry in `rex hosts` announces that SSH endpoint during node discovery
when Tailscale HTTPS is absent.

Use `beep-boop chat` from any directory in another terminal. It always reaches
the configured coordinator. Caller project information accompanies the request;
shared context and conversation storage stay on the coordinator.
`beep-boop nodes` shows registered machines and which are online.

In the TUI, `beep-boop` opens that same saved main conversation and attaches to
ongoing work. `/exit` or Ctrl+C detaches main chat while the work continues. If
closing waits on an input receipt, press Ctrl+C again to exit the client.
Accepted work continues. If delivery was unconfirmed, check saved history before
sending the message again. Reopen it to see live progress, steer or queue more
context. Saved messages load automatically in the background while the composer
remains usable.

### Terminal program resume in Rex (`OSC 7577`)

When started in a terminal that provides `OSC7577_TOKEN` (such as Rex),
`beep-boop` removes `OSC7577_TOKEN` from its environment before starting worker
threads or child processes so tools, scripts and workers cannot inherit it.
Interactive chat TUI reports a resume command:

- Main chat: `beep-boop chat` (plus any explicit scope flags repeated as typed:
  `--coordinator`, `--config`, `--state-dir`, `--instructions`, `--runtime`,
  `--rex-server`).
- Sidechats and resumed conversations: `beep-boop chat --conversation <id>`
  (plus any explicit scope flags repeated as typed).

Scope flags keep their original order, `--flag=value` / `--flag value` form, and
raw path spelling against the preserved local launch `cwd`, so Rex's `flags`
trust verifier matches the launched command line directly. Transient flags
(`--model`, `--provider`, `--reasoning`, `--fast`, `--sidechat`, initial
prompts) are never repeated, and the reported `cwd` stays the local launch
directory even while inspecting a remote conversation. Coordinator-allocated
`run-task` worker panes do not register `OSC 7577` resume commands. Explicit
user quit (`Ctrl+C`, `Ctrl+D`, `/exit`, `/quit`) clears the terminal's resume
record; `SIGTERM`, `SIGHUP`, and terminal loss leave it in place so the terminal
can bring the session back.

To let Rex resume `beep-boop chat` in `init.lua` (verify with `rex config check`;
see Rex's [Program Resume docs](https://www.superlogical.com/rex/docs/build/program-resume)):

```lua
local beep_boop_flags = {
  ["--coordinator"] = { "keep", values = 1 },
  ["--config"] = { "keep", values = 1 },
  ["--state-dir"] = { "keep", values = 1 },
  ["--instructions"] = { "keep", values = 1 },
  ["--runtime"] = { "keep", values = 1 },
  ["--rex-server"] = { "keep", values = 1 },
  ["--conversation"] = { "drop", values = 1 },
  ["--sidechat"] = { "drop", values = 1 },
  ["--provider"] = { "drop", values = 1 },
  ["--model"] = { "drop", values = 1 },
  ["--reasoning"] = { "drop", values = 1 },
  ["--default-reasoning"] = "drop",
  ["--fast"] = "drop",
  ["--no-fast"] = "drop",
}
rex.set("resume.trust.beep_boop_main", {
  command = { "beep-boop", "chat" },
  flags = beep_boop_flags,
})
rex.set("resume.trust.beep_boop_conversation", {
  command = { "beep-boop", "chat", "--conversation", rex.match.id },
  flags = beep_boop_flags,
})
```

If you set `AGENT_COORDINATOR=<host>` in the environment instead of passing
`--coordinator <host>` on the command line, `beep-boop` reports
`--coordinator <host>` so restarts do not fall back to a local coordinator; add
an explicit trust rule without `flags` (for example
`command = { "beep-boop", "chat", "--coordinator", "example-host" }`) or pass
`--coordinator` on the command line.

Task sessions open directly into an interactive `Chat` tab. Reply there or
through the main agent; both use the same task conversation. Named child tabs
return results while remaining available for follow-ups. Live activity shows
tool names and exposed provider thinking text.

TTY sessions use a Markdown TUI with model, reasoning, directory and activity
status. Enter steers active work; Tab queues a separate follow-up turn. Queued
messages run in FIFO order. Esc stops, and Shift+Enter or Alt+Enter inserts a
newline. Press `?` in an empty editor or use `/help` for commands and shortcuts,
generated from the same definitions used to parse them.
Pending messages share compact previews above the composer; each keeps its own
delivery state and appears once in history when placed.
Presentation follows the installed Codex CLI 0.165 conventions: prompt gutters,
neutral Markdown replies, exposed reasoning summaries, bounded tool output,
an unbordered composer and colored model/directory context. Live and restored
messages share the same typed cells. Ctrl+T opens the transcript; Enter on a
saved tool reads its private arguments and output on demand.
Esc returns to chat without stopping its work.

The reference implementations are Codex's [message cells](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/tui/src/history_cell/messages.rs),
[tool cells](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/tui/src/exec_cell/render.rs)
and [composer](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/tui/src/bottom_pane/chat_composer.rs).

In chat, input sent after Esc waits for its stop receipt; editing and other
chats stay responsive. If stopping cannot be confirmed, the input stays unsent
for recovery. Pi's compaction shows as **Compacting context**; current
instructions reload before the next model round. Select transcript text with the
terminal's normal copy/paste controls; the wheel and trackpad use native
terminal scrollback. PgUp/PgDn scroll the loaded conversation or shortcut help.
On a Mac, use Fn+Up/Fn+Down. Up/Down recalls sent prompts when the editor is
empty; slash commands offer completion. Use `beep-boop --no-tui chat` for plain
output or `beep-boop --json chat` for protocol events.

Oversized checkpoints are summarized in bounded fragments, including large
individual inputs and tool results. Completed fragments and their usage are
saved together, so interruption can resume without repeating those requests.
Pi retains the original entries and owns final checkpoint placement. An
incomplete summary keeps the source available for a later retry.

Reopen the CLI after updating it to load presentation changes. Detaching an
older client preserves server-owned work and saved history.

Temporary connection loss shows `Reconnecting` until the same chat reattaches.
Drafts and queued inputs stay in place; saved input IDs reconcile delivery.
The phone persists coordinator acknowledgements, so returning to the app does
not turn a saved message into an uncertain send. Delivery and processing are
separate: work can be queued, running, completed, stopped or blocked. Completed
work is normal; blocked work explains the required recovery. A main run that
Pi ends after repeated restarts leaves its input stopped, and the next message
starts a new run. Reconnecting alone never retries work.
An unconfirmed write is never resent automatically. Exiting during an outage
saves pending input under the local state directory.

Drag files into the terminal composer to attach them. Complete shell-escaped
file paths become attachment chips; ordinary text stays in the prompt. Up to
eight files of 16 MiB each are copied before transfer. Backspace in an empty
editor removes the last attachment. Images use Pi's model image input; other
files are available to agent tools on the execution host.

`/resume` opens a saved-chat picker in this terminal. Filter by title or ID,
press Enter to choose, or Esc to keep the current chat and draft. Browsing
history does not start work. A new message reuses the selected conversation's
worker, reopening its Rex session in the background when needed.

Standing **side chats** separate ongoing topics from the main conversation while
keeping shared knowledge available to Main and tasks (unless marked isolated).
Marking a side chat **isolated** excludes it and its delegated tasks from
cross-conversation search and the conversation catalog, but is a search
boundary only: another chat can still list its title, charter and seed via
`list_sidechats`, read its transcript directly by ID with `read_task`, or switch
isolation off via `update_sidechat`. Routine updates from a side chat's delegated
tasks land back in that side chat, while blocking questions waiting on you
(`waiting` with `target: "owner"`) automatically surface in the main
conversation:

```sh
beep-boop sidechats list
beep-boop sidechats create "Release Prep" --charter "Track release blockers." --notifications on
beep-boop sidechats update release-prep --pin --notifications inherit
beep-boop chat --sidechat release-prep
```

Inside `beep-boop chat`, use `/sidechat` to list active topics,
`/sidechat <slug-or-id>` to switch into one, and `/main` to return to the main
conversation. On iOS, tap the **Side chats** toolbar button (or **Connection →
Side chats**) to browse, create, pin, archive or configure per-topic charter,
isolation, model and push-notification settings, or long-press a message in Main
and choose **Start side chat from this**.

Use `/model`, `/reasoning` or `/fast` to change the current conversation, and
`/status` to inspect its effective settings, connection and available plan usage.
`/model` without an argument lists models; `/fast` alone toggles fast mode.
Changes persist when the conversation reopens and apply to the next model
generation. TOML supplies defaults for new work. `/help` has the accepted
arguments; Pi validates model capabilities.

`/goal <objective>` gives the current conversation one persistent objective.
In main it starts a task on the default host. In a task view it uses that task.
When a turn ends without a verified result, the task continues on its own, up
to five times per activation. A turn that fails, for example on a provider
error, does not continue. Neither does a turn that leaves the task waiting on
someone else, until a new message reaches the task. `/goal` shows the
objective, its state and continuations, the task's latest summary and the last
refused attempt. `/goal pause` stops the goal's current turn and queues no more
goal turns. Other messages already queued in the task still run. Pause also
cancels the host action the turn is running, as Esc does, but it cannot undo
an effect that already happened, such as a file write. `/goal resume` starts a
new activation in the same task. A goal completes only when the runtime itself
finds the required text in the named file on the task's host. The task's
history keeps the result of each check that returns while its turn and
activation are still running. A check, passed or failed, that returns after a
pause, Esc or a new activation is discarded. While a goal is open, the task
cannot mark itself resolved. The phone accepts the
same commands for main.

OpenAI Responses models have hosted web search enabled, including page opening
and find-in-page when the model supports them. The same tools apply to the main
agent, tasks and child agents. Citations remain copyable links in saved history.
Availability depends on the model and account; an unsupported tool is reported
as a capability failure. Other providers keep their native tool configuration.
This does not give the agent access to a signed-in Chrome session.

### Chrome

Chrome tools are an optional fallback when an API or CLI cannot complete the
task. They use the selected host's running Chrome, on macOS or Linux. Browser
effects stay on that host even when the coordinator runs elsewhere.

On each host that should provide Chrome, add this section to its private Beep Boop
configuration:

```toml
[browser]
# Optional: pin a profile instead of the last-used one with Playwright installed.
# profile_dir_name = "Profile 1"
# Optional credential launcher prefix; secrets enter only the browser helper.
# credential_command = ["with-credentials", "browser", "--"]
# Optional: an existing Chrome instance's user-data root, not a copied profile.
# user_data_dir = "/example/chrome-data"
```

Install the official [Playwright
extension](https://chromewebstore.google.com/detail/playwright/mmlmfjhmonkocbjadbfplnigmagldckm)
in that existing Chrome profile. Its status page displays a profile-specific
`PLAYWRIGHT_MCP_EXTENSION_TOKEN` . Provide that token to Beep Boop's service
through its private credential environment, directly or through
`credential_command` , then restart the service. Keep the token in a secret
manager and out of Beep Boop configuration, launcher arguments, repository files,
and the Nix store. Installation and pairing are one-time setup; fresh tasks and
service or browser restarts reuse the token without another connection approval
click. Upstream opens a temporary Chrome connector URL containing the token.
Beep Boop discards its output and closes that connector after pairing.

An existing Chrome with native debugging enabled can instead use a loopback
CDP connection:

```toml
[browser]
debugging_port = 9222
```

This selects the connected browser's current profile. Omit `user_data_dir` and
`profile_dir_name` in this mode; they cannot pin a profile through CDP. Native
connections disconnect without quitting Chrome and require no Playwright
extension token. Beep Boop does not launch Chrome or create a replacement profile
when this endpoint is unavailable.

Chrome's `chrome://inspect` connection mode requires approval for each new
connection. Unattended native CDP requires Chrome's command-line debugging
port with a nondefault user-data root. Moving an existing profile needs a
separate migration and launch setup; pointing at an empty directory loses its
signed-in context. Launch setup must handle macOS restoring stock Chrome before
the wrapper. Startup flags cannot be added to an existing process; any recovery
restart must honor Chrome's normal unsaved-work checks. Chrome's upcoming macOS
encryption changes also make default-root cookies incompatible with custom
roots. See Chrome's
[debugging requirements](https://developer.chrome.com/blog/remote-debugging-port)
and the [cookie-key change](https://github.com/chromium/chromium/commit/c7ee20cc2303adf430ec7c1996afa8d20f2f8641).
Migrating a disposable profile is not proof of personal account continuity.

The extension connects to installed Chrome and the selected existing profile.
Chrome for Testing is a disposable test fixture, never a production fallback.
Disposable macOS tests use `--use-mock-keychain` and `--password-store=basic`
to avoid accessing Keychain. These flags do not belong on the user's Chrome.
Extension mode needs no native debugging port. Its connector can start
installed Chrome with that same profile when it is closed.

`profile_dir_name` selects the final directory component shown by Chrome's
profile path, such as `Default` or `Profile 1`. `user_data_dir` selects the
existing browser's data root, not the profile directory inside it. The token
must belong to that exact profile. Confirm the website's account before an
account-specific action. Browser state remains local. Script scope is not a
process security sandbox; the existing task authorization applies to code.

#### Several Chrome profiles

The `[browser]` section itself is the host's default profile, and a section
with no `profiles` keeps working unchanged. To let agents use another signed-in
profile on the same host, install and pair the Playwright extension in that
profile too, then name it under `[browser.profiles]`:

```toml
[browser]
profile_dir_name = "Profile 1"
credential_command = ["/bin/sh", "-c", ". \"$HOME/.secrets/browser.env\"; export PLAYWRIGHT_MCP_EXTENSION_TOKEN; exec \"$@\"", "browser-env"]

[browser.profiles.personal]
profile_dir_name = "Profile 2"
# The variable that holds this profile's own pairing token.
token_env = "EXAMPLE_PERSONAL_EXTENSION_TOKEN"
credential_command = ["/bin/sh", "-c", ". \"$HOME/.secrets/browser.env\"; export EXAMPLE_PERSONAL_EXTENSION_TOKEN; exec \"$@\"", "browser-env"]
```

Each extension install shows its own token, so each named profile needs its
own `profile_dir_name` and `token_env` (or its own `debugging_port` for native
CDP). Configuration that reuses another profile's directory or token variable
is rejected. `token_env` names the variable only; keep its value in the
credential environment like the default token. The default profile reads
`PLAYWRIGHT_MCP_EXTENSION_TOKEN` unless the section sets its own `token_env`.
A named profile inherits only `user_data_dir` and `credential_command` from the
section. Give it its own `credential_command` when it should receive only its own
token. Profile names use letters, digits, `-` and `_`. `default` always means
the section's own profile.

`browser_open` and `browser_user_tabs` take an optional `profile` with one of
these names. Omitting it selects the default profile. An unknown name fails and
lists the configured names. Beep Boop never substitutes another profile, because
each one is signed in to its own account. A connection keeps its profile:
release it before choosing another one. The coordinator refuses a named profile
for a worker on an older Beep Boop instead of letting it open its default
profile. A helper removes every pairing token variable from its own
environment before running scripts and redacts them all, so a shared
`credential_command` cannot expose another profile's token. Restart the service after
changing this configuration.

Scheduled sign-ins use the 1Password CLI from the running agent. Browser
scripts support standard Node imports, so a script can run the configured
machine-authenticated CLI, select the saved login for the task, and pass its
values directly to Playwright. Keep credential output inside that function;
return only the task result. No website-specific Nix entries or browser
credential mappings are needed. Machine authentication stays with the
credential provider and does not depend on unlocking the desktop extension.

Ask Beep Boop to use Chrome on a named machine, or a named profile on it, when necessary. With native
Chrome, `browser_user_tabs` discovers existing user web tabs without navigating
them. `browser_claim_tab` takes the exact returned identity, URL and title to
borrow a signed-in tab; another conversation cannot claim it concurrently.
Workers default to their owning host; workers and the coordinator can explicitly
choose another connected host for browser recovery. Release a live connection
before switching hosts. An offline default never silently selects another
machine's account. `browser_open` creates a disposable tab.
`browser_status` inspects the live connection;
`browser_run_code` runs an `async (page) => { ... }` function with the normal
Playwright Page API. Use whichever locators, waits, frames, evaluation, file
uploads, downloads and other browser operations the task needs. Await the
operations and handle dialogs through normal Page event handlers. Return a
serializable result. Only that explicit result is returned, with secret
redaction; console output and automatic page snapshots are omitted. Request
`browser_action` snapshot explicitly when needed. Pages created through
`page.context().newPage()` and popups from owned pages are tracked for cleanup.
`browser_action` also provides convenience commands for snapshots, navigation,
form input, clicks, keys, dialogs and retaining a result tab. Handles
refer to exact live Page objects; tab reordering cannot retarget an action.
Handles and automatic cleanup cover owned pages and their popups. Other pages
dragged into the task's group remain unowned and are preserved. Moving an owned
page out invalidates its control handle and preserves the page.

Clicks, form input, and key presses bring their owned tab to the front. Reading
snapshots leaves the foreground tab alone.

Claimed user tabs are released without closing them, including after errors;
their drafts and existing page state survive. `close_tab` cannot close them.
Disposable tabs close when the turn finishes. `retain_tab` preserves a needed
draft or result for the user; `browser_release` closes remaining disposable tabs
and disconnects while Chrome keeps running. Retained results survive disconnect
and leave the task's tab group.

After interruption or connection loss, Beep Boop retains uncertain operations and
inspects their outcome before repeating them. A browser or host restart
invalidates old tab handles; it does not prove a submission failed. Reconnect
to continue, preserving tabs whose ownership cannot be verified.

`browser_screenshot` captures one owned tab as a PNG at CSS scale. It captures
the viewport unless the call sets `full_page` to true. A capture over 2 MiB
(2097152 bytes) fails, so capture the viewport or scroll to the part you need.
Like a click, a screenshot brings its tab to the front. The model receives the
image in the tool result, and Beep Boop keeps the same bytes as a retained
attachment on the tool's row in history. The model can pass that attachment ID
to `read_attachment` or to a delegated agent. The CLI shows the attachment's
name and size. The iOS app lists it under the tool's activity and previews it
after checking its SHA-256. Code mode scripts cannot call `browser_screenshot`,
because a script receives only the text of a nested result.

Screenshot pixels are not redacted. Text redaction, including captured
passwords, does not apply to images. Chrome masks password fields, and anything
else visible on the page appears as shown, so capture only what the task needs.

Scripts can also use Playwright screenshots and file APIs on the execution host.
Those files stay on that host and do not reach the model or history. Chrome
settings, desktop applications and general desktop control use other tools.

Chrome may detach an extension debugger when another extension inserts a
protected frame, including some password-manager menus. That loses the live
Page handle even if the native tab stays open. Beep Boop reports the interrupted
operation and unverified cleanup rather than treating the tab as closed or
replaying its actions. Native CDP avoids this extension debugger restriction.
Verify completed sign-in and the intended task on each host with 1Password
enabled before considering deployment complete. A filled field does not prove
the website accepted input or authenticated the account. MFA, rejected requests
and uncertain submissions remain unfinished work until resolved.

See the upstream [extension setup](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md)
for installation, profile selection and token pairing.

`/feedback <description>` saves private diagnostics and starts a background
repair worker on the originating machine. A repair started inside Rex uses a
named terminal in that folder; later reports reuse the repair task. From a raw
CLI, the first report creates its repair session. Results appear in the saved
main chat. `beep-boop feedback latest` and `beep-boop feedback show <id>` read
captures; `beep-boop feedback retry <id>` retries a saved report with its
original identity. Inside Rex, feedback includes an HTML capture of the
originating terminal. On iOS, `/feedback` starts a
[Scrawl recording](../ios/README.md#send-feedback-with-scrawl) instead. Added
files follow the report to the repair worker. Captures stay in
private coordinator storage.

Import existing local Codex conversations after both services are connected:

```sh
beep-boop import codex
beep-boop import status
beep-boop history search "supplier fabrication question"
beep-boop history read CONVERSATION_ID
beep-boop history open CONVERSATION_ID
```

The import creates no Rex sessions. Rerun the same command to resume partial
reads and catch up changed conversations. `--host NAME` limits an import to a
registered host. An unavailable source is reported as partial coverage, not
silently skipped. [History](history.md) describes storage and retrieval.

Use `beep-boop jobs status` to inspect background work and retained errors.
If Pi ends history indexing after interrupted restarts, use
`beep-boop import retry-index` to start it again from its checkpoint and staged
vectors.

A CLI-only client uses the same `beep-boop init --coordinator ...` command and
skips the service. The [native iPhone client](../ios/README.md) connects to the
same main conversation over Tailscale. Use the coordinator's full MagicDNS name
and port `43187` ; numeric tailnet IPv4 addresses also work. Rex's phone CLI
remains available for terminal access.

If the coordinator is unavailable, chat reports the failure. If a worker goes
offline, its tasks remain assigned to it. The MVP does not transfer live work
or synchronize the database between machines.

## Trust

Both ends verify native Tailscale peer identity. The listener never binds to a
LAN or wildcard address. By default, authorized untagged devices belonging to
the same user are accepted. Set `trusted_user_ids` to pinned numeric Tailscale
user IDs to accept that human's authorized, untagged devices automatically,
including a new phone, without adding each device's stable node ID. The daemon
must verify that the node's user matches its identity profile; names and email
addresses never grant trust. Set `trusted_nodes` to exact stable node IDs for
tagged servers. When either list is nonempty, a peer must match a pinned node
or a pinned user under the untagged-device rule; the default same-user rule no
longer applies. For a tagged coordinator, pin its stable node ID on clients and
pin the human user IDs allowed to connect in the coordinator's private config.

When a machine has both GUI and system Tailscale daemons, set
`tailscale_socket` to the intended daemon's socket. Identity checks and
connections use that selection. Rex's embedded Tailscale identity is distinct
from the native daemon identity used by agent.

## Settings and sources

### Scheduled jobs

Keep jobs in Git and configure `job_directories = ["~/automation/scheduled_jobs"]`
on the coordinator. A job file contains a readable stable `id`, `prompt`,
`model`, `reasoning_effort`, IANA `timezone`, optional `delivery_sidechat`
(a side chat slug or conversation ID), and one or more `[[schedules]]`,
each with its own stable `id` and anchored DTSTART/RRULE `recurrence`. See the
[example job](../examples/scheduled_jobs/daily-review.toml). IDs are unique
across jobs and within each job's schedules; renames retain their IDs. Optional
schedule `focus` and `prompt` narrow a pass while retaining the main rules. When
`delivery_sidechat` is set, completed job output and `notify_user` notices land
in that side chat (automatically unarchiving it if archived); if the target side
chat no longer exists, delivery falls back to the main conversation with a
warning.

Run check and sync in the coordinator's checkout after editing or pulling the
files. Sync rejects remote clients so their local paths cannot select a
different working directory on the coordinator:

```sh
beep-boop jobs check --next 5
beep-boop jobs sync
beep-boop jobs list
beep-boop jobs get daily-review
beep-boop jobs retry daily-review
beep-boop jobs run daily-review
beep-boop jobs run daily-review --schedule morning
```

`check` and `sync` also accept repeated `--directory PATH` arguments. Check
validates the whole catalog and previews occurrences without applying changes.
Sync replaces the managed job catalog with that complete validated snapshot:
unchanged timers retain their deadlines, changed timers are replaced, and
removed schedules stop admitting work. Missing directories, invalid TOML or
duplicate IDs leave the applied catalog intact. An existing empty directory
can intentionally remove all jobs. Source timers are outside job sync's scope.
`/jobs` and `/jobs ID` use the same read requests and presentation as list/get.
`get` includes the latest execution's start, finish, retry or blocking error,
and exact completed reply. Pi owns these records; inspecting them starts no
work. Older runs without a retained execution reference show unavailable
timing rather than treating admission as completion. `--json` retains the
typed result for scripts.
An active retry shows its current running state. Its previous work failure
remains saved but is not advertised as current while that exact work executes.
Planner failures, backoff and blocked work remain visible.

`retry` restarts a timer or execution that Pi ended at its restart limit and
the job still holds. It keeps the same occurrence, input and timer cursor, and
does not admit another run or move recurring timers. A job's model run that Pi
ends there settles its input unanswered, and the job reconciles it like any
unanswered turn. Unknown jobs and jobs without held work are rejected. Use
`run` for a separate new pass.

On iOS, Connection → Jobs and work lists applied jobs and saved conversations.
A job's detail shows its schedules, execution state, retained timing, errors and
reply. **Retry interrupted run** uses the same recovery path. Open its owning
conversation or a sub-agent to inspect live activity and earlier history.
Inspection is read-only; closing it detaches the viewer and leaves work running.

`run` queues the applied job now with its saved prompt and model. A job with one
schedule selects it automatically; a job with several requires `--schedule ID` .
`/run-job JOB [--schedule ID]` uses the same admission path. The response
identifies the durable task; admission does not mean completion. Manual runs
serialize with the job's scheduled runs without changing its next occurrence or
any source timer. Each explicit request creates a run, including when that job
already has work queued. Inspect it with `beep-boop tasks read ID` .

Timer and manual runs share the job's task and Pi conversation. Job-owned work
and its child agents run in the coordinator's background process through
registered host connections, without opening Rex sessions or terminals. Chat
views attach to that same saved conversation. Audit individual inputs and
outcomes rather than counting tasks or using a task's last-update time as a run
boundary.

Startup applies valid configured directories; validation errors retain the
applied catalog and are reported in the coordinator log. Without configured
directories it retains the last explicitly synced catalog. Jobs start with
future occurrences; restarts coalesce missed ticks and serialize runs per job.
Each admission retains its original prompt/model snapshot. Pi wakes the running
coordinator; offline time is reconciled when it returns. Existing hosted
automations require a separate verified cutover.

The MVP accepts HOURLY, DAILY and WEEKLY rules with INTERVAL, BYDAY, BYHOUR,
BYMINUTE, BYSECOND and WKST. DTSTART must agree with the named timezone and
rule. Nonexistent local occurrences are skipped; repeated local times use the
first instant. Source polling uses elapsed intervals through the same Pi timer.

### Dreams

Dreams is one scheduled job that reads the coordinator's private runtime
receipts and task summaries each night. It proposes at most one diff to a
private Git repository, or it abstains. A proposal changes nothing until an
approver confirms that exact sealed outcome digest via `beep-boop dreams apply`
or from any authorized paired device over the coordinator's service boundary.

Point Dreams at a repository of guidance that your agents read, such as one of
your `context_repositories`. Add the policy to the coordinator's private
configuration file:

```toml
[dreams]
repository = "/Users/example/context"
editable = ["AGENTS.md", "playbooks/*.md"]
window_hours = 24

[[dreams.checks]]
name = "commands-exist"
argv = ["/bin/sh", "/Users/example/dreams-checks/commands-exist.sh"]
timeout_seconds = 60
```

`repository` is the root of a Git work tree. `editable` lists the only paths a
proposal may change, relative to that root. A `*` matches within one path
component. A path with a component that starts with `.git` is never editable.
`window_hours` is 1 to 48 and defaults to 24. Each check is a program with
literal arguments that exits 0 when a checkout is healthy. Dreams runs every
check on the base commit and again on the candidate, so each proposal records
before and after results. See the
[example check](../examples/dreams/commands-exist.sh).

The `[dreams]` table is validated with the rest of the configuration. An
invalid table, such as one whose repository does not exist, makes `serve`,
`jobs check`, `dreams` and every other `beep-boop` command that reads the
configuration fail until you fix or remove the table.

The policy loader refuses a repository that contains the configuration file, a
job directory or the state directory. It also refuses a check whose arguments
name an editable path. The loader follows each argument as the check would see
it, from the repository root, through symlinks and without regard to case. It
treats the value of a `name=value` argument, such as `--file=AGENTS.md`, the
same way. It refuses a relative argument that contains `..`, and a relative
argument that is not ASCII, because a volume can fold other characters into an
editable name. The coordinator applies the same rule again before each run's
checks, in the clone that they run in, because a later commit can turn a
harmless argument into a symlink to an editable file. A refused check fails
that run with the same message, and no check starts. That rule catches a path
written in the configuration. It does
not see a short option with an attached value, such as `-fAGENTS.md`, a path
inside a `-c` string, or a file that a check program opens by itself, so the
rule about checks below still applies. Keep check programs
outside the repository. Restart the coordinator after you change the policy.

Copy the [example job](../examples/scheduled_jobs/dreams.toml) into a job
directory, then check and sync as for any job. The job id `dreams` is reserved.
A job with that id can call `dreams_review`, `dreams_propose` and
`dreams_abstain`, and it has no shell, file, browser or delegation tool. Its
model requests also carry no hosted provider tool, so the model that reads your
private evidence has no web search. The coordinator records that rule for the
job's conversation and never lifts it. A `dreams` job without a `[dreams]`
policy still runs with only those tools, and each tool answers
`Dreams is not configured`.

If you ran a job with the id `dreams` before you upgraded, its task stops
running. The coordinator withdraws that task's unrun input and records why as
the task's outcome, and its history stays readable with `beep-boop tasks read`.
The next Dreams run starts a new task, so no earlier turn reaches the Dreams
model.

```sh
beep-boop jobs check && beep-boop jobs sync
beep-boop jobs run dreams
beep-boop dreams list
beep-boop dreams show RUN
beep-boop dreams apply RUN --approve sha256:OUTCOME_DIGEST
```

`dreams list` shows each run's window, coverage, outcome and status.
`dreams show RUN` prints the coverage gaps, the before and after check results,
the rationale, the body of each cited piece of evidence, the patch, and the
exact `apply` command. It prints at most 4,000 bytes of each evidence body and
16,000 bytes of evidence in all, and says how many bytes it left out. Evidence
and text that a model wrote are labeled and quoted. Control characters and
Unicode format characters, such as bidirectional overrides and zero-width characters,
are shown as escapes in that text and in the patch, so the patch you read is
the patch that `apply` commits. Add `--json` for the typed record, which keeps
the exact bytes. The CLI commands read the coordinator's local state directory
directly. An authorized paired device can also browse runs, inspect a sealed
proposal and approve it over the coordinator's authenticated service boundary.
The service makes the same digest, policy, base, clean-worktree and
restore-hold checks as the command line, and it reads the policy from the
configuration for each request. While the state directory is held after a
restore, the command line and the service both refuse an apply until
`backup release`. `dreams list` and `dreams show` still work while held.

Read the patch before you approve it. The outcome digest, which `dreams show`
prints as `Outcome sha256`, is the SHA-256 of the exact bytes of the sealed
`outcome.json`. Every sealed outcome, a proposal or an abstention, holds one
hash of the sealed review record and all of its evidence. A proposal also holds
the patch hash, the base commit, the changed files with their blob ids, the
cited evidence ids and the check results. `dreams show` reads the review and
the evidence once, checks them against that hash, and prints only the bodies
it checked. So the digest you approve covers the evidence bodies that
`dreams show` printed, not only their ids. `dreams show` refuses a run whose
review or evidence changed, and `dreams list` fails and names that run.
`apply` recomputes the outcome digest, the review hash and the patch hash, and
refuses with one of these messages, without changing the repository:

- `Dreams approval does not match the review`
- `Dreams review changed since it was sealed`
- `Dreams patch changed since it was proposed`
- `Dreams policy changed since this proposal`
- `Dreams base is stale: target HEAD is <commit>, proposal base is <commit>`
- `Dreams target has local changes in touched paths`
- `Dreams target has a held Git index lock: <path>`
- `Dreams run did not propose a change`
- `Another Dreams apply is running`
- ``Dreams apply is held after a restore until `backup release` ``

A local change is any difference in a touched path or its parent directories:
content, file type, a deletion, or an executable bit. Apply reads the
executable bit from the file itself, so it refuses even when `core.fileMode` is
off. A held index lock means that another Git command is running or that one
crashed. Remove a stale `index.lock` and apply again. Apply inspects the
target once and then writes. A process that writes to a touched path while
apply runs can lose that change, and one that takes the Git index lock can
make apply fail and leave `ORIG_HEAD` behind. Stop other writers to the target
repository while apply runs.

One apply runs at a time on a state directory, whether it comes from the
command line or from a device. An apply that finds another one running waits
for up to 10 seconds. If the other apply finishes in that time, the apply that
waited reads its result and reports `already applied` for the same run. If
not, it refuses with `Another Dreams apply is running`.

A successful apply adds one commit with `Dreams-Run`, `Dreams-Base` and
`Dreams-Patch-Sha256` trailers and fast-forwards the checked-out branch. The
commit uses your Git identity and is not signed. Apply then records that commit
in the run's directory. A second apply of the same run reports
`already applied` and changes nothing, even after `HEAD` has moved back to the
base, and `dreams show` says when the recorded commit is no longer reachable
from `HEAD`. If an apply was interrupted
after Git wrote the proposed content but before `HEAD` moved, `dreams show`
still reports `pending`, and the next apply finishes the same commit once. A
context repository serves approved guidance on the next turn. Revert the commit
to withdraw it.

A run abstains as `quiet` only when its coverage has no gaps. A gap is any way
the window may be missing evidence: expired or evicted segments, dropped or
unparseable receipts, a read that stopped early, a restart after a crash, or
more than ten minutes with no receipt. The coordinator writes a `heartbeat`
receipt every five minutes, so a stopped coordinator or a failed log writer
appears as an `unwitnessed` gap instead of a quiet night. A machine that sleeps
for more than ten minutes leaves the same gap. A `clock_moved` gap means that
receipt timestamps went back by more than a minute around the window, or that
a receipt is stamped ahead of the present. A receipt near such a move can carry
a time outside the window although it was written inside it, so the night is
not counted whole.
Smaller steps back are normal, because several senders stamp a receipt before
they enqueue it. A gap never blocks a proposal. It blocks only the claim
that the night was quiet. Task summaries are the text retained when the review
was sealed. They are a snapshot, not a history of the window.

The log writer also records when it starts and when it stops cleanly. When
`[dreams]` is configured, the coordinator starts no work until the writer has
written its start record. If the writer cannot write it, the coordinator exits
with an error that names `<state_dir>/diagnostics`. Causes include a read-only
`runtime.jsonl`, a file where the directory should be, a malformed
`retention.json`, and another process that holds
`<state_dir>/diagnostics/writer.lock` for 10 seconds, which the error also
names. Fix that path, or remove `[dreams]` from the config to run chat without
nightly review. While it waits, startup also takes the time the writer needs
to read the retained log.

Without `[dreams]`, startup does not wait for the writer. A writer that cannot
start prints `Runtime diagnostics unavailable; chat continues.` and the
coordinator serves chat, as it did before Dreams. That run leaves no receipts.
So a coordinator without `[dreams]` writes its start time to
`<state_dir>/unrecorded-start` before it serves, unless the file is already
there, and the writer removes the file once the log holds the start record. A
writer that finds the file left by earlier starts records that time first, and
the review shows an `unclean_restart` gap from the first unrecorded start to
the writer's own. A review after you add `[dreams]` back does not call that
time quiet. If the state directory refuses that file, only the ten-minute rule
above catches the run.

A writer holds queued receipts and its count of dropped receipts in memory, so
a crash loses them. When a writer starts and the receipt before its start is
not a clean stop, the review shows an `unclean_restart` gap from that receipt
to the start, even when the restart came within ten minutes. The writer leaves
flushing to the operating system. After an operating-system crash or a power
loss, the receipts written just before it can be gone, a recent start record
included, so a review of that time can miss the restart.

The first start after an upgrade from a version without these records leaves
one `unclean_restart` gap. Every review whose window covers that start shows
it, so with `window_hours = 48` that one upgrade can refuse a quiet abstention
in every run for two days.

A check runs with only `PATH`, `HOME`, `LANG` and `TMPDIR` in its environment,
in a private clone under `<state_dir>/dreams/runs/`. Write checks that read
candidate files as data. A check that executes or sources an editable file
runs proposed content before you have approved it. Dreams keeps every run
under `<state_dir>/dreams/runs/` and does not prune them. A backup leaves
`<state_dir>/dreams` out. A coordinator restored from a backup has no earlier
runs, reviews, evidence, patches, proposals or applied-run records. Its
`dreams list` is empty, and it cannot show or apply an old run ID or approve an
old digest. The target repository is outside the state directory, so the backup
does not copy it either.

To measure a model on Dreams, run the opt-in eval against your provider. It
writes one JSON line per trial, with each patch and check result, to the output
directory:

```sh
AGENT_DREAMS_EVAL=1 AGENT_DREAMS_EVAL_OUTPUT=/tmp/dreams-eval \
  cargo test --locked --test dreams_eval -- --ignored --nocapture
```

Set `OPENAI_API_KEY` and `OPENAI_BASE_URL` first. The eval covers a seeded
defect, a quiet night and injected text, three trials each by default.

### Coordinator settings

The commented [coordinator example](../examples/coordinator.toml) is parsed by
the same strict configuration loader as the CLI and exercised in tests. The
[client example](../examples/client.toml) is sufficient for workers and
terminals. Configuration is TOML, not JSON.

Set `context_repositories = ["~/context"]` on the coordinator to make an
existing private Git repository available to every chat. Beep Boop loads its
`AGENTS.md` and offers bounded read/search tools for relevant files. It does
not change the caller's working directory or require clients to copy the repo.

Without a `[model]` section, new work uses `openai/gpt-6.3-astra` with `xhigh`
reasoning and fast mode off. Set `provider = "openai"` and
`model_id = "gpt-6.3-astra"` separately in TOML. Pi validates the model ID
and supported reasoning levels. If you include `[model]` but omit `reasoning`,
Pi uses the provider's default.
`fast = true` requests OpenAI priority service where supported; unsupported
choices fail explicitly. See the official
[fast-mode guide](https://developers.openai.com/api/docs/guides/fast-mode).
Existing tasks keep their saved selection.

`observer_release_after_seconds` sets how long a task's terminal stays on
finished work, from 1 to 86400 seconds. The default is 900, which is 15
minutes. Work is finished when its task is resolved, or its agent is done or
failed, and no input waits. The coordinator then releases each attached
terminal once that time has passed since the work finished or since the
terminal attached, whichever is later. New input or a reopened task cancels the
release. A released terminal exits, and Rex closes its pane, only if it shows
its own task and holds nothing that you typed or sent. Any other terminal stays
open and attached to its task, and the time starts again. An input that you
sent as the release arrived may not have reached the task. The terminal stays
open for it too. When the terminal later ends, it saves that input privately,
shows the file's path and waits for Enter. A terminal that ends for another
reason, such as a lost coordinator, saves its unsent input in the same way. If
it cannot save, it shows the input and waits for Enter, so you can copy it
first. While a terminal waits for Enter, Rex shows its pane as blocked. A
`--no-tui` terminal stays open after every release.

Sources are optional `[[sources]]` entries. Set `enabled = false` to skip a feed
without even discovering its accounts. An empty list disables external intake;
internal task outcomes remain available.

| Source | Existing authenticated tools |
| --- | --- |
| `google` | Switchboard Google namespaces and `gws` |
| `google_calendar` | Switchboard Google namespaces and `gws` |
| `github` | Switchboard GitHub namespaces and `gh` |
| `slack` | Configured read-only CLI command |
| `messages` | Switchboard Messages namespaces, or local macOS `messages` |
| `home_assistant` | `curl` and a credential command. See [HTTP sources](#http-sources). |
| `up` | `curl` and a credential command. See [HTTP sources](#http-sources). |

Omitting `namespaces` discovers all configured accounts for that provider. An
explicit selection never falls back to another account. Slack additionally needs
its account and command prefix. The source command must be available in the
service's PATH. `beep-boop sources` shows each account's coverage, last check in
local time and safe diagnostic. `--json` also retains opaque checkpoints for
scripts. An access failure is not an empty inbox.

Source review admits up to 100 events within a model-sized byte budget. Each
account gets a turn, and larger backlogs receive spare capacity. New batches use
fresh Pi conversations; interrupted batches retain their exact admission and
conversation. Original events, prior decisions and completed conversations stay
available, and exact-thread reads use the retained source index.

Messages reads run headlessly through the local Rex Server, using its macOS Full
Disk Access grant. Enable access for Rex Server once in System Settings;
beep-boop binaries do not need their own grant. No sessions or terminals are
created for polling. The agent's literal `messages doctor` , `messages chats` ,
and `messages read` commands, including their Switchboard equivalents, use the
same reader. Their working directory, deadline, diagnostics and output limits
are preserved. Commands run directly in an unrelated shell still use that
shell's macOS permission context.

With Messages enabled, the coordinator installs the small Rex action module at
startup, and workers check it when connecting using the coordinator's settings.
Existing Rex configuration is preserved; an unchanged module causes no reload.
Setup can also be run explicitly:

```sh
beep-boop rex install
```

Optional interactive Rex UI actions (task picker via `rex.ui.pick` and quick
main-chat prompt via `rex.ui.input` / `client.perform`) can be installed
separately with:

```sh
beep-boop rex install-actions
```

Run it again after you upgrade Beep Boop. Only this command writes the module,
so an installed copy stays as the older release wrote it.

These UI actions require an attached Rex app with Remote Control enabled and stay
independent of headless core execution and durable approvals.

If Rex configuration is managed elsewhere, include `require('agent_messages')`
through that owner. The command reports any setup failure and preserves the
existing configuration; other sources and chat can continue.

`beep-boop usage` and `/status` read quota through the coordinator's installed
Codex app-server, after verifying its signed-in account matches the agent's.
This does not expose a separate quota for agent, and requires Codex
independently. Reset dates use the client's local timezone and include the time
remaining.

`/status` also reads Pi Durable's own-conversation usage ledger: model/tool
tokens, cache reads and writes, reported reasoning tokens, and recent request
durations. Reasoning and one-hour cache writes are subsets, never extra tokens.
Imported history has no measured spend; child/ancestor ledgers are not added to
the selected conversation. Costs are Pi's recorded API-equivalent USD estimates,
not invoices or ChatGPT subscription charges. Unknown prices stay unavailable.
Timing samples cover the last 20 native entries; older or deferred responses may
have no duration.

The coordinator installs Pi's native buffered SQLite telemetry recorder at
`<state_dir>/diagnostics/telemetry.sqlite`, with seven-day retention and at most
2,048 queued spans or metric series. Status reports recorder availability and
dropped counts. Native request/phase timing and identifiers remain private;
prompt/response bodies, tool arguments, response IDs and error messages are
excluded. Metrics include request and first-chunk latency, token categories,
estimated cost and task phases. Nothing is exported to an external service.
Recorder failure does not stop chat or its durable usage ledger.

`/machines` reads the coordinator's host registry and refreshes supported online
workers. It shows OS, CPU count, RAM, Tailscale IP and load averages. Unavailable
probes retain their last sample with its age; unknown measurements stay unknown.

Worker lifecycle notices include UTC timestamps. Each service also writes
rotating structured lifecycle receipts to
`<state_dir>/diagnostics/runtime.jsonl` and its numbered archives (1 MiB per
segment). Retention targets 48 hours, with a 128 MiB total disk cap including
coverage metadata and its atomic replacement. Whole expired segments leave
first; capacity pressure can remove younger segments. These record
input placement, activity, host-call timing and interruption without message
bodies, reasoning, tool arguments or credentials. The files are private to the
user; logging failure does not block chat. With `[dreams]` configured, a
coordinator whose log cannot record its start exits instead; see Dreams above.

Browser host-call records correlate the conversation, session, operation and
local tab handle with duration, outcome and owned-tab count. Cancellation keeps
those same identifiers. Fixed connection stages and control-loss causes explain
failures without recording URLs, page content, scripts, input values or pairing
tokens. Script results and redacted error details remain in private tool history.

A slow runtime write records one `write_backpressure` event with its request,
command kind and byte counts. Event reads continue while that write is pending.
A clean stop records `service_shutdown` with `SIGINT` or `SIGTERM` and its
timestamp before pending requests close, distinguishing a managed restart from
a runtime failure.

Failures before the listener opens are recorded in `diagnostics/startup.jsonl`.
It retains initialization stages, durations and native numeric failure codes
without SQL, paths or error payloads, capped at 64 KiB. A restart loop can be a
storage failure; preserve the database and its WAL before attempting recovery.
Replicated coordinators record rate-limited authority retry failures in
`diagnostics/failover.jsonl`, capped at 64 KiB, so a stuck startup or stalled
commit reports why the authority did not answer.

`diagnostics/retention.json` records the policy, expiry watermark and cumulative
timestamp bounds of capacity evictions, including uncertain timestamp coverage.
It also flags unknown history when upgrading legacy rotations. Read actual
receipt files to establish the available interval; the watermark is coverage
evidence, not an inventory of retained files. An interrupted prune can report a
conservative possible gap. `dropped_before` counts channel overflow only, so
zero does not establish complete log coverage. Every sender of one writer
shares that count, so the next receipt written carries it, whether that is
another sender's receipt, a heartbeat or the writer's last line at shutdown. No finite cap guarantees a full
audit interval at an unbounded event rate. The writer also records a
`heartbeat` receipt every five minutes, so an interval with no receipt at all
means that nothing was written, not that nothing happened.

### HTTP sources

The `home_assistant` and `up` sources read an HTTP API with a bearer token. They
need no provider CLI. A poll runs your `credential_command` and then `curl`, so
`curl` must be on the service's PATH. Without it, the source reports
`could not run curl; check that curl is on the service PATH.`

`curl` gets the token and the request address on standard input. Its process
arguments hold no token, host or path, so other local processes see none of
them. `curl` does not read the service user's `.curlrc` and does not follow a
redirect.

`curl` uses no proxy. It ignores `http_proxy`, `https_proxy`, `all_proxy` and
their upper-case forms in the service's environment, so a proxy never receives
the token. Every request goes directly to the configured address. On a host
that reaches the server only through a proxy, these sources report that the API
is unreachable or did not answer.

The base address in `url` must not contain white space, a control character, a
double quote or a backslash. Write such a character in its percent-encoded
form, such as `%20` for a space. Otherwise Beep Boop refuses the configuration
when it loads, with
`URL must not contain white space, a control character, a double quote or a backslash`.
This rule applies to Home Assistant and to Up.

#### Credential command

`credential_command` is a program and its arguments, as a list. Beep Boop runs
it without a shell, in `/`, with the service's environment.

- The command must exit with status 0.
- The token is the command's standard output, with the white space around it
  removed. The token must not be empty. It must not hold a control character, a
  double quote or a backslash.
- Error output is not part of the token. No output of the command appears in a
  status message or in a log.
- The command runs before each page that a source reads, and Beep Boop does not
  store the token between pages. Home Assistant reads one page per poll. An Up
  scan reads two pages or more, so it runs the command twice or more.
- The command must finish within 15 minutes and print less than 2 MiB.

If the command breaks a rule, the source reports
`credentials are unavailable; check credential_command.` and keeps its
checkpoint.

#### Home Assistant

```toml
[[sources]]
provider = "home_assistant"
account = "home"
url = "http://homeassistant.example.test:8123"
credential_command = ["/usr/local/bin/example-secrets", "read", "home-assistant-token"]
entities = ["binary_sensor.example_leak", "light.example_*"]
```

- `account` is a label that you choose. Clients show it.
- `url` is the base address of your Home Assistant server. The source accepts
  `http` and `https`. With `http`, the token crosses your network in clear text.
- The token is a Home Assistant long-lived access token.
- `entities` is required. An entry is an exact entity ID, or a prefix that ends
  in `*`. The source ignores every other entity.

The source reads `GET /api/states` once per poll.

- The first poll reports each listed entity once, as an initial observation. A
  wide pattern such as `sensor.*` sends many events when you turn the source on.
- After the first poll, a change of an entity's state or of its `last_changed`
  time is one event. A change of attributes alone is not an event.

Known limits:

- The source sees the state at each poll. A state that an entity enters and
  leaves between two polls is not reported.
- Repairs and failed automations are not read. They need the Home Assistant
  WebSocket API.

#### Up

```toml
[[sources]]
provider = "up"
account = "everyday"
credential_command = ["/usr/local/bin/example-secrets", "read", "up-token"]
```

- `account` is a label that you choose. Clients show it, so do not use an
  account number.
- The token is an Up personal access token. Generate it in the Up app under
  **Data sharing**. Up allows one token at a time. If you generate a token for
  another tool, this source reports `Up rejected the token` until your
  credential provider holds the new token.
- `url` is optional. It must be `https`, or `http` on a loopback host. The
  default is `https://api.up.com.au/api/v1`.

The source sends `GET` requests only. It reads the transactions of every
account that the token's holder has.

- The first poll reads the last seven days.
- Each new transaction is one event. A change of status, such as held to
  settled, is a new version of the same event. Source review decides what
  reaches the main conversation, and it sends the event text, with merchant
  names and amounts, to the model.
- A held transaction that Up deletes is reported once as `hold removed`. Up
  does not say whether the merchant released the hold or whether Up settled it
  as a separate transaction. A separate transaction is a separate event.
- The source reports `hold removed` only when Up answers the lookup of that
  transaction with HTTP 404 and an error body in Up's documented form. Any
  other 404 is reported as `Up API returned HTTP 404` and the source keeps
  following the transaction.
- Each page starts with an identity check that uses the same token as the page.
  If the token belongs to another Up customer, the source reads no transaction
  with it and reports `Up checkpoint belongs to another account or configuration`.
- A scan is at least four requests: an identity check and the recent
  transactions, then an identity check and the held transactions. Each further
  page of 100 transactions is two more requests. Held transactions that left
  Up's list are looked up four at a time. Each group is one identity check and
  one request per transaction.
- A new scan starts five minutes or more after the last response of the
  previous scan, whatever `poll_interval_seconds` is. Between scans a poll sends
  no request and repeats the result of the last scan, for up to five minutes.
  So the last check that `beep-boop sources` shows can be up to five minutes
  newer than the last request. An idle source therefore sends four requests per
  scan and at most 1,152 requests a day.
- Once a day, one scan reads the last 14 days again, but nothing from before the
  first poll's seven days. Up can settle a held transaction as a new
  transaction that carries the creation time of the old one, and can list it
  after the source reported `hold removed`. The reread finds that transaction.
  It replaces one normal scan. It costs no extra request while the 14 days hold
  fewer than 100 transactions, and two requests for each further 100.
- If Up refuses a saved page link, the scan starts again once from its first
  page. If Up refuses a link again in the same scan, the source reports
  `Up refused a saved page link for the second time in one scan` and tries the
  same page at each poll.
- Each page starts with a check of this computer's clock against Up's clock.
  Up's clock is the `Date` header of Up's reply to the identity check. The
  source reads that header with `curl` 7.83.0 or later. A poll reads the
  computer's clock once, when the poll starts, and then counts the time that
  passes. So a slow `credential_command` is not a wrong clock.
  - If the two clocks differ by more than five minutes, the source reports
    `This computer's clock differs from Up's clock by more than five minutes; check the clock. Checkpoint retained.`
    Correct the computer's clock. The source then continues from the checkpoint
    that it saved before the clock was wrong, however long ago that was.
  - If Up's reply has no `Date` header, more than one, or one that is not in
    the form `Mon, 23 Nov 2026 04:28:00 GMT`, the source reports
    `Up's reply carried no usable Date header; checkpoint retained.`
    Up sends one header in that form. Check `url`, and check what answers at
    that address.
  - In both cases the poll sends no further request, delivers no event and
    saves nothing. The source does not report complete coverage. While the
    check fails, a poll sends the identity check and no other request.
  - The source checks the clock before it judges the token. With a wrong clock
    and a refused token, it reports the clock.
  - The two clocks may differ by up to five minutes. So the first poll's seven
    days and the 14 days of the daily reread can start up to five minutes
    later than they do by Up's clock.

Known limits:

- A transaction that appears and disappears between two scans is not seen.
- A held transaction that was created more than seven days before the first
  poll is neither reported nor followed.
- A settlement that Up lists as a new transaction with an old creation time is
  found by the daily reread, so it can arrive up to a day late. The reread
  reaches back 14 days, and the next reread can be a day away. So count on the
  reread only when Up lists the transaction within 13 days of that creation
  time, and while the coordinator runs. The source can miss a transaction that
  Up lists between 13 and 14 days after that creation time. It does not see a
  transaction that Up lists later, or whose creation time is before the first
  poll's seven days.
- The form of Up's 404 answer for a deleted transaction comes from Up's
  documentation. It has not been checked against a real account.
- The source follows at most 512 held transactions. When one scan lists more,
  the source reports partial coverage with
  `Up lists more held transactions than the 512 this source follows`
  and does not finish that scan. Each poll then reads the same page again. The
  transactions on that page are still delivered as events. The source reads
  no other new transaction and reports no `hold removed` until the scan
  finishes.
  - A held transaction that left Up before the scan started does not count. A
    held transaction that leaves Up during the scan keeps its place until the
    scan finishes. So at 512 held transactions the message can appear while Up
    lists fewer than 512, and it can stay after Up's list gets shorter.
  - The scan finishes when Up lists no held transaction that the scan has not
    counted, for example when the newest held transaction settles. The next
    scan reports the held transactions that left.
  - To end the stop yourself, change `account`. A new label starts a fresh
    seven-day read, and it helps only when Up lists 512 held transactions or
    fewer. The transactions of the last seven days arrive again as new events.
    The source reports no `hold removed` for a held transaction that left Up
    under the old label.
- Up documents a UUID as the ID of a transaction. The source accepts an ID of 1
  to 128 letters, digits, hyphens and underscores. A page with any other ID is
  reported as `Up sent a response this source cannot read`, and nothing from
  that page is delivered.
- A change of category, tags or note is not an event.
- The checkpoint belongs to one Up customer and one `account` label. To read
  another customer's transactions, use another label. Otherwise the source
  reports
  `Up checkpoint belongs to another account or configuration; change the account label to start a fresh seven-day read.`
  The source reports the same message for a checkpoint that it does not
  accept, and the message does not name the cause:
  - A checkpoint that it cannot read.
  - A checkpoint that a build from before the clock check wrote. The times in
    it can be wrong by any amount.
  - A checkpoint with a time more than one hour ahead of Up's clock, such as a
    copy from a computer whose clock was wrong. The source reports it after
    the clock check passes.

  In each case the source reads no transaction and keeps the checkpoint. Change
  `account` to start a fresh seven-day read. Do not wait for Up's clock to
  reach a time that is ahead. The source would then accept the checkpoint and
  read from a time that is too late.
- `beep-boop sources --json` prints checkpoints. The Up checkpoint holds the
  ID, the description and the amount of each held transaction that the source
  follows.
- Up publishes no rate limit. At an HTTP 429 the source reports
  `Up rate limit reached`, ends that poll and keeps its checkpoint. It does not
  wait longer before the next poll. Each later poll starts with the identity
  check and then repeats the request that Up refused. So a poll sends one
  request while Up refuses the identity check, two while Up refuses a list of
  transactions, and up to five while Up refuses a lookup of a held transaction
  that left Up's list.

### Scrawl feedback

On a Mac worker that runs Scrawl, add this line to the private `config.toml`
and restart the service:

```toml
scrawl_feedback = true
```

`beep-boop maintain` then checks `~/Library/Application Support/scrawl/captures`
every 2 seconds. Each new finished capture becomes `/feedback` on a
coordinator, sent in the same request the phone sends. It starts the same
background repair, and the result appears in the main chat. The setting is off by default. It belongs to this machine, so
`beep-boop config apply` cannot set it. On other platforms the service logs one
line and ignores it.

Scrawl writes `summary.md` last, so a capture counts as finished once
`summary.md` has not changed for 2 seconds and no `.transcript-pending` marker
remains. Captures already in the folder the first time the watcher runs are
never sent.

The bundle decides where its feedback goes:

- A phone recording whose `timeline.json` carries a version 1 `beepBoop`
  target goes to that host and port. The watcher asks the coordinator to
  identify itself first and sends nothing unless its ID matches the one the
  phone pinned. A mismatch is logged and the capture is never sent.
- A phone recording without a valid target is logged and never sent. It never
  falls back to this Mac's coordinator.
- A capture of this Mac's screen goes to the configured coordinator.

The description is the typed `/feedback` text, or the Scrawl note for a Mac
capture, then `Narration:` and the narration transcript. `/feedback` joins its
words with single spaces, so the description is one line, limited to 4096
bytes. The watcher
attaches up to eight files of at most 16 MiB each, in this order:
`summary.md`, the contact sheet, `scrawl.json`, the phone's `Composer.log`,
the keyframes, then the recording if a slot is left. A larger file is skipped.

`<state_dir>/scrawl-feedback.json` records each capture as `backlog`,
`submitted`, `acknowledged` or `refused`. A submitted capture is resent with
its original request ID until the coordinator confirms it, so a restart does
not duplicate feedback. The coordinator deletes uploaded files after 24 hours,
so a capture still unconfirmed a day after it was sent is refused at its next
failed resend. A capture the coordinator rejects is refused and never resent.

To see what the watcher will do without sending or writing anything, run:

```sh
beep-boop scrawl-feedback --dry-run --captures-dir /path/to/captures
```

It prints one JSON line per capture. A capture the ledger holds shows its
state, with the reason for a refused one. A new capture shows `deliver` with
its destination, description and attachments, or `refused` or `incomplete`.
Before the watcher's first start, every capture present shows `backlog`.
Add `--state-dir` when the service uses one.

## Backups and restore

Back up a coordinator while it is stopped. Stop the service first; the command
never stops one. It takes the state directory's writer lock and refuses while a
coordinator or its Pi child still owns the directory.

```sh
beep-boop backup create /Volumes/Backup/beep-boop-2026-11-16
```

Add `--state-dir` when the service uses one. The destination must not exist.
The backup is a directory with `manifest.json` and a `data` folder that mirrors
the state directory. It contains:

- A copy of `session.sqlite` made with SQLite's backup API and checked with
  `PRAGMA integrity_check`.
- `coordinator-id`, so paired phones recognize the restored coordinator.
- Uploaded attachments, imported history assets and private feedback.

The manifest records the backup format, the application and Pi versions, the
database schema version, the coordinator ID, the integrity result and the size
and SHA-256 of each file. The command writes the backup in a hidden
`.<name>.partial-<id>` directory beside the destination and renames it only
after every file is written and synced. An interrupted backup leaves that hidden
directory, never a partial destination. Delete it when no backup is running.

The backup leaves out credentials (`auth.json`), the search index, diagnostics,
logs, sockets, locks and this machine's client state: worker caches, the Scrawl
ledger, the feedback outbox and saved TUI drafts. It also leaves out Dreams
state: `<state_dir>/dreams` with every run, review, patch, proposal and
applied-run record, and `<state_dir>/unrecorded-start`. The restored
coordinator starts a new diagnostics log, so a Dreams review that covers the
time between the backup and the restored coordinator's first start shows it as
an `unwitnessed` gap and never seals a quiet night. Dreams runs wait for `backup release`. The private TOML configuration
is outside the state directory, so keep a separate copy of it. The command
lists any other name in the state directory as not included. A backup contains
private conversations, attachments and feedback; keep it as private as the
state directory.

Restore into a new directory or an empty one:

```sh
beep-boop backup restore /Volumes/Backup/beep-boop-2026-11-16 ~/agent-restored
```

Before anything appears at the target, restore checks every path, size and
SHA-256, the database integrity and schema version, and the coordinator ID. It
refuses a target that is not empty, and it never reads or changes the existing
state directory. To check a backup without using it, restore it into a scratch
directory and then delete that directory.

A restored store starts held. Until the release, the held coordinator does not
run this work:

- Scheduled jobs, source polling, automatic triage and automatic history
  indexing.
- Phone notifications.
- Task turns. The coordinator starts no task actor and refuses the worker that
  a task's terminal starts, so no backed-up task turn resumes.
- Worktree collection, both the collection that each registered worker requests
  on its own and `beep-boop resources collect`.

A held store also refuses to apply a Dreams proposal, from
`beep-boop dreams apply` and from a device.

A held store is not a read-only copy. It serves history and attachments, and it
runs chats and the other commands you send. A chat's tool calls run on hosts
and in the browser, and its own tool can still collect worktrees. A chat can
create tasks, send them input and open their terminals, but no task turn runs
until the release. `/goal` saves, pauses and resumes a goal, and the goal's
task turns and automatic continuations wait for the release. `/feedback` saves its report and opens a repair terminal on
the reporting machine, and the repair turn waits too. `beep-boop import codex`
imports history and indexes what it imports.

The restored coordinator has the same coordinator ID, so do not run it while
the original still runs. Check the hosts first, for example that work a
restored job would start has not already happened elsewhere. Then stop the
coordinator and release the hold:

```sh
beep-boop --state-dir ~/agent-restored backup release
```

Start the service with `--state-dir` set to the restored directory, or move the
directory to the default location while no coordinator runs. Run
`beep-boop login` again, because credentials are not in the backup. After the
release, the coordinator rebuilds the search index in the background.

### Back up before an upgrade that migrates the database

Before upgrading from Pi Durable 1.7.0 to 1.10.0, stop the coordinator and run
`beep-boop backup create`. On first start, Pi Durable migrates `session.sqlite`
to schema version 3 in place. Version 1.7.0 cannot open the migrated database.
To roll back, restore the backup with the older package. You lose changes made
after the backup.

## Failover

Failover is opt-in. Without a `[failover]` section a coordinator behaves as
before. With one, every commit waits for one request to a Cloudflare Worker in
your own account, and the coordinator accepts no input while that Worker is
unreachable. Conversations, attachments and feedback are stored there
unencrypted. [Cross-host recovery](architecture.md#cross-host-recovery)
explains the mechanism.

Once a state directory is enrolled or joined, it opens only with its
`[failover]` section. Every command that starts a coordinator on it with a
config that lacks the section is refused, and the refusal names the log
position the directory holds. Removing the section does not turn failover off.

### Upgrade a store from 0.1.0

Take a restorable backup or checkpoint before the first writable open. Use
the 0.2.0 binary and runtime together. The first open upgrades `coordinator-id`
under the writer lock. It keeps the UUID on the first line and records the
minimum reader on the second. Version 0.1.0 reports an invalid ID if it
tries to open this directory. Do not replace the file.

For an enrolled coordinator, upgrade the authority first. It serves both
reader versions. Stage reader 2 on the standby, operator and recovery hosts
and on workers that watch the owner record. Follow the current owner, then
[promote the standby](#promote-the-standby). The 0.1.0 owner can release
the sealed log. The authority records reader 2 at activation, or on enrollment
or a new owner claim, before new writes. Check `record.minimum_reader` in
`beep-boop --json failover status` and upgrade the former owner before rejoin.

These upgrades are one-way even for chat-only stores. For rollback, stop
new coding admissions and keep a compatible reader and authority running.
An old backup can omit accepted work. Restoring one does not undo that work
or lift the coding quarantine.

### Deploy the authority

Deploy `runtime/failover/wrangler.jsonc` to your Cloudflare account with an R2
bucket of its own. Set the Worker secret `AUTHORITY_CREDENTIALS` to a JSON
array with one entry per host:

```json
[
  { "coordinator": "11111111-1111-4111-8111-111111111111",
    "holder": "22222222-2222-4222-8222-222222222222",
    "token_sha256": "<SHA-256 of that host's token>" },
  { "coordinator": "11111111-1111-4111-8111-111111111111",
    "holder": null,
    "token_sha256": "<SHA-256 of a worker's read-only token>" }
]
```

`coordinator` is the first line of `coordinator-id` in the state directory. Choose
one `holder` UUID for each coordinator host. An entry with `holder: null` can
only read the owner record, and worker hosts use it. Write UUIDs in lowercase.

### Configure each host

```toml
[failover]
url = "https://authority.example.workers.dev"
holder = "22222222-2222-4222-8222-222222222222"
token_file = "~/.config/agent/failover-token"
```

The token file holds that host's token and must be readable only by you. The
holder lives in this private file and never in the state directory, so a copied
state directory owns nothing. Use one state directory for each holder: the
stop evidence of a holder is a proof about the directory its command runs in. On a worker host, leave `holder` out and use the
read-only token. `watch_interval_seconds` sets how often a worker reads the
owner record, and it defaults to 30.

### Enroll the coordinator

Stop the coordinator, then run `beep-boop failover enroll` on its host. It
stores a checkpoint of the state directory and makes this host the owner at
epoch 1. Start the service again. `beep-boop failover status` shows the owner,
its epoch, the log head and the log position this directory holds.

### Add a standby

On the second host, with its own holder and token, run `beep-boop failover join
<coordinator-id>` with a state directory that is absent or empty. Then keep
`beep-boop failover follow` running as a service. A standby starts held, as a
restored backup does, and the promotion releases the hold. Credentials are not
replicated, and a standby cannot sign in: `beep-boop login` needs a running
coordinator, and a standby's start is refused at its claim. Sign in after the
promotion.

### Promote the standby

1. Run `beep-boop failover status` and note the epoch.
2. On the standby, stop the `failover follow` service and keep it stopped. It
   holds the state directory's lock, so a promotion beside it is refused before
   it asks the authority for anything. The promotion applies the rest of the
   log itself. Do not start the follower on this host again: the coordinator
   needs the same lock.
3. On the standby, run `beep-boop failover promote --replace-epoch <epoch>`. A
   running old owner sees the seal within a few seconds, stops by itself, and the
   command completes.
4. If the old coordinator process is dead and its host is up, run `beep-boop
   failover release` on the old host, then run the `promote` command again. A
   coordinator that the service manager restarts after a seal does this release by
   itself. The release stops each local command the old coordinator left running
   and posts `lock_held` only when it finds nothing of the old coordinator alive
   on that host. If something survives that it may not stop, it names it and
   posts nothing. Stop the process and run the release again, or go to step 5.
   A release that got no reply from the authority is safe to run again: when
   the authority already holds the evidence, the command posts nothing and says
   so.
   A fenced coordinator that is still running applies the same test before it
   posts `released`, and prints the same sentence when the test fails.
5. If the old host cannot be reached, make sure it is powered off, then run
   `beep-boop failover promote --replace-epoch <epoch> --old-owner-stopped "<why
   you know it is stopped>"`. The statement is stored. Read what a wrong statement
   leaves possible in [Cross-host recovery](architecture.md#cross-host-recovery)
   first.
6. Read the report. It lists each tool call and each notification that the old
   owner started and that has no result, and each credential this host lacks.
   `released` and `lock_held` cover the old owner's own host. Neither proves that
   a command on a worker has ended. That command ends when the worker's daemon
   sees its link to the old owner end or reads the new owner's epoch, and the
   report lists it as unfinished.
   Neither covers a detached helper that a local command started and that
   closed the files it inherited. [Cross-host recovery](architecture.md#cross-host-recovery)
   states that limit.
7. Start the service on the new owner, and run `beep-boop login` there,
   because the report names `auth.json` as missing. Change the address on each
   phone. The phones keep their pairing because the coordinator ID is the same.
   Send again any input whose turn was in flight.

A fenced coordinator exits with status 75. Under launchd it restarts, is
refused at its claim before it sets up anything, and exits 75 again. Under
systemd, set `RestartPreventExitStatus=75` and let every other failure restart.
A start that finds the state directory still locked by the claim of a
coordinator that was killed fails with an ordinary status. That lock ends
within about 20 seconds, and the next start claims. To make the old host a standby
again, run `beep-boop failover join <coordinator-id> --replace` there. It keeps
the old state directory under a new name.

### Upgrade the hosts

Upgrade the standby before the owner, or together with it. A standby refuses
an entry that a newer Pi Durable wrote and stops following until it runs that
release too. A newer standby replays the entries of the releases it was tested
against, so a standby on Pi Durable 1.10.0 follows a log that 1.4.0, 1.5.2, 1.6.0 or 1.7.0 began.

Each host migrates its own `session.sqlite` at its first start on a new Pi
Durable, outside the log. [Back up each host before the
upgrade](#back-up-before-an-upgrade-that-migrates-the-database).

The hosts cannot go back to the older release once the owner has written an
entry on the new one. A host on the older release refuses that entry, so a
restored backup stops at the last entry the older release wrote.

### Keep the log short

The log grows with every commit, and one Durable Object holds 10 GB. Stop the
owner and run `beep-boop failover checkpoint` from time to time. It stores a
new checkpoint and drops the log entries the checkpoint covers. A standby that
was behind the checkpoint must join again with `--replace`. Stop its follower
first, because the join takes the lock the follower holds.

### What a replicated coordinator does differently

- It removes unfinished attachment uploads at every start, so a client that was
  in the middle of an upload starts that upload again.
- It asks the authority once before each host call and each notification.
  Sending a large attachment to a host asks once for each 64 KiB chunk.
- Dreams run records under `dreams/` stay on the host that made them. After a
  promotion, `dreams show` and `dreams apply` on the new owner find no earlier
  run.

## nix-darwin service

The flake exports `darwinModules.default`. Import it and reference a private
configuration file that already exists outside the Nix store:

```nix
{
  imports = [ inputs.agent.darwinModules.default ];
  services.agent = {
    enable = true;
    role = "coordinator"; # Use "worker" on the other machines.
    configFile = "/Users/example/.config/agent/config.toml";
    workingDirectory = "/Users/example";
    extraPackages = [ pkgs.gh pkgs.tailscale ];
  };
}
```

Include Rex, Switchboard and enabled provider CLIs in `extraPackages` as well.
The worker's TOML must set `coordinator`; the coordinator's must omit it.
The macOS module installs a user LaunchAgent: it starts at login and launchd
restarts it after exit. It waits for the Nix store volume to mount, because
launchd never retries a program that is missing at login. It does not run
before a user logs in after reboot.
Model settings, source configuration, credentials and context stay in private
runtime files. Restart the service after changing its settings.

For generated preferences, `beep-boop config apply preferences.toml` updates
only the supplied model, context repositories, sources or polling interval in
the existing private configuration. Connection and trust settings remain local.
Invalid preferences leave the file untouched; repeated applications are a no-op.
This allows Nix to manage shared preferences without publishing machine
connection details or credentials.
