// Pure helpers for usage math, formatting and history bookkeeping.
// This module must not import "vscode" so it can be unit tested with plain Node.
import { DailyAggregate, HistoryTuple } from "./types";

// ---------------------------------------------------------------------------
// Severity
// ---------------------------------------------------------------------------

/** Percent (0-100) at which a window is considered "high" usage. */
export const HIGH_USAGE_PCT = 80;
/** Percent (0-100) at which a window is exhausted. */
export const EXHAUSTED_PCT = 100;

export type Severity = "normal" | "high" | "exhausted";

/** Single severity scale shared by the status bar and the detail panel. */
export function severityOf(pct: number): Severity {
  if (pct >= EXHAUSTED_PCT) { return "exhausted"; }
  if (pct >= HIGH_USAGE_PCT) { return "high"; }
  return "normal";
}

// ---------------------------------------------------------------------------
// Time / number formatting
// ---------------------------------------------------------------------------

export function parseResetAt(resetsAt: string): string {
  const d = new Date(resetsAt);
  return isNaN(d.getTime()) ? "Unknown" : d.toLocaleString();
}

/** Compact time until reset: "45m", "3h", "5d", "now", or "?" for an unparseable date. */
export function formatTimeRemaining(resetsAt: string, now: number = Date.now()): string {
  const target = new Date(resetsAt).getTime();
  if (isNaN(target)) { return "?"; }
  const diffMs = target - now;
  if (diffMs <= 0) { return "now"; }
  const mins  = Math.floor(diffMs / 60_000);
  const hours = Math.floor(diffMs / 3_600_000);
  const days  = Math.floor(diffMs / 86_400_000);
  if (mins  < 60) { return `${mins}m`; }
  if (hours < 24) { return `${hours}h`; }
  return `${days}d`;
}

/** Local wall-clock time, e.g. "14:05" / "2:05 PM" depending on locale. */
export function formatClockTime(d: Date): string {
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Hours until exhaustion → "45m" / "2.3h" (short) or "45 minutes" / "2.3 hours" (long). */
export function formatExhaustion(hours: number, style: "short" | "long"): string {
  if (hours < 1) {
    const m = Math.max(1, Math.round(hours * 60));
    return style === "short" ? `${m}m` : `${m} minute${m === 1 ? "" : "s"}`;
  }
  const h = hours.toFixed(1);
  return style === "short" ? `${h}h` : `${h} hours`;
}

/** Format large token counts compactly: 1200000 → "1.2M", 45000 → "45k". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) { return `${(n / 1_000_000).toFixed(1)}M`; }
  if (n >= 1_000)     { return `${Math.round(n / 1_000)}k`; }
  return `${n}`;
}

/** 10-cell text progress bar for tooltips. `utilization` is a 0-1 fraction. */
export function buildProgressBar(utilization: number): string {
  const width = 10;
  const clamped = Math.max(0, Math.min(utilization, 1.0));
  const filled = Math.round(clamped * width);
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

/** "YYYY-MM-DD" in local time. */
export function localDateStr(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Trend & burn rate
// ---------------------------------------------------------------------------

export interface TrendInfo {
  arrow: "" | "↑" | "↓" | "→";
  delta: number | null;
}

/** Trend arrow and signed delta vs the newest history point at least 1 hour old. */
export function trendInfo(
  history: HistoryTuple[],
  slotIndex: 1 | 2,
  currentPct: number,
  now: number = Date.now()
): TrendInfo {
  const oneHourAgo = now - 60 * 60 * 1000;
  let past: HistoryTuple | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i][0] <= oneHourAgo) { past = history[i]; break; }
  }
  const pastPct = past?.[slotIndex];
  if (pastPct === null || pastPct === undefined) { return { arrow: "", delta: null }; }
  const delta = Math.round(currentPct - pastPct);
  const arrow = delta > 2 ? "↑" : delta < -2 ? "↓" : "→";
  return { arrow, delta };
}

export interface BurnRateInfo {
  ratePctPerHour: number;
  hoursToExhaustion: number | null;
  onPaceToExceed: boolean;
}

/**
 * Consumption rate from the last ~2 hours of history.
 * Returns null if there is too little data (needs a point at least 10 minutes old)
 * or usage is flat/decreasing.
 */
export function calcBurnRate(
  history: HistoryTuple[],
  slotIndex: 1 | 2,
  currentPct: number,
  resetsAt: string | undefined,
  now: number = Date.now()
): BurnRateInfo | null {
  const twoHoursAgo = now - 2 * 60 * 60 * 1000;
  const oldest = history.find((h) => h[0] >= twoHoursAgo && h[slotIndex] !== null);
  const pastPct = oldest?.[slotIndex];
  if (!oldest || pastPct === null || pastPct === undefined) { return null; }

  const hoursDelta = (now - oldest[0]) / 3_600_000;
  if (hoursDelta < 10 / 60) { return null; }

  const ratePctPerHour = (currentPct - pastPct) / hoursDelta;
  if (ratePctPerHour <= 0) { return null; }

  const remaining = 100 - currentPct;
  const hoursToExhaustion = remaining > 0 ? remaining / ratePctPerHour : null;

  let onPaceToExceed = false;
  if (hoursToExhaustion !== null && resetsAt) {
    const hoursToReset = (new Date(resetsAt).getTime() - now) / 3_600_000;
    onPaceToExceed = hoursToReset > 0 && hoursToExhaustion < hoursToReset;
  }

  return { ratePctPerHour, hoursToExhaustion, onPaceToExceed };
}

// ---------------------------------------------------------------------------
// History reducers (return new arrays; never mutate the input)
// ---------------------------------------------------------------------------

export const MAX_HISTORY = 60;  // ~10h at 10-min default intervals
export const MAX_DAILY   = 90;  // 3 months of days

export function appendHistoryEntry(
  history: readonly HistoryTuple[],
  entry: HistoryTuple,
  max: number = MAX_HISTORY
): HistoryTuple[] {
  return [...history, entry].slice(-max);
}

/** Merge a reading into the daily aggregates: peak for slot1, latest non-null for slot2. */
export function mergeDaily(
  daily: readonly DailyAggregate[],
  date: string,
  slot1: number | null,
  slot2: number | null,
  max: number = MAX_DAILY
): DailyAggregate[] {
  const last = daily[daily.length - 1];
  if (last && last[0] === date) {
    const peak = last[1] === null ? slot1 : slot1 === null ? last[1] : Math.max(last[1], slot1);
    const merged: DailyAggregate = [date, peak, slot2 ?? last[2]];
    return [...daily.slice(0, -1), merged];
  }
  return [...daily, [date, slot1, slot2] as DailyAggregate].slice(-max);
}
