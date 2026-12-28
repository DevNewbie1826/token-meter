import { minimaxCodeUsageProvider } from "../copies/packages/ai/src/usage/minimax-code";

// Upstream answer: packages/ai/test/minimax-token-plan-usage.test.ts (payloadOf(bucket("general"), video())).
const INTERVAL_START = 1_785_009_600_000;
const INTERVAL_END = 1_785_024_000_000;
const WEEKLY_END = 1_785_110_400_000;
const bucket = (model_name: string, overrides: Record<string, unknown> = {}) => ({
  model_name,
  start_time: INTERVAL_START,
  end_time: INTERVAL_END,
  current_interval_total_count: 0,
  current_interval_usage_count: 0,
  current_interval_remaining_percent: 90,
  current_interval_status: 1,
  weekly_start_time: 1_784_505_600_000,
  weekly_end_time: WEEKLY_END,
  current_weekly_total_count: 0,
  current_weekly_usage_count: 0,
  current_weekly_remaining_percent: 78,
  current_weekly_status: 1,
  ...overrides,
});
const video = bucket("video", {
  start_time: INTERVAL_END - 86_400_000,
  current_interval_total_count: 3,
  current_interval_usage_count: 1,
  current_interval_remaining_percent: 100,
  current_weekly_total_count: 21,
  current_weekly_usage_count: 1,
  current_weekly_remaining_percent: 100,
});
const payload = {
  model_remains: [bucket("general"), video],
  base_resp: { status_code: 0, status_msg: "success" },
};

const report = await minimaxCodeUsageProvider.fetchUsage(
  { provider: "minimax-code", credential: { type: "api_key", apiKey: "sk-cp-test" }, accountKey: "account-1" } as any,
  { fetch: async () => Response.json(payload) } as any,
);
const ids = report?.limits.map(limit => limit.id) ?? [];
const expected = ["general:4h", "general:7d", "video:24h", "video:7d"];
if (ids.join(",") !== expected.join(",")) throw new Error("unexpected limits: " + JSON.stringify(ids));
if (report?.limits[0]?.amount.used !== 10 || report?.limits[0]?.window?.durationMs !== 14_400_000) {
  throw new Error("bad general window: " + JSON.stringify(report?.limits[0]));
}
if (report?.limits[2]?.notes?.join(",") !== "Requests: 1/3") throw new Error("bad video notes");
console.log(`minimax-code ${ids.join(",")}`);
