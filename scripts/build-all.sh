#!/bin/bash
# Assemble and sign TokenMeter.app with a fixed self-made code-signing
# identity stored in an explicit keychain file.
#
# One command from a clean checkout to a signed app bundle:
#   TOKEN_METER_SIGN_IDENTITY='<identity>' \
#   TOKEN_METER_KEYCHAIN='<keychain-file>' \
#   scripts/build-all.sh
#
# Produces .omo/build/TokenMeter.app with:
#   Contents/MacOS/TokenMeter                 - swift build -c release executable
#   Contents/Resources/token-meter-bridge     - bun --compile helper
#   Contents/Resources/THIRD_PARTY_NOTICES.md - repository root notice
#   Contents/Resources/token-meter_TokenMeterCore.bundle/
#   Contents/Info.plist                       - rendered from Packaging/Info.plist
#                                                + Packaging/version.txt + full commit
#
# The bundle contract is scripts/verify-bundle.sh. No ad-hoc signing fallback
# exists. By default exactly one .app bundle is left in .omo/build. The QA twin
# is opt-in with TOKEN_METER_BUILD_QA=1 (not part of the release build).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUILD_DIR="$ROOT/.omo/build"
APP_DIR="$BUILD_DIR/TokenMeter.app"
APP_BIN="$APP_DIR/Contents/MacOS/TokenMeter"
BRIDGE_BIN="$APP_DIR/Contents/Resources/token-meter-bridge"
REGISTRY_BUNDLE=".build/release/token-meter_TokenMeterCore.bundle"
QA_APP_DIR="$BUILD_DIR/TokenMeterQA.app"
QA_APP_BIN="$QA_APP_DIR/Contents/MacOS/TokenMeter"
QA_BUILD_PATH="$ROOT/.omo/qa-swift-build"
QA_REGISTRY_BUNDLE="$QA_BUILD_PATH/release/token-meter_TokenMeterCore.bundle"
VERSION_FILE="$ROOT/Packaging/version.txt"
TMP="$BUILD_DIR/build-all.tmp"

log() { printf '[build-all] %s\n' "$*"; }
die() { printf '[build-all] FAIL: %s\n' "$*" >&2; exit 1; }
# Where the file lies inside the bundle depends on SwiftPM's build system.
require_one_registry() {
  local count
  count="$({ find "$1/" -name provider-capabilities.json -type f 2>/dev/null || true; } | wc -l | tr -d ' ')"
  [[ "$count" == "1" ]] || die "expected exactly one provider-capabilities.json in $1, found $count"
}

# Fail before doing any build work when the bundle prerequisites are absent.
[[ -f "$VERSION_FILE" ]] || die "version file is missing: $VERSION_FILE"
VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
[[ -n "$VERSION" ]] || die "version file is empty: $VERSION_FILE"
if [[ ! -f "$ROOT/THIRD_PARTY_NOTICES.md" ]]; then
  die "THIRD_PARTY_NOTICES.md is missing from the repository root ($ROOT); the bundle must carry it"
fi
[[ -s "$ROOT/THIRD_PARTY_NOTICES.md" ]] || die "THIRD_PARTY_NOTICES.md is empty at repository root"
command -v git >/dev/null 2>&1 || die "git is required to record the full release commit"
COMMIT="$(git rev-parse HEAD)"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "could not read the full commit from git"
# Validates TOKEN_METER_SIGN_IDENTITY / TOKEN_METER_KEYCHAIN and refuses ad-hoc.
"$ROOT/scripts/release/sign-bundle.sh" --check-only

mkdir -p "$BUILD_DIR"
cleanup() {
  if [[ -n "${TMP:-}" && -e "$TMP" ]]; then
    rm -rf "${TMP:?}"
  fi
}
trap cleanup EXIT
rm -rf "${TMP:?}"
mkdir -p "$TMP"

# Never leave a stale app bundle behind: after a successful default build
# exactly one bundle (TokenMeter.app) remains in .omo/build.
rm -rf "${APP_DIR:?}"
rm -rf "${QA_APP_DIR:?}"

# ---------------------------------------------------------------- bridge ---
log "building bridge helper (bun --compile)"
rm -f bridge/build/token-meter-bridge
(cd bridge && bun run build) >/dev/null
[[ -x bridge/build/token-meter-bridge ]] || die "bridge helper did not build"

if [[ "${TOKEN_METER_BUILD_QA:-0}" == "1" ]]; then
  log "building separate offline QA bridge (not shipped in release)"
  (cd bridge && bun x tsc --noEmit -p qa/tsconfig.json)
  bun build --compile bridge/qa/provider-parity.ts --outfile "$TMP/token-meter-qa-bridge" >/dev/null
fi

# ----------------------------------------------------------------- swift ---
log "building Swift release executable"
swift build -c release -Xswiftc -warnings-as-errors >/dev/null
[[ -x .build/release/TokenMeterApp ]] || die "Swift release binary did not build"
[[ -d "$REGISTRY_BUNDLE" ]] || die "Swift registry resource bundle did not build: $REGISTRY_BUNDLE"
require_one_registry "$REGISTRY_BUNDLE"

if [[ "${TOKEN_METER_BUILD_QA:-0}" == "1" ]]; then
  log "building compile-time-isolated Swift QA executable"
  rm -rf "${QA_BUILD_PATH:?}"
  swift build --build-path "$QA_BUILD_PATH" -c release -Xswiftc -DTOKEN_METER_QA -Xswiftc -warnings-as-errors >/dev/null
  [[ -x "$QA_BUILD_PATH/release/TokenMeterApp" ]] || die "Swift QA binary did not build"
  require_one_registry "$QA_REGISTRY_BUNDLE"
fi

# ------------------------------------------------------------- assemble ----
log "assembling $APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"
cp .build/release/TokenMeterApp "$APP_BIN"
cp bridge/build/token-meter-bridge "$BRIDGE_BIN"
# The packaged capability registry rides inside the Swift resource bundle;
# TokenMeterCore resolves it at runtime through Bundle.module.
cp -R "$REGISTRY_BUNDLE" "$APP_DIR/Contents/Resources/"
cp "$ROOT/THIRD_PARTY_NOTICES.md" "$APP_DIR/Contents/Resources/THIRD_PARTY_NOTICES.md"
"$ROOT/scripts/release/render-info-plist.sh" \
  "$ROOT/Packaging/Info.plist" "$VERSION_FILE" "$COMMIT" "$APP_DIR/Contents/Info.plist"

if [[ "${TOKEN_METER_BUILD_QA:-0}" == "1" ]]; then
  log "assembling compile-time-isolated $QA_APP_DIR"
  mkdir -p "$QA_APP_DIR/Contents/MacOS" "$QA_APP_DIR/Contents/Resources"
  cp "$QA_BUILD_PATH/release/TokenMeterApp" "$QA_APP_BIN"
  cp bridge/build/token-meter-bridge "$QA_APP_DIR/Contents/Resources/token-meter-bridge"
  cp "$TMP/token-meter-qa-bridge" "$QA_APP_DIR/Contents/Resources/token-meter-qa-bridge"
  cp -R "$QA_REGISTRY_BUNDLE" "$QA_APP_DIR/Contents/Resources/"
  cp "$ROOT/THIRD_PARTY_NOTICES.md" "$QA_APP_DIR/Contents/Resources/THIRD_PARTY_NOTICES.md"
  "$ROOT/scripts/release/render-info-plist.sh" \
    "$ROOT/Packaging/Info.plist" "$VERSION_FILE" "$COMMIT" "$QA_APP_DIR/Contents/Info.plist"
fi

# ----------------------------------------------------------------- sign ----
log "signing bundle with fixed self-made identity (from parameter keychain)"
"$ROOT/scripts/release/sign-bundle.sh" "$APP_DIR"
if [[ "${TOKEN_METER_BUILD_QA:-0}" == "1" ]]; then
  log "signing QA bundle with fixed self-made identity (from parameter keychain)"
  "$ROOT/scripts/release/sign-bundle.sh" "$QA_APP_DIR"
fi

# --------------------------------------------------------------- verify ----
log "verifying bundle contract"
TOKEN_METER_BUNDLE_ROOT="$APP_DIR" TOKEN_METER_EXPECTED_COMMIT="$COMMIT" \
  "$ROOT/scripts/verify-bundle.sh"

# ----------------------------------------------------------- smoke test ----
# Exercise the exact helper shipped in the bundle.
log "smoke testing bundled helper"
"$BRIDGE_BIN" providers --format json > "$TMP/providers.json"

REQ='{"schemaVersion":"1.3.0","requestId":"00000000-0000-4000-8000-000000000001","operation":"fetchUsage","providerId":"fixture","connectorId":"fixture","accountRef":"00000000-0000-4000-8000-000000000002","requestedAtMs":1787011200000,"deadlineAtMs":1787011210000,"credential":{"kind":"bearer","secret":"demo"}}'
printf '%s' "$REQ" | "$BRIDGE_BIN" usage --stdin --fixture bridge/fixtures/quota.json > "$TMP/usage.json"

python3 - "$TMP/providers.json" "$TMP/usage.json" "$APP_DIR" <<'PY' || die "helper smoke contract failed"
import glob, json, os, sys
providers = json.load(open(sys.argv[1]))
ids = [p['id'] for p in providers['providers']]
assert providers['schemaVersion'] == '1.2.0', providers['schemaVersion']
assert len(ids) == len(set(ids)), ids
usage = json.load(open(sys.argv[2]))
assert usage['schemaVersion'] == '1.3.0', usage['schemaVersion']
assert usage['requestId'] == '00000000-0000-4000-8000-000000000001'
assert usage['status'] == 'ok', usage.get('status')
# registry resource smoke contract: the packaged Swift resource ships inside
# the app bundle, carries the same registry version as the bridge listing,
# and agrees with it on every provider's auth methods.
resources = glob.glob(os.path.join(sys.argv[3], 'Contents/Resources/**/provider-capabilities.json'), recursive=True)
assert len(resources) == 1, resources
registry = json.load(open(resources[0]))
assert registry['schemaVersion'] == providers['schemaVersion'], registry['schemaVersion']
assert ids == [p['id'] for p in registry['providers']], (ids, [p['id'] for p in registry['providers']])
listing_methods = {p['id']: p['authMethods'] for p in providers['providers']}
registry_methods = {p['id']: p['authMethods'] for p in registry['providers']}
assert listing_methods == registry_methods, (listing_methods, registry_methods)
PY

# ------------------------------------------------------------ one bundle ---
EXPECTED_BUNDLES=1
if [[ "${TOKEN_METER_BUILD_QA:-0}" == "1" ]]; then
  EXPECTED_BUNDLES=2
fi
BUNDLES="$(find "$BUILD_DIR" -maxdepth 1 -type d -name '*.app' -print | sort)"
BUNDLE_COUNT="$(printf '%s\n' "$BUNDLES" | grep -c '\.app$' || true)"
if [[ "$BUNDLE_COUNT" -ne "$EXPECTED_BUNDLES" ]]; then
  die "expected $EXPECTED_BUNDLES app bundle(s) in $BUILD_DIR, found $BUNDLE_COUNT: $(printf '%s' "$BUNDLES" | tr '\n' ' ')"
fi
if [[ ! -d "$APP_DIR" ]]; then
  die "expected release bundle is missing: $APP_DIR"
fi
if [[ "${TOKEN_METER_BUILD_QA:-0}" != "1" ]]; then
  log "exactly one app bundle left: $APP_DIR"
fi

log "assembled and signed with version=$VERSION commit=$COMMIT:"
find "$APP_DIR" -type f -exec ls -l {} + | awk '{print "[build-all]   " $5 " " $NF}'

log "PASS: bundle assembled at $APP_DIR"
if [[ "${TOKEN_METER_BUILD_QA:-0}" == "1" ]]; then
  log "PASS: compile-time-isolated QA bundle assembled at $QA_APP_DIR"
fi
