import { cursorUsageProvider } from "../copies/packages/ai/src/usage/cursor";

// Upstream answer: packages/ai/test/cursor-usage.test.ts (legacy bearer usage).
const payload = { "gpt-4": { numRequests: 10, maxRequestUsage: 100 } };

const report = await cursorUsageProvider.fetchUsage(
  {
    provider: "cursor",
    credential: {
      type: "oauth",
      accessToken: "test-token",
      email: "user@example.com",
      accountId: "acc_123",
    },
  } as any,
  { fetch: async () => Response.json(payload) } as any,
);
const ids = report?.limits.map(limit => limit.id) ?? [];
if (ids.join(",") !== "cursor:requests:gpt-4") throw new Error("unexpected limits: " + JSON.stringify(ids));
if (report?.metadata?.email !== "user@example.com" || report?.metadata?.accountId !== "acc_123") {
  throw new Error("bad metadata: " + JSON.stringify(report?.metadata));
}
console.log(`cursor ${ids.join(",")}`);
