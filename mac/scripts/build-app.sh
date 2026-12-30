#!/usr/bin/env bash
# Build "Mac Capture.app" (docs/mac-capture.md §5): swift build -c release, a bundle with Support/Info.plist,
# then an ad-hoc signature (codesign -s -). No Developer ID, no notarisation, no network.
#   mac/scripts/build-app.sh [--version 2.4.0] [--out mac/build] [--universal]
# Prints the .app path. Needs Swift 5.9+ (Xcode, or the Command Line Tools for the build only).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
repo="$(cd "$here/.." && pwd)"
version="$(tr -d '[:space:]' < "$repo/VERSION")"
out="$here/build"
universal=0
while (($#)); do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --universal) universal=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "bad version $version" >&2; exit 2; }
# Prefer Xcode when xcode-select points at the Command Line Tools (universal builds need it).
if [[ -z "${DEVELOPER_DIR:-}" && "$(xcode-select -p 2>/dev/null)" == /Library/Developer/CommandLineTools && -d /Applications/Xcode.app ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
archs=(); if ((universal)); then archs=(--arch arm64 --arch x86_64); fi
cd "$here"
swift build -c release --product MacCapture ${archs[@]+"${archs[@]}"} >&2
bin="$(swift build -c release --product MacCapture ${archs[@]+"${archs[@]}"} --show-bin-path)/MacCapture"

app="$out/Mac Capture.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$bin" "$app/Contents/MacOS/MacCapture"
sed "s/{{VERSION}}/${version%%-*}/g" "$here/Support/Info.plist" > "$app/Contents/Info.plist"
printf 'APPL????' > "$app/Contents/PkgInfo"
plutil -lint "$app/Contents/Info.plist" >&2
# Ad-hoc signature: required to run on Apple Silicon at all; not a Developer ID (Gatekeeper still asks once).
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
echo "$app"
