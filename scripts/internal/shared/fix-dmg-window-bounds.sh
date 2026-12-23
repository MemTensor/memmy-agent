#!/usr/bin/env bash
# Swap in an oversized background TIFF after electron-builder creates the DMG.
# The compressed (UDZO) DMG is converted to read-write, modified, then
# re-compressed so the final artifact keeps its original format.
set -euo pipefail

DMG_PATH="${1:?DMG path required}"
VOLUME_TITLE="${2:-Memmy Installer}"
DESKTOP_DIR="${3:-}"

if [ ! -f "$DMG_PATH" ]; then
  echo "DMG not found: $DMG_PATH" >&2
  exit 1
fi

if [ -z "$DESKTOP_DIR" ]; then
  DESKTOP_DIR="$(cd "$(dirname "$DMG_PATH")/.." && pwd)"
fi

LARGE_BG="$DESKTOP_DIR/build/dmg-background-large.png"
LARGE_BG_2X="$DESKTOP_DIR/build/dmg-background-large@2x.png"

if [ ! -f "$LARGE_BG" ] || [ ! -f "$LARGE_BG_2X" ]; then
  echo "Large DMG backgrounds not found under $DESKTOP_DIR/build — skipping." >&2
  exit 0
fi

# Keep the image and temporary output on the same filesystem. The original
# image survives a failed conversion and is only replaced after verification.
TMP_DIR="$(mktemp -d "$(dirname "$DMG_PATH")/.memmy-dmg.XXXXXX")"
RW_DMG="$TMP_DIR/rw.dmg"
TMP_TIFF="$TMP_DIR/background.tiff"
MOUNT_PATH="$TMP_DIR/volume"
MOUNTED=0

cleanup() {
  if [ "$MOUNTED" = 1 ]; then
    hdiutil detach "$MOUNT_PATH" -quiet || return
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

tiffutil -cathidpicheck "$LARGE_BG" "$LARGE_BG_2X" -out "$TMP_TIFF"
hdiutil convert "$DMG_PATH" -format UDRW -o "$RW_DMG" -quiet

# The builder may leave less free space than the replacement TIFF needs.
# Grow the writable HFS+ volume before copying. The final UDZO compresses
# unused blocks. Keep the builder's window layout and avoid scripting Finder
# or selecting another mounted installer by its display name.
IMAGE_BYTES="$(stat -f %z "$RW_DMG")"
TIFF_BYTES="$(stat -f %z "$TMP_TIFF")"
IMAGE_MIB="$(( (IMAGE_BYTES + TIFF_BYTES + 1048575) / 1048576 + 16 ))"
hdiutil resize -size "${IMAGE_MIB}m" "$RW_DMG" -quiet
mkdir "$MOUNT_PATH"
hdiutil attach "$RW_DMG" -mountpoint "$MOUNT_PATH" -nobrowse -noautoopen -quiet
MOUNTED=1
if [ ! -f "$MOUNT_PATH/.background.tiff" ] || [ -L "$MOUNT_PATH/.background.tiff" ]; then
  echo "Missing installer background for $VOLUME_TITLE" >&2
  exit 1
fi
cp "$TMP_TIFF" "$MOUNT_PATH/.background.tiff"
cmp "$TMP_TIFF" "$MOUNT_PATH/.background.tiff"
hdiutil detach "$MOUNT_PATH" -quiet
MOUNTED=0

hdiutil convert "$RW_DMG" -format UDZO -o "$TMP_DIR/final.dmg" -quiet
hdiutil verify "$TMP_DIR/final.dmg" -quiet
mv -f "$TMP_DIR/final.dmg" "$DMG_PATH"
echo "Installed oversized DMG background on $(basename "$DMG_PATH")"
