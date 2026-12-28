import { syntheticUsageProvider } from "../copies/packages/ai/src/usage/synthetic";

// Upstream answer: packages/ai/test/synthetic-usage.test.ts (PLAN_FIXTURE).
const payload = {
  planWeeklyLimit: {
    nextRegenAt: "2026-07-10T08:17:04.000Z",
    percentRemaining: 7.615,
    nextRegenPercent: 2,
  },
};

const report = await syntheticUsageProvider.fetchUsage!(
  { provider: "synthetic", credential: { type: "api_key", apiKey: "key" } } as any,
  { fetch: async () => Response.json(payload) } as any,
);
const weekly = report?.limits[0];
if (!weekly || weekly.id !== "synthetic:usd:7d") throw new Error("unexpected report: " + JSON.stringify(report));
if (Math.abs((weekly.amount.usedFraction ?? 0) - (1 - 7.615 / 100)) > 1e-9) throw new Error("bad usedFraction");
if (weekly.status !== "warning" || weekly.window?.label !== "7d · regen 2%/tick") throw new Error("bad row");
console.log(`synthetic ${weekly.id} ${weekly.amount.usedFraction?.toFixed(5)}`);
