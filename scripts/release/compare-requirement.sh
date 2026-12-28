#!/bin/bash
# Check that a second build satisfies the designated requirement of a first
# build using codesign's own requirement check (codesign --verify -R), not a
# text comparison. Used to prove consecutive builds share a fixed signing
# identity (H3).
#
# Usage: compare-requirement.sh <app-bundle-1> <app-bundle-2>
set -euo pipefail

die() { printf '[compare-requirement] FAIL: %s\n' "$*" >&2; exit 1; }

if [[ $# -ne 2 ]]; then
  die "usage: $0 <app-bundle-1> <app-bundle-2>"
fi
APP1="$1"
APP2="$2"
[[ -d "$APP1" ]] || die "app bundle is missing: $APP1"
[[ -d "$APP2" ]] || die "app bundle is missing: $APP2"
command -v codesign >/dev/null 2>&1 || die "codesign tool is required"

designated_requirement() {
  local app="$1"
  local output req
  output="$(codesign -d -r- "$app" 2>&1 || true)"
  req="$(printf '%s\n' "$output" | sed -n 's/^designated => //p' | head -n 1)"
  [[ -n "$req" ]] || die "no designated requirement on $app"
  printf '%s\n' "$req"
}

REQ1="$(designated_requirement "$APP1")"
if printf '%s\n' "$REQ1" | grep -q 'cdhash'; then
  die "build 1 designated requirement is ad-hoc (cdhash): $REQ1"
fi
if ! printf '%s\n' "$REQ1" | grep -Eq 'certificate (leaf|root)'; then
  die "build 1 designated requirement does not pin a certificate leaf or root: $REQ1"
fi
if ! printf '%s\n' "$REQ1" | grep -Eq 'H"[0-9A-Fa-f]{40}"'; then
  die "build 1 designated requirement does not pin a certificate hash: $REQ1"
fi

printf '[compare-requirement] build 1 designated requirement: %s\n' "$REQ1"
# Without the leading "=" codesign takes the text for the path of a file.
if ! codesign --verify --strict -R "=$REQ1" "$APP2"; then
  die "build 2 does not satisfy build 1's designated requirement"
fi
printf '[compare-requirement] PASS: build 2 satisfies build 1 designated requirement (codesign -R)\n'
