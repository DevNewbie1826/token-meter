#!/bin/bash
# Shared helpers for install-app.sh and rollback-app.sh.
# Keeps the old app bundle under <app-folder>/.token-meter-previous, never
# touches the data folder, and recovers from an interrupted swap.
# All removals use "${VAR:?}" paths. Callers set APP_FOLDER, DATA_DIR, APP_NAME
# before calling swap_init.

swap_err() { printf '[release-install] FAIL: %s\n' "$*" >&2; }
swap_die() { swap_err "$*"; exit 1; }
swap_log() { printf '[release-install] %s\n' "$*"; }

swap_init() {
  [[ -n "${APP_FOLDER:-}" ]] || swap_die "app folder parameter is required"
  [[ -n "${DATA_DIR:-}" ]] || swap_die "data folder parameter is required"
  [[ -n "${APP_NAME:-}" ]] || swap_die "app bundle name is required"
  [[ "$APP_NAME" != */* && "$APP_NAME" != "." && "$APP_NAME" != ".." ]] \
    || swap_die "invalid app bundle name: $APP_NAME"
  [[ -d "$APP_FOLDER" ]] || swap_die "app folder does not exist: $APP_FOLDER"
  [[ -d "$DATA_DIR" ]] || swap_die "data folder does not exist: $DATA_DIR"

  local app_real data_real
  app_real="$(cd "$APP_FOLDER" && pwd -P)"
  data_real="$(cd "$DATA_DIR" && pwd -P)"
  [[ "$app_real" != "/" ]] || swap_die "refusing to use the filesystem root as app folder"
  [[ "$data_real" != "/" ]] || swap_die "refusing to use the filesystem root as data folder"
  [[ "$app_real" != "$data_real" ]] || swap_die "app folder and data folder must be different"
  case "$data_real/" in
    "$app_real/"*) swap_die "data folder must not be inside app folder: $DATA_DIR" ;;
  esac
  case "$app_real/" in
    "$data_real/"*) swap_die "app folder must not be inside data folder: $APP_FOLDER" ;;
  esac

  STATE_FILE="$APP_FOLDER/.token-meter-swap.state"
  STAGE_ROOT="$APP_FOLDER/.token-meter-stage"
  SWAP_OLD_ROOT="$APP_FOLDER/.token-meter-swap-old"
  BACKUP_ROOT="$APP_FOLDER/.token-meter-previous"
  TRASH_ROOT="$APP_FOLDER/.token-meter-trash"
  CURRENT_APP="$APP_FOLDER/$APP_NAME"
  BACKUP_APP="$BACKUP_ROOT/$APP_NAME"
  SWAP_OLD_APP="$SWAP_OLD_ROOT/$APP_NAME"
}

release_info() {
  local bundle="$1"
  local plist="$bundle/Contents/Info.plist"
  if [[ ! -f "$plist" ]]; then
    printf 'version=unknown\ncommit=unknown\n'
    return 0
  fi
  python3 - "$plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "rb") as handle:
    data = plistlib.load(handle)
version = data.get("CFBundleShortVersionString", "unknown")
commit = data.get("TokenMeterCommit", "unknown")
print(f"version={version}")
print(f"commit={commit}")
PY
}

release_field() {
  local bundle="$1"
  local field="$2"
  release_info "$bundle" | sed -n "s/^${field}=//p" | head -n 1
}

fingerprint_data_dir() {
  python3 - "$DATA_DIR" <<'PY'
import hashlib, os, sys
root = sys.argv[1]
lines = []
for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
    dirnames.sort()
    filenames.sort()
    lines.append("D:" + os.path.relpath(dirpath, root))
    for name in dirnames:
        path = os.path.join(dirpath, name)
        if os.path.islink(path):
            lines.append("L:" + os.path.relpath(path, root) + ":" + os.readlink(path))
    for name in filenames:
        path = os.path.join(dirpath, name)
        rel = os.path.relpath(path, root)
        if os.path.islink(path):
            lines.append("L:" + rel + ":" + os.readlink(path))
            continue
        digest = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(65536), b""):
                digest.update(chunk)
        lines.append("F:" + rel + ":" + digest.hexdigest())
lines.sort()
blob = "\n".join(lines).encode("utf-8")
print(f"{len(lines)} {hashlib.sha256(blob).hexdigest()}")
PY
}

assert_data_unchanged() {
  local before="$1"
  local after
  after="$(fingerprint_data_dir)"
  if [[ "$before" != "$after" ]]; then
    swap_die "data folder changed during the operation (accounts must stay untouched): $DATA_DIR"
  fi
  swap_log "data folder unchanged: $DATA_DIR (${after%% *} entries)"
}

copy_bundle() {
  local source="$1"
  local destination="$2"
  if command -v ditto >/dev/null 2>&1; then
    ditto "$source" "$destination"
  else
    cp -R "$source" "$destination"
  fi
}

verify_bundle_integrity() {
  local bundle="$1"
  local output
  command -v codesign >/dev/null 2>&1 || { swap_err "codesign is required to verify the bundle signature"; return 1; }
  if ! output="$(codesign --verify --deep --strict "$bundle" 2>&1)"; then
    swap_err "code signature verification failed for $bundle: $output"
    return 1
  fi
}

# Refuse to touch anything while a process runs from the installed app, even
# before recovering an interrupted earlier operation. That operation may have
# left the installed app in the swap folder. The files themselves are asked
# about, so a damaged Info.plist does not hide a running app.
assert_installed_app_not_running() {
  local bundle folder executables executable output status
  for bundle in "$CURRENT_APP" "$SWAP_OLD_APP"; do
    folder="$bundle/Contents/MacOS"
    [[ -d "$folder" ]] || continue
    folder="$(cd "$folder" && pwd -P)" \
      || swap_die "cannot check whether TokenMeter is running: cannot open $bundle/Contents/MacOS"
    executables="$(find -L "$folder" -type f)" \
      || swap_die "cannot check whether TokenMeter is running: cannot list $folder"
    [[ -n "$executables" ]] || continue
    command -v lsof >/dev/null 2>&1 \
      || swap_die "cannot check whether TokenMeter is running: lsof is required but not found"
    while IFS= read -r executable; do
      if output="$(lsof -t -a -d txt -- "$executable" 2>&1)"; then status=0; else status=$?; fi
      case "$status" in
        0) swap_die "TokenMeter is running (pid ${output//$'\n'/ }) from $executable; quit TokenMeter first" ;;
        1) [[ -z "$output" ]] || swap_die "cannot check whether TokenMeter is running: lsof failed: $output" ;;
        *) swap_die "cannot check whether TokenMeter is running: lsof exited $status: $output" ;;
      esac
    done <<< "$executables"
  done
}

# The journal is replaced in one move, so an interruption never leaves half of it.
write_state() {
  local operation="$1"
  local phase="$2"
  {
    printf 'operation=%s\n' "$operation"
    printf 'phase=%s\n' "$phase"
  } > "$STATE_FILE.new"
  mv "$STATE_FILE.new" "$STATE_FILE"
}

read_state_value() {
  local key="$1"
  [[ -f "$STATE_FILE" ]] || return 0
  sed -n "s/^${key}=//p" "$STATE_FILE" | head -n 1
}

rotate_swap_old_into_backup() {
  [[ -d "$SWAP_OLD_APP" ]] || swap_die "internal error: displaced bundle missing at $SWAP_OLD_APP"
  rm -rf "${TRASH_ROOT:?}"
  if [[ -d "$BACKUP_ROOT" ]]; then
    mv "$BACKUP_ROOT" "$TRASH_ROOT"
  fi
  mkdir -p "$BACKUP_ROOT"
  mv "$SWAP_OLD_APP" "$BACKUP_APP"
  if [[ -f "$SWAP_OLD_ROOT/release.txt" ]]; then
    mv "$SWAP_OLD_ROOT/release.txt" "$BACKUP_ROOT/release.txt"
  else
    release_info "$BACKUP_APP" > "$BACKUP_ROOT/release.txt"
  fi
  rm -rf "${SWAP_OLD_ROOT:?}"
  rm -rf "${TRASH_ROOT:?}"
}

# Repair the on-disk state left by an interrupted install or rollback.
# Sets RECOVERED_ANY, RECOVERED_STATE_OP, RECOVERED_RESTORED_OLD (the bundle
# from before the interrupted operation is installed again) and
# RECOVERED_ROLLBACK_PLACED (the interrupted rollback had already installed the
# previous bundle); sourcing scripts read these variables.
# shellcheck disable=SC2034
recover_interrupted() {
  RECOVERED_ANY=0
  RECOVERED_RESTORED_OLD=0
  RECOVERED_STATE_OP="$(read_state_value operation)"
  RECOVERED_ROLLBACK_PLACED=0
  local phase
  phase="$(read_state_value phase)"
  if [[ -d "$CURRENT_APP" ]]; then
    case "$RECOVERED_STATE_OP:$phase" in
      # The old bundle was moved away before this phase, so an installed bundle
      # is the previous one. Versions cannot tell: both may be the same build.
      rollback:placing_previous | rollback:rotating_backup) RECOVERED_ROLLBACK_PLACED=1 ;;
      # An earlier recovery put the old bundle back and was interrupted itself.
      *:restoring_old) RECOVERED_RESTORED_OLD=1 ;;
    esac
  fi

  if [[ -d "$SWAP_OLD_ROOT" ]]; then
    if [[ -d "$SWAP_OLD_APP" ]]; then
      if [[ ! -e "$CURRENT_APP" ]]; then
        swap_log "recovery: restoring displaced bundle after an interrupted swap"
        write_state "$RECOVERED_STATE_OP" restoring_old
        mv "$SWAP_OLD_APP" "$CURRENT_APP"
        rm -rf "${SWAP_OLD_ROOT:?}"
        RECOVERED_RESTORED_OLD=1
        RECOVERED_ANY=1
      else
        swap_log "recovery: finishing interrupted backup rotation"
        rotate_swap_old_into_backup
        RECOVERED_ANY=1
      fi
    else
      if [[ -d "$BACKUP_APP" && ! -f "$BACKUP_ROOT/release.txt" ]]; then
        release_info "$BACKUP_APP" > "$BACKUP_ROOT/release.txt"
      fi
      rm -rf "${SWAP_OLD_ROOT:?}"
      RECOVERED_ANY=1
    fi
  fi

  if [[ -d "$STAGE_ROOT" ]]; then
    swap_log "recovery: removing leftover stage copy"
    rm -rf "${STAGE_ROOT:?}"
    RECOVERED_ANY=1
  fi

  if [[ -d "$TRASH_ROOT" ]]; then
    if [[ -d "$BACKUP_ROOT" ]]; then
      rm -rf "${TRASH_ROOT:?}"
    elif [[ -d "$TRASH_ROOT/$APP_NAME" ]]; then
      mkdir -p "$BACKUP_ROOT"
      mv "$TRASH_ROOT/$APP_NAME" "$BACKUP_APP"
      if [[ -f "$TRASH_ROOT/release.txt" ]]; then
        mv "$TRASH_ROOT/release.txt" "$BACKUP_ROOT/release.txt"
      fi
      rm -rf "${TRASH_ROOT:?}"
    else
      rm -rf "${TRASH_ROOT:?}"
    fi
    RECOVERED_ANY=1
  fi

  rm -f "${STATE_FILE:?}.new"
  if [[ -f "$STATE_FILE" ]]; then
    rm -f "${STATE_FILE:?}"
    RECOVERED_ANY=1
  fi
}
