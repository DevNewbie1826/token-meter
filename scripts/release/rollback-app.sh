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
stop_after_interrupted_run

DATA_BEFORE="$(fingerprint_data_dir)"

[[ -d "$BACKUP_APP" ]] || swap_die "no previous bundle is kept at $BACKUP_APP; cannot roll back"
verify_bundle_integrity "$BACKUP_APP"
swap_log "from $(describe_app "$CURRENT_APP") to $(describe_app "$BACKUP_APP")"

mkdir -p "$STAGE_ROOT"
copy_bundle "$BACKUP_APP" "$STAGE_ROOT/$APP_NAME"
if ! verify_bundle_integrity "$STAGE_ROOT/$APP_NAME"; then
  rm -rf "${STAGE_ROOT:?}"
  exit 1
fi

if [[ -d "$CURRENT_APP" ]]; then
  mkdir -p "$SWAP_OLD_ROOT"
  mv "$CURRENT_APP" "$SWAP_OLD_APP"
fi

mv "$STAGE_ROOT/$APP_NAME" "$CURRENT_APP"
rm -rf "${STAGE_ROOT:?}"

if [[ -d "$SWAP_OLD_APP" ]]; then
  keep_displaced_app
fi

verify_bundle_integrity "$CURRENT_APP"
assert_data_unchanged "$DATA_BEFORE"

RESTORED_VERSION="$(release_field "$CURRENT_APP" version)"
RESTORED_COMMIT="$(release_field "$CURRENT_APP" commit)"
swap_log "rolled back to version=$RESTORED_VERSION commit=$RESTORED_COMMIT"
if [[ -d "$BACKUP_APP" ]]; then
  swap_log "kept replaced bundle at $BACKUP_APP for roll-forward"
fi
swap_log "PASS: previous version in place, accounts kept"
