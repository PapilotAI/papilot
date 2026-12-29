#!/usr/bin/env bash
set -euo pipefail

# Xvfb supplies the display, Openbox supplies real maximize/minimize behavior.
openbox > /tmp/papilot-openbox.log 2>&1 &
window_manager=$!
trap 'kill "$window_manager" 2>/dev/null || true' EXIT

arch=$(node -p 'process.arch')
unpacked=linux-unpacked
if [[ "$arch" != x64 ]]; then unpacked="linux-$arch-unpacked"; fi
app="$PWD/release/desktop/$unpacked/papilot"
PAPILOT_DESKTOP_UPDATE_CHECK=0 PAPILOT_DESKTOP_EXECUTABLE="$app" npm run test:desktop
cp test-results/desktop-demo-packaged.png test-results/desktop-linux-directory.png

# --dir: a build without installers (npm run desktop:build -- --dir).
if [[ "${1:-}" == --dir ]]; then exit 0; fi

# Extract-and-run exercises the actual AppImage without depending on FUSE on CI.
# The binary preflight uses the matching build resources; the launched backend
# and renderer below come from the AppImage's own temporary extraction.
image=("$PWD"/release/desktop/*.AppImage)
node scripts/check-desktop-appimage.mjs "${image[0]}"
APPIMAGE_EXTRACT_AND_RUN=1 PAPILOT_DESKTOP_RESOURCES="$(dirname "$app")/resources" PAPILOT_DESKTOP_EXECUTABLE="${image[0]}" npm run test:desktop
cp test-results/desktop-demo-packaged.png test-results/desktop-linux-appimage.png

bash scripts/check-debian-repo.sh ./release/desktop/*.deb
PAPILOT_EXPECT_PACKAGE_MANAGED=1 PAPILOT_DESKTOP_UPDATE_CHECK=0 PAPILOT_DESKTOP_EXECUTABLE=/opt/Papilot/papilot npm run test:desktop
cp test-results/desktop-demo-packaged.png test-results/desktop-linux-deb.png
