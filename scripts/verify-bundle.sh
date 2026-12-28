#!/bin/bash
set -u

# Verify the assembled app without requiring Bun, OMP, or any other build tool.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="${TOKEN_METER_BUNDLE_ROOT:-.omo/build/TokenMeter.app}"
APP_BINARY="$ROOT/Contents/MacOS/TokenMeter"
BRIDGE_BINARY="$ROOT/Contents/Resources/token-meter-bridge"
PLIST="$ROOT/Contents/Info.plist"
NOTICES="$ROOT/Contents/Resources/THIRD_PARTY_NOTICES.md"
FAILURES=0

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  FAILURES=$((FAILURES + 1))
}

check_file() {
  local path="$1"
  local label="$2"
  if [[ ! -f "$path" ]]; then
    fail "$label is missing: $path"
  elif [[ ! -x "$path" ]]; then
    fail "$label is not executable: $path"
  else
    printf 'PASS: %s exists and is executable\n' "$label"
  fi
}

plist_value() {
  python3 - "$PLIST" "$1" <<'PY'
import plistlib, sys
try:
    with open(sys.argv[1], "rb") as handle:
        data = plistlib.load(handle)
except Exception:
    print("")
    raise SystemExit(0)
value = data.get(sys.argv[2], "")
if isinstance(value, bool):
    print("true" if value else "false")
elif value is None:
    print("")
else:
    print(value)
PY
}

printf 'Verifying bundle: %s\n' "$ROOT"
check_file "$APP_BINARY" "TokenMeter app executable"
check_file "$BRIDGE_BINARY" "embedded token-meter-bridge"

VERSION_FILE="$REPO_ROOT/Packaging/version.txt"
EXPECTED_VERSION=""
if [[ -f "$VERSION_FILE" ]]; then
  EXPECTED_VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
else
  fail "single version source is missing: $VERSION_FILE"
fi

if [[ ! -f "$PLIST" ]]; then
  fail "Info.plist is missing: $PLIST"
else
  if ! plist_value LSUIElement | grep -Eq '^(true|YES|1)$'; then
    fail "Info.plist must declare LSUIElement=true for menu-bar-only metadata"
  else
    printf 'PASS: Info.plist declares LSUIElement=true\n'
  fi
  if ! plist_value CFBundlePackageType | grep -Eq '^APPL$'; then
    fail "Info.plist must declare CFBundlePackageType=APPL"
  else
    printf 'PASS: Info.plist declares an application package\n'
  fi

  BUNDLE_VERSION="$(plist_value CFBundleShortVersionString)"
  BUNDLE_BUILD="$(plist_value CFBundleVersion)"
  if [[ -z "$BUNDLE_VERSION" ]]; then
    fail "Info.plist is missing CFBundleShortVersionString"
  elif [[ "$BUNDLE_VERSION" == *__TOKEN_METER_* ]]; then
    fail "Info.plist version placeholder was not rendered: $BUNDLE_VERSION"
  elif [[ -n "$EXPECTED_VERSION" && "$BUNDLE_VERSION" != "$EXPECTED_VERSION" ]]; then
    fail "Info.plist CFBundleShortVersionString '$BUNDLE_VERSION' does not match Packaging/version.txt '$EXPECTED_VERSION'"
  else
    printf 'PASS: Info.plist carries version %s\n' "$BUNDLE_VERSION"
  fi
  if [[ -z "$BUNDLE_BUILD" ]]; then
    fail "Info.plist is missing CFBundleVersion"
  elif [[ -n "$EXPECTED_VERSION" && "$BUNDLE_BUILD" != "$EXPECTED_VERSION" ]]; then
    fail "Info.plist CFBundleVersion '$BUNDLE_BUILD' does not match Packaging/version.txt '$EXPECTED_VERSION'"
  else
    printf 'PASS: Info.plist carries build version %s\n' "$BUNDLE_BUILD"
  fi

  BUNDLE_COMMIT="$(plist_value TokenMeterCommit)"
  EXPECTED_COMMIT="${TOKEN_METER_EXPECTED_COMMIT:-}"
  if [[ -z "$EXPECTED_COMMIT" ]] && command -v git >/dev/null 2>&1; then
    EXPECTED_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  fi
  if [[ -z "$BUNDLE_COMMIT" ]]; then
    fail "Info.plist is missing TokenMeterCommit"
  elif [[ "$BUNDLE_COMMIT" == *__TOKEN_METER_* ]]; then
    fail "Info.plist commit placeholder was not rendered: $BUNDLE_COMMIT"
  elif [[ ! "$BUNDLE_COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
    fail "Info.plist TokenMeterCommit is not a full 40-character commit: $BUNDLE_COMMIT"
  elif [[ -n "$EXPECTED_COMMIT" && "$BUNDLE_COMMIT" != "$EXPECTED_COMMIT" ]]; then
    fail "Info.plist TokenMeterCommit '$BUNDLE_COMMIT' does not match expected full commit '$EXPECTED_COMMIT'"
  else
    printf 'PASS: Info.plist carries full commit %s\n' "$BUNDLE_COMMIT"
  fi
fi

# The bundle must carry the repository notice file.
ROOT_NOTICES="$REPO_ROOT/THIRD_PARTY_NOTICES.md"
if [[ ! -f "$ROOT_NOTICES" ]]; then
  fail "THIRD_PARTY_NOTICES.md is missing from the repository root: $ROOT_NOTICES"
elif [[ ! -s "$ROOT_NOTICES" ]]; then
  fail "THIRD_PARTY_NOTICES.md is empty at the repository root: $ROOT_NOTICES"
elif [[ ! -f "$NOTICES" ]]; then
  fail "bundle is missing THIRD_PARTY_NOTICES.md: $NOTICES"
elif [[ ! -s "$NOTICES" ]]; then
  fail "bundle THIRD_PARTY_NOTICES.md is empty: $NOTICES"
elif ! cmp -s "$ROOT_NOTICES" "$NOTICES"; then
  fail "bundle THIRD_PARTY_NOTICES.md differs from the repository root copy"
else
  printf 'PASS: bundle carries THIRD_PARTY_NOTICES.md from the repository root\n'
fi

# Inspect actual linked dependencies. A self-contained compiled helper may
# contain implementation strings naming its compiler/runtime; those strings
# are not an external executable dependency.
for artifact in "$APP_BINARY" "$BRIDGE_BINARY"; do
  [[ -f "$artifact" ]] || continue
  if ! file "$artifact" | grep -q 'Mach-O'; then
    fail "shipped executable is not Mach-O: $artifact"
    continue
  fi
  if otool -L "$artifact" | tail -n +2 | grep -Eiq '(^|[/[:space:]])(bun|omp)([/[:space:]]|$)|node_modules/(bun|omp)|/opt/homebrew/(bin|lib)/(bun|omp)|/usr/local/(bin|lib)/(bun|omp)'; then
    fail "external OMP/Bun runtime linkage found in $artifact"
  fi
done
printf 'PASS: shipped executables have no external OMP/Bun runtime linkage\n'

if [[ -f "$APP_BINARY" ]] && strings "$APP_BINARY" | grep -Fq 'TOKEN_METER_QA_'; then
  fail "release app contains QA environment controls"
else
  printf 'PASS: release app contains no QA environment controls\n'
fi

if [[ -e "$ROOT/Contents/Resources/token-meter-qa-bridge" ]]; then
  fail "release bundle contains the test-only QA bridge"
fi
if [[ -f "$BRIDGE_BINARY" ]] && strings "$BRIDGE_BINARY" | grep -Fq 'TOKEN_METER_QA_SCENARIO'; then
  fail "release bridge includes the offline QA entry"
else
  printf 'PASS: release bridge excludes offline QA entry\n'
fi

# Signature: must verify strictly and carry a fixed certificate requirement,
# never an ad-hoc cdhash requirement.
if ! command -v codesign >/dev/null 2>&1; then
  fail "codesign is required to verify the bundle signature"
else
  if ! codesign --verify --deep --strict "$ROOT" >/dev/null 2>&1; then
    fail "bundle code signature invalid"
  else
    printf 'PASS: bundle code signature verifies strictly\n'
  fi
  REQUIREMENT_OUTPUT="$(codesign -d -r- "$ROOT" 2>&1 || true)"
  DESIGNATED_REQUIREMENT="$(printf '%s\n' "$REQUIREMENT_OUTPUT" | sed -n 's/^designated => //p' | head -n 1)"
  BUNDLE_IDENTIFIER="$(plist_value CFBundleIdentifier)"
  if [[ -z "$DESIGNATED_REQUIREMENT" ]]; then
    fail "bundle has no designated requirement"
  elif printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -q 'cdhash'; then
    fail "bundle has an ad-hoc signing requirement (cdhash): $DESIGNATED_REQUIREMENT"
  elif ! printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -Eq 'certificate (leaf|root)'; then
    fail "bundle designated requirement does not pin a certificate leaf or root: $DESIGNATED_REQUIREMENT"
  elif ! printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -Eq 'H"[0-9A-Fa-f]{40}"'; then
    fail "bundle designated requirement does not pin a certificate hash: $DESIGNATED_REQUIREMENT"
  elif [[ -n "$BUNDLE_IDENTIFIER" ]] && ! printf '%s\n' "$DESIGNATED_REQUIREMENT" | grep -Fq "identifier \"$BUNDLE_IDENTIFIER\""; then
    fail "bundle designated requirement does not carry identifier $BUNDLE_IDENTIFIER: $DESIGNATED_REQUIREMENT"
  else
    printf 'PASS: fixed signing identity requirement: %s\n' "$DESIGNATED_REQUIREMENT"
  fi
fi

# The packaged provider registry resource (provider-capabilities.json) must
# ship inside the Swift resource bundle, carry the locked registry version,
# and agree with the bundled bridge's own `providers --format json` listing
# on every provider id and auth-method surface.
REGISTRY_VERSION_EXPECTED="1.2.0"
REGISTRY_BUNDLE="$ROOT/Contents/Resources/token-meter_TokenMeterCore.bundle"
REGISTRY_RESOURCE=""
if [[ -d "$REGISTRY_BUNDLE" ]]; then
  REGISTRY_RESOURCE="$(find "$REGISTRY_BUNDLE" -name provider-capabilities.json -type f 2>/dev/null)"
fi
if [[ -z "$REGISTRY_RESOURCE" ]]; then
  fail "packaged provider registry resource (provider-capabilities.json) is missing from the bundle"
elif [[ "$REGISTRY_RESOURCE" == *$'\n'* ]]; then
  fail "more than one provider-capabilities.json in the bundle"
elif [[ ! -x "$BRIDGE_BINARY" ]]; then
  fail "cannot cross-check the registry resource: bundled bridge helper is unavailable"
else
  VERIFY_TMP="$(mktemp -d)"
  if python3 - "$BRIDGE_BINARY" "$REGISTRY_RESOURCE" "$REGISTRY_VERSION_EXPECTED" <<'PY'
import json, subprocess, sys
bridge_binary, resource_path, expected_version = sys.argv[1], sys.argv[2], sys.argv[3]
run = subprocess.run([bridge_binary, "providers", "--format", "json"], capture_output=True, text=True, check=False)
assert run.returncode == 0, run.stderr
listing = json.loads(run.stdout)
registry = json.load(open(resource_path))
assert listing["schemaVersion"] == expected_version, listing["schemaVersion"]
assert registry["schemaVersion"] == expected_version, registry["schemaVersion"]
ids = [p["id"] for p in listing["providers"]]
assert ids == [p["id"] for p in registry["providers"]] and len(ids) == len(set(ids)), ids
listing_methods = {p["id"]: p["authMethods"] for p in listing["providers"]}
registry_methods = {p["id"]: p["authMethods"] for p in registry["providers"]}
assert listing_methods == registry_methods, (listing_methods, registry_methods)
PY
  then
    printf 'PASS: packaged provider-capabilities.json ships registry %s and agrees with the bridge listing\n' "$REGISTRY_VERSION_EXPECTED"
  else
    fail "packaged registry resource and bridge listing disagree (expected registry version $REGISTRY_VERSION_EXPECTED)"
  fi
  rm -rf "${VERIFY_TMP:?}"
fi

# Evidence and process/log artifacts must never contain the known QA secret.
QA_SECRET="${TOKEN_METER_QA_SECRET:-token-meter-secret-sentinel-8e64f205}"
if [[ -n "$QA_SECRET" ]]; then
  while IFS= read -r -d '' artifact; do
    if grep -FIlq -- "$QA_SECRET" "$artifact" 2>/dev/null; then
      fail "QA secret found in evidence/process artifact: $artifact"
    fi
  done < <(find .omo/evidence -type f -print0 2>/dev/null)
fi
printf 'PASS: no known QA secret found in evidence/process artifacts\n'

if (( FAILURES > 0 )); then
  printf 'Bundle verification failed with %d issue(s).\n' "$FAILURES" >&2
  exit 1
fi
printf 'Bundle verification passed.\n'
