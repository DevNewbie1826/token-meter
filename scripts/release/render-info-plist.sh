#!/bin/bash
# Render the app bundle Info.plist from the template, the single version file
# (Packaging/version.txt) and the full release commit.
#
# Usage: render-info-plist.sh <template> <version-file> <commit> <out>
# The output path is written atomically. Placeholders left unresolved fail.
set -euo pipefail

die() { printf '[render-info-plist] FAIL: %s\n' "$*" >&2; exit 1; }

if [[ $# -ne 4 ]]; then
  die "usage: $0 <template> <version-file> <commit> <out>"
fi

TEMPLATE="$1"
VERSION_FILE="$2"
COMMIT="$3"
OUT="$4"

[[ -f "$TEMPLATE" ]] || die "Info.plist template is missing: $TEMPLATE"
[[ -f "$VERSION_FILE" ]] || die "version file is missing: $VERSION_FILE"

VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
[[ -n "$VERSION" ]] || die "version file is empty: $VERSION_FILE"
if [[ ! "$VERSION" =~ ^[0-9]+(\.[0-9]+)*([-+][0-9A-Za-z.-]+)?$ ]]; then
  die "invalid version '$VERSION' in $VERSION_FILE"
fi
if [[ ! "$COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
  die "invalid commit '$COMMIT' (expected full 40-character lowercase git commit)"
fi

mkdir -p "$(dirname "$OUT")"
TMP_OUT="${OUT}.tmp.$$"
cleanup() {
  if [[ -n "${TMP_OUT:-}" && -e "$TMP_OUT" ]]; then
    rm -f "${TMP_OUT:?}"
  fi
}
trap cleanup EXIT

sed -e "s|__TOKEN_METER_VERSION__|${VERSION}|g" \
    -e "s|__TOKEN_METER_COMMIT__|${COMMIT}|g" \
    "$TEMPLATE" > "$TMP_OUT"

if grep -q '__TOKEN_METER_' "$TMP_OUT"; then
  die "unresolved placeholders remain in $TEMPLATE"
fi
if ! grep -q "<string>${VERSION}</string>" "$TMP_OUT"; then
  die "version placeholder was not replaced in $TEMPLATE"
fi
if ! grep -q "<string>${COMMIT}</string>" "$TMP_OUT"; then
  die "commit placeholder was not replaced in $TEMPLATE"
fi

mv "$TMP_OUT" "$OUT"
TMP_OUT=""
printf '[render-info-plist] version=%s commit=%s -> %s\n' "$VERSION" "$COMMIT" "$OUT"
