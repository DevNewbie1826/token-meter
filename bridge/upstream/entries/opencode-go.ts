import { opencodeGoUsageProvider } from "../copies/packages/ai/src/usage/opencode-go";

// Upstream answer: packages/ai/test/opencode-go-usage.test.ts (usagePayload).
const payload = {
  usage: {
    rolling: { status: "ok", percent: 12, resetsAt: "2026-08-12T15:09:04.847Z" },
    weekly: { status: "ok", percent: 8, resetsAt: "2026-08-17T00:00:00.847Z" },
    monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-08-19T00:31:53.847Z" },
  },
};

const report = await opencodeGoUsageProvider.fetchUsage(
  { provider: "opencode-go", credential: { type: "api_key", apiKey: "sk-test" } } as any,
  { fetch: async () => Response.json(payload) } as any,
);
const rows = report?.limits ?? [];
const expected = [
  ["rolling-5h", "5h", 12],
  ["weekly", "7d", 8],
  ["monthly", "monthly", 100],
];
if (JSON.stringify(rows.map(limit => [limit.id, limit.scope.windowId, limit.amount.used])) !== JSON.stringify(expected)) {
  throw new Error("unexpected limits: " + JSON.stringify(rows));
}
if (rows[2]?.status !== "exhausted" || Math.abs((rows[0]?.amount.usedFraction ?? 0) - 0.12) > 1e-9) {
  throw new Error("bad status/fraction");
}
console.log(`opencode-go ${rows.map(limit => limit.id).join(",")}`);
