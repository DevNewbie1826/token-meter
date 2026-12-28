#!/bin/bash
# Return to the previous app bundle kept by install-app.sh, keeping the
# accounts and data folder untouched. The bundle being replaced is kept as
# the new previous bundle.
#
# Usage: rollback-app.sh --app-folder <dir> --data-dir <dir> [--bundle-name TokenMeter.app]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/release/app-swap-lib.sh
source "$SCRIPT_DIR/app-swap-lib.sh"

APP_FOLDER=""
DATA_DIR=""
APP_NAME="TokenMeter.app"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-folder)
      [[ $# -ge 2 ]] || swap_die "--app-folder needs a path"
      APP_FOLDER="$2"; shift 2 ;;
    --data-dir)
      [[ $# -ge 2 ]] || swap_die "--data-dir needs a path"
      DATA_DIR="$2"; shift 2 ;;
    --bundle-name)
      [[ $# -ge 2 ]] || swap_die "--bundle-name needs a name"
      APP_NAME="$2"; shift 2 ;;
    *) swap_die "unknown argument: $1 (usage: $0 --app-folder <dir> --data-dir <dir> [--bundle-name name])" ;;
  esac
done

[[ -n "$APP_FOLDER" ]] || swap_die "--app-folder is required"
[[ -n "$DATA_DIR" ]] || swap_die "--data-dir is required"

swap_init
assert_installed_app_not_running
swap_log "rolling back in $APP_FOLDER to the kept previous bundle (data folder: $DATA_DIR)"
recover_interrupted

DATA_BEFORE="$(fingerprint_data_dir)"

# If an interrupted rollback had already put the target version in place and
# recovery only finished the swap/rotation, rollback is complete.
if [[ "$RECOVERED_STATE_OP" == "rollback" && "$RECOVERED_RESTORED_OLD" -eq 0 && -d "$CURRENT_APP" ]]; then
  CUR_VERSION="$(release_field "$CURRENT_APP" version)"
  CUR_COMMIT="$(release_field "$CURRENT_APP" commit)"
  if [[ "$CUR_VERSION" == "$RECOVERED_STATE_TARGET_VERSION" && "$CUR_COMMIT" == "$RECOVERED_STATE_TARGET_COMMIT" ]]; then
    verify_bundle_integrity "$CURRENT_APP"
    assert_data_unchanged "$DATA_BEFORE"
    swap_log "recovered interrupted rollback: current bundle is already version=$CUR_VERSION commit=$CUR_COMMIT"
    swap_log "PASS: previous version in place, accounts kept"
    exit 0
  fi
fi

# If an interrupted replacement was recovered by restoring the bundle that was
# installed before it, that restored bundle is the previous version already.
if [[ "$RECOVERED_RESTORED_OLD" -eq 1 && "$RECOVERED_STATE_OP" != "rollback" && -d "$CURRENT_APP" ]]; then
  verify_bundle_integrity "$CURRENT_APP"
  assert_data_unchanged "$DATA_BEFORE"
  CUR_VERSION="$(release_field "$CURRENT_APP" version)"
  CUR_COMMIT="$(release_field "$CURRENT_APP" commit)"
  swap_log "recovered interrupted replacement: restored bundle version=$CUR_VERSION commit=$CUR_COMMIT is in place"
  swap_log "PASS: previous version in place, accounts kept"
  exit 0
fi

[[ -d "$BACKUP_APP" ]] || swap_die "no previous bundle is kept at $BACKUP_APP; cannot roll back"
verify_bundle_integrity "$BACKUP_APP"
TARGET_VERSION="$(release_field "$BACKUP_APP" version)"
TARGET_COMMIT="$(release_field "$BACKUP_APP" commit)"

rm -rf "${STAGE_ROOT:?}"
mkdir -p "$STAGE_ROOT"
copy_bundle "$BACKUP_APP" "$STAGE_ROOT/$APP_NAME"
if ! verify_bundle_integrity "$STAGE_ROOT/$APP_NAME"; then
  rm -rf "${STAGE_ROOT:?}"
  exit 1
fi

if [[ -d "$CURRENT_APP" ]]; then
  rm -rf "${SWAP_OLD_ROOT:?}"
  mkdir -p "$SWAP_OLD_ROOT"
  release_info "$CURRENT_APP" > "$SWAP_OLD_ROOT/release.txt"
  write_state rollback rolling_back_from_current "$TARGET_VERSION" "$TARGET_COMMIT"
  mv "$CURRENT_APP" "$SWAP_OLD_APP"
fi

write_state rollback placing_previous "$TARGET_VERSION" "$TARGET_COMMIT"
mv "$STAGE_ROOT/$APP_NAME" "$CURRENT_APP"
rm -rf "${STAGE_ROOT:?}"

if [[ -d "$SWAP_OLD_APP" ]]; then
  write_state rollback rotating_backup "$TARGET_VERSION" "$TARGET_COMMIT"
  rotate_swap_old_into_backup
fi
rm -f "${STATE_FILE:?}"

verify_bundle_integrity "$CURRENT_APP"
assert_data_unchanged "$DATA_BEFORE"

RESTORED_VERSION="$(release_field "$CURRENT_APP" version)"
RESTORED_COMMIT="$(release_field "$CURRENT_APP" commit)"
swap_log "rolled back to version=$RESTORED_VERSION commit=$RESTORED_COMMIT"
if [[ -d "$BACKUP_APP" ]]; then
  swap_log "kept replaced bundle at $BACKUP_APP for roll-forward"
fi
swap_log "PASS: previous version in place, accounts kept"
