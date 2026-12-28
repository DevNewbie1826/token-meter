import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { GENERATED_CAPABILITIES_PATH, renderProviderManifest } from "../scripts/generate-provider-facts";
import { LOGIN_FIELD_KINDS, listProviderCapabilities } from "../src/registry";

describe("provider facts", () => {
  test("the generated capability JSON is up to date with the provider definitions", () => {
    expect(readFileSync(GENERATED_CAPABILITIES_PATH, "utf8")).toBe(renderProviderManifest());
  });

  test("every listed provider has a display name and at least one login way", () => {
    for (const provider of listProviderCapabilities()) {
      expect(provider.displayName.trim().length).toBeGreaterThan(0);
      expect(provider.authMethods.length).toBeGreaterThan(0);
      expect(provider.credentialKinds.length).toBeGreaterThan(0);
      for (const field of provider.loginFields) {
        expect(LOGIN_FIELD_KINDS).toContain(field.kind);
        expect(provider.authMethods).toContain(field.method);
      }
    }
  });

  test("the generated JSON carries exactly the provider list", () => {
    const generated = JSON.parse(readFileSync(GENERATED_CAPABILITIES_PATH, "utf8")) as { providers: unknown[] };
    expect(generated.providers).toEqual(listProviderCapabilities() as unknown[]);
  });
});
