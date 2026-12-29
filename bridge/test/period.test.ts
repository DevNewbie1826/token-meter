import { describe, expect, test } from "bun:test";
import { periodOf } from "../src/connectors/period";
import type { PeriodLimit, PeriodRow } from "../src/connectors/period";

function visible(row: PeriodRow): string {
  if (row.windowSeconds === undefined) return row.label ?? "";
  const seconds = row.windowSeconds;
  const period = seconds === 2_592_000 ? "월간"
    : seconds % 86_400 === 0 ? `${seconds / 86_400}일`
    : seconds % 3_600 === 0 ? `${seconds / 3_600}시간`
    : seconds % 60 === 0 ? `${seconds / 60}분`
    : `${seconds}초`;
  return row.label === undefined || row.label === "" ? period : `${period} · ${row.label}`;
}

describe("shared period and scope label rule", () => {
  test("takes windowSeconds from durationMs and keeps only the scope label", () => {
    const rows = [
      periodOf({ label: "Claude 5 Hour", window: { id: "5h", label: "5 Hour", durationMs: 18_000_000 }, scope: { shared: true } }),
      periodOf({ label: "Claude 7 Day", window: { id: "7d", label: "7 Day", durationMs: 604_800_000 }, scope: { shared: true } }),
      periodOf({ label: "Claude 7 Day (Opus)", window: { id: "7d", label: "7 Day", durationMs: 604_800_000 }, scope: { tier: "opus" } }),
    ];
    expect(rows).toEqual([
      { windowSeconds: 18_000 },
      { windowSeconds: 604_800 },
      { windowSeconds: 604_800, label: "Opus" },
    ]);
    expect(rows.map(visible)).toEqual(["5시간", "7일", "7일 · Opus"]);
  });

  test("never guesses a period: a row without a window keeps its label", () => {
    const unchanged: PeriodLimit[] = [
      { label: "Primary window (codex_extra_thing)", window: { id: "primary", label: "Primary window" } },
      { label: "Concurrency", scope: { windowId: "concurrency" } },
      { label: "Limit #3", window: { id: "default", label: "Usage window" } },
      { label: "ZAI Quota Credit Quota", window: { id: "quota", label: "Quota" } },
      { label: "ZAI Zread Quota", window: { id: "1u99", label: "Quota" } },
      { label: "Primary window", window: { id: "primary", label: "Primary window", durationMs: 0 } },
    ];
    for (const limit of unchanged) {
      expect(periodOf(limit)).toEqual({ label: limit.label });
    }
  });

  test("translates the plain English word Usage to 사용량, with or without a period", () => {
    expect(periodOf({ label: "Claude Extra Usage", window: { id: "extra" }, scope: { windowId: "extra" } }))
      .toEqual({ label: "Claude Extra 사용량" });
    expect(periodOf({ label: "On-Demand Usage", window: { id: "monthly" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "On-Demand 사용량" });
    expect(periodOf({ label: "Usage window", window: { id: "default", durationMs: Number.NaN } }))
      .toEqual({ label: "사용량 window" });
    expect(periodOf({ label: "Usage (Google)", window: { id: "weekly", label: "Weekly", durationMs: 604_800_000 } }))
      .toEqual({ windowSeconds: 604_800, label: "사용량 (Google)" });
    expect(periodOf({ label: "Usage - daily", window: { id: "daily", label: "Daily", durationMs: 86_400_000 } }))
      .toEqual({ windowSeconds: 86_400, label: "사용량" });
    expect(periodOf({ label: "Gemini Models - 5h", window: { id: "5h", label: "5h", durationMs: 18_000_000 } }))
      .toEqual({ windowSeconds: 18_000, label: "Gemini Models" });
  });

  test("reads exact window ids and gives monthly windows the app's 30-day month", () => {
    expect(periodOf({ label: "Weekly limit", window: { id: "7d", label: "7 Day" } })).toEqual({ windowSeconds: 604_800 });
    expect(periodOf({ label: "1d limit", window: { id: "1d", label: "1d limit" } })).toEqual({ windowSeconds: 86_400 });
    expect(periodOf({ label: "General 90 Minute", window: { id: "90m", label: "90 Minute" } })).toEqual({ windowSeconds: 5_400 });
    expect(periodOf({ label: "Kimi Code 5h quota", window: { id: "5h", label: "5h limit" } }))
      .toEqual({ windowSeconds: 18_000, label: "Kimi Code" });
    expect(periodOf({ label: "SuperGrok Weekly Credits", window: { id: "1w", label: "Weekly" } }))
      .toEqual({ windowSeconds: 604_800, label: "SuperGrok Credits" });
    expect(periodOf({ label: "ZAI Monthly Token Quota", window: { id: "1mo", label: "Monthly" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "ZAI Token" });
    expect(periodOf({ label: "ZAI Monthly Token Quota", window: { id: "monthly", label: "Monthly" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "ZAI Token" });
    expect(periodOf({ label: "Monthly total", window: { id: "limit_month_total", label: "Monthly total" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "total" });
  });

  test("uses the exact billing month duration when upstream gives one", () => {
    expect(periodOf({ label: "ZAI Monthly Token Quota", window: { id: "1mo", durationMs: 2_592_000_000 } }))
      .toEqual({ windowSeconds: 2_592_000, label: "ZAI Token" });
    expect(periodOf({ label: "SuperGrok Monthly Included", window: { id: "1mo", durationMs: 2_678_400_000 } }))
      .toEqual({ windowSeconds: 2_678_400, label: "SuperGrok Included" });
    expect(visible(periodOf({ label: "ZAI Monthly Token Quota", window: { id: "1mo", durationMs: 2_592_000_000 } })))
      .toBe("월간 · ZAI Token");
  });

  test("keeps meaningful words: credits, rate-limited, model names", () => {
    expect(periodOf({ label: "5 Hour Credits", window: { id: "5h", label: "5 Hour Credits", durationMs: 18_000_000 } }))
      .toEqual({ windowSeconds: 18_000, label: "Credits" });
    expect(periodOf({ label: "5 Hour limit (rate-limited)", window: { id: "5h", label: "5 Hour", durationMs: 18_000_000 } }))
      .toEqual({ windowSeconds: 18_000, label: "rate-limited" });
    expect(periodOf({ label: "Monthly limit (rate-limited)", window: { id: "monthly", label: "Monthly" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "rate-limited" });
    expect(periodOf({ label: "Video 24 Hour", window: { id: "24h", label: "24 Hour", durationMs: 86_400_000 }, scope: { modelId: "video" } }))
      .toEqual({ windowSeconds: 86_400, label: "Video" });
    expect(periodOf({ label: "5 hours (Spark)", window: { id: "5h", label: "5 hours", durationMs: 18_000_000 }, scope: { tier: "spark", modelId: "codex_spark" } }))
      .toEqual({ windowSeconds: 18_000, label: "Spark" });
    expect(periodOf({ label: "Requests (soft cap)", window: { id: "5h", label: "rolling 5h", durationMs: 18_000_000 }, scope: { shared: true } }))
      .toEqual({ windowSeconds: 18_000, label: "Requests (soft cap)" });
    expect(periodOf({ label: "Requests (rolling 5h)", window: { id: "5h", label: "rolling 5h", durationMs: 18_000_000 }, scope: { shared: true } }))
      .toEqual({ windowSeconds: 18_000, label: "Requests" });
  });

  test("removes generic words and parentheses but keeps product names", () => {
    expect(periodOf({ label: "Grok Build (Weekly)", window: { id: "1w", label: "Weekly", durationMs: 604_800_000 }, scope: { shared: true } }))
      .toEqual({ windowSeconds: 604_800, label: "Grok Build" });
    expect(periodOf({ label: "API (Weekly)", window: { id: "1w", label: "Weekly", durationMs: 604_800_000 }, scope: { shared: true } }))
      .toEqual({ windowSeconds: 604_800, label: "API" });
    expect(periodOf({ label: "Weekly Quota", window: { id: "7d", label: "7 Day" } }))
      .toEqual({ windowSeconds: 604_800 });
    expect(periodOf({ label: "ZAI Request Quota", window: { id: "5h", label: "5 Hours", durationMs: 18_000_000 } }))
      .toEqual({ windowSeconds: 18_000, label: "ZAI Request" });
  });

  test("an unrelated scope tier does not replace the label", () => {
    expect(periodOf({ label: "Premium Requests", window: { id: "monthly", label: "Monthly" }, scope: { tier: "business", windowId: "monthly" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "Premium Requests" });
    expect(periodOf({ label: "Premium Requests", window: { id: "monthly", label: "Monthly", durationMs: 2_592_000_000 }, scope: { tier: "business" } }))
      .toEqual({ windowSeconds: 2_592_000, label: "Premium Requests" });
  });

  test("two rows of one account never end with the same visible name", () => {
    const zai = [
      periodOf({ label: "ZAI Request Quota", window: { id: "5h", label: "5 Hours", durationMs: 18_000_000 } }),
      periodOf({ label: "ZAI Request Quota", window: { id: "1d", label: "1 Day", durationMs: 86_400_000 } }),
      periodOf({ label: "ZAI Request Quota", window: { id: "1w", label: "Weekly", durationMs: 604_800_000 } }),
    ];
    expect(zai.map(visible)).toEqual(["5시간 · ZAI Request", "1일 · ZAI Request", "7일 · ZAI Request"]);
    const xai = [
      periodOf({ label: "SuperGrok Weekly Credits", window: { id: "1w", durationMs: 604_800_000 }, scope: { shared: true } }),
      periodOf({ label: "Grok Build (Weekly)", window: { id: "1w", durationMs: 604_800_000 }, scope: { shared: true } }),
      periodOf({ label: "API (Weekly)", window: { id: "1w", durationMs: 604_800_000 }, scope: { shared: true } }),
      periodOf({ label: "DeepSearch (Weekly)", window: { id: "1w", durationMs: 604_800_000 }, scope: { shared: true } }),
    ];
    const names = xai.map(visible);
    expect(names).toEqual(["7일 · SuperGrok Credits", "7일 · Grok Build", "7일 · API", "7일 · DeepSearch"]);
    expect(new Set(names).size).toBe(names.length);
  });

  test("rounds a fractional millisecond duration to whole seconds", () => {
    expect(periodOf({ label: "Claude 7 Day", window: { id: "7d", label: "7 Day", durationMs: 604_800_400 }, scope: { shared: true } }))
      .toEqual({ windowSeconds: 604_800 });
  });
});
