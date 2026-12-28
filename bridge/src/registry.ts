/**
 * Provider capability registry vocabulary, derived from the provider files.
 *
 * Every provider's facts live in exactly one place: the `providerDefinition`
 * exported by its file under ./providers, collected in the one ordered list in
 * ./providers/index. This module owns only the shared vocabulary and derives
 * the shipped capability table from that list; it holds no per-provider facts.
 * `providers --format json` emits REGISTRY_VERSION, never the wire version.
 */

import type { ProductKind, ReportSourceKind, UsageUnit } from "./protocol";
import { PROVIDER_DEFINITIONS } from "./providers/index";

export type { ProviderDefinition } from "./providers/definition";

/** Capability manifest version; separate from the TokenMeter wire version. */
export const REGISTRY_VERSION = "1.2.0";

export type LockedProviderId = string;
export const OMP_PROVIDER_IDS: readonly LockedProviderId[] =
  PROVIDER_DEFINITIONS.filter(provider => provider.ompDerived).map(provider => provider.id);
export const APP_OWNED_PROVIDER_IDS: readonly LockedProviderId[] =
  PROVIDER_DEFINITIONS.filter(provider => !provider.ompDerived).map(provider => provider.id);
export const LOCKED_PROVIDER_IDS: readonly LockedProviderId[] =
  [...OMP_PROVIDER_IDS, ...APP_OWNED_PROVIDER_IDS].sort();

export const SUPPORT_TIERS = ["supported", "bestEffort", "conditional", "excluded"] as const;
export type SupportTier = (typeof SUPPORT_TIERS)[number];

export type ConnectorTransport = `builtin-${string}` | "external";
export const CONNECTOR_TRANSPORTS: readonly ConnectorTransport[] = [
  ...new Set<ConnectorTransport>([...PROVIDER_DEFINITIONS.map(provider => provider.connectorTransport), "external"]),
];

export const REGISTRY_AUTH_METHODS = ["apiKey", "browser", "device"] as const;
export type RegistryAuthMethod = (typeof REGISTRY_AUTH_METHODS)[number];

export const REGISTRY_CREDENTIAL_KINDS = ["bearer", "apiKey", "oauth"] as const;
export type RegistryCredentialKind = (typeof REGISTRY_CREDENTIAL_KINDS)[number];

export const LOGIN_FIELD_KINDS = ["apiKey", "cookieHeader", "apiBaseUrl", "enterpriseHost"] as const;
export type LoginFieldKind = (typeof LOGIN_FIELD_KINDS)[number];
export type LoginFieldSpec = {
  readonly method: RegistryAuthMethod;
  readonly kind: LoginFieldKind;
  readonly isOptional: boolean;
  readonly isSecure: boolean;
  readonly isMultiline: boolean;
};

export type RegistryProductKind = ProductKind | "unreviewed";
export type RegistrySourceKind = ReportSourceKind | "unreviewed";

export const AUTHORIZATION_BASES = [
  "documentedUserBilling",
  "subscriptionOAuth",
  "apiKey",
  "browserSession",
  "unreviewed",
] as const;
export type AuthorizationBasis = (typeof AUTHORIZATION_BASES)[number];

export const DECLARED_WINDOWS = ["3h", "5h", "7d", "daily", "weekly", "monthly"] as const;
export type DeclaredWindow = (typeof DECLARED_WINDOWS)[number];

export const POLLING_POLICIES = ["authorizedDefault", "notPolled"] as const;
export type PollingPolicy = (typeof POLLING_POLICIES)[number];

export type ProviderCapability = {
  readonly id: LockedProviderId;
  readonly displayName: string;
  readonly supportTier: SupportTier;
  readonly connectorTransport: ConnectorTransport;
  readonly authMethods: readonly RegistryAuthMethod[];
  readonly credentialKinds: readonly RegistryCredentialKind[];
  readonly productKind: RegistryProductKind;
  readonly sourceKind: RegistrySourceKind;
  readonly authorizationBasis: AuthorizationBasis;
  /** One common unit, or unknown for mixed/unspecified adapter amounts. */
  readonly declaredUnit: UsageUnit;
  readonly declaredWindows: readonly DeclaredWindow[];
  readonly pollingPolicy: PollingPolicy;
  /** Extra login inputs beyond the method's base field, from the same facts. */
  readonly loginFields: readonly LoginFieldSpec[];
};

export function listProviderCapabilities(): readonly ProviderCapability[] {
  return PROVIDER_DEFINITIONS.map(({ ompDerived: _ompDerived, ...capability }) => capability);
}
