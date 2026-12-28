#!/bin/bash
# Sign an app bundle with a fixed code-signing identity stored in an explicit
# keychain file. Everything is a caller parameter; there is no default
# identity, keychain or folder, no stored secret, and never an ad-hoc
# fallback. This script only looks up the identity and signs; it never
# unlocks, creates or deletes a keychain.
#
# Usage: sign-bundle.sh --check-only
#        sign-bundle.sh <app-bundle>
# Required environment:
#   TOKEN_METER_SIGN_IDENTITY  certificate common name or SHA-1 identity
#   TOKEN_METER_KEYCHAIN       path to the keychain file holding the identity
set -euo pipefail

die() { printf '[sign-bundle] FAIL: %s\n' "$*" >&2; exit 1; }
log() { printf '[sign-bundle] %s\n' "$*"; }
to_lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

IDENTITY="${TOKEN_METER_SIGN_IDENTITY:-}"
KEYCHAIN="${TOKEN_METER_KEYCHAIN:-}"

if [[ -z "$IDENTITY" ]]; then
  die "TOKEN_METER_SIGN_IDENTITY is required: pass a fixed code-signing identity (common name or SHA-1); refusing ad-hoc signing"
fi
if [[ -z "$KEYCHAIN" ]]; then
  die "TOKEN_METER_KEYCHAIN is required: pass the keychain file holding the identity; refusing ad-hoc signing"
fi
[[ -f "$KEYCHAIN" ]] || die "signing keychain file does not exist: $KEYCHAIN"
command -v security >/dev/null 2>&1 || die "security tool is required to look up the signing identity"
command -v codesign >/dev/null 2>&1 || die "codesign tool is required"

# Find the identity and its certificate SHA-1 in the explicit keychain.
IDENTITIES="$(security find-identity -p codesigning "$KEYCHAIN" 2>/dev/null || true)"
CERT_SHA1=""
while IFS= read -r line; do
  hash="$(printf '%s\n' "$line" | grep -Eo '[0-9A-Fa-f]{40}' | head -n 1 || true)"
  [[ -n "$hash" ]] || continue
  if [[ "$IDENTITY" =~ ^[0-9A-Fa-f]{40}$ ]]; then
    if [[ "$(to_lower "$hash")" == "$(to_lower "$IDENTITY")" ]]; then
      CERT_SHA1="$hash"
      break
    fi
  elif printf '%s\n' "$line" | grep -Fq "\"$IDENTITY\""; then
    CERT_SHA1="$hash"
    break
  fi
done <<< "$IDENTITIES"

if [[ -z "$CERT_SHA1" ]]; then
  die "signing identity '$IDENTITY' not found in keychain '$KEYCHAIN' (use security find-identity -p codesigning \"$KEYCHAIN\" to list identities); refusing ad-hoc signing"
fi

if [[ "${1:-}" == "--check-only" ]]; then
  log "signing identity found in keychain: $IDENTITY"
  exit 0
fi

if [[ $# -ne 1 ]]; then
  die "usage: $0 --check-only | <app-bundle>"
fi
APP="$1"
[[ -d "$APP" ]] || die "app bundle is missing: $APP"
PLIST="$APP/Contents/Info.plist"
[[ -f "$PLIST" ]] || die "Info.plist is missing from bundle: $PLIST"

plist_value() {
  python3 - "$PLIST" "$1" <<'PY'
import plistlib, sys
with open(sys.argv[1], "rb") as handle:
    value = plistlib.load(handle).get(sys.argv[2], "")
print(value if isinstance(value, str) else "")
PY
}
BUNDLE_ID="$(plist_value CFBundleIdentifier)"
EXECUTABLE="$(plist_value CFBundleExecutable)"
[[ -n "$BUNDLE_ID" ]] || die "CFBundleIdentifier is missing from $PLIST"
[[ -n "$EXECUTABLE" ]] || die "CFBundleExecutable is missing from $PLIST"

APP_BIN="$APP/Contents/MacOS/$EXECUTABLE"
BRIDGE_BIN="$APP/Contents/Resources/token-meter-bridge"
QA_BRIDGE_BIN="$APP/Contents/Resources/token-meter-qa-bridge"
[[ -f "$APP_BIN" ]] || die "app executable is missing: $APP_BIN"

sign_path() {
  local path="$1"
  local identifier="$2"
  codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" \
    --identifier "$identifier" --timestamp=none "$path" >/dev/null
}

if [[ -f "$BRIDGE_BIN" ]]; then
  log "signing embedded bridge with fixed identity"
  sign_path "$BRIDGE_BIN" "${BUNDLE_ID}.bridge"
fi
if [[ -f "$QA_BRIDGE_BIN" ]]; then
  log "signing embedded QA bridge with fixed identity"
  sign_path "$QA_BRIDGE_BIN" "${BUNDLE_ID}.qa-bridge"
fi
log "signing app executable with fixed identity"
sign_path "$APP_BIN" "${BUNDLE_ID}.bin"
log "signing bundle with fixed identity"
sign_path "$APP" "$BUNDLE_ID"

REQUIREMENT_OUTPUT="$(codesign -d -r- "$APP" 2>&1 || true)"
DESIGNATED_REQUIREMENT="$(printf '%s\n' "$REQUIREMENT_OUTPUT" | sed -n 's/^designated => //p' | head -n 1)"
[[ -n "$DESIGNATED_REQUIREMENT" ]] || die "signed bundle has no designated requirement"

if printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -q 'cdhash'; then
  die "designated requirement is ad-hoc (cdhash): $DESIGNATED_REQUIREMENT"
fi
if ! printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -Eq 'certificate (leaf|root)'; then
  die "designated requirement does not pin a certificate leaf or root: $DESIGNATED_REQUIREMENT"
fi

REQUIREMENT_LOWER="$(to_lower "$DESIGNATED_REQUIREMENT")"
CERT_LOWER="$(to_lower "$CERT_SHA1")"
HASHES="$(printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -Eo 'H"[0-9A-Fa-f]{40}"' | sed 's/^H"//; s/"$//' | tr 'A-F' 'a-f' | sort -u || true)"
[[ -n "$HASHES" ]] || die "designated requirement does not pin a certificate hash: $DESIGNATED_REQUIREMENT"
while IFS= read -r hash; do
  [[ -n "$hash" ]] || continue
  if [[ "$hash" != "$CERT_LOWER" ]]; then
    die "designated requirement pins a different certificate hash ($hash, expected $CERT_LOWER): $DESIGNATED_REQUIREMENT"
  fi
done <<< "$HASHES"
if ! printf '%s\n' "$REQUIREMENT_LOWER" | grep -Fq "h\"$CERT_LOWER\""; then
  die "designated requirement does not name the signing certificate hash $CERT_SHA1: $DESIGNATED_REQUIREMENT"
fi

codesign --verify --strict "$APP" || die "bundle signature failed verification"
log "designated requirement: $DESIGNATED_REQUIREMENT"
log "signed and verified: $APP"
