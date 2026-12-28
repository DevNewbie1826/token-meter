import { zaiUsageProvider } from "../copies/packages/ai/src/usage/zai";

// Upstream answer: packages/ai/test/zai-usage.test.ts (token quota windows case).
const limits = [
  {
    type: "TIME_LIMIT",
    usage: 100,
    currentValue: 0,
    percentage: 0,
    unit: 5,
    number: 1,
    usageDetails: ["search-prime", "web-reader", "zread"].map(modelCode => ({ modelCode, usage: 0 })),
  },
  { type: "TOKENS_LIMIT", percentage: 82, nextResetTime: 1782656863894, unit: 3, number: 5 },
  { type: "TOKENS_LIMIT", percentage: 38, nextResetTime: 1783165208993, unit: 6, number: 7 },
];

const report = await zaiUsageProvider.fetchUsage!(
  { provider: "zai", credential: { type: "api_key", apiKey: "zai-test-key" } } as any,
  {
    fetch: async (input: RequestInfo | URL) => {
      const modelUsage = String(input).includes("/api/monitor/usage/model-usage");
      return Response.json(modelUsage ? { success: true, data: {} } : { success: true, data: { limits } });
    },
  } as any,
);
const rows = report?.limits ?? [];
const expected = ["zai:features:zread:1mo", "zai:tokens:5h", "zai:tokens:1w"];
if (rows.map(limit => limit.id).join(",") !== expected.join(",")) {
  throw new Error("unexpected limits: " + JSON.stringify(rows.map(limit => limit.id)));
}
if (rows[0]?.scope.tier !== "zread" || rows[1]?.amount.usedFraction !== 0.82) throw new Error("bad row values");
console.log(`zai ${rows.map(limit => limit.id).join(",")}`);
