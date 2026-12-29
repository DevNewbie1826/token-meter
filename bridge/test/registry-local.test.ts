import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { APP_OWNED_PROVIDER_IDS, DECLARED_WINDOWS, OMP_PROVIDER_IDS, listProviderCapabilities } from "../src/registry";
import { buildCapabilityManifest, OMP_PINNED_SHA, OmpSyncError } from "../scripts/sync-omp-registry";

const ompIds = [
  "alibaba-token-plan", "anthropic", "cursor", "github-copilot",
  "kimi-code", "minimax-code", "openai-codex", "opencode-go",
  "synthetic", "umans", "xai-oauth", "zai",
] as const;
const discovered = ompIds.map((id) => ({ id, adapterSourcePath: `src/providers/${id}.ts` }));
const expectedIds = [...ompIds, "google-antigravity", "thefarmer" as const].sort();

describe("app-owned provider union", () => {
  test("Google Antigravity is app-owned and declares summary 5h windows alongside daily and weekly", () => {
    expect(OMP_PROVIDER_IDS).toEqual([...ompIds]);
    expect(APP_OWNED_PROVIDER_IDS).toEqual(["google-antigravity", "thefarmer"]);
    const provider = listProviderCapabilities().find(provider => provider.id === "google-antigravity");
    expect(provider?.declaredWindows).toEqual(["5h", "daily", "weekly"]);
    expect(provider?.supportTier).toBe("excluded");
    expect(provider?.pollingPolicy).toBe("notPolled");
    expect(provider?.authMethods).toEqual(["browser"]);
    expect(provider?.credentialKinds).toEqual(["oauth"]);
    expect(provider?.connectorTransport).toBe("builtin-google-antigravity");
  });

  test("declares mixed adapter amounts honestly without changing polling policy", () => {
    const providers = new Map(listProviderCapabilities().map(provider => [provider.id, provider]));
    for (const id of ["anthropic", "cursor", "google-antigravity", "synthetic", "zai"] as const) {
      expect(providers.get(id)?.declaredUnit).toBe("unknown");
      expect(providers.get(id)?.pollingPolicy).toBe("notPolled");
    }
    expect(providers.get("anthropic")?.declaredWindows).toEqual(["5h", "7d", "monthly"]);
  });

  test("includes TheFarmer app-owned facts when discovery contains only OMP providers", () => {
    // Given: discovery has no app-owned provider.
    const input = { discovered, headSha: OMP_PINNED_SHA };
    // When
    const manifest = buildCapabilityManifest(input);
    // Then
    expect(manifest.providers.map(({ id }) => id)).toEqual(expectedIds);
    expect(manifest.providers.find(({ id }) => id === "thefarmer")).toEqual({
      id: "thefarmer", displayName: "TheFarmer", supportTier: "bestEffort", connectorTransport: "builtin-thefarmer",
      authMethods: ["apiKey"], credentialKinds: ["apiKey"], productKind: "quota",
      sourceKind: "firstPartyApi", authorizationBasis: "apiKey", declaredUnit: "percent",
      declaredWindows: ["5h", "weekly"], pollingPolicy: "notPolled", loginFields: [],
    });
  });

  test("deduplicates and sorts TheFarmer when discovery also names it", () => {
    // Given
    const input = { discovered: [{ id: "thefarmer", adapterSourcePath: "src/thefarmer.ts" }, ...discovered].reverse(), headSha: OMP_PINNED_SHA };
    // When
    const manifest = buildCapabilityManifest(input);
    // Then
    expect(manifest.providers.map(({ id }) => id)).toEqual(expectedIds);
  });

  for (const missingId of ompIds) {
    test(`rejects discovery when existing OMP provider ${missingId} is absent`, () => {
      // Given
      const input = { discovered: discovered.filter(({ id }) => id !== missingId), headSha: OMP_PINNED_SHA };
      // When / Then
      expect(() => buildCapabilityManifest(input)).toThrow(new OmpSyncError(
        "lockedProviderMissing", `locked provider(s) missing from OMP checkout: ${missingId}`,
      ));
    });
  }

  test("declares three-hour windows when registry vocabulary is read", () => {
    // Given / When
    const windows = DECLARED_WINDOWS;
    // Then
    expect(windows).toEqual(["3h", "5h", "7d", "daily", "weekly", "monthly"]);
  });

  test("keeps provider counts out of the listing schema and keeps window vocabulary", () => {
    const source = readFileSync(new URL("../schemas/registry.schema.json", import.meta.url), "utf8");
    const schema = JSON.parse(source) as { $defs: Record<string, Record<string, unknown>> };
    const properties = (schema.$defs["providersListing"]?.["properties"] ?? {}) as Record<string, Record<string, unknown>>;
    const listing = properties["providers"];
    expect(listing).toBeDefined();
    expect(listing?.["minItems"]).toBeUndefined();
    expect(listing?.["maxItems"]).toBeUndefined();
    expect(schema.$defs["declaredWindow"]?.["enum"]).toEqual(["3h", "5h", "7d", "daily", "weekly", "monthly"]);
  });

  test("lists every locked provider when the public catalog is requested", () => {
    const providers = listProviderCapabilities();
    expect(providers.map(({ id }) => id)).toEqual(expectedIds);
    expect(new Set(providers.map(({ id }) => id)).size).toBe(expectedIds.length);
  });
});
