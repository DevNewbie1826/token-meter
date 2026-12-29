# Release scripts

All commands run from the repository root. Signing takes the signing identity
and keychain file only from caller environment variables; there is no default
identity, keychain or folder in the repository, and no ad-hoc signing
fallback. A missing variable fails clearly.

## 1. Build, sign and verify (H1, H2, H3)

```sh
TOKEN_METER_SIGN_IDENTITY='<identity>' \
TOKEN_METER_KEYCHAIN='<keychain-file>' \
  scripts/build-all.sh
```

The caller unlocks the keychain before running the build; `sign-bundle.sh`
only looks up the identity in the given keychain and signs. It never unlocks,
creates or deletes a keychain.

- One command builds the bridge helper and Swift release app, assembles
  `.omo/build/TokenMeter.app`, copies `THIRD_PARTY_NOTICES.md` from the
  repository root (fails clearly if absent), renders `Info.plist` from
  `Packaging/version.txt` and the full `git rev-parse HEAD` commit, signs with
  the given fixed identity, runs `scripts/verify-bundle.sh`, and smoke-tests
  the bundled helper.
- Version is defined in one place: `Packaging/version.txt`. The bundle
  `Info.plist` carries it as `CFBundleShortVersionString` / `CFBundleVersion`
  and the full commit as `TokenMeterCommit`.
- Default output leaves exactly one bundle: `.omo/build/TokenMeter.app`. QA
  twin assembly is opt-in with `TOKEN_METER_BUILD_QA=1` and is not part of the
  release build.
- `sign-bundle.sh` accepts only a designated requirement that pins the signing
  certificate's SHA-1 (printed as `certificate leaf` or `certificate root`) and
  rejects `cdhash`, ends with `codesign --verify --strict`, and prints the
  designated requirement.
- Two consecutive builds are checked with codesign's own requirement check:

```sh
scripts/release/compare-requirement.sh <build-1.app> <build-2.app>
```

`compare-requirement.sh` takes build 1's designated requirement and runs
`codesign --verify --strict -R "=<requirement>" <build-2.app>` (the leading
`=` makes codesign read the requirement text, not a file path).

## 2. Tag and release notes (H4, prepared, not executed by the build)

`prepare-release.sh` is a manual step. Without `--apply` it only previews:
nothing is written and no tag is created. With `--apply` it writes release
notes (default `.omo/releases/v<version>.md`) and creates an annotated tag
`v<version>` at `HEAD`; it never pushes.

```sh
scripts/release/prepare-release.sh
scripts/release/prepare-release.sh --apply
```

Publishing the tag and GitHub release stays a separate manual step.

## 3. Replace the app and roll back (H5, H6)

Both scripts take the app folder and data folder as parameters. The data
folder (accounts in `auth.json` and `ProviderAccounts`) is never modified; on
install and return runs its fingerprint is checked before and after (the
leftover-ordering path exits 3 before fingerprinting and touches nothing).
Every removed path uses `${VAR:?}`.
The old bundle is kept under `<app-folder>/.token-meter-previous`; a
run that finds leftovers of an interrupted one only puts them in order, says
which version is installed and which is kept, and ends with exit code 3; run it
again if you still want to install or return. A return swaps the two versions,
so a second complete return goes back to the newer one. Both scripts
first check every executable file of the installed app with `lsof`, also when an
interrupted run left that app in the swap folder: if TokenMeter is
running from one, they stop before changing anything and ask you to quit it.
A failed copy or signature check of the staged copy removes the stage folder
and leaves the installed app untouched. Installing the bundle that is already
in place leaves the installed app and the kept previous bundle unchanged.

```sh
scripts/release/install-app.sh \
  --bundle <new.app> \
  --app-folder <app-folder> \
  --data-dir <data-folder>

scripts/release/rollback-app.sh \
  --app-folder <app-folder> \
  --data-dir <data-folder>
```
