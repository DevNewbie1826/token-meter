import { xaiOauthUsageProvider } from "../copies/packages/ai/src/usage/xai-oauth";

// Upstream answer: packages/ai/test/xai-oauth-usage.test.ts (weeklyPayload).
const USER_ID = "cf12ecb5-cca4-4ba0-9f02-298071a2d052";
const DAY = 24 * 60 * 60 * 1000;
const ACCESS_TOKEN = [{ alg: "none", typ: "JWT" }, { sub: USER_ID }]
  .map(part => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .concat("sig")
  .join(".");
const period = (startDays: number, endDays: number) => ({
  start: new Date(Date.now() + startDays * DAY).toISOString(),
  end: new Date(Date.now() + endDays * DAY).toISOString(),
  type: "USAGE_PERIOD_TYPE_WEEKLY",
});
const payload = {
  config: {
    creditUsagePercent: 18,
    currentPeriod: period(-5, 2),
    productUsage: [
      { product: "GrokBuild", usagePercent: 16 },
      { product: "Api", usagePercent: 2 },
    ],
  },
};

const report = await xaiOauthUsageProvider.fetchUsage(
  {
    provider: "xai-oauth",
    credential: {
      type: "oauth",
      accessToken: ACCESS_TOKEN,
      refreshToken: "refresh-fixture",
      expiresAt: Date.now() + 3_600_000,
    },
  } as any,
  {
    fetch: async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/oauth2/userinfo")) return Response.json({ sub: USER_ID, email: "user@example.com" });
      return Response.json(payload);
    },
  } as any,
);
const rows = report?.limits ?? [];
const expected = ["xai-oauth:credits:1w", "xai-oauth:product:grokbuild:1w", "xai-oauth:product:api:1w"];
if (rows.map(limit => limit.id).join(",") !== expected.join(",")) {
  throw new Error("unexpected limits: " + JSON.stringify(rows.map(limit => limit.id)));
}
if (Math.abs((rows[0]?.amount.usedFraction ?? 0) - 0.18) > 1e-9) throw new Error("bad credit fraction");
if (report?.metadata?.billingKind !== "weekly" || report?.metadata?.email !== "user@example.com") {
  throw new Error("bad metadata: " + JSON.stringify(report?.metadata));
}
console.log(`xai-oauth ${rows.map(limit => limit.id).join(",")}`);
