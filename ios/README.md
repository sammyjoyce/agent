# Beep Boop iPhone client

A SwiftUI client for the coordinator's main conversation. The coordinator owns
Pi, history, models, tools and Rex workers. The app connects through the existing
authenticated NDJSON-over-Tailscale service.

The visible app name is **Beep Boop**. The Xcode project, scheme, targets and
executable remain `Agent`, and the bundle ID remains `dev.jessfraz.Agent`. Keep
that identity and the existing signing configuration for updates to the same app.

## Build and connect

1. Build the matching coordinator and run `make bindings` from the repository
   root. The native protocol is additive but requires this coordinator version.
   Existing coordinator setup is described in [setup](../docs/setup.md).
2. Open `Agent.xcodeproj` in full Xcode with an iOS 27.3 or newer SDK. The `Agent`
   scheme uses this directory's local Swift package, which has no dependencies,
   and the app target also links [ScrawlKit](https://github.com/kitlangton/scrawl)
   and `Speech/`, which pins FluidAudio for dictation and links only into the
   app. Xcode fetches ScrawlKit and FluidAudio on the first build, at the
   revisions in the committed `Package.resolved`. For a device build, choose a
   development team and use a bundle ID registered to it.
   Simulator builds do not require signing.
3. Connect Tailscale on the device. The coordinator must authorize its peer
   through the existing same-user, pinned-user or pinned-node policy. A pinned
   human account admits its authorized, untagged devices automatically.
   Tagged devices require their own pinned node identity. Tailnet network policy
   must also permit the coordinator port. See [trust configuration](../docs/setup.md#trust).
4. Enter the coordinator's full MagicDNS name (`machine.example.ts.net`) and
   port, normally `43187`, in Connection, then **Save**. Numeric Tailscale IPv4
   addresses also work. Save asks the address which coordinator answers and
   remembers that coordinator. If the address does not answer, Save keeps
   nothing. The optional name defaults to the first label of the MagicDNS name. Each connection resolves the name
   again and pins a validated tailnet address, so IP changes do not require
   editing the setting. Ordinary LAN addresses and IPv6 addresses are
   unsupported. Transport binds the active point-to-point interface's Tailscale
   IPv4 source address.
5. To use another coordinator too, choose **Add coordinator** in Connection.
   Names must differ, ignoring case, and an address that answers as a
   coordinator already saved is refused.

## Install on an iPhone

Install Apple's TestFlight app, accept the invitation to the private internal
group, install Beep Boop, and enable **Automatic Updates**. Connect Tailscale before
opening Beep Boop. Internal testing requires no public App Store release; builds
expire after 90 days.

The [Xcode Cloud workflow](ci_scripts/README.md) watches `main`, requires native
tests, archives for internal testing only, and distributes to the private group.
Apple manages signing. The linked setup covers repository access, build numbers
and the first verified upload. `TestFlightExport.plist` supports a manual
internal-only upload when needed.

Main-chat alerts require the one-time [APNs setup](../docs/notifications.md).
They start enabled: allow the notification prompt on first opening, then connect
to register automatically. Disable **Main-chat updates** in Connection anytime.
After an update from a build without saved coordinators, the app withdraws that
build's alert registration once it proves that a saved coordinator answers at
the address that build used, whatever the toggle says. That coordinator then
alerts this device only through the saved coordinator's own registration, and
only while alerts are on. A coordinator saved only at another address is sent
the withdrawal once a probe of that build's address finds it there. Until then
the phone cannot tell whether it is the one that build used. When that build
used more than one address, each coordinator proven at one of them gets its own
withdrawal. Until that coordinator confirms, the app sends it again each time it
becomes active.
**Connection → Appearance** follows the system by default. Choose **Light** or
**Dark** to keep a saved override.

For a direct development install, sign in to the developer account in Xcode
Settings, connect the phone, and select it as the `Agent` scheme's run
destination. Choose the team under Signing & Capabilities. Enable Developer
Mode if requested, then Run.

The app embeds `AgentShare`. For signed installs, register its bundle ID
`$(AGENT_BUNDLE_IDENTIFIER).Share` and enable the same App Group for both IDs.
`Shared.xcconfig` owns the base bundle ID, group, versions and signing team;
the group defaults to `group.$(AGENT_BUNDLE_IDENTIFIER)`. Keep the existing
host bundle ID when updating an installed app. Provisioning both targets is
required for sharing on a phone; an unsigned build does not establish that.

## Send feedback with Scrawl

ScrawlKit records Beep Boop with your narration, touches and drawn ink, and
sends the recording to Scrawl on your Mac. The watcher in `beep-boop maintain`
then sends it to the coordinator as `/feedback`, which starts a background
repair. Recording does nothing until you pair the phone.

1. Open Scrawl on the Mac.
2. Run `/Applications/Scrawl.app/Contents/MacOS/scrawl link --scheme beepboop --url http://<mac>.<tailnet>.ts.net:47777`.
   To get the Mac's Tailscale name, run `tailscale status --json` and copy
   `Self.DNSName` without the trailing dot. Pair by name because iOS refuses
   plain HTTP to IP addresses, so the default link, which carries IP
   addresses, can't upload.
3. Open the printed link on the iPhone, or scan its QR code. Pairing links
   work whatever the feed shows.
4. Show one coordinator's conversation. To start recording, send
   `/feedback` followed by what went wrong, or hold three fingers on the screen
   for half a second. The typed text becomes the recording's description.
5. To stop and send, hold three fingers again, or tap Send on the strip.

To unpair the phone, open `beepboop://scrawl?reset=1` on it.

A recording goes to exactly one coordinator: the one the feed shows when it
starts. That is the only coordinator saved, or the one whose conversation you
chose. It must be paired. Messages held from before the update that may belong
to another coordinator count as a second one. With no coordinator or several in
view, the three-finger hold does nothing.

Typed `/feedback` never goes to a coordinator as a message, so it works while
the coordinator is not connected. It records nothing, keeps the draft and says
why in these cases:

- The feed shows no coordinator, or more than one.
- The draft is addressed to a coordinator other than the one shown.
- Files are attached. A recording can't carry them, so send them as a message.
- Scrawl isn't paired.
- A recording is already running.

Each recording's `timeline.json` names its coordinator in a `beepBoop` object
with the coordinator's ID and address, the typed description and the
composer's diagnostics. If the feed shows anything else when the recording
stops, the phone leaves `beepBoop` out, and the Mac refuses the recording
instead of sending it to another coordinator.

Feedback through Scrawl has these limits:

- Scrawl must be running on the Mac. A recording made while the Mac is off
  waits on the phone until the next cable connection.
- The strip says "Saved on your Mac", because Scrawl doesn't know about the
  watcher. The repair result arrives in the main chat.
- A Mac capture (Option-Shift-S) becomes feedback only on a Mac whose
  `config.toml` sets `scrawl_feedback = true`.

If a recording doesn't upload, Scrawl can collect it the next time you connect
the phone by cable. To allow that, list the app's bundle ID under `usbApps` in
`~/.config/scrawl/config.json`.

## Behavior and data

- Saved history, streamed answer text, provider-shareable summaries, tool status,
  commentary, durable notices and compaction state use native views. Markdown
  uses Foundation's parser, with native headings, quotes, lists, code blocks and
  tables. Changed rows are prepared once per published snapshot, outside SwiftUI
  bodies. Complete messages use at most four parsing workers, joined before
  publication. Rendering and incoming pages
  are bounded; display truncation does not alter coordinator history.
- Startup reads a bounded recent page. Scrolling to the top loads earlier
  conversation while preserving the visible position. Tool-only pages are
  coalesced until dialogue appears, with an eight-page, 500-row, 4 MiB batch
  limit; **Load earlier messages** remains available. At most 500 rows and
  4 MiB of display text remain in memory. The coordinator retains full history.
  **Latest** returns to a fresh recent page, retaining concurrent replies and
  pending messages. It stays available if paging evicted recent history;
  otherwise it disappears at the bottom. Live output stays at the bottom through
  keyboard and composer size changes; scrolling up preserves the reading position.
- Consecutive tool calls and summaries share a compact disclosure. Progress
  messages stay visible. Expand activity to read every supplied summary or
  inspect a command's arguments, output, errors and status.
- Activity rows label the supplied action and use category icons. Unclassified
  shell commands remain **Ran**; the client does not guess Read/Search intent
  from command text. Expanded commands use one **Shell** card with literal,
  scrollable output and a result footer. Input metadata stays behind
  **Input details**; missing results never become Success.
- Long-press a message, summary or tool output for **Copy message**, **Select
  text** or **Share text**. Selection opens native text handles on a stable
  snapshot, so streaming cannot move the selected range.
- Tool details are read on demand from Pi's stored call and result. Each text
  section is limited to 32 KiB; missing content and truncation are shown.
  History pages carry tool identity and status without the full output.
- Slash parsing and execution use the shared Rust command parser and backend
  handlers. The phone menu lists only supported controls. `/resume` remains a
  TUI-only saved-conversation view; it never starts work from this app.
- Messages, including immutable attachment copies, are saved to the
  saved coordinator's own outbox before transmission. On iOS it
  uses complete file protection and is excluded from backup. History stays in
  memory; there is no separate phone conversation database. For its newest 2000
  entries, each coordinator's `Ledger.json` keeps the entry ID, the time this
  phone received it and the send ID. For its newest 2000 Sends, it keeps the
  recipients and the time each was queued. It never holds message text. It has
  the same protection, and it keeps the order you saw across a relaunch.
- The unsent composer saves its note, delivery mode and attachment references
  together. Reopening restores that draft; importing or restoring never sends it.
  The draft keeps its recipient and restored origin across a relaunch too, and
  one naming a coordinator no longer saved blocks Send.
  Choosing a command preserves the note and replaces only a known command prefix.
  The composer uses a plain native `UITextView`. Send copies its text and
  clears the visible buffer synchronously, keeping the keyboard active.
  Admission starts in that same button event; asynchronous persistence and
  delivery remain outside the editor. The submitted copy and newer draft
  checkpoint separately under a stable input identity.
  Recovery checks the original endpoint's retained receipt, so admitted text
  stays retired after a failed save or connection change. Newer typing and files
  survive. Controls retain receipts without becoming replayable inputs.
  A Send to several coordinators keeps its receipt in each recipient's outbox.
  Recovery offers its text again only when none of them still holds it.
  A coordinator removed since the Send no longer counts, so recovery offers the
  text again when no coordinator still saved received it.
  A control that never leaves the phone releases its outbox's receipt, whether
  an address edit, a disconnect or a failed dial stopped it. When no recipient
  wrote it, its text also comes back to the live composer ahead of newer typing,
  under its chip if the composer is still empty.
  Texts that come back, after a local rejection or a stopped control, keep the
  order they were sent in, ahead of anything typed or restored since. Typing
  onto a returned text's last paragraph stays with it, and an edit inside one
  counts as new typing. The composer tells returned texts apart by their words
  alone. If you delete one returned text and another begins with the deleted
  text's words, a text that comes back later can land out of Send order.
  Nothing is lost or duplicated. While a newer Send is still being admitted,
  the composer record keeps the returned text ahead of it, so recovery after a
  crash offers the same order.
  Ownership paths are relative to the composer record, allowing storage to move.
  Local rejection restores the unadmitted copy, preserving newer typing.
  Restoring an outbox input saves the complete replacement draft and keeps the
  original queued until a Send carries the copy. Failed preparation removes
  partial attachment copies.
- Composer diagnostics use Apple's unified log subsystem `dev.jessfraz.Agent`,
  category `Composer`. They record the build, lifecycle, send/clear/admission
  state, character/attachment counts and failure domains/codes, without message
  text or file paths.
  A feedback recording's `beepBoop` object carries up to 15 minutes of
  current-process metadata as `composerLog`, at most 256 KiB with the newest
  lines kept. Collection includes the OS version, stops waiting after two
  seconds and reports empty or unavailable coverage.
- **Connection → Conversation settings** changes the main conversation's model,
  reasoning and Fast setting without submitting the draft. Configured and
  effective selections are shown separately; an unknown active selection stays
  unknown. Controls appear only when supported by the connected coordinator.
- With two or more coordinators, one feed shows them all, ordered by when this
  phone received each entry. Each coordinator's replies start with its name in
  its color. Typing `@` offers the saved names. A chosen name, or `@Name`
  followed by a space, becomes a chip in the composer, and the message goes to
  that coordinator only. Names are read only from text the keyboard has
  committed, so a word it is still composing, such as one awaiting conversion
  or dictation, offers no names and makes no chip until it is committed.
  Without a chip the message goes to every paired
  coordinator. A restored message's text is never read for tags, so removing
  its chip sends it to every coordinator as it is. A tag you type in it stays
  text, and the picker does not open. Send empties the composer, and text you
  enter while it sends is still restored text. Clearing the composer, its text
  and its files, ends it, so text you type or paste afterwards is new, and a
  leading `@Name` in it becomes the chip. Undo never reaches back past a
  Restore or past clearing a restored message. The original is still queued or
  held, so restore it again. The line under the field names the recipients, or
  says why Send is blocked, before you send. After a removal the composer keeps working
  this way with one coordinator left, until the app quits.
  A message to several coordinators is saved
  in each one's outbox under its own input ID before any of them is sent. If
  one refuses it, none keeps it and the draft stays, except a copy that
  **Check / retry** already sent. That copy stays queued, since its
  coordinator may have it. The message's bubble reads "To Work
  and Personal" once every recipient has it. Otherwise it shows each
  coordinator's delivery with its own **Check / retry** or **Restore**, and
  **Discard** beside either. A coordinator with no record on this phone reads
  "Status unknown". Discarding Personal's unconfirmed copy leaves the bubble
  for Work and shows "Personal · Discarded locally". If Personal refused the
  original, discarding it or sending its restored copy unchanged shows
  "Not sent to Personal". If Personal later reports that it kept the original,
  the bubble reads "Personal · Sent", then "Personal · Delivered" once placed.
  Commands are never queued, so one a coordinator did not get because its
  connection dropped, or because you removed it meanwhile, is named under the
  feed ("Work did not get /status. It was removed."). If no coordinator got it,
  its text comes back, even when it stopped after Send. That note stays until your next Send, beside any other
  error, with one coordinator left too.
- Adding, editing, pairing and removing coordinators run one at a time. Remove
  refuses while the draft is addressed to that coordinator or restored from it.
  It saves `profiles.json` without the coordinator, and with a record of its
  alert withdrawal, before it withdraws alerts or deletes anything, so a failed
  save leaves the coordinator as it was. A withdrawal its coordinator has not
  confirmed is sent again each time the app becomes active, at the removed
  coordinator's address or at a saved address that now answers as it. Another
  coordinator's answer confirms nothing. The phone stops trying once every one
  of those addresses answers as another coordinator, as after a reinstall,
  since it then knows no way to reach the removed one. Each launch deletes
  the files of every coordinator `profiles.json` no longer lists. Until the app
  quits, a chip for a removed coordinator, a message restored from one, or a
  leading `@Name` that names no saved coordinator blocks Send, with one
  coordinator left too, so nothing meant for it goes to another coordinator.
- Every connection first asks for the coordinator's ID and writes nothing else
  unless the ID matches the saved one. A coordinator too old to answer, or one
  that answers and then closes without replying to the app's first request,
  shows "Update the coordinator". If the address now answers as a different
  coordinator, the queue stays on the phone. Both cases keep retrying. When
  that coordinator is another saved one, as when two coordinators trade
  addresses, the line names it and asks you to edit the address, which keeps
  the queue. An address edit that reaches a different coordinator saves
  nothing, and the form names the coordinator saved at that address, if there
  is one. With two or more coordinators, each one's error shows on its own
  line above the feed. With one, its error shows under the feed, beside any
  error of the composer's own, and only while it lasts.
- Coordinator acknowledgements are saved with each outbox input. Accepted
  messages stay saved through suspension, reconnect and app restart; they are
  observed by their original IDs until placement and cannot be resubmitted or
  restored.
  **Sending** becomes **Sent** after coordinator acknowledgement, not after a
  local outbox write. **Sent** does not mean the work is finished. Confirmed
  history keeps that receipt; reconnecting cannot turn it into a retry badge.
  Pending inputs can separately show queued, working, completed or paused work
  reported by the coordinator, under each recipient's line for a message to
  several coordinators. Placement retires that badge, without implying
  execution completed; the coordinator reports a paused main conversation.
  Older outboxes without acknowledgement state remain unconfirmed and are
  reconciled without automatic replay.
- Transient network loss reconnects automatically. Suspension releases owned
  connections. Returning reconnects and reconciles
  the original input IDs. Uncertain writes are never automatically replayed.
  **Check / retry** retains the same ID;
  terminal rejection retains the original. **Restore to composer** copies it,
  addressed to its own coordinator. Text you type or files you attach while it
  copies the files stay, after the restored message. If you pick another
  coordinator meanwhile, Restore leaves your draft alone. The app removes the
  original only when you send the restored message unchanged to its coordinator,
  with the same text and every restored file, and only while its coordinator
  still refuses it.
  Once you clear the composer, the original stays even if you type or paste
  the same text again and send it. If
  you send something else instead, the original stays and still needs
  attention. To remove a refused or unconfirmed message, tap **Discard**
  beside **Restore to composer** or **Check / retry**, or in the message's
  menu. Confirm once to remove that local copy and its queued files. The
  bubble disappears unless another recipient still has a copy. This works
  in Main and in side chats. The phone won't retry the message. Discard
  can't recall a copy the coordinator already received, so the message may
  still appear in delivered history. Accepted messages have no **Discard**.
  The refusal is saved with the queued
  message until it is sent again, so after a reconnect, an address edit or a
  relaunch the message still needs attention, with **Restore** and **Discard**
  rather than **Check / retry**, until its coordinator reports it accepted or
  placed. If the phone
  cannot save it, the app still follows the coordinator's latest word until it
  quits. A **Check / retry** of the original that has not left the phone when
  you send the copy is cancelled. Each connection asks the coordinator about
  every queued message and the newest withdrawn originals, 32 in all.
- Failed or partial source checks show one current coverage warning above the
  conversation, one per coordinator led by its name when several are saved. Tap
  it for per-account status, full safe errors and local check
  times, including healthy sources. The same view is in Connection → Sources.
  The view separates the last completed scan from the last check and shows
  available scan progress and its window. **Refreshing** means an earlier scan
  completed; **Catching up** means completion has not yet been recorded.
  Live recovery clears old errors; repeated polls add no history or alerts.
- Connection → **Jobs and work** lists applied schedules and saved work. Open a
  job for last/next execution, errors, its exact reply and the owning chat.
  **Retry interrupted run** resumes an execution parked at the restart limit,
  preserving its identity. Conversation inspection includes sub-agents and live
  updates, uses the shared history renderer and never sends or stops work.
  With two or more coordinators, each coordinator's page under Connection holds
  its own **Jobs and work** and **Conversation settings**.
- Tap **1 dream to review** above the main chat to open a pending proposal.
  If several proposals need review, the count opens the list instead. Open
  **Connection → Dreams** to browse all runs, even when the chat shows no
  count. The list combines runs from connected coordinators that support
  [Dreams](../docs/setup.md#dreams). Each section shows the newest run first.
  The app checks for proposals when you bring it to the foreground, when a
  coordinator connects, when you open or refresh the list, and after an apply.
  Review the proposed changes, evidence, checks, and coverage before you tap
  **Apply**. After you confirm, the app sends the sealed outcome digest. The
  coordinator runs the same checks as `beep-boop dreams apply`. **Dismiss**
  removes the proposal from the count on this iPhone only. You can still
  review and apply it under **Earlier**.
- The top of the chat holds messages that a build without saved coordinators
  queued for the coordinator at its address. Each launch of that build keeps its
  own queue and the address it was queued for, every queue it left is held, and
  the update saves a coordinator at its last address under a name no saved
  coordinator has. A name an earlier build of this app saved twice, ignoring
  case, keeps its first coordinator, and the later one gets the first free name,
  such as `Coordinator-2`. The build without saved coordinators never recorded
  which coordinator answered at an address, so they may already have been
  delivered. The app never sends them. A queue belongs to the first saved
  coordinator the phone proves answers at its address: by pairing, adding or
  editing a coordinator there, by any probe of that address that finds a saved
  coordinator, or by a coordinator already saved there, the only one, when the
  app starts. Each queue's folder records its
  address, its coordinator and that build's alert registration. The folders are
  in `Agent/HeldQueues`, where no earlier build of this app reads, writes or
  deletes anything, so installing earlier builds over this one in any order, and
  then this one again, loses none of them. Those builds do not show them. The
  build before this one kept its own held queues in `Agent/Held` and deletes each
  folder there that `profiles.json` does not list. The update moves each of them
  into `Agent/HeldQueues` with what that build listed about it, and until it has
  moved, `profiles.json` lists it in that build's format, so a launch that stops
  part way leaves that build nothing to delete. What an earlier build recorded
  about a queue counts only where it proves the queue's address or coordinator,
  and what the build before this one listed describes only the folder it kept.
  The update writes each folder's queue into the folder before moving it, so a
  launch that stops part way resumes with that queue. Until the folder moves,
  what `profiles.json` says about it in an earlier build's format wins over what
  the update wrote, so a coordinator that build proved for the queue after the
  stop keeps it.
  **Restore to composer** makes a new message for you to send, addressed to that
  coordinator. Until one is, Restore asks which paired coordinator gets it. If no
  build recorded the address, Restore always asks. **Discard** deletes a held
  message. A held message leaves the hold only when you send its restored copy
  unchanged to the coordinator it belongs to, or discard it. A held message the
  earlier build saw its coordinator accept offers only **Discard**, since a
  restored copy would send it twice. Removing a
  coordinator deletes the held messages its confirmation counted as that
  coordinator's, and no others: a queue that becomes that coordinator's after
  the confirmation stays. A Remove that stops part way may leave held messages
  that show again, and Discard deletes them. Nothing else deletes a held
  message. If held messages cannot be read, the chat says so for as long as they
  are on this phone and their last read failed.
- Do not restore an uncertain submission as a new message to bypass checking its
  original ID. Coordinator admission may already have succeeded.
- Use the **+** menu for files, photos, commands and delivery mode, or drop files
  onto the chat. Up to
  eight files of 16 MiB each use the shared chunked attachment protocol. Photos
  are resized and encoded as JPEG. History includes file metadata; bytes are
  downloaded and verified only when opening a preview. Pi's existing adapter
  handles model image input; other files remain available to agent tools on the
  execution host. No provider requests originate on iOS.
- The mic beside Send dictates on the iPhone with NVIDIA Parakeet Unified
  English 0.6B, streaming. The first tap asks before a one-time 609.4 MB
  download into Application Support, excluded from backup, and then prepares
  the model for this iPhone. On cellular, or another network the system marks
  expensive, the question says so and offers **Not now**; nothing starts later
  on Wi-Fi. While you talk, the words heard so far show dimmed at the caret,
  about two seconds behind you. They are not the draft: nothing saves them,
  Undo never sees them, and VoiceOver reads the draft without them. Tap to
  start and tap again to stop: the final words replace them at the caret, stay
  in the composer, and one Undo removes them. Hold the mic to talk and
  release to send through the same Send, with the same recipient, file and
  admission checks. If Send is blocked, or the draft changed, the words stay
  and the line under the field says why. Sliding off the mic before release
  keeps them. While a take runs the field takes no edits, and the **+** menu,
  Paste, chip removal and Send wait for it. A take runs until you stop it, an
  audio interruption stops it or the app leaves the foreground, and it keeps
  what it heard. Audio stays in memory and is never saved or sent; only text you
  send leaves the phone. **Connection → Dictation** shows the model's size and
  removes it.
- In the iOS message field, choose **Paste** or press ⌘V to add images to
  **Unsent attachments**. If a copied image also includes its web address,
  only the image is attached. Separate text items paste at the cursor.
  If the clipboard contains images, wait until sending, importing, or dictation
  finishes before you paste. A failed image import keeps your note and existing
  files. Nothing is sent until you tap **Send**.
- The shared protocol retains typed CLI/iOS input origins and scheduled-notice
  lineage. Missing legacy origin stays unknown. Live and restored rows use the
  same durable identities and causal ordering.
- In another app's Share sheet, choose **Beep Boop**, review the note and files,
  then **Save draft**. Selected text, links, images and regular files enter the
  shared-draft inbox. Opening Beep Boop merges them into the existing unsent
  composer once, preserving its note and attachments. Sharing never sends or
  starts agent work. Cancel before saving leaves the composer untouched.
  An uncertain save retries the same frozen selection and transfer ID.
- `/feedback` starts a Scrawl recording, as
  [Send feedback with Scrawl](#send-feedback-with-scrawl) describes. A draft
  saved by an earlier build with its automatic `Feedback.png` screenshot loads
  with that screenshot as an ordinary attached file.

### Siri and Shortcuts

**Open Coordinator** shows a saved coordinator's feed, as tapping one of its
alerts does. Its Coordinator picker lists each saved coordinator by name, in
saved order, and never shows an address. The composer draft is left as it was.
Say "Open Work in Beep Boop", or add the action in the Shortcuts app. Renaming
or removing a coordinator updates the picker and the phrases. Intents, entities
and queries live in `ios/Sources/AgentUI/Siri/`. The shortcuts provider lives
in the app target, because a provider inside the package ships no phrase.

**Retry Interrupted Run** retries a scheduled job whose last run paused after
repeated interrupted restarts, the same rule the job screen's Recovery button
uses. It declares `.requiresAuthentication`, which Apple documents as a policy
that requires authentication before running the app intent. Its Job picker
lists the jobs of every paired coordinator that answers, by title and
coordinator, and leaves out the prompt, the working directory and the run
output. A job that the action would retry reads Interrupted. The action reads
the job again before it retries, and says that the job has no interrupted run
when the run has recovered. It has no phrase. Add it in the Shortcuts app.

**Open Job** brings Beep Boop forward on a scheduled job's screen, the one
Jobs and work opens, from the same Job picker. It starts the app when the app
is not running. The job opens over the feed, and Back returns to the feed in
one step, with its scope and the composer draft as they were. A renamed
coordinator or job still opens. When the job's coordinator is no longer saved,
the action fails with "This job's coordinator is no longer saved in Beep
Boop." When the coordinator no longer has the job, it fails with "The
scheduled job nightly:deps is no longer on Work." Retry Interrupted Run fails
with the same sentences. Open Job has no phrase, because a phrase would make
each refresh of the app's phrases read every coordinator's jobs. Add it in the
Shortcuts app.

**Send Message** sends one line to one saved coordinator after you confirm it.
Say "Send a message to Work in Beep Boop", or add the action in the Shortcuts
app. It runs without opening the app and leaves the composer, its draft and its
chosen coordinator as they were. It declares
`.requiresLocalDeviceAuthentication`, which Apple documents as requiring an
unlock of the device that runs it. The confirmation names the coordinator
first and ends with the message, after "The message reads:", so the text
cannot change which coordinator the sentence names. The message sent is the
message shown, trimmed of surrounding spaces.

The action refuses before it asks, and saves nothing, when the message is
blank, longer than 1,000 characters, more than one line, or holds a character
the confirmation cannot show, such as a control, format or tag character.
Ordinary emoji pass, but flags built from tag characters, such as England's,
are refused. A message that starts with `/`, or is `?`, is a command the
coordinator would run, and the action says "Beep Boop does not run commands
from Siri." When the phone's protected data is unavailable, it says
"Unlock your iPhone to send messages to Work. Nothing was sent."

A confirmed message goes through the coordinator's saved outbox, as a
composer send does, with the `siri` origin. A coordinator that does not list
`siri` among the origins it accepts gets nothing, and the action says the
coordinator needs an update. The action waits 8 seconds in all for the
connection and the coordinator's answer, then says one of these:

- "Sent to Work." The coordinator accepted or placed the message.
- "Saved on this iPhone, but Work has not confirmed it. Ask again to retry
  this copy." No answer came in time. The copy stays on this iPhone, and
  nothing sends it again by itself. Asking again writes it again under its
  original input ID, as **Check / retry** in the app does. Each time the app
  connects to Work, it asks Work about that input ID. If Work has the copy,
  its row in the app reads Sent, and asking again says Work already has it.
- "Work did not accept the message." or "Work reported a problem: …" The
  copy stays on this iPhone.
- A sentence that ends "Nothing was sent." The phone saved nothing.

Asking again for the same text to the same coordinator never makes a second
copy by accident. A copy that Work has not confirmed is offered again under
its own input ID, which the coordinator recognizes, so the agent answers it
once. A copy that Work has accepted but not yet placed is not sent again. For
an hour after Work places a copy, the confirmation says Work already has it
and when it was sent. After that hour, the same text is a new message. The
phone checks again when it saves the copy, and sends nothing if another copy
appeared while you were confirming.

The feed of one coordinator, Jobs and work, and a job's screen tell the system
which coordinator or jobs they show, by identifier alone, so no message text
is part of it.

When built with the iOS 27.3 SDK, **Open Coordinator** and **Send Message** also
conform to `ToolIntent` so Siri can invoke them on iOS 27.3+, while **Open Job**
and **Retry Interrupted Run** stay outside `ToolIntent` because resolving
`JobEntity` dials every paired coordinator and retrying mutates remote job state
without an interactive confirmation dialog. On the same SDK, `CoordinatorEntity`
and `JobEntity` set `authenticationPolicy = .requiresLocalDeviceAuthentication`
as defense in depth alongside complete file/Spotlight protection and each
intent's own `authenticationPolicy`, keeping every declared entity property
visible (`IntentVisibility.default`) because private coordinator fields remain
off the entities.

**Spotlight** finds each saved coordinator by name, and each scheduled job by
title, with its coordinator and its run state, such as "Work, Interrupted".
iOS hands a tap on a result to the app as a `CSSearchableItemActionType`
activity that names the item. The app then opens that coordinator or job the
way Open Coordinator and Open Job do, so the composer draft stays as it is. A
job opens once its coordinator has listed it. A result whose coordinator or
job is gone opens nothing, and a notice over the feed says why. Nothing else
is indexed: no message, prompt, working directory, schedule, run time or
output. The app writes one named index,
`coordinators-and-jobs`, with the complete file protection class, so its
contents should not be readable while the phone is locked. That is inferred
from the protection class. No simulator enforces it, and it was not measured
on a phone. It writes once the app is active, never from a launch the system
starts in the background. Each launch's first activation clears the index,
indexes the saved coordinators, and reads each paired coordinator's job list
once, so a stop part way through a rename or removal leaves nothing stale past
the next launch. After that, a rename updates the coordinator and its jobs, a
removal deletes both, and each job list the app reads replaces that
coordinator's jobs. A read that fails changes nothing. So a coordinator that
has not answered since the launch has no jobs in Spotlight, and one that
answered and then stops answering keeps the jobs it last listed until a later
list replaces them or the app launches again. `SpotlightIndex` in
`ios/Sources/AgentUI/Siri/` is the only writer.

An intent holds a coordinator connected with a lease, so the Job picker and
Retry Interrupted Run work with the app in the background. A leased
coordinator stays connected whatever the scene does. When its last lease ends,
it disconnects unless the app is open. The Job picker reads every paired
coordinator at the same time and gives each 8 seconds to connect. It leaves
out a coordinator that does not connect in that time. With no job to show, it
reports a coordinator's refusal, such as a request to update the coordinator,
and it reports silence only when no coordinator answered.

A session loads its saved outbox before it first dials. While that file
exists and cannot be read or decoded, the session dials nothing and reports
"The saved outbox could not be read. It was preserved; no messages were
replayed." A lease on that coordinator ends as soon as the session has
reported it, without waiting out the 8 seconds. The Job picker reports the
sentence under the coordinator's name, where it would report a refusal. A
retry sends nothing and fails with an error that carries the same sentence.
The next activation of the app, the next lease and "Try again" each make the
session read the outbox again. The app saves the outbox with complete file
protection, so an intent that the system starts on a locked phone may meet
this whenever the file exists. That is inferred from the file's protection.
No simulator enforces it, and it was not measured on a phone.

In a Debug launch that asks for the interaction fixture, a job query and a
retry reach only the fixture's loopback peers. A launch that erased its
fixture, could not build it, or has not yet chosen refuses both before any
lease, so neither reaches the app's saved coordinators. A Release build has no
fixture. App Intents Testing runs an intent in the app and returns the
intent's value. It returns no dialog and nothing about authentication, so a
package test checks the retry's sentence, and the metadata check requires that
the built app keeps the retry behind authentication and gives it no phrase. No
test shows the authentication itself. On a fresh simulator the retry ran with
the lock screen showing.

App Intents Testing also confirms a confirmation by itself, so the
out-of-process tests of Send Message check what follows it: the intent's
value, what each fixture coordinator received, and the draft. A package test
checks each sentence and each confirmation. `testShortcutsAsksBeforeItSends`
runs the App Shortcut from Spotlight and checks the system confirmation
before each tap. Cancel must send nothing. Send must deliver one copy to
Work and none to Personal. Both paths must preserve the draft.

`testSendMessageToAPrivateCoordinator` runs against the real service with a
synthetic model, served by `runtime/test/fixtures/siri-world.ts`. It loses
the reply to one message and
checks that the message runs once. It asks again only when the first answer
is "saved", and then checks that the retry reuses the input ID.
`runtime/test/siri-send.test.ts` checks against the real coordinator runtime
that a write repeated under one input ID starts one generation. The UI test
runs only when the test runner's `TEST_RUNNER_AGENT_SIRI_WORLD` names that
world's relay port, control port and coordinator ID, and is skipped otherwise.

### CarPlay

In CarPlay, Beep Boop holds a hands-free conversation with one paired
coordinator, as a voice-based conversational app. The car screen opens on a
list with one row per paired coordinator, such as "Talk to Work". Nothing
listens until a row is chosen. With no paired coordinator, the list has one
row that cannot be chosen, "No coordinator is paired".

Choosing a row opens a voice screen. Once it shows, the car says "Talking to
Work." and listens. A take ends by itself once 1.4 seconds pass with no voice
and no new words, after 7 seconds without a word, or after 45 seconds.
**Done** ends it sooner. The car reads the message back, "Send to Work: …?",
and listens for the answer. Yes, or **Send** on the screen, sends it. No says
"Not sent. Go ahead." and listens again. Anything else, or silence, says "Not
sent." and ends the conversation. Only a whole short answer counts, so "yes,
but rename it" is not a yes.

A confirmed message goes through the coordinator's saved outbox with the
`carplay` origin, as Send Message does with `siri`. The coordinator must list
`carplay` among the origins it accepts. The car waits 8 seconds for Work to
take the message and 60 seconds for its answer, then reads aloud that
message's own answer and no other. Code blocks and tables are named, not read,
a bare web address reads as "a link", and a long answer stops at a sentence
end with "The rest is in the chat." An answer that comes later is in the chat.
The car then listens for the next message. Silence, a goodbye such as "that's
all", **Cancel**, **Stop**, Back, an audio interruption, or leaving Beep Boop
on the car screen ends the conversation. So does an outcome that the next
message would meet too, such as a lost connection or a copy Work has not
confirmed, once the car has said it.

The car screen never shows a message or an answer. Its voice screen shows
fixed words and the coordinator's name. No sentence asks the driver to pick
up, unlock, open or tap the iPhone, or to download or allow anything. An
answer is the coordinator's own words, read as they are. Its model is told
that a `carplay` reply is read aloud to a driver who cannot look at or touch
the iPhone, so the reply should not ask them to. The car never downloads the
dictation model and never asks for the microphone, so set up dictation on the
iPhone first. Before the first take it checks that the iPhone is unlocked,
that the model is on this iPhone and works here, and that Beep Boop may use
the microphone. When one fails, it says why and changes nothing. A model an
update left stale goes on, since its first take prepares it. Files Beep Boop
saves cannot be read while the iPhone is locked, so the car checks again
before each take and each send, and says "Beep Boop can't send messages while
iPhone is locked." The car holds the microphone for the whole conversation.
Phone dictation does not start until it ends, and a car conversation that
starts while the phone dictates says "The microphone is busy." The car's voice
is the system voice, which lowers other audio while it speaks.

CarPlay shows Beep Boop only when the app is signed with the
`com.apple.developer.carplay-voice-based-conversation` entitlement, which
Apple grants on request. Ordinary builds leave it out and keep automatic
signing, so Xcode Cloud, simulator builds, unsigned builds and the share
extension are unchanged. To run it in a car:

1. Accept the CarPlay Entitlement Addendum and request the entitlement at
   https://developer.apple.com/contact/carplay.
2. Once Apple grants it, enable it on the App ID and make a development
   provisioning profile for the app by hand.
3. Create `ios/CarPlay.local.xcconfig`, which Git ignores, or pass the same
   settings to `xcodebuild`:

   ```
   AGENT_CARPLAY = YES
   AGENT_CARPLAY_PROFILE = <profile name>
   ```

   Choose the team as for a direct development install. A device build then
   signs the app by hand with that profile and
   `AgentApp/AgentCarPlay.entitlements`. The share extension still signs
   automatically.
4. Run the app on the iPhone, download the dictation model and allow the
   microphone.
5. Connect the iPhone by USB, open DeviceHub, and choose **Device → CarPlay
   Simulator**. From iOS 27, CarPlay development needs a physical iPhone.

`check.sh host` checks that the CarPlay entitlements differ from the app's
only by the CarPlay key, that only a device build with `AGENT_CARPLAY=YES`
asks for them, and that the Debug and Release builds declare the CarPlay
scene. Package tests hold whole conversations with loopback coordinators and
scripted speech, and a hosted test builds the real car templates. Nothing has
run on a CarPlay screen yet. Only a car or the CarPlay Simulator can show the
screens, the car's microphone and speakers, how takes end in a moving car,
audio interruptions, how the voice screen limits rapid state changes, and a
launch on a locked iPhone.

## Validation

```sh
make bindings
bash ios/scripts/with-sdk.sh macosx swift test --package-path ios
bash ios/scripts/with-sdk.sh macosx swift test --package-path ios --configuration release \
  --filter pagedHistoryAndStreamingPreparationRemainBoundedAndKeepCanonicalIdentity
bash ios/scripts/with-sdk.sh iphonesimulator xcodebuild -project ios/Agent.xcodeproj -scheme Agent \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath target/ios-app CODE_SIGNING_ALLOWED=NO build
python3 ios/scripts/check-intents-metadata.py target/ios-app/Build/Products/Debug-iphonesimulator/Agent.app
bash ios/scripts/with-sdk.sh iphonesimulator xcodebuild -project ios/Agent.xcodeproj -scheme Agent -configuration Release \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath target/ios-app CODE_SIGNING_ALLOWED=NO build
python3 ios/scripts/check-intents-metadata.py target/ios-app/Build/Products/Release-iphonesimulator/Agent.app
```

Run these from the repository root, with full Xcode selected for Apple checks.
`with-sdk.sh` sets the matching target's `SDKROOT` before initial package
resolution; an inherited macOS SDK must not gate an iOS package graph. It keeps
an explicitly selected SDK of the requested platform, including older SDKs.
Use a fresh derived-data/build-plan directory when changing SDK selection;
changing the environment after resolution does not prove a plan was regenerated.
The wrapper rejects unrecognized SDK selections and failed, empty, wrong-platform
or unreadable lookup results before launching its child. The package fails closed
when an explicit SDK's settings cannot be read.

This boundary covers `check.sh`, the direct commands above, and the host test
children in `ci_pre_xcodebuild.sh`. A hook cannot change its parent's environment:
Xcode Cloud's separate Test/Archive driver is **not** wrapped or repaired by the
pre-archive host hook. A separate launcher must select its target SDK before its
own first package resolution. Do not infer Cloud artifact correctness from a
local metadata pass; validate the metadata generated by that driver separately.
Rust owns the native wire types. The existing bindings exporter generates
`Generated.swift` and schema-covering fixtures, decoded and reserialized by
Rust's actual serde implementation. Swift tests consume those fixtures and
exercise loopback framing, outbox persistence, composer admission and owned
connection cleanup. From the repository root, `make check` also starts the
production coordinator and Pi database. On macOS the same Swift client stays
alive across server restarts, preserving its draft and reconciling its outbox
without duplicate input. Scripted peers remain in separate fault-injection
tests.
On macOS, a process-overlap regression exercises real draft saves and cold
readback while native processes launch. File locks end with their transaction,
including when a child temporarily inherits a descriptor before exec.

Native UI checks use the screen's production startup and scene lifecycle. A
DEBUG-only transport redirects each saved coordinator to an owned loopback peer;
per-test storage identities retain the composer and each coordinator's outbox
across relaunch. Each launch builds one fixture before any window, and every
window, alert tap and intent uses it. A launch that asks for the fixture and
cannot build it refuses intents instead of using the app's saved coordinators.
Foreground recovery and process relaunch are asserted separately from
suspension, which XCTest can prevent and therefore report as skipped.
Native interaction checks also rotate a static transcript at the live tail and
while reading older messages. Incoming output preserves that older reading
position; following resumes when scrolling back to the live tail.
Dictation checks drive the real `Dictation` controller, composer and outbox
with a scripted speech engine that hears no microphone and returns invented
words; the DEBUG interaction fixture takes the same script from
`AGENT_INTERACTION_DICTATION`. No automated check downloads the model or
records audio, so Parakeet itself is verified on a device.
Expanded tool output must appear once, retaining
richer previews when lazy details are truncated and keeping the truncation
notice visible.

Rendering tests capture the production message rows
in light, dark and large-text appearance using invented content. Markdown
regressions assert code-fence boundaries, escaped pipes, table cells, inline
styles, link destinations, list numbering/nesting and line breaks. The gallery
includes all heading levels, lists/tasks, wide tables, Unicode and unfinished
code fences. PNGs support manual and Claude review; automatic assertions cover
content, successful native rendering and Dynamic Type height growth. Full-chat
captures cover grouped activity, opened reasoning and command details alongside
the real header and composer. Screenshots are review artifacts, not golden-image
comparisons.
CI retains the native failure summary and each failing test's PNG and text
attachments in a separate artifact. Complete bundles retain the recordings and
remaining evidence.
Nested block-container layout, remote image previews, math and diagrams remain
outside this renderer. To retain the review images,
pass `--attachments-path /absolute/existing/directory` to `swift test`.
`bash ios/scripts/check.sh` runs strict Swift lint, macOS tests, the unsigned
Speech package build, unsigned Debug and Release app builds with their App
Intents metadata checks, a guard that keeps FluidAudio inside `Speech/`,
package tests on iOS and app-hosted rendering tests. It requires an
installed compatible iOS runtime and cleans up only its own simulator.
Simulator UI checks use ad-hoc signing for real App Group entitlements; no
Apple account or provisioning profile is needed.
CI runs `host`, `simulator-core`, `simulator-performance` and `simulator-ui` in
parallel; every phase must pass. The default local command runs all checks;
`simulator` keeps the three simulator suites together for local use. Each
simulator phase creates and removes its own device.
Failed simulator runs also retain PNG/text attachments and their native manifest
in a separate `ios-failures-*` CI artifact, alongside the complete result bundle.
To run only the live notification-tap test, run
`python3 ios/scripts/test-notification-tap.py SIMULATOR_UDID ARTIFACT_DIRECTORY`.
Set `IOS_SIMULATOR_RUNTIME` to an exact identifier from
`xcrun simctl list runtimes` to qualify a particular installed runtime.
The `Agent` scheme's hosted tests also check that accessibility text sizes
expand the message layout. History preparation benchmarks exercise the real
`Transcript` and rich-text parser with invented content. The timing tests run
alone in Release configuration on macOS and iOS; Debug tests retain the same
ordering, memory and identity checks without timing unoptimized code alongside
unrelated tests. After one warmup, five
iterations produce median CI gates: 20 ms for the first 20-entry page, 250 ms for
26 older pages reaching the 500-row window, and 500 ms for 102 streamed chunks
(about 5 KiB). Test attachments retain every sample and budget. These limits
leave headroom for CI variation and catch substantial regressions; they exclude
network latency, decoding, SwiftUI drawing and device frame pacing. Ordering,
memory bounds and durable identity are also asserted.
Runtime tests exercise the actual Pi/bridge with
synthetic external model responses and host effects, never real accounts.

Native UI checks exercise copy/partial-selection, clipboard-image drafts and
actual appearance. Release acceptance also requires protected CI, a matching
coordinator and signed build/source readback. Current acceptance is tracked in
the [roadmap](../docs/roadmap.md#stabilization-and-acceptance).

## Phone acceptance

`ios/PhoneAcceptance` drives a Beep Boop build already installed on a phone and
keeps evidence for two roadmap rows. The composer row covers clearing on Send
with the keyboard up, sent text that never comes back, and newer typing that
survives admission and relaunch. On a phone nothing holds admission back, so
identical newer typing may start after admission rather than race it. The
alert row covers a completed main-chat
reply and a mid-job `notify_user` notice that reach the phone as visible alerts.
The project's one target is a UI-test runner with no target app, so
`xcodebuild` installs only the runner and never installs or replaces Beep Boop.
On a phone the runner attaches to the installed app by bundle ID, with no launch
arguments or environment.

The runner proves what the phone showed. Each Send record is the first composer
screenshot after the tap, read by Vision OCR, with the keyboard state. A record
whose screenshot did not reach the result bundle's export fails the run. Each
alert record is a SpringBoard banner or Notification Center entry that shows a
fresh codeword, with the app's state and wall-clock times in epoch
milliseconds: `sentAt` for each Send, `seenAt` when the runner found an alert,
and `tappedAt` when it opened one. Compare those times with the coordinator's
task times, as [Verify on a phone](../docs/notifications.md#verify-on-a-phone)
describes, to show that a notice arrived while its job still ran. An alert test
passes when the banner or the Notification Center entry shows the codeword,
since Focus or the banner style can hide banners. The report keeps both
observations. The runner does not prove how the coordinator produced an alert,
and `seenAt` can trail the alert by the runner's poll interval.

The runner refuses to start over a draft, and it sends only text it typed. Every
message starts with the run label and asks for a short reply. Before each Send it
checks that the title shows the chosen coordinator. When the app shows a
recipient line, it also checks that the line reads `To <coordinator>`. It clears the drafts it left and shows the original
conversation again when it finishes.

Prerequisites for a phone run:

- The phone is unlocked, with Auto-Lock off, Developer Mode on, and Beep Boop
  installed with at least two saved coordinators.
- A development team whose provisioning profile admits the phone and the
  runner's bundle ID. The run uses automatic signing without
  `-allowProvisioningUpdates`, so Xcode must already hold that profile.
- Main-chat updates on, and the coordinator's [APNs setup](../docs/notifications.md).

```sh
python3 ios/PhoneAcceptance/phone-acceptance.py device \
  --device 00000000-0000000000000001 --app dev.example.Agent --team EXAMPLE123 \
  --runner-bundle dev.example.PhoneAcceptanceTests --coordinator Studio \
  --out target/phone-acceptance/phone-0412 --run r15-0412
```

`--only ComposerRecurrenceTests` or
`--only NotificationDeliveryTests/testMidJobNotice` runs a part of it. The
script refuses a locked phone and records the installed app's version and
build before and after the run. It also copies the saved coordinators into
`DIR/private`, which only you can read. It fails unless one copy of the app
remains at the same build with the same saved coordinators. Evidence goes to
`DIR`: `run.xcresult`, the exported screenshots and JSON records in
`attachments/`, `manifest.json`, and `report.md`, which has one table for Send
records and one for alert records.

Rehearse on a simulator before unlocking the phone. The script installs the
app on the simulator it is given, so boot that simulator first:

```sh
simulator=$(xcrun simctl create phone-rehearsal com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro)
xcrun simctl bootstatus "$simulator" -b
python3 ios/PhoneAcceptance/phone-acceptance.py simulator \
  --simulator "$simulator" --out target/phone-acceptance/rehearsal
xcrun simctl shutdown "$simulator"
xcrun simctl delete "$simulator"
```

The rehearsal builds and installs the Debug app, launches it with two loopback
peers saved as Work and Personal, and runs the same scenarios against Work. It
then checks that the runner left the installed app's container and install time
unchanged. Its alerts are rehearsal pushes. When a test reaches the point where
the coordinator would alert, the runner asks the script, and the script sends a
payload with `xcrun simctl push`. These pushes rehearse the phone-side
detection. They are never delivery proof. The registration test is skipped,
because the simulator has no APNs.
`python3 ios/PhoneAcceptance/test_phone_acceptance.py` checks the script's
parsing, baseline checks, runner plan inspection and report without a device.
Set `PHONE_ACCEPTANCE_EVIDENCE` to a rehearsal's `--out` directory to also
check that run's records and report.

Afterwards, delete the runner app from the phone: touch and hold
**PhoneAcceptanceTests-Runner**, then choose **Remove App**. Beep Boop
stays installed.
