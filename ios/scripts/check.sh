#!/bin/bash
set -euo pipefail

phase=${1:-all}
usage() {
  printf 'Usage: %s [all|host|simulator|simulator-core|simulator-performance|simulator-ui]\n' "$0" >&2
}
if (( $# > 1 )); then
  usage
  exit 64
fi
suites=(core performance rendering)
case "$phase" in
  all|host|simulator) ;;
  simulator-core) suites=(core) ;;
  simulator-performance) suites=(performance) ;;
  simulator-ui) suites=(rendering) ;;
  *) usage; exit 64 ;;
esac

native_dir=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(cd "$native_dir/.." && pwd)
# Scope SDKROOT per command, before the first package graph is resolved. Host
# and simulator builds must not reuse an inherited SDK from the other platform.
with_sdk() { bash "$native_dir/scripts/with-sdk.sh" "$@"; }
python3 "$native_dir/scripts/test-sdk-selection.py"
python3 "$native_dir/scripts/check-test-preferences.py"
python3 "$native_dir/scripts/test-test-preferences.py"
mkdir -p "$repo_root/target/ios-validation"
run_dir=$(mktemp -d "$repo_root/target/ios-validation/run.XXXXXX")
printf 'Native validation output: %s\n' "$run_dir"
printf 'Native validation phase: %s\n' "$phase"
performance_test=pagedHistoryAndStreamingPreparationRemainBoundedAndKeepCanonicalIdentity
if [[ "$phase" == all || "$phase" == host ]]; then
  plutil -lint "$native_dir/Agent.xcodeproj/project.pbxproj" \
    "$native_dir/PhoneAcceptance/PhoneAcceptance.xcodeproj/project.pbxproj" \
    "$native_dir/AgentApp/PrivacyInfo.xcprivacy" "$native_dir/TestFlightExport.plist" \
    "$native_dir/AgentApp/Info.plist" "$native_dir/AgentApp/Agent.entitlements" \
    "$native_dir/AgentApp/AgentCarPlay.entitlements" \
    "$native_dir/ShareExtension/Info.plist" "$native_dir/ShareExtension/Share.entitlements"

  # Rust's exporter owns Generated.swift and its formatting.
  xcrun swift-format lint --strict "$native_dir/Package.swift"
  find "$native_dir/AgentApp" "$native_dir/ShareExtension" "$native_dir/Sources" "$native_dir/Tests" \
    "$native_dir/PhoneAcceptance" -name '*.swift' ! -name Generated.swift -print0 \
    | xargs -0 xcrun swift-format lint --strict
  xcrun swift-format lint --strict --recursive "$native_dir/Speech/Package.swift" "$native_dir/Speech/Sources"
  import_of='^[[:space:]]*(@[[:alnum:]_]+[[:space:]]+)*import[[:space:]]+([[:alpha:]]+[[:space:]]+)?'
  stray=$(
    find "$native_dir" -name '*.swift' -not -path '*/.build/*' -not -path "$native_dir/Speech/*" -print0 \
      | xargs -0 grep -lE "${import_of}FluidAudio([^[:alnum:]_]|\$)" || true
    find "$native_dir" -name '*.swift' -not -path '*/.build/*' \
      -not -path "$native_dir/AgentApp/Speech.swift" -print0 \
      | xargs -0 grep -lE "${import_of}ParakeetSpeech([^[:alnum:]_]|\$)" || true
  )
  if [[ -n "$stray" ]]; then
    printf 'Only ios/Speech may import FluidAudio, and only AgentApp/Speech.swift ParakeetSpeech:\n%s\n' \
      "$stray" >&2
    exit 1
  fi

  # Access control is the identity gate. In a copy of the package, an AgentCore file
  # other than Connection.swift must fail on each line below; without it the copy builds.
  boundary="$run_dir/boundary"
  mkdir "$boundary"
  cp -R "$native_dir/Package.swift" "$native_dir/Sources" "$native_dir/Tests" "$boundary/"
  violation="$boundary/Sources/AgentCore/BoundaryViolation.swift"
  cat > "$violation" <<'SWIFT'
func dialWithoutIdentity(_ address: CoordinatorAddress) async throws {
  _ = try await LineConnection(address: address)
}
func forgeVerifiedSocket(_ line: LineConnection) { _ = VerifiedConnection(line: line) }
func sessionWithoutPin(_ directory: ProfileDirectory, _ address: CoordinatorAddress) {
  _ = CoordinatorSession(directory: directory, address: address, transport: .tailnet)
}
SWIFT
  if with_sdk macosx swift build --package-path "$boundary" --scratch-path "$run_dir/boundary-build" 2>&1 \
    | sed $'s/\e\\[[0-9;]*m//g' > "$run_dir/boundary.log"; then
    printf 'Identity boundary violations compiled\n' >&2
    exit 1
  fi
  for line in 2 4 6; do
    if ! grep -q "BoundaryViolation.swift:$line:[0-9]*: error" "$run_dir/boundary.log"; then
      printf 'Identity boundary line %s compiled:\n' "$line" >&2
      cat "$run_dir/boundary.log" >&2
      exit 1
    fi
  done
  rm "$violation"
  if ! with_sdk macosx swift build --package-path "$boundary" --scratch-path "$run_dir/boundary-build" \
    > "$run_dir/boundary-clean.log" 2>&1; then
    cat "$run_dir/boundary-clean.log" >&2
    exit 1
  fi
  printf 'Identity boundary: 3 violations refused; the package builds without them\n'
  mkdir "$run_dir/macos-rendered"
  # Native captures block MainActor. Run them apart from async lifecycle tests
  # so rendering time cannot consume a network assertion's deadline.
  with_sdk macosx swift test --package-path "$native_dir" --scratch-path "$run_dir/macos" \
    --skip NativeRenderingTests --attachments-path "$run_dir/macos-rendered"
  with_sdk macosx swift test --package-path "$native_dir" --scratch-path "$run_dir/macos" \
    --filter NativeRenderingTests \
    --attachments-path "$run_dir/macos-rendered"
  with_sdk macosx swift test --configuration release --package-path "$native_dir" \
    --scratch-path "$run_dir/macos" --filter "$performance_test" \
    --attachments-path "$run_dir/macos-rendered"
  desktop="$repo_root/macos/BeepBoop"
  xcrun swift-format lint --strict --recursive "$desktop/Package.swift" "$desktop/Sources" "$desktop/Tests"
  with_sdk macosx swift test --package-path "$desktop" --scratch-path "$run_dir/desktop"
  with_sdk macosx swift build --package-path "$desktop" --scratch-path "$run_dir/desktop" -c release
  (cd "$native_dir/Speech" && with_sdk iphoneos xcodebuild -quiet -scheme Speech -destination 'generic/platform=iOS' \
    -derivedDataPath "$run_dir/speech" -onlyUsePackageVersionsFromResolvedFile \
    CODE_SIGNING_ALLOWED=NO build)
  python3 "$native_dir/PhoneAcceptance/test_phone_acceptance.py"
  with_sdk iphoneos xcodebuild -quiet -project "$native_dir/PhoneAcceptance/PhoneAcceptance.xcodeproj" \
    -scheme PhoneAcceptance -destination 'generic/platform=iOS' \
    -derivedDataPath "$run_dir/phone-acceptance" CODE_SIGNING_ALLOWED=NO build-for-testing
  # Users get the Release build, and each build extracts its own App Intents metadata.
  for configuration in Debug Release; do
    with_sdk iphonesimulator xcodebuild -quiet -project "$native_dir/Agent.xcodeproj" -scheme Agent \
      -configuration "$configuration" -destination 'generic/platform=iOS Simulator' \
      -onlyUsePackageVersionsFromResolvedFile \
      -derivedDataPath "$run_dir/app" ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO build
    printf 'App Intents metadata of the %s build:\n' "$configuration"
    python3 "$native_dir/scripts/check-intents-metadata.py" \
      "$run_dir/app/Build/Products/$configuration-iphonesimulator/Agent.app"
  done
  carplay_profile='Invented CarPlay Profile'
  show_signing() {
    local sdk=$1
    shift
    with_sdk "$sdk" xcodebuild -project "$native_dir/Agent.xcodeproj" -target Agent -target AgentShare \
      -sdk "$sdk" -showBuildSettings -json "$@"
  }
  for sdk in iphoneos iphonesimulator; do
    show_signing "$sdk" > "$run_dir/signing-default-$sdk.json"
    show_signing "$sdk" AGENT_CARPLAY=YES AGENT_CARPLAY_PROFILE="$carplay_profile" \
      > "$run_dir/signing-YES-$sdk.json"
  done
  python3 - "$run_dir" "$native_dir" "$carplay_profile" <<'PY'
import json
import plistlib
import sys
from pathlib import Path

run_dir, native_dir, profile = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
carplay = "com.apple.developer.carplay-voice-based-conversation"
app = plistlib.loads((native_dir / "AgentApp/Agent.entitlements").read_bytes())
car = plistlib.loads((native_dir / "AgentApp/AgentCarPlay.entitlements").read_bytes())
if carplay in app or car != {**app, carplay: True}:
    sys.exit("AgentCarPlay.entitlements must be Agent.entitlements and the CarPlay key")

ordinary = {
    "Agent": ("AgentApp/Agent.entitlements", "Automatic", ""),
    "AgentShare": ("ShareExtension/Share.entitlements", "Automatic", ""),
}
opted_in = {**ordinary, "Agent": ("AgentApp/AgentCarPlay.entitlements", "Manual", profile)}
expected = {
    ("default", "iphoneos"): ordinary,
    ("default", "iphonesimulator"): ordinary,
    ("YES", "iphoneos"): opted_in,
    ("YES", "iphonesimulator"): ordinary,
}
if (native_dir / "CarPlay.local.xcconfig").exists():
    print("CarPlay.local.xcconfig is present, so default signing was not checked")
    expected = {key: targets for key, targets in expected.items() if key[0] == "YES"}
keys = ("CODE_SIGN_ENTITLEMENTS", "CODE_SIGN_STYLE", "PROVISIONING_PROFILE_SPECIFIER")
for (carplay_setting, sdk), targets in expected.items():
    shown = json.loads((run_dir / f"signing-{carplay_setting}-{sdk}.json").read_text())
    for target, want in targets.items():
        found = [entry["buildSettings"] for entry in shown if entry["target"] == target]
        got = tuple(found[0].get(key, "") for key in keys) if found else None
        if got != want:
            sys.exit(f"{target} with AGENT_CARPLAY {carplay_setting} on {sdk}: {got}, want {want}")
print("CarPlay signing: only the app's device build with AGENT_CARPLAY=YES asks for CarPlay")

role = "CPTemplateApplicationSceneSessionRoleApplication"
for configuration in ("Debug", "Release"):
    app_dir = run_dir / f"app/Build/Products/{configuration}-iphonesimulator/Agent.app"
    manifest = plistlib.loads((app_dir / "Info.plist").read_bytes()).get(
        "UIApplicationSceneManifest", {})
    scenes = manifest.get("UISceneConfigurations", {})
    if (
        manifest.get("UIApplicationSupportsMultipleScenes") is not True
        or list(scenes) != [role]
        or [(scene.get("UISceneClassName"), scene.get("UISceneDelegateClassName"))
            for scene in scenes[role]]
        != [("CPTemplateApplicationScene", "Agent.CarPlayScene")]
    ):
        sys.exit(f"The {configuration} build does not declare its CarPlay scene: {manifest}")
    print(f"The {configuration} build declares Agent.CarPlayScene and multiple scenes")
PY
fi
if [[ "$phase" == host ]]; then
  exit 0
fi

xcrun simctl list runtimes --json > "$run_dir/runtimes.json"
xcrun simctl list devicetypes --json > "$run_dir/device-types.json"
python3 - "$run_dir" "$native_dir" <<'PY'
import json
import os
import sys
from pathlib import Path
from xml.sax.saxutils import escape

run = Path(sys.argv[1])


def version(value: str) -> tuple[int, int, int]:
    parts = [int(part) for part in value.split(".")]
    return tuple((parts + [0, 0, 0])[:3])


runtimes = sorted(
    (runtime for runtime in json.loads((run / "runtimes.json").read_text())["runtimes"]
     if runtime.get("isAvailable")
     and runtime["identifier"].startswith("com.apple.CoreSimulator.SimRuntime.iOS-")
     and version(runtime["version"]) >= (27, 3, 0)),
    key=lambda runtime: version(runtime["version"]), reverse=True,
)
requested_runtime = os.environ.get("IOS_SIMULATOR_RUNTIME")
if requested_runtime is not None:
    runtimes = [runtime for runtime in runtimes if runtime["identifier"] == requested_runtime]
    if not runtimes:
        sys.exit(f"Requested iOS Simulator runtime is not installed and available: {requested_runtime}")
devices = json.loads((run / "device-types.json").read_text())["devicetypes"]
for runtime in runtimes:
    major, minor, patch = version(runtime["version"])
    packed_version = (major << 16) | (minor << 8) | patch
    supported = ({device["identifier"] for device in runtime["supportedDeviceTypes"]}
                 if "supportedDeviceTypes" in runtime else None)
    device = next((device for device in devices
                   if device.get("productFamily") == "iPhone"
                   and (supported is None or device["identifier"] in supported)
                   and device["minRuntimeVersion"] <= packed_version <= device["maxRuntimeVersion"]), None)
    if device is not None:
        (run / "simulator-selection").write_text(f'{runtime["identifier"]}\t{device["identifier"]}\n')
        print(f'Using {device["name"]} with {runtime["name"]}')
        break
else:
    sys.exit("No available installed iOS 27.3 or newer Simulator runtime with a compatible iPhone. Install one in Xcode before running native checks.")

# Opening the package as a workspace root exposes its real test scheme.
# The app project's dependency scheme has no package tests.
workspace = run / "NativeTests.xcworkspace"
workspace.mkdir()
native = escape(sys.argv[2], {'"': "&quot;"})
(workspace / "contents.xcworkspacedata").write_text(
    f'<?xml version="1.0" encoding="UTF-8"?>\n'
    f'<Workspace version="1.0"><FileRef location="absolute:{native}" /></Workspace>\n'
)
PY

IFS=$'\t' read -r runtime_id device_type_id < "$run_dir/simulator-selection"
simulator_id=
notification_watcher=
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$notification_watcher" ]]; then
    kill "$notification_watcher" 2>/dev/null || true
    wait "$notification_watcher" 2>/dev/null || true
  fi
  if [[ -n "$simulator_id" ]]; then
    xcrun simctl shutdown "$simulator_id" >/dev/null 2>&1 || true
    if ! xcrun simctl delete "$simulator_id"; then
      printf 'Could not remove task-owned simulator %s\n' "$simulator_id" >&2
      status=1
    fi
  fi
  if (( status != 0 )); then
    local suite bundle
    for suite in core performance rendering; do
      bundle="$run_dir/ios-$suite-tests.xcresult"
      if [[ -d "$bundle" ]]; then
        printf 'iOS Simulator %s result:\n' "$suite" >&2
        if ! xcrun xcresulttool get test-results summary --path "$bundle" --compact \
          | tee "$run_dir/ios-$suite-summary.json"; then
          printf 'Could not summarize %s\n' "$bundle" >&2
        fi
        if ! python3 - "$bundle" "$run_dir/ios-$suite-summary.json" \
          "$run_dir/ios-$suite-failures" <<'PY'
import json
from pathlib import Path
import subprocess
import sys

bundle, summary, output = sys.argv[1:]
summary_data = Path(summary).read_bytes()
output = Path(output)
output.mkdir(parents=True, exist_ok=True)
(output / "summary.json").write_bytes(summary_data)
failures = json.loads(summary_data).get("testFailures", [])
test_ids = sorted({failure["testIdentifierString"] for failure in failures})
status = 0
for index, test_id in enumerate(test_ids):
    # --only-failures omits screenshots explicitly attached by a failing test.
    # Select its images/details; full recordings stay in the result bundle.
    for extension in ("png", "txt"):
        result = subprocess.run([
            "xcrun", "xcresulttool", "export", "attachments", "--path", bundle,
            "--test-id", test_id, "--filter", f"*.{extension}",
            "--output-path", str(output / str(index) / extension),
        ])
        status = status or result.returncode
sys.exit(status)
PY
        then
          printf 'Could not export failure attachments from %s\n' "$bundle" >&2
        fi
      fi
    done
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

simulator_id=$(xcrun simctl create "Agent native checks $(basename "$run_dir")" "$device_type_id" "$runtime_id")
xcrun simctl boot "$simulator_id"
xcrun simctl bootstatus "$simulator_id" -b
for suite in "${suites[@]}"; do
  case "$suite" in
    core)
      with_sdk iphonesimulator xcodebuild -quiet -workspace "$run_dir/NativeTests.xcworkspace" -scheme AgentCoreTests \
        -destination "platform=iOS Simulator,id=$simulator_id" -destination-timeout 60 \
        -parallel-testing-enabled NO -derivedDataPath "$run_dir/tests" \
        -resultBundlePath "$run_dir/ios-core-tests.xcresult" CODE_SIGNING_ALLOWED=NO test
      ;;
    performance)
      with_sdk iphonesimulator xcodebuild -quiet -workspace "$run_dir/NativeTests.xcworkspace" -scheme AgentCoreTests \
        -configuration Release -only-testing:"AgentCoreTests/$performance_test()" \
        -destination "platform=iOS Simulator,id=$simulator_id" -destination-timeout 60 \
        -parallel-testing-enabled NO -derivedDataPath "$run_dir/tests" \
        -resultBundlePath "$run_dir/ios-performance-tests.xcresult" \
        CODE_SIGNING_ALLOWED=NO ENABLE_TESTABILITY=YES test
      ;;
    rendering)
      python3 "$native_dir/scripts/test-notification-tap.py" --watch "$simulator_id" \
        "$run_dir/notification-tap" &
      notification_watcher=$!
      # App Group access is enforced in the simulator too. Ad-hoc signing
      # supplies real entitlements without an Apple account or profile.
      with_sdk iphonesimulator xcodebuild -quiet -project "$native_dir/Agent.xcodeproj" -scheme Agent \
        -destination "platform=iOS Simulator,id=$simulator_id" -destination-timeout 60 \
        -onlyUsePackageVersionsFromResolvedFile \
        -parallel-testing-enabled NO -test-timeouts-enabled YES -derivedDataPath "$run_dir/app" \
        -retry-tests-on-failure -test-iterations 2 -test-repetition-relaunch-enabled YES \
        -resultBundlePath "$run_dir/ios-rendering-tests.xcresult" \
        CODE_SIGNING_ALLOWED=YES CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= test
      kill "$notification_watcher"
      wait "$notification_watcher"
      notification_watcher=
      ;;
  esac
done
for suite in "${suites[@]}"; do
  xcrun xcresulttool get test-results summary --path "$run_dir/ios-$suite-tests.xcresult" \
    --compact > "$run_dir/ios-$suite-summary.json"
  python3 - "$run_dir/ios-$suite-summary.json" "$suite" <<'PY'
import json
import sys
from pathlib import Path

summary = json.loads(Path(sys.argv[1]).read_text())
if summary["result"] != "Passed" or summary["passedTests"] <= 0 or summary["failedTests"] != 0:
    sys.exit(f'iOS tests did not produce a nonempty passing result: {summary}')
print(f'iOS Simulator {sys.argv[2]}: {summary["passedTests"]}/{summary["totalTestCount"]} tests passed')
PY
done
