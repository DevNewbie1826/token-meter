import { umansUsageProvider } from "../copies/packages/ai/src/usage/umans";

// Upstream answer: packages/ai/test/umans-usage.test.ts (payload()).
const RESETS_AT = "2026-08-06T21:52:21.202174+00:00";
const credential = { type: "api_key", apiKey: "sk-test", accountId: "acct-42", email: "dev@example.com" } as const;
const payload = {
  plan: { display_name: "Code Pro" },
  limits: {
    requests: { limit: 200, hard_cap: 400, window_seconds: 18000 },
    concurrency: { limit: 4 },
  },
  window: { resets_at: RESETS_AT },
  usage: {
    requests_in_window: 48,
    remaining_requests: 152,
    weighted_in_window: 96,
    weighted_remaining_requests: 104,
    concurrent_sessions: 1,
  },
};
const fetchImpl = Object.assign(async () => Response.json(payload), {
  preconnect: globalThis.fetch.preconnect,
});

const report = await umansUsageProvider.fetchUsage(
  { provider: "umans", credential } as any,
  { fetch: fetchImpl } as any,
);
const limits = report?.limits ?? [];
const soft = limits.find(limit => limit.id === "umans:requests:soft");
const hard = limits.find(limit => limit.id === "umans:requests:hard");
const concurrency = limits.find(limit => limit.id === "umans:concurrency");
if (soft?.amount.used !== 96 || soft?.amount.limit !== 200 || soft?.amount.usedFraction !== 0.48 || soft?.amount.unit !== "requests") {
  throw new Error("bad soft row: " + JSON.stringify(soft));
}
if (hard?.amount.used !== 48 || hard?.amount.limit !== 400 || hard?.amount.usedFraction !== 0.12) {
  throw new Error("bad hard row: " + JSON.stringify(hard));
}
if (concurrency?.amount.used !== 1 || concurrency?.amount.limit !== 4) throw new Error("bad concurrency row");
if (report?.metadata?.plan !== "Code Pro" || report?.metadata?.email !== "dev@example.com") {
  throw new Error("bad metadata: " + JSON.stringify(report?.metadata));
}
console.log(`umans ${limits.map(limit => limit.id).join(",")}`);
