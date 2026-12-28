import { githubCopilotUsageProvider } from "../copies/packages/ai/src/usage/github-copilot";

// Upstream answer: packages/ai/test/github-copilot-usage.test.ts (AI-credit allowance case).
const item = {
  sku: "Copilot Premium Request",
  unitType: "AI_CREDITS",
  grossQuantity: 1125,
  netQuantity: 1125,
  limit: 1500,
};
const billing = { timePeriod: { year: 2026, month: 10 }, user: "octocat", usageItems: [item] };

const report = await githubCopilotUsageProvider.fetchUsage(
  { provider: "github-copilot", credential: { type: "api_key", apiKey: "gh-test", accountId: "octocat" } } as any,
  {
    fetch: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/settings/billing/premium_request/usage")) return Response.json(billing);
      if (url.endsWith("/copilot_internal/user")) return new Response("Bad credentials", { status: 404 });
      return Response.json({ login: "octocat" });
    },
  } as any,
);
const premium = report?.limits.find(limit => limit.id === "copilot:premium");
if (!premium) throw new Error("missing premium row: " + JSON.stringify(report));
if (premium.label !== "AI Credits" || premium.amount.unit !== "credits") throw new Error("bad unit: " + JSON.stringify(premium));
if (premium.amount.used !== 1125 || premium.amount.limit !== 1500 || premium.amount.remaining !== 375) {
  throw new Error("bad amounts: " + JSON.stringify(premium.amount));
}
console.log(`github-copilot ${premium.id} ${premium.amount.used}/${premium.amount.limit} ${premium.amount.unit}`);
