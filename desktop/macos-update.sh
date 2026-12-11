#!/bin/sh
set -eu

PARENT_PID="$1"
TARGET_APP="$2"
STAGED_APP="$3"
STATUS_FILE="$4"
LOCK_FILE="$5"
STAGE_DIR="$6"
VERSION="$7"
CURRENT_VERSION="$8"
HANDOFF_DIR="$9"
RELAUNCH="${10:-1}"
ARCHIVE_PATH="${11:-}"

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$(dirname "$STATUS_FILE")/installer.log" 2>/dev/null || true
}

check_ownership() {
  [ -f "$STATUS_FILE" ] || return 1
  if [ -x /usr/bin/plutil ]; then
    phase="$(/usr/bin/plutil -extract phase raw -o - "$STATUS_FILE" 2>/dev/null || true)"
    owner="$(/usr/bin/plutil -extract pid raw -o - "$STATUS_FILE" 2>/dev/null || true)"
    [ "$phase" = "restarting" ] && [ "$owner" = "$$" ]
    return $?
  fi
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
  rm -f "$LOCK_FILE" 2>/dev/null || true
  if [ -n "$ARCHIVE_PATH" ]; then rm -f "$ARCHIVE_PATH" 2>/dev/null || true; fi
  rm -rf "$STAGE_DIR" 2>/dev/null || true
  rm -rf "$HANDOFF_DIR" 2>/dev/null || true
}

relaunch_if_needed() {
  if [ "$RELAUNCH" = "1" ] && [ -d "$TARGET_APP" ] && [ ! -L "$TARGET_APP" ]; then
    open -n "$TARGET_APP" >/dev/null 2>&1 || true
  fi
}

# Wait up to 60s for the parent Electron process to exit.
i=0
while kill -0 "$PARENT_PID" 2>/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 300 ]; then
    log "Papilot did not close before updating."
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

if [ ! -d "$STAGED_APP" ] || [ -L "$STAGED_APP" ] || [ ! -d "$TARGET_APP" ] || [ -L "$TARGET_APP" ]; then
  log "Missing or invalid target or staged app bundle."
  write_status "failed" "$CURRENT_VERSION" "The staged macOS application could not be verified."
  cleanup
  relaunch_if_needed
  exit 1
fi

TARGET_DIR="$(dirname "$TARGET_APP")"
NEW_APP="${TARGET_DIR}/.Papilot-update.$$.app"
BACKUP_APP="${TARGET_APP}.papilot-backup.$$"
rm -rf "$NEW_APP" "$BACKUP_APP" 2>/dev/null || true

log "Replacing $TARGET_APP with Papilot $VERSION."
# Stage onto the target volume first so both renames below stay atomic and same-volume.
if ! mv "$STAGED_APP" "$NEW_APP"; then
  rm -rf "$NEW_APP" 2>/dev/null || true
  log "Could not stage new app bundle beside target."
  write_status "failed" "$CURRENT_VERSION" "Could not replace the existing Papilot application."
  cleanup
  relaunch_if_needed
  exit 1
fi

if ! mv "$TARGET_APP" "$BACKUP_APP"; then
  rm -rf "$NEW_APP" 2>/dev/null || true
  log "Could not move existing app bundle out of the way."
  write_status "failed" "$CURRENT_VERSION" "Could not replace the existing Papilot application."
  cleanup
  relaunch_if_needed
  exit 1
fi

if ! mv "$NEW_APP" "$TARGET_APP"; then
  log "Could not move new app bundle into place; restoring backup."
  rm -rf "$TARGET_APP" 2>/dev/null || true
  mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true
  rm -rf "$NEW_APP" 2>/dev/null || true
  write_status "failed" "$CURRENT_VERSION" "Could not install the updated Papilot application. The previous version has been restored."
  cleanup
  relaunch_if_needed
  exit 1
fi

rm -rf "$BACKUP_APP" 2>/dev/null || true
write_status "updated" "$VERSION" ""
log "Updated macOS app to Papilot $VERSION."
cleanup
relaunch_if_needed
