# Provider catalog

Token Meter ships the reviewed implementations listed in `src/providers/index.ts`:
`alibaba-token-plan`, `anthropic`, `cursor`, `github-copilot`,
`google-antigravity`, `kimi-code`, `minimax-code`, `openai-codex`, `opencode-go`,
`synthetic`, `thefarmer`, `umans`, `xai-oauth`, and `zai`. Source discovery is
pinned to OMP `d720e81fb747132f0b6c6c0f44eafc887552ec7f`, not a moving branch;
copied upstream usage readers keep their own pin in `upstream/pin.json`. The
scanner reads TypeScript source and Git metadata only; it never imports or
executes OMP. The checkout must be clean at that exact revision, and missing
any reviewed OMP provider fails synchronization in either mode.

Two providers are app-owned code maintained in this repository, not upstream
copies: `src/providers/thefarmer.ts` was written here, and
`src/providers/google-antigravity.ts` was hand-ported from oh-my-pi at an older
release and is now our own (oh-my-pi no longer ships it, so it is not in
`UPSTREAM_PROVIDERS` or `upstream/copies/`). Fixes to either belong here;
`bun scripts/sync-upstream.ts --verify` covers only the unchanged copies listed
in `upstream/pin.json`.

Each provider's facts live in exactly one place: the `providerDefinition`
exported by its file under `src/providers/`. The one list of providers is
`src/providers/index.ts` (`PROVIDER_DEFINITIONS`). The registry and CLI derive
everything from that list; no provider count is written by hand.

Generate the shipped capability JSON from the provider files:

```sh
cd bridge
bun run generate:providers
```

That one command writes `../Sources/TokenMeterCore/Resources/provider-capabilities.json`.
A bridge test fails when the file is stale. To refresh source discovery from an
absolute OMP checkout at the pin:

```sh
bun scripts/sync-omp-registry.ts --checkout /absolute/path/to/oh-my-pi
bun scripts/sync-omp-registry.ts --checkout /absolute/path/to/oh-my-pi --discovery
```

`OMP_CHECKOUT` can supply the checkout instead of `--checkout`. Each invocation
writes exactly one selected output; `--out /path/to/output.json` overrides it.

| Output | Purpose | Version |
| --- | --- | --- |
| `../Sources/TokenMeterCore/Resources/provider-capabilities.json` (default) | Strict shipped capabilities for every reviewed implementation | Registry 1.2.0 |
| `generated/provider-discovery.json` (`--discovery`) | Pending source discoveries, not shipped or registered | Discovery 1.0.0 |

Pending discovery currently contains `cline-pass`, `devin`, and `muse-code`.
Each entry has only `id`, `adapterSourcePath`, and
`reviewStatus: "pendingCapabilityReview"`. Unknown future discoveries stay in
that report, not the app, provider listing, or connector/auth registration.
No model catalog, credentials, authentication promises, or support tier is
inferred from discovery. The shipped manifest rejects pending-review fields.

The wire protocol remains independently versioned at **1.3.0**. Registry 1.2.0
has not been bumped for a source pin or metadata correction. Existing provider
port-history SHAs describe implementation origins, not current discovery
provenance, and are intentionally preserved. Support tiers, authorization bases,
polling labels, and the app's refresh of every registered provider are unchanged.

`declaredUnit` is one common unit, or `unknown` when amounts are mixed or
unspecified. Actual usage windows retain independent units and amounts:

- Anthropic: percent quotas and USD monthly extra usage.
- Cursor: USD, requests, or percent, including used-only amounts.
- Google Antigravity: percent quotas or remaining-only amounts with unknown unit.
- Synthetic: request and USD windows.
- Z.ai: token, request, and genuine credit windows.

Declared windows are descriptive, not an exhaustive restriction on dynamic
provider windows. No aggregate or conversion is invented from this metadata.

## Verification

```sh
bun test test/registry-sync.test.ts test/registry-local.test.ts test/dispatch-registration.test.ts test/provider-facts.test.ts
bun run typecheck
bun run build
build/token-meter-bridge providers --format json
cd ..
swift test --filter ProviderManagementTests
```

The registry tests cover published/pending separation, unknown future discovery,
source-only scanning, missing reviewed providers, schema closedness, deterministic
bytes, and the generated file freshness. Neither discovery nor verification
needs user credentials or authenticated external services.
