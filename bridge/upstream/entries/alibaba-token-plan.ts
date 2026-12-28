import { alibabaTokenPlanUsageProvider } from "../copies/packages/ai/src/usage/alibaba-token-plan";

// Upstream answer: packages/ai/test/alibaba-token-plan-usage.test.ts
// ("reports the monthly window when the plan exposes only that bucket").
const apiKey = JSON.stringify({ token: "sk-sp-test", cookie: "session_id=test" });
let calls = 0;
const report = await alibabaTokenPlanUsageProvider.fetchUsage(
  { provider: "alibaba-token-plan", credential: { type: "api_key", apiKey }, accountKey: "account-1" } as any,
  {
    fetch: async () => {
      calls += 1;
      if (calls === 1) return Response.json({ code: "200", data: { secToken: "sec-token", accountId: "account-1" } });
      return Response.json({ data: { DataV2: { data: { data: { per1MonthPercentage: 0.0104, per1MonthResetTime: 1_800_200_000_000 } } } } });
    },
  } as any,
);
const rows = report?.limits ?? [];
if (rows.map(limit => limit.id).join(",") !== "credits:monthly") {
  throw new Error("unexpected limits: " + JSON.stringify(rows));
}
if (Math.abs((rows[0]?.amount.usedFraction ?? 0) - 0.0104) > 1e-9) throw new Error("bad fraction");
if (rows[0]?.window?.resetsAt !== 1_800_200_000_000 || rows[0]?.window?.durationMs !== undefined) {
  throw new Error("bad window: " + JSON.stringify(rows[0]?.window));
}
console.log(`alibaba-token-plan ${rows.map(limit => limit.id).join(",")} ${rows[0]?.amount.usedFraction}`);
