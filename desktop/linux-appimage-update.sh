#!/bin/sh
set -eu

PARENT_PID="$1"
TARGET_APPIMAGE="$2"
STAGED_FILE="$3"
EXPECTED_SHA256="$4"
STATUS_FILE="$5"
LOCK_FILE="$6"
VERSION="$7"
CURRENT_VERSION="$8"
HANDOFF_DIR="$9"
RELAUNCH="${10:-1}"

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$(dirname "$STATUS_FILE")/installer.log" 2>/dev/null || true
}

check_ownership() {
  [ -f "$STATUS_FILE" ] || return 1
  grep -q '"phase"[[:space:]]*:[[:space:]]*"restarting"' "$STATUS_FILE" 2>/dev/null \
    && grep -Eq "\"pid\"[[:space:]]*:[[:space:]]*$$([,}]|[[:space:]])" "$STATUS_FILE" 2>/dev/null
}

write_status() {
  phase="$1"
  current="$2"
  err="$3"
  tmp="${STATUS_FILE}.$$.tmp"
  now="$(date +%s)000"
  if [ "$phase" = "updated" ]; then
    printf '{"currentVersion":"%s","latestVersion":"%s","phase":"updated","checkedAt":%s,"error":null,"canUpdate":true,"pid":%s}\n' "$current" "$VERSION" "$now" "$$" > "$tmp"
  else
    escaped="$(printf '%s' "$err" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    printf '{"currentVersion":"%s","latestVersion":"%s","phase":"failed","checkedAt":%s,"error":"%s","canUpdate":true,"pid":%s}\n' "$current" "$VERSION" "$now" "$escaped" "$$" > "$tmp"
  fi
  mv -f "$tmp" "$STATUS_FILE"
}

cleanup() {
  rm -f "$LOCK_FILE" "$STAGED_FILE" 2>/dev/null || true
  rm -rf "$HANDOFF_DIR" 2>/dev/null || true
}

relaunch_if_needed() {
  if [ "$RELAUNCH" = "1" ] && [ -x "$TARGET_APPIMAGE" ] && [ ! -L "$TARGET_APPIMAGE" ]; then
    nohup "$TARGET_APPIMAGE" >/dev/null 2>&1 &
  fi
}

verify_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$1" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$1" | awk '{print $1}')"
  else
    return 1
  fi
  [ "$actual" = "$EXPECTED_SHA256" ]
}

# Wait up to 60s for the parent Electron process to exit.
i=0
while kill -0 "$PARENT_PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 300 ]; then
    log "Papilot did not close before updating AppImage."
    if check_ownership; then
      write_status "failed" "$CURRENT_VERSION" "Papilot did not close before the update could run. Close it and retry the update."
      cleanup
    else
      rm -rf "$HANDOFF_DIR" 2>/dev/null || true
    fi
    exit 1
  fi
  sleep 0.2
done

if ! check_ownership; then
  log "Papilot did not confirm the installer handoff."
  rm -rf "$HANDOFF_DIR" 2>/dev/null || true
  exit 1
fi

if [ ! -f "$TARGET_APPIMAGE" ] || [ -L "$TARGET_APPIMAGE" ]; then
  log "Target AppImage is missing or a symlink."
  write_status "failed" "$CURRENT_VERSION" "Could not replace the existing Papilot AppImage."
  cleanup
  exit 1
fi

if [ ! -f "$STAGED_FILE" ] || [ -L "$STAGED_FILE" ] || ! verify_sha256 "$STAGED_FILE"; then
  log "Staged AppImage failed SHA-256 verification."
  write_status "failed" "$CURRENT_VERSION" "The downloaded Papilot installer size or SHA-256 does not match the release."
  cleanup
  relaunch_if_needed
  exit 1
fi

TARGET_DIR="$(dirname "$TARGET_APPIMAGE")"
NEW_FILE="${TARGET_DIR}/.papilot-update.$$.AppImage"
BACKUP_FILE="${TARGET_APPIMAGE}.papilot-backup.$$"
rm -f "$NEW_FILE" "$BACKUP_FILE" 2>/dev/null || true

log "Replacing $TARGET_APPIMAGE with Papilot $VERSION."
if ! cp "$STAGED_FILE" "$NEW_FILE" || ! chmod 0755 "$NEW_FILE"; then
  rm -f "$NEW_FILE" 2>/dev/null || true
  log "Could not stage AppImage beside target."
  write_status "failed" "$CURRENT_VERSION" "Could not replace the existing Papilot AppImage."
  cleanup
  relaunch_if_needed
  exit 1
fi

if ! mv "$TARGET_APPIMAGE" "$BACKUP_FILE"; then
  rm -f "$NEW_FILE" 2>/dev/null || true
  log "Could not back up existing AppImage."
  write_status "failed" "$CURRENT_VERSION" "Could not replace the existing Papilot AppImage."
  cleanup
  relaunch_if_needed
  exit 1
fi

if ! mv "$NEW_FILE" "$TARGET_APPIMAGE"; then
  rm -f "$TARGET_APPIMAGE" 2>/dev/null || true
  mv "$BACKUP_FILE" "$TARGET_APPIMAGE" 2>/dev/null || true
  rm -f "$NEW_FILE" 2>/dev/null || true
  log "Could not move new AppImage into place; restored backup."
  write_status "failed" "$CURRENT_VERSION" "Could not install the updated Papilot AppImage. The previous version has been restored."
  cleanup
  relaunch_if_needed
  exit 1
fi

rm -f "$BACKUP_FILE" 2>/dev/null || true
write_status "updated" "$VERSION" ""
log "Updated AppImage to Papilot $VERSION."
cleanup
relaunch_if_needed
