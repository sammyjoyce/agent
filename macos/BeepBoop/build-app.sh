#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")"
if [[ $# != 2 || ( $1 != debug && $1 != release ) || $2 != /* ]]; then
  echo "Usage: $0 debug|release /absolute/build-directory" >&2
  exit 64
fi
configuration=$1
output=$2/$configuration
app="$output/Beep Boop.app"
mkdir -p "$output"
if [[ -e "$app" ]]; then
  echo "Use a clean build directory. $app already exists." >&2
  exit 1
fi
export MACOSX_DEPLOYMENT_TARGET=27.3
build=(xcrun --sdk macosx swift build -c "$configuration" --arch arm64 --scratch-path "$2/swift")
"${build[@]}"
bin=$("${build[@]}" --show-bin-path)
icons="$output/AppIcon.iconset"
mkdir -p "$icons" "$app/Contents/MacOS" "$app/Contents/Resources"
cp Info.plist "$app/Contents/"
cp "$bin/BeepBoop" "$app/Contents/MacOS/"
for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=""
    if [[ $scale == 2 ]]; then suffix=@2x; fi
    /usr/bin/sips -Z "$((size * scale))" ../../ios/AgentApp/Assets.xcassets/AppIcon.appiconset/AppIcon.png \
      --out "$icons/icon_${size}x${size}$suffix.png" >/dev/null
  done
done
/usr/bin/iconutil -c icns "$icons" -o "$app/Contents/Resources/AppIcon.icns"
if [[ $configuration == release ]]; then
  /usr/bin/codesign --force --sign 'Developer ID Application:' --options runtime --timestamp "$app"
else
  /usr/bin/codesign --force --sign - "$app"
fi
/usr/bin/codesign --verify --deep --strict "$app"
