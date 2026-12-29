/**
 * One rule for turning an upstream limit's window, scope and label into the
 * app's period value (windowSeconds) and the label that remains beside it.
 *
 * - The period comes from upstream only: durationMs when present, otherwise
 *   an exact window id such as 5h / 7d / 1w / 90m, or a window that states a
 *   month (1mo, monthly, or the period word monthly) using the app's 30-day
 *   월간 value. A row with no stated period keeps its label (with plain
 *   Usage translated to 사용량).
 * - When a period is stated, the label keeps only its scope or qualifier:
 *   the window's own period words and the generic limit/quota/window words
 *   are removed, and a model/tier name from scope is used as the scope name.
 *   Meaningful qualifiers (credits, rate-limited, monthly when no period is
 *   sent, product names) stay, and different rows of one account keep
 *   different visible names because their periods or remaining labels differ.
 */
export type PeriodScope = {
  readonly provider?: string;
  readonly accountId?: string;
  readonly projectId?: string;
  readonly orgId?: string;
  readonly modelId?: string;
  readonly tier?: string;
  readonly windowId?: string;
  readonly shared?: boolean;
  readonly sharedGroup?: string;
};

export type PeriodWindow = {
  readonly id?: string;
  readonly label?: string;
  readonly durationMs?: number;
  readonly resetsAt?: number;
  readonly resetLabel?: string;
};

export type PeriodLimit = {
  readonly label: string;
  readonly scope?: PeriodScope;
  readonly window?: PeriodWindow;
};

export type PeriodRow = {
  readonly windowSeconds?: number;
  readonly label?: string;
};

const UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  m: 60,
  h: 3_600,
  d: 86_400,
  w: 604_800,
  mo: 2_592_000,
};

/** The app's 월간 value when a window states a month without an exact duration. */
const MONTH_SECONDS = 2_592_000;

/** Exact duration windows; bare monthly/1mo uses the app's 30-day month value. */
const EXACT_WINDOW_ID = /^([1-9]\d*)(s|mo|m|h|d|w)$/;
const MONTHLY_WORD = /(?:^|[^a-z])(?:month|months|monthly)(?:$|[^a-z])/i;

/** Numeric period phrases such as "5 Hour", "7 Day", "1d", "90 Minute", "1mo". */
const PERIOD_PHRASE = /\b\d+(?:[.,]\d+)?\s*(?:seconds?|secs?|s|months?|mos?|mo|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|years?|yrs?|y)\b/gi;
const HAS_PERIOD_PHRASE = new RegExp(PERIOD_PHRASE.source, "i");
const PERIOD_WORD = /\b(?:hourly|daily|weekly|monthly|yearly|rolling)\b/gi;
const FILLER_WORD = /\b(?:limits?|quotas?|windows?)\b/gi;
/** A generic English word for what a row measures; it is not a product name. */
const USAGE_WORD = /\busage\b/gi;
/** Words that stay even if they sit alone right before the window's own label. */
const KEEP_PREFIX = /^(?:credits?|requests?|tokens?|rate-limited|included|api)$/i;

function windowSecondsOf(window: PeriodWindow | undefined): number | undefined {
  if (window === undefined) return undefined;
  const durationMs = window.durationMs;
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
    const rounded = Math.round(durationMs / 1000);
    if (Number.isSafeInteger(rounded) && rounded > 0) return rounded;
  }
  const id = typeof window.id === "string" ? window.id.trim() : "";
  const match = EXACT_WINDOW_ID.exec(id);
  if (match === null) {
    const label = typeof window.label === "string" ? window.label : "";
    return MONTHLY_WORD.test(id) || MONTHLY_WORD.test(label) ? MONTH_SECONDS : undefined;
  }
  const count = Number(match[1]);
  const unit = match[2] ?? "";
  const unitSeconds = UNIT_SECONDS[unit];
  if (!Number.isSafeInteger(count) || unitSeconds === undefined) return undefined;
  const seconds = count * unitSeconds;
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined;
}

function translateUsageWord(value: string): string {
  return value.replace(USAGE_WORD, "사용량");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The display name upstream already uses in the label for this scope's tier or model. */
function scopeNameIn(label: string, scope: PeriodScope | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const candidates = [scope.tier, scope.modelId].filter(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  for (const raw of candidates) {
    const candidate = escapeRegExp(raw.trim());
    const match = new RegExp(`(^|[^A-Za-z0-9])(${candidate})(?=$|[^A-Za-z0-9])`, "i").exec(label);
    const found = match?.[2];
    if (found !== undefined) return found.trim();
  }
  return undefined;
}

function tidy(raw: string): string {
  const spaced = raw.replace(/\s+/g, " ").trim();
  const withoutEmpty = spaced.replace(/\(\s*\)/g, " ");
  // A single lowercase qualifier reads better bare ("rate-limited"); a
  // capitalised name in parentheses is a product or counter name ("사용량 (Google)").
  const bareSingle = withoutEmpty.replace(/\(\s*([a-z][^\s()]*)\s*\)/g, "$1");
  const tightened = bareSingle.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  return tightened
    .replace(/\s+/g, " ")
    .replace(/\(\s*\)/g, " ")
    .trim()
    .replace(/^[\s·,;:/-]+|[\s·,;:/-]+$/g, "")
    .trim();
}

function reduceLabel(label: string, windowLabel: string | undefined): string {
  let text = label;
  const suffix = typeof windowLabel === "string" ? windowLabel.trim() : "";
  if (
    suffix !== ""
    && text.length > suffix.length
    && text.toLowerCase().endsWith(suffix.toLowerCase())
    && HAS_PERIOD_PHRASE.test(suffix)
  ) {
    const prefix = text.slice(0, text.length - suffix.length).trim();
    // The provider word right before its own period phrase ("Claude 5 Hour",
    // "General 4 Hour") is not scope. A meaningful word or multiword scope stays.
    if (prefix !== "" && !/\s/.test(prefix) && !KEEP_PREFIX.test(prefix)) {
      text = "";
    } else if (prefix !== "") {
      text = prefix;
    }
  }
  return text
    .replace(PERIOD_PHRASE, " ")
    .replace(PERIOD_WORD, " ")
    .replace(FILLER_WORD, " ");
}

/** One upstream limit's period value and remaining scope label. */
export function periodOf(limit: PeriodLimit): PeriodRow {
  const windowSeconds = windowSecondsOf(limit.window);
  if (windowSeconds === undefined) return { label: translateUsageWord(limit.label) };
  const scoped = scopeNameIn(limit.label, limit.scope);
  const remaining = tidy(translateUsageWord(scoped ?? reduceLabel(limit.label, limit.window?.label)));
  return {
    windowSeconds,
    ...(remaining === "" ? {} : { label: remaining }),
  };
}
