/**
 * Generates the one shipped provider-capability JSON from the provider
 * definition files and their one list.
 *
 *   cd bridge && bun run generate:providers
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { OMP_PROVIDER_IDS, REGISTRY_VERSION, listProviderCapabilities } from "../src/registry";
import { OMP_PINNED_SHA, buildCapabilityManifest } from "./sync-omp-registry";

export const GENERATED_CAPABILITIES_PATH = resolve(
  import.meta.dir,
  "../../Sources/TokenMeterCore/Resources/provider-capabilities.json",
);

export function renderProviderManifest(): string {
  const manifest = buildCapabilityManifest({
    discovered: OMP_PROVIDER_IDS.map(id => ({ id, adapterSourcePath: id })),
    headSha: OMP_PINNED_SHA,
  });
  return `${JSON.stringify(manifest, null, "\t")}\n`;
}

if (import.meta.main) {
  const manifest = renderProviderManifest();
  writeFileSync(GENERATED_CAPABILITIES_PATH, manifest);
  console.log(`generated ${listProviderCapabilities().length} providers (registry ${REGISTRY_VERSION}) to ${GENERATED_CAPABILITIES_PATH}`);
}
