/**
 * Provider registration index (side-effect module) and the one provider list.
 *
 * Every provider file under this directory exports its facts as
 * `providerDefinition` plus its connector and auth modules. PROVIDER_MODULES
 * is the single ordered list; registry.ts derives its capability tables from
 * PROVIDER_DEFINITIONS, and the same modules register with the dispatch layer.
 * The fixture connector stays a CLI special case and is never registered here.
 */

import { registerAuth, registerConnector } from "../dispatch";
import type { AuthModule, ConnectorModule } from "../dispatch";
import type { ProviderDefinition } from "./definition";
import { alibabaTokenPlanAuth, alibabaTokenPlanConnector, providerDefinition as alibabaTokenPlanDefinition } from "./alibaba-token-plan";
import { anthropicAuth, anthropicConnector, providerDefinition as anthropicDefinition } from "./anthropic";
import { cursorAuth, cursorConnector, providerDefinition as cursorDefinition } from "./cursor";
import { githubCopilotAuth, githubCopilotConnector, providerDefinition as githubCopilotDefinition } from "./github-copilot";
import { googleAntigravityAuth, googleAntigravityConnector, providerDefinition as googleAntigravityDefinition } from "./google-antigravity";
import { kimiCodeAuth, kimiCodeConnector, providerDefinition as kimiCodeDefinition } from "./kimi-code";
import { minimaxCodeAuth, minimaxCodeConnector, providerDefinition as minimaxCodeDefinition } from "./minimax-code";
import { openaiCodexAuth, openaiCodexConnector, providerDefinition as openaiCodexDefinition } from "./openai-codex";
import { opencodeGoAuth, opencodeGoConnector, providerDefinition as opencodeGoDefinition } from "./opencode-go";
import { syntheticAuth, syntheticConnector, providerDefinition as syntheticDefinition } from "./synthetic";
import { thefarmerAuth, thefarmerConnector, providerDefinition as thefarmerDefinition } from "./thefarmer";
import { umansAuth, umansConnector, providerDefinition as umansDefinition } from "./umans";
import { xaiOauthAuth, xaiOauthConnector, providerDefinition as xaiOauthDefinition } from "./xai-oauth";
import { zaiAuth, zaiConnector, providerDefinition as zaiDefinition } from "./zai";

type ProviderModule = {
  readonly definition: ProviderDefinition;
  readonly connector: ConnectorModule;
  readonly auth: AuthModule;
};

const PROVIDER_MODULES: readonly ProviderModule[] = [
  { definition: alibabaTokenPlanDefinition, connector: alibabaTokenPlanConnector, auth: alibabaTokenPlanAuth },
  { definition: anthropicDefinition, connector: anthropicConnector, auth: anthropicAuth },
  { definition: cursorDefinition, connector: cursorConnector, auth: cursorAuth },
  { definition: githubCopilotDefinition, connector: githubCopilotConnector, auth: githubCopilotAuth },
  { definition: googleAntigravityDefinition, connector: googleAntigravityConnector, auth: googleAntigravityAuth },
  { definition: kimiCodeDefinition, connector: kimiCodeConnector, auth: kimiCodeAuth },
  { definition: minimaxCodeDefinition, connector: minimaxCodeConnector, auth: minimaxCodeAuth },
  { definition: openaiCodexDefinition, connector: openaiCodexConnector, auth: openaiCodexAuth },
  { definition: opencodeGoDefinition, connector: opencodeGoConnector, auth: opencodeGoAuth },
  { definition: syntheticDefinition, connector: syntheticConnector, auth: syntheticAuth },
  { definition: thefarmerDefinition, connector: thefarmerConnector, auth: thefarmerAuth },
  { definition: umansDefinition, connector: umansConnector, auth: umansAuth },
  { definition: xaiOauthDefinition, connector: xaiOauthConnector, auth: xaiOauthAuth },
  { definition: zaiDefinition, connector: zaiConnector, auth: zaiAuth },
];

export const PROVIDER_DEFINITIONS: readonly ProviderDefinition[] = PROVIDER_MODULES.map(({ definition }) => definition);

for (const { definition, connector, auth } of PROVIDER_MODULES) {
  if (definition.id !== connector.providerId || definition.id !== auth.providerId) {
    throw new Error(`provider list id "${definition.id}" disagrees with its connector/auth module ids`);
  }
  registerConnector(connector);
  registerAuth(auth);
}
