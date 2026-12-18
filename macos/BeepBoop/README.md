# Beep Boop for Mac

This is the Dock app for Apple silicon on macOS 27.3 or later. It runs independently of the menu bar client and the coordinator. Closing the window doesn't stop the coordinator.

Open Settings (⌘,) and enter the coordinator's Tailscale IPv4 address or full MagicDNS name. The app pins the coordinator identity on first connection. An address change must reach that same identity. To switch coordinators, finish any drafts and resolve queued messages before choosing Forget.

Use ⌘K to switch chats or views and ⌘N to create a side chat. Return and ⌘Return send. Shift-Return adds a line. Paste images or files into the composer, or drag files onto a conversation. Select an image to zoom or use Save As to keep a copy. An unconfirmed delivery can still arrive. Retry reuses the input ID. Discard removes only the local copy.

## Build with Xcode 27.3

From the repository root, choose a new output directory for each build.

```sh
out=$(mktemp -d)
xcrun --sdk macosx swift test --package-path macos/BeepBoop --scratch-path "$out/tests"
macos/BeepBoop/build-app.sh debug "$out"
```

The Debug app is ad-hoc signed. To use the offline fixtures, run the executable directly with `BEEP_BOOP_QA=1`. The Preview menu controls appearance and accessibility. The fixture workspace uses temporary storage, has no coordinator session and cannot pair. These controls are compiled out of Release.

For distribution, run `macos/BeepBoop/build-app.sh release "$out"` with a Developer ID Application identity. The script signs `release/Beep Boop.app` with a secure timestamp and hardened runtime. Notarize a ZIP containing the app, staple and validate the ticket on the app, then make the distribution ZIP from that stapled copy.
