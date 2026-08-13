#!/usr/bin/env bash
#
# Regenerate every downstream icon artifact from the Icon Composer source.
#
# `design/icon/AppIcon.icon` is the single source of truth. Everything this writes is
# derived and safe to delete; run this script to get it back.
#
# ## Why a script rather than `tauri icon`
#
# `tauri icon` takes one flat PNG, so it can only ever produce one appearance. The
# `.icon` document carries the dark/tinted/clear variants *and* the Liquid Glass
# material description, and only Apple's tooling can interpret them:
#
#   - `actool` compiles the document into `Assets.car`, the only form macOS 26+ reads
#     to pick an appearance at runtime, and emits the Info.plist keys that name it.
#   - `ictool` renders a chosen rendition to a PNG at an arbitrary size, which is how
#     the legacy `.icns`/`.ico`/PNG fallbacks get made.
#
# Both are macOS-only and live inside Xcode, hence a manual script rather than a
# `beforeBuildCommand` — a Linux or CI build would have no way to run it. The outputs
# are committed so those builds still work.
#
# ## What consumes each output
#
#   src-tauri/icons/Assets.car   macOS 26+: the appearance-aware icon. Placed in
#                                Contents/Resources via `bundle.macOS.files`.
#   src-tauri/Info.plist         Declares CFBundleIconName so macOS looks in Assets.car.
#   src-tauri/icons/icon.icns    macOS fallback pre-26, and the Finder/Dock icon that
#                                older code paths still read.
#   src-tauri/icons/icon.ico     Windows.
#   src-tauri/icons/*.png        Linux, and Tauri's window-icon APIs.
#   src-tauri/icons/variants/    The rendered appearances, for docs/README use. Not
#                                bundled — Assets.car is what ships.
#
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
readonly ROOT="$PWD"

readonly SOURCE="$ROOT/design/icon/AppIcon.icon"
readonly ICON_DIR="$ROOT/src-tauri/icons"
readonly VARIANT_DIR="$ICON_DIR/variants"
readonly PLIST="$ROOT/src-tauri/Info.plist"

# The asset name macOS looks up. `actool` derives it from the document filename, so this
# has to match `AppIcon.icon` — and it lands in Info.plist as CFBundleIconName.
readonly ICON_NAME="AppIcon"

# Oldest macOS that reads an appearance-aware icon from Assets.car. Below this the
# .icns fallback is used, so this only gates what goes *into* the car file.
readonly MIN_MACOS="26.0"

# Apple insets macOS app icons inside their canvas — the squircle is 816pt on a 1024pt
# grid — so the shadow and the neighbouring Dock icons have room. `ictool` renders the
# artwork edge-to-edge regardless of `--platform` (verified: macOS and iOS output are
# byte-identical), so the inset is applied here instead. Skipping it makes the icon
# look noticeably oversized next to every other icon in the Dock.
readonly ICON_GRID=1024
readonly ICON_BODY=816

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: needs macOS — actool and ictool ship inside Xcode" >&2
  exit 1
fi

if [[ ! -d "$SOURCE" ]]; then
  echo "error: no Icon Composer document at $SOURCE" >&2
  exit 1
fi

developer_dir="$(xcode-select -p)"
readonly ICTOOL="$developer_dir/../Applications/Icon Composer.app/Contents/Executables/ictool"

if [[ ! -x "$ICTOOL" ]]; then
  echo "error: ictool not found at $ICTOOL" >&2
  echo "       Icon Composer ships with Xcode; check \`xcode-select -p\`." >&2
  exit 1
fi

if ! xcrun --find actool >/dev/null 2>&1; then
  echo "error: actool not found — install Xcode command line tools" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Render one rendition of the document to a square PNG at the given canvas size.
#
# `--scale 1` with an explicit width/height keeps the mapping obvious: pixels out equal
# the size asked for. Scale is left to the caller's size arithmetic instead.
render() {
  local rendition="$1" size="$2" out="$3"
  "$ICTOOL" "$SOURCE" \
    --export-image \
    --output-file "$out" \
    --platform macOS \
    --rendition "$rendition" \
    --width "$size" \
    --height "$size" \
    --scale 1 >/dev/null
}

# Render at the macOS inset: artwork scaled to 816/1024 of the canvas, centred on a
# transparent square of the full size.
#
# Rendering small and padding out (rather than rendering full-size and shrinking) keeps
# the glass highlights crisp — the artwork is rasterised once, at its final size.
render_inset() {
  local rendition="$1" canvas="$2" out="$3"
  local body=$(( canvas * ICON_BODY / ICON_GRID ))

  render "$rendition" "$body" "$work/inset-body.png"
  # sips pads with transparency and centres, which is exactly the inset.
  sips -p "$canvas" "$canvas" "$work/inset-body.png" --out "$out" >/dev/null
}

# Normalise to 8-bit sRGB. `ictool` emits 16-bit Display P3; ICO has no colour
# management at all, and Linux PNG consumers are inconsistent about honouring a P3
# profile — an unconverted file renders visibly oversaturated on those paths.
to_srgb() {
  local file="$1"
  sips --matchTo /System/Library/ColorSync/Profiles/sRGB\ Profile.icc \
    -s format png "$file" --out "$file" >/dev/null
}

echo "==> Compiling Assets.car (all appearances)"

# `--include-all-app-icons` is what carries dark/tinted/clear into the car file; without
# it only the default appearance is compiled and macOS has nothing to switch to.
# `--output-partial-info-plist` reports the keys that name the icon, merged below.
#
# Note that Assets.car is not reproducible: actool stamps a build timestamp and a fresh
# UUID per rendition, so the bytes change on every run even when the artwork hasn't. A
# diff on this file therefore means nothing on its own — check the rendered variants in
# `icons/variants/` to see whether the icon actually changed.
mkdir -p "$ICON_DIR" "$work/compiled"
xcrun actool "$SOURCE" \
  --compile "$work/compiled" \
  --app-icon "$ICON_NAME" \
  --include-all-app-icons \
  --output-partial-info-plist "$work/partial.plist" \
  --minimum-deployment-target "$MIN_MACOS" \
  --platform macosx \
  --errors --warnings \
  --output-format human-readable-text

if [[ ! -f "$work/compiled/Assets.car" ]]; then
  echo "error: actool produced no Assets.car" >&2
  exit 1
fi

cp "$work/compiled/Assets.car" "$ICON_DIR/Assets.car"

echo "==> Writing Info.plist"

# Tauri merges this file over its generated Info.plist, so it holds exactly one key:
# CFBundleIconName, which is what makes macOS 26+ look for the icon in Assets.car.
#
# actool's partial plist also declares CFBundleIconFile ("AppIcon", after the document
# name). That key is deliberately *not* copied: Tauri names the bundled fallback
# `icon.icns` and sets CFBundleIconFile itself, so carrying actool's value over would
# point pre-26 macOS at an `AppIcon.icns` that the bundle doesn't contain — leaving those
# versions with a generic icon.
#
# The value is read back from the partial rather than hardcoded, so it tracks whatever
# actool actually compiled.
icon_name="$(
  /usr/libexec/PlistBuddy -c "Print :CFBundleIconName" "$work/partial.plist" 2>/dev/null
)"

if [[ -z "$icon_name" ]]; then
  echo "error: actool did not declare CFBundleIconName" >&2
  exit 1
fi

cat >"$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generated by scripts/generate-icons.sh. Do not edit; rerun the script. -->
<plist version="1.0">
<dict>
	<key>CFBundleIconName</key>
	<string>${icon_name}</string>
</dict>
</plist>
PLIST_EOF

plutil -lint "$PLIST" >/dev/null

echo "==> Rendering appearance variants"

# Kept for documentation and design review. The bundle reads Assets.car, not these.
mkdir -p "$VARIANT_DIR"
for rendition in Default Dark TintedLight TintedDark ClearLight ClearDark Mono; do
  out="$VARIANT_DIR/$rendition.png"
  render "$rendition" 1024 "$out"
  to_srgb "$out"
  echo "    $rendition.png"
done

echo "==> Building icon.icns"

# actool emits an .icns too, but only up to 256px — too low-res for the Dock at 2x or
# for Get Info. Building it here from full-resolution renders covers every size macOS
# asks for.
iconset="$work/$ICON_NAME.iconset"
mkdir -p "$iconset"

# name=canvas pairs. @2x entries are the same pixel count as the next size up, but both
# must be present: macOS picks by (point size, scale), not by pixels.
for spec in \
  icon_16x16:16 icon_16x16@2x:32 \
  icon_32x32:32 icon_32x32@2x:64 \
  icon_128x128:128 icon_128x128@2x:256 \
  icon_256x256:256 icon_256x256@2x:512 \
  icon_512x512:512 icon_512x512@2x:1024
do
  name="${spec%%:*}"
  size="${spec##*:}"
  render_inset Default "$size" "$iconset/$name.png"
  to_srgb "$iconset/$name.png"
done

iconutil --convert icns --output "$ICON_DIR/icon.icns" "$iconset"

echo "==> Building PNGs"

# Full-bleed, no macOS inset: Windows and Linux apply their own padding conventions, and
# Tauri's window-icon APIs want the artwork filling the image.
for spec in 32x32:32 64x64:64 128x128:128 128x128@2x:256 icon:512; do
  name="${spec%%:*}"
  size="${spec##*:}"
  render Default "$size" "$ICON_DIR/$name.png"
  to_srgb "$ICON_DIR/$name.png"
  echo "    $name.png ($size px)"
done

echo "==> Building Windows Store logos"

# The Square*Logo/StoreLogo set is only read by the MSIX/AppX bundler, which Tauri emits
# on Windows. Sizes are fixed by the Windows packaging manifest.
for spec in \
  Square30x30Logo:30 Square44x44Logo:44 Square71x71Logo:71 \
  Square89x89Logo:89 Square107x107Logo:107 Square142x142Logo:142 \
  Square150x150Logo:150 Square284x284Logo:284 Square310x310Logo:310 \
  StoreLogo:50
do
  name="${spec%%:*}"
  size="${spec##*:}"
  render Default "$size" "$ICON_DIR/$name.png"
  to_srgb "$ICON_DIR/$name.png"
done

echo "==> Building icon.ico"

# Multi-resolution ICO. Windows scales badly from a single large frame, so each size is
# rendered rather than resampled. 256 is the largest an ICO can hold.
ico_frames=()
for size in 16 24 32 48 64 256; do
  frame="$work/ico-$size.png"
  render Default "$size" "$frame"
  to_srgb "$frame"
  ico_frames+=("$frame")
done

# `sips -s format ico` only writes a single frame, so the container is assembled here.
python3 "$ROOT/scripts/build-ico.py" "$ICON_DIR/icon.ico" "${ico_frames[@]}"

echo
echo "Done. Regenerated from design/icon/AppIcon.icon:"
echo "  $ICON_DIR/Assets.car        (macOS 26+, all appearances)"
echo "  $PLIST                      (CFBundleIconName)"
echo "  $ICON_DIR/icon.icns         (macOS fallback)"
echo "  $ICON_DIR/icon.ico          (Windows)"
echo "  $ICON_DIR/*.png             (Linux, window icons, Store logos)"
echo "  $VARIANT_DIR/               (rendered appearances, for reference)"
