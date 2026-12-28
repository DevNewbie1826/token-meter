#!/bin/bash
# Replace the installed app bundle while keeping the accounts and data folder
# untouched. The previously installed bundle is kept under
# <app-folder>/.token-meter-previous for rollback-app.sh.
#
# Usage: install-app.sh --bundle <new.app> --app-folder <dir> --data-dir <dir>
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/release/app-swap-lib.sh
source "$SCRIPT_DIR/app-swap-lib.sh"

NEW_BUNDLE=""
APP_FOLDER=""
DATA_DIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle)
      [[ $# -ge 2 ]] || swap_die "--bundle needs a path"
      NEW_BUNDLE="$2"; shift 2 ;;
    --app-folder)
      [[ $# -ge 2 ]] || swap_die "--app-folder needs a path"
      APP_FOLDER="$2"; shift 2 ;;
    --data-dir)
      [[ $# -ge 2 ]] || swap_die "--data-dir needs a path"
      DATA_DIR="$2"; shift 2 ;;
    *) swap_die "unknown argument: $1 (usage: $0 --bundle <new.app> --app-folder <dir> --data-dir <dir>)" ;;
  esac
done

[[ -n "$NEW_BUNDLE" ]] || swap_die "--bundle is required"
[[ -d "$NEW_BUNDLE" ]] || swap_die "new bundle does not exist or is not a directory: $NEW_BUNDLE"
NEW_BUNDLE="${NEW_BUNDLE%/}"
APP_NAME="$(basename "$NEW_BUNDLE")"
[[ -n "$APP_NAME" ]] || swap_die "could not determine the bundle name from $NEW_BUNDLE"

swap_init
assert_installed_app_not_running
swap_log "installing $NEW_BUNDLE into $APP_FOLDER (data folder: $DATA_DIR)"
recover_interrupted
if [[ "$RECOVERED_ANY" -eq 1 ]]; then
  swap_log "recovered an interrupted earlier operation before installing"
fi

DATA_BEFORE="$(fingerprint_data_dir)"

# Stage and verify the new bundle before moving the installed app.
rm -rf "${STAGE_ROOT:?}"
mkdir -p "$STAGE_ROOT"
copy_bundle "$NEW_BUNDLE" "$STAGE_ROOT/$APP_NAME"
if ! verify_bundle_integrity "$STAGE_ROOT/$APP_NAME"; then
  rm -rf "${STAGE_ROOT:?}"
  exit 1
fi

if [[ -d "$CURRENT_APP" ]]; then
  rm -rf "${SWAP_OLD_ROOT:?}"
  mkdir -p "$SWAP_OLD_ROOT"
  release_info "$CURRENT_APP" > "$SWAP_OLD_ROOT/release.txt"
  write_state install backing_up_current
  mv "$CURRENT_APP" "$SWAP_OLD_APP"
fi

write_state install installing_new
mv "$STAGE_ROOT/$APP_NAME" "$CURRENT_APP"
rm -rf "${STAGE_ROOT:?}"

if [[ -d "$SWAP_OLD_APP" ]]; then
  write_state install rotating_backup
  rotate_swap_old_into_backup
fi
rm -f "${STATE_FILE:?}"

verify_bundle_integrity "$CURRENT_APP"
assert_data_unchanged "$DATA_BEFORE"

INSTALLED_VERSION="$(release_field "$CURRENT_APP" version)"
INSTALLED_COMMIT="$(release_field "$CURRENT_APP" commit)"
swap_log "installed $APP_NAME version=$INSTALLED_VERSION commit=$INSTALLED_COMMIT"
if [[ -d "$BACKUP_APP" ]]; then
  PREVIOUS_VERSION="$(release_field "$BACKUP_APP" version)"
  PREVIOUS_COMMIT="$(release_field "$BACKUP_APP" commit)"
  swap_log "kept previous bundle at $BACKUP_APP (version=$PREVIOUS_VERSION commit=$PREVIOUS_COMMIT)"
else
  swap_log "no previous bundle existed; nothing to keep"
fi
swap_log "PASS: app replaced, accounts kept"
