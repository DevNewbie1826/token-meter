# Third-Party Notices

Portions of this repository are derived from
[oh-my-pi](https://github.com/can1357/oh-my-pi), which is distributed under
the MIT License. The complete oh-my-pi license text is reproduced verbatim
below.

## Unchanged copies from oh-my-pi

The quota readers under `bridge/upstream/copies/packages/ai/src/usage/` and
the files they import are byte-for-byte copies from oh-my-pi release v19.8.15
(commit `104132af441ab8eeff2c08f724d4a9b84228667e`), pinned by SHA-256 in
`bridge/upstream/pin.json`:

- `bridge/upstream/copies/packages/ai/src/usage.ts`
- `bridge/upstream/copies/packages/ai/src/usage/`: `alibaba-token-plan.ts`,
  `claude.ts`, `claude-api.ts`, `claude-reset.ts`, `cursor.ts`,
  `github-copilot.ts`, `kimi.ts`, `minimax-code.ts`, `openai-codex.ts`,
  `openai-codex-base-url.ts`, `openai-codex-reset.ts`, `opencode-go.ts`,
  `shared.ts`, `synthetic.ts`, `umans.ts`, `xai-oauth.ts`, `zai.ts`
- `bridge/upstream/copies/packages/ai/src/auth/usage-report.ts`
- `bridge/upstream/copies/packages/ai/src/providers/claude-code-fingerprint.ts`
- `bridge/upstream/copies/packages/ai/src/registry/oauth/`: `cursor.ts`,
  `kimi.ts`, `pkce.ts`, `xai-oauth.ts`
- `bridge/upstream/copies/packages/ai/src/utils/`:
  `alibaba-token-plan-cookie.ts`, `fetch-json.ts`, `retry-wait.ts`
- `bridge/upstream/copies/packages/ai/package.json`
- `bridge/upstream/copies/LICENSE` (the MIT text reproduced below)

The 12 upstream test files kept for comparison are byte copies under
`bridge/upstream/answers/` from the same release and pin. Three paths in the
copy tree (`packages/ai/src/utils.ts`, `packages/ai/src/error/index.ts`,
`packages/ai/src/error/classes.ts`) are symbolic links to
`bridge/upstream/shim.ts`, created by `bridge/scripts/sync-upstream.ts`; they
are not upstream file contents.

## Parts derived from oh-my-pi

The shipped catalog contains 14 providers: the 12 oh-my-pi-derived provider
modules listed below and the 2 app-owned providers noted at the end of this
section. The parts below are hand-ported or derived from oh-my-pi source code
at commits `8500092296621a6826b7136e840f8a59ea338958` (17.3.7) and
`d720e81fb747132f0b6c6c0f44eafc887552ec7f`; quota reading uses the v19.8.15
copies above.

- OAuth and authentication primitives ported from oh-my-pi:
  - `bridge/src/auth/device.ts`
  - `bridge/src/auth/loopback.ts`
  - `bridge/src/auth/open-browser.ts`
  - `bridge/src/auth/pkce.ts`
  - `bridge/src/auth/refresh.ts`
- Provider modules whose login, token refresh, key validation or credential
  wire contract are hand-ported or hand-translated from oh-my-pi. Their quota
  reading is delegated to the unchanged copies listed above; they are not
  hand-ported quota readers:
  - `bridge/src/providers/alibaba-token-plan.ts`
  - `bridge/src/providers/anthropic.ts`
  - `bridge/src/providers/cursor.ts`
  - `bridge/src/providers/github-copilot.ts`
  - `bridge/src/providers/kimi-code.ts`
  - `bridge/src/providers/minimax-code.ts`
  - `bridge/src/providers/openai-codex.ts`
  - `bridge/src/providers/opencode-go.ts`
  - `bridge/src/providers/synthetic.ts`
  - `bridge/src/providers/umans.ts`
  - `bridge/src/providers/xai-oauth.ts`
  - `bridge/src/providers/zai.ts`
- Capability metadata derived from oh-my-pi registry facts:
  - `bridge/src/registry.ts`
  - `bridge/generated/provider-discovery.json`
  - `Sources/TokenMeterCore/Resources/provider-capabilities.json`
  - the `providerDefinition` facts in the provider files listed above
- `bridge/upstream/shim.ts`: a small compatibility shim that implements the
  helper functions and catalog rules the unchanged copies import, following
  the oh-my-pi helpers at the pinned release (not itself an upstream copy)

`bridge/src/providers/thefarmer.ts` is app-owned and is not derived from
oh-my-pi. `bridge/src/providers/google-antigravity.ts` is maintained in this
repository as our own code: it was hand-ported from oh-my-pi at an older
release, oh-my-pi no longer ships it, and it is neither an unchanged upstream
copy nor synchronized from upstream. The sync tooling under `bridge/scripts/`
reads oh-my-pi source facts without importing or executing oh-my-pi code.

`bridge/scripts/sync-upstream.ts` copies the pinned release files and upstream
test answers into `bridge/upstream/` and records their hashes in
`bridge/upstream/pin.json`; it reads those files without executing upstream
code. The connection in `bridge/src/connectors/upstream.ts` and the test
harness under `bridge/upstream/entries/` are app-authored.

## oh-my-pi MIT License

MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
