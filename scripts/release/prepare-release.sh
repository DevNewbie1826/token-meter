#!/bin/bash
# Prepared manual release step: create an annotated version tag and a release
# notes file. By default it only previews; nothing is created until --apply.
# It is intentionally NOT called by scripts/build-all.sh and never pushes.
#
# Usage: prepare-release.sh [--apply] [--notes-out <path>]
# Default notes path when applying: .omo/releases/<tag>.md
set -euo pipefail

die() { printf '[prepare-release] FAIL: %s\n' "$*" >&2; exit 1; }
log() { printf '[prepare-release] %s\n' "$*"; }

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

APPLY=0
NOTES_OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --notes-out)
      [[ $# -ge 2 ]] || die "--notes-out needs a path"
      NOTES_OUT="$2"; shift 2 ;;
    *) die "unknown argument: $1 (usage: $0 [--apply] [--notes-out <path>])" ;;
  esac
done

command -v git >/dev/null 2>&1 || die "git is required"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git work tree: $ROOT"

VERSION_FILE="$ROOT/Packaging/version.txt"
[[ -f "$VERSION_FILE" ]] || die "version file is missing: $VERSION_FILE"
VERSION="$(tr -d '\r\n' < "$VERSION_FILE")"
[[ -n "$VERSION" ]] || die "version file is empty: $VERSION_FILE"
TAG="v$VERSION"
COMMIT="$(git rev-parse HEAD)"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "could not read the full HEAD commit"

if [[ -z "$NOTES_OUT" ]]; then
  NOTES_OUT="$ROOT/.omo/releases/$TAG.md"
fi

PREVIOUS_TAG="$(git describe --tags --abbrev=0 --match 'v[0-9]*' 2>/dev/null || true)"
if [[ -n "$PREVIOUS_TAG" ]]; then
  RANGE="$PREVIOUS_TAG..HEAD"
  RANGE_LABEL="changes since $PREVIOUS_TAG"
else
  RANGE="HEAD"
  RANGE_LABEL="changes (no previous version tag)"
fi

NOTES="$(mktemp "${TMPDIR:-/tmp}/token-meter-release-notes.XXXXXX")"
cleanup() {
  if [[ -n "${NOTES:-}" && -f "$NOTES" ]]; then
    rm -f "${NOTES:?}"
  fi
}
trap cleanup EXIT

{
  printf '# Token Meter %s\n\n' "$TAG"
  printf -- '- Version: %s\n' "$VERSION"
  printf -- '- Commit: %s\n' "$COMMIT"
  printf -- '- Date: %s\n\n' "$(git show -s --format=%cs HEAD)"
  printf '## %s\n\n' "$RANGE_LABEL"
  if [[ -n "$PREVIOUS_TAG" ]]; then
    git log --no-merges --pretty=format:'- %h %s' "$RANGE"
  else
    git log --no-merges --pretty=format:'- %h %s' HEAD
  fi
  printf '\n'
} > "$NOTES"

if [[ "$APPLY" -eq 0 ]]; then
  printf '[prepare-release] PREVIEW ONLY (nothing written, no tag created)\n'
  printf '[prepare-release] tag: %s -> %s\n' "$TAG" "$COMMIT"
  printf '[prepare-release] notes path: %s\n' "$NOTES_OUT"
  printf '%s\n' '--- release notes preview ---'
  cat "$NOTES"
  printf '%s\n' '--- end preview ---'
  printf '[prepare-release] run again with --apply to create the tag and notes file\n'
  exit 0
fi

if [[ -n "$(git status --porcelain)" ]]; then
  die "working tree is not clean; commit or stash changes before tagging"
fi
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
  die "tag already exists: $TAG"
fi
if [[ -e "$NOTES_OUT" ]]; then
  die "release notes file already exists: $NOTES_OUT"
fi

mkdir -p "$(dirname "$NOTES_OUT")"
cp "$NOTES" "$NOTES_OUT"
git tag -a "$TAG" -m "Token Meter $TAG ($COMMIT)"
log "created annotated tag $TAG at $COMMIT"
log "wrote release notes: $NOTES_OUT"
log "prepared manual publish commands (not run by this script):"
log "  git push origin $TAG"
log "  gh release create $TAG --title 'Token Meter $TAG' --notes-file '$NOTES_OUT'"
