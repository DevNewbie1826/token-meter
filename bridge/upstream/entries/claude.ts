import { claudeUsageProvider } from "../copies/packages/ai/src/usage/claude";

// Upstream answer: packages/ai/test/claude-usage-endpoint.test.ts (USAGE_PAYLOAD).
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const payload = {
  five_hour: { utilization: 17, resets_at: inDays(1 / 24) },
  seven_day: { utilization: 75, resets_at: inDays(3) },
  limits: [{ kind: "weekly_scoped", percent: 100, resets_at: inDays(3), scope: { model: { display_name: "Fable" } } }],
};

const report = await claudeUsageProvider.fetchUsage(
  {
    provider: "anthropic",
    credential: {
      type: "oauth",
      accessToken: "oat-test",
      refreshToken: "refresh-test",
      accountId: "account_test",
      email: "user@example.com",
      expiresAt: Date.now() + 60_000,
    },
    baseUrl: "https://mirror.example.com/v1",
  } as any,
  { fetch: async () => Response.json(payload), retryWait: async () => {} } as any,
);
const limits = report?.limits ?? [];
const fiveHour = limits.find(limit => limit.id === "anthropic:5h");
const sevenDay = limits.find(limit => limit.id === "anthropic:7d");
const fable = limits.find(limit => limit.scope.tier === "fable");
if (Math.abs((fiveHour?.amount.usedFraction ?? 0) - 0.17) > 1e-9) throw new Error("bad 5h: " + JSON.stringify(limits));
if (Math.abs((sevenDay?.amount.usedFraction ?? 0) - 0.75) > 1e-9) throw new Error("bad 7d");
if (fable?.amount.usedFraction !== 1) throw new Error("bad fable row");
console.log(`claude ${fiveHour?.id},${sevenDay?.id},${fable?.id}`);
