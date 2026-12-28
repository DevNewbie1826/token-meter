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

  STAGE_ROOT="$APP_FOLDER/.token-meter-stage"
  SWAP_OLD_ROOT="$APP_FOLDER/.token-meter-swap-old"
  BACKUP_ROOT="$APP_FOLDER/.token-meter-previous"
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

# True when two bundle folders hold the same entries, symlink targets, file
# contents and execute bits. Used to notice that the requested bundle is already installed.
bundles_identical() {
  python3 - "$1" "$2" <<'PY'
import hashlib, os, sys

def tree(root):
    entries = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        for name in dirnames + filenames:
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            if os.path.islink(path):
                entries.append(("L", rel, os.readlink(path)))
            elif os.path.isdir(path):
                entries.append(("D", rel))
            else:
                digest = hashlib.sha256()
                with open(path, "rb") as handle:
                    for chunk in iter(lambda: handle.read(65536), b""):
                        digest.update(chunk)
                entries.append(("F", rel, digest.hexdigest(), os.stat(path).st_mode & 0o111))
    entries.sort()
    return entries

sys.exit(0 if tree(sys.argv[1]) == tree(sys.argv[2]) else 1)
PY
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

# Copy a bundle into the stage folder and verify its signature. A failure
# before any move removes the stage folder so nothing is left behind.
stage_bundle() {
  local source="$1"
  mkdir -p "$STAGE_ROOT"
  if ! copy_bundle "$source" "$STAGE_ROOT/$APP_NAME"; then
    rm -rf "${STAGE_ROOT:?}"
    swap_die "could not copy $source into $STAGE_ROOT"
  fi
  if ! verify_bundle_integrity "$STAGE_ROOT/$APP_NAME"; then
    rm -rf "${STAGE_ROOT:?}"
    exit 1
  fi
}

# Refuse to touch anything while a process runs from the installed app, even
# before recovering an interrupted earlier operation. That operation may have
# left the installed app in the swap folder. Every executable file is asked
# about, the helper in Resources too, so a damaged Info.plist hides nothing.
assert_installed_app_not_running() {
  local bundle folder executables executable output status
  for bundle in "$CURRENT_APP" "$SWAP_OLD_APP"; do
    [[ -e "$bundle" ]] || continue
    folder="$(cd "$bundle" && pwd -P)" \
      || swap_die "cannot check whether TokenMeter is running: cannot open $bundle"
    executables="$(find -L "$folder" -type f '(' -perm -100 -o -perm -010 -o -perm -001 ')')" \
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

# Keep the displaced app as the previous one. Until the last move it is still in
# the swap folder, so an interruption here loses nothing.
keep_displaced_app() {
  rm -rf "${BACKUP_ROOT:?}"
  mkdir -p "$BACKUP_ROOT"
  mv "$SWAP_OLD_APP" "$BACKUP_APP"
  rm -rf "${SWAP_OLD_ROOT:?}"
}

describe_app() {
  if [[ -d "$1" ]]; then
    printf 'version=%s commit=%s' "$(release_field "$1" version)" "$(release_field "$1" commit)"
  else
    printf 'none'
  fi
}

# Leftover folders mean that an earlier run was interrupted. Put them in order
# and end with exit code 3: whether that run had already done what is asked for
# now cannot be known, so the person decides.
stop_after_interrupted_run() {
  [[ -d "$STAGE_ROOT" || -d "$SWAP_OLD_ROOT" ]] || return 0
  if [[ -d "$SWAP_OLD_APP" ]]; then
    if [[ -d "$CURRENT_APP" ]]; then
      keep_displaced_app
    else
      mv "$SWAP_OLD_APP" "$CURRENT_APP"
    fi
  fi
  rm -rf "${STAGE_ROOT:?}"
  rm -rf "${SWAP_OLD_ROOT:?}"
  swap_log "an interrupted run was put in order; nothing else was changed"
  swap_log "installed: $(describe_app "$CURRENT_APP")"
  swap_log "kept: $(describe_app "$BACKUP_APP")"
  swap_log "run again if you still want to install or return"
  exit 3
}
