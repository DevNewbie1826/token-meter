/**
 * The single shape of one provider's facts. Every provider file in this
 * directory exports one `providerDefinition`; index.ts holds the one ordered
 * list, and registry.ts derives every capability table from that list.
 */
import type { ProviderCapability } from "../registry";

export type ProviderDefinition = ProviderCapability & {
  /** True for reviewed oh-my-pi ports; false for app-owned providers. */
  readonly ompDerived: boolean;
};
