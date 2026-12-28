import { kimiUsageProvider } from "../copies/packages/ai/src/usage/kimi";

// Upstream answer: packages/ai/test/kimi-usage.test.ts (first usage payload).
const detailReset = "2026-07-18T05:43:35.355947Z";
const usageReset = "2026-07-21T07:43:35.355947Z";
const payload = {
  usage: { limit: "100", used: "28", remaining: "72", resetTime: usageReset },
  limits: [
    {
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "100", remaining: "100", resetTime: detailReset },
    },
  ],
};

const report = await kimiUsageProvider.fetchUsage(
  { provider: "kimi-code", credential: { type: "oauth", accessToken: "kimi-test-token" } } as any,
  { fetch: async () => Response.json(payload) } as any,
);
const rows = report?.limits ?? [];
if (rows.map(row => row.label).join(",") !== "Weekly limit,5h limit") {
  throw new Error("unexpected report: " + JSON.stringify(report));
}
if (rows[0]?.window?.resetsAt !== Date.parse(usageReset) || rows[0]?.window?.id !== "7d") throw new Error("bad 7d reset");
if (rows[1]?.window?.resetsAt !== Date.parse(detailReset) || rows[1]?.window?.durationMs !== 5 * 60 * 60 * 1000) {
  throw new Error("bad 5h window");
}
console.log(`kimi ${rows.map(row => row.id).join(",")}`);
