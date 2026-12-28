import { openaiCodexUsageProvider } from "../copies/packages/ai/src/usage/openai-codex";

// Upstream answer: packages/ai/test/openai-codex-usage.test.ts (makePayload).
const window = (used_percent: number, limit_window_seconds: number, reset_at: number) => ({
  used_percent,
  limit_window_seconds,
  reset_at,
});
const payload = {
  plan_type: "pro",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: window(4, 17940, 2_000_000_000),
    secondary_window: window(1, 604740, 2_000_500_000),
  },
  additional_rate_limits: [
    {
      limit_name: "GPT-5.3-Codex-Spark",
      metered_feature: "codex_bengalfox",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: window(17, 18000, 2_000_001_000),
        secondary_window: window(61, 604800, 2_000_600_000),
      },
    },
  ],
};

const report = await openaiCodexUsageProvider.fetchUsage(
  {
    provider: "openai-codex",
    credential: { type: "oauth", accessToken: "tok", accountId: "acct-1" },
  } as any,
  { fetch: async () => Response.json(payload) } as any,
);
const ids = report?.limits.map(limit => limit.id) ?? [];
const expected = [
  "openai-codex:primary",
  "openai-codex:secondary",
  "openai-codex:spark:primary",
  "openai-codex:spark:secondary",
];
if (ids.join(",") !== expected.join(",")) throw new Error("unexpected limits: " + JSON.stringify(ids));
if (Math.abs((report?.limits[0]?.amount.usedFraction ?? 0) - 0.04) > 1e-9) throw new Error("bad primary fraction");
if (Math.abs((report?.limits[2]?.amount.usedFraction ?? 0) - 0.17) > 1e-9) throw new Error("bad spark fraction");
console.log(`openai-codex ${ids.join(",")}`);
