#!/bin/bash
# Runs the opt-in ScreenshotTourTests on the simulator with the given UDID, once per chosen
# display config, and writes every named screenshot to <output-dir>/<config>/<slug>.png.
set -euo pipefail

all_configs=(light dark ax2-light ax2-dark contrast-light)
usage() {
  printf 'Usage: %s <simulator-udid> <output-dir> [config ...]\n' "$0" >&2
  printf 'Configs, one per argument: %s (default: all)\n' "${all_configs[*]}" >&2
  printf 'The output folder must not already hold a folder named for a chosen config.\n' >&2
  printf 'TOUR_ONLY="testA testB" runs only those ScreenshotTourTests methods.\n' >&2
}
if (( $# < 2 )); then
  usage
  exit 64
fi
udid=$1
output=$2
shift 2
# A UDID only: "booted" or a device name could reach a simulator this run does not own.
if [[ ! "$udid" =~ ^[0-9A-Fa-f]{8}-([0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$ ]]; then
  printf 'Refusing to run without an explicit simulator UDID: %s\n' "$udid" >&2
  exit 64
fi
is_config() {
  local candidate=$1 config
  for config in "${all_configs[@]}"; do
    if [[ "$candidate" == "$config" ]]; then return 0; fi
  done
  return 1
}

configs=("$@")
if (( ${#configs[@]} == 0 )); then configs=("${all_configs[@]}"); fi
chosen=
for config in "${configs[@]}"; do
  if ! is_config "$config"; then
    printf 'Unknown config: %s\n' "$config" >&2
    usage
    exit 64
  fi
  case " $chosen " in
    *" $config "*) printf 'Config given twice: %s\n' "$config" >&2; exit 64 ;;
  esac
  chosen+=" $config"
done

native_dir=$(cd "$(dirname "$0")/.." && pwd)
repo_root=$(cd "$native_dir/.." && pwd)
derived="$repo_root/build/DerivedData"
results="$derived/tour-results"
mkdir -p "$results" "$output"
output=$(cd "$output" && pwd)
for config in "${configs[@]}"; do
  if [[ -e "$output/$config" ]]; then
    printf 'Refusing to write into %s, which exists. Pass a new, empty output folder.\n' \
      "$output/$config" >&2
    exit 73
  fi
done
if ! xcrun simctl list devices | grep -F "($udid) (Booted)" >/dev/null; then
  printf 'Simulator %s is not booted. Boot it first: xcrun simctl boot %s\n' "$udid" "$udid" >&2
  exit 65
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
logs="$results/$stamp"
mkdir -p "$logs"

flags=(
  -project "$native_dir/Agent.xcodeproj" -scheme Agent
  -destination "platform=iOS Simulator,id=$udid" -destination-timeout 60
  -onlyUsePackageVersionsFromResolvedFile -parallel-testing-enabled NO
  -derivedDataPath "$derived/screenshot-tour"
  AGENT_BUNDLE_IDENTIFIER=dev.example.AgentScreenshotTour
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=
)
only=()
for method in ${TOUR_ONLY:-}; do only+=("-only-testing:AgentUITests/ScreenshotTourTests/$method"); done
if (( ${#only[@]} == 0 )); then only=(-only-testing:AgentUITests/ScreenshotTourTests); fi
with_sdk() { bash "$native_dir/scripts/with-sdk.sh" "$@"; }

restore_display_settings() {
  xcrun simctl ui "$udid" appearance "$original_appearance"
  xcrun simctl ui "$udid" content_size "$original_size"
  xcrun simctl ui "$udid" increase_contrast "$original_contrast"
}

apply() {
  local appearance=light size=large contrast=disabled
  case "$1" in
    light) ;;
    dark) appearance=dark ;;
    ax2-light) size=accessibility-large ;;
    ax2-dark) appearance=dark size=accessibility-large ;;
    contrast-light) contrast=enabled ;;
  esac
  xcrun simctl ui "$udid" appearance "$appearance"
  xcrun simctl ui "$udid" content_size "$size"
  xcrun simctl ui "$udid" increase_contrast "$contrast"
}

printf 'Building for testing (log: %s/build.log)\n' "$logs"
if ! with_sdk iphonesimulator xcodebuild "${flags[@]}" build-for-testing > "$logs/build.log" 2>&1; then
  tail -40 "$logs/build.log" >&2
  exit 1
fi

original_appearance=$(xcrun simctl ui "$udid" appearance)
original_size=$(xcrun simctl ui "$udid" content_size)
original_contrast=$(xcrun simctl ui "$udid" increase_contrast)
trap restore_display_settings EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

status=0
for config in "${configs[@]}"; do
  apply "$config"
  bundle="$results/$stamp-$config.xcresult"
  started=$SECONDS
  printf '%s: running the tour (result: %s)\n' "$config" "$bundle"
  if ! TEST_RUNNER_AGENT_SCREENSHOT_TOUR=1 with_sdk iphonesimulator xcodebuild "${flags[@]}" \
    "${only[@]}" -resultBundlePath "$bundle" \
    test-without-building > "$logs/$config.log" 2>&1; then
    printf '%s: some tour tests failed; see %s\n' "$config" "$logs/$config.log" >&2
    status=1
  fi
  if [[ ! -d "$bundle" ]]; then
    tail -40 "$logs/$config.log" >&2
    status=1
    continue
  fi
  exported="$logs/$config-attachments"
  xcrun xcresulttool export attachments --path "$bundle" --output-path "$exported" >/dev/null
  mkdir "$output/$config"
  python3 - "$exported" "$output/$config" <<'PY' || status=1
import json
import re
import shutil
import sys
from pathlib import Path

exported, target = Path(sys.argv[1]), Path(sys.argv[2])
written = []
for test in json.loads((exported / "manifest.json").read_text()):
    for attachment in test.get("attachments", []):
        # xcresulttool appends _<index>_<UUID> to the name an attachment was given.
        stem, suffix = Path(attachment["suggestedHumanReadableName"]).stem, Path(
            attachment["exportedFileName"]).suffix
        name = re.sub(r"_\d+_[0-9A-Fa-f-]{36}$", "", stem)
        # Failure diagnostics (hierarchies, recordings) stay in the result bundle.
        if suffix != ".png" and name != "accessibility-settings":
            continue
        shutil.copyfile(exported / attachment["exportedFileName"], target / f"{name}{suffix}")
        written.append(f"{name}{suffix}")
print(f"{len(written)} attachments: {' '.join(sorted(written))}")
failed = [name for name in written if name.startswith("FAILED-")]
sys.exit(1 if failed or not written else 0)
PY
  printf '%s: %ss\n' "$config" "$((SECONDS - started))"
done
exit "$status"
