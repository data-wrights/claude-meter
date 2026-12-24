import { test } from "node:test";
import * as assert from "node:assert/strict";
import { HistoryTuple, DailyAggregate } from "../types";
import {
  appendHistoryEntry, buildProgressBar, calcBurnRate, formatExhaustion, formatTimeRemaining, formatTokens,
  localDateStr, mergeDaily, severityOf, trendInfo,
} from "../usageMath";

const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

test("severityOf uses one 80/100 scale", () => {
  assert.equal(severityOf(0), "normal");
  assert.equal(severityOf(79), "normal");
  assert.equal(severityOf(80), "high");
  assert.equal(severityOf(99), "high");
  assert.equal(severityOf(100), "exhausted");
  assert.equal(severityOf(140), "exhausted");
});

test("formatTimeRemaining", () => {
  assert.equal(formatTimeRemaining(iso(NOW - 1), NOW), "now");
  assert.equal(formatTimeRemaining(iso(NOW + 45 * MIN), NOW), "45m");
  assert.equal(formatTimeRemaining(iso(NOW + 3 * HOUR + 20 * MIN), NOW), "3h");
  assert.equal(formatTimeRemaining(iso(NOW + 5 * 24 * HOUR), NOW), "5d");
  assert.equal(formatTimeRemaining("not a date", NOW), "?");
});

test("formatExhaustion", () => {
  assert.equal(formatExhaustion(0.5, "short"), "30m");
  assert.equal(formatExhaustion(0.5, "long"), "30 minutes");
  assert.equal(formatExhaustion(0.001, "long"), "1 minute");
  assert.equal(formatExhaustion(2.345, "short"), "2.3h");
  assert.equal(formatExhaustion(2.345, "long"), "2.3 hours");
});

test("formatTokens", () => {
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(45_000), "45k");
  assert.equal(formatTokens(1_200_000), "1.2M");
});

test("buildProgressBar clamps to 0..1", () => {
  assert.equal(buildProgressBar(0), "░░░░░░░░░░");
  assert.equal(buildProgressBar(0.5), "█████░░░░░");
  assert.equal(buildProgressBar(1.7), "██████████");
  assert.equal(buildProgressBar(-1), "░░░░░░░░░░");
});

test("localDateStr pads month and day", () => {
  assert.equal(localDateStr(new Date(2026, 0, 5, 12)), "2026-01-05");
});

test("trendInfo compares against the newest point at least 1h old", () => {
  const history: HistoryTuple[] = [
    [NOW - 3 * HOUR, 10, 50],
    [NOW - 70 * MIN, 20, 50],
    [NOW - 30 * MIN, 35, 51],
  ];
  assert.deepEqual(trendInfo(history, 1, 40, NOW), { arrow: "↑", delta: 20 });
  assert.deepEqual(trendInfo(history, 2, 51, NOW), { arrow: "→", delta: 1 });
  assert.deepEqual(trendInfo(history, 1, 5, NOW), { arrow: "↓", delta: -15 });
  assert.deepEqual(trendInfo([[NOW - 10 * MIN, 1, 1]], 1, 5, NOW), { arrow: "", delta: null });
  assert.deepEqual(trendInfo([[NOW - 2 * HOUR, null, 1]], 1, 5, NOW), { arrow: "", delta: null });
});

test("calcBurnRate", () => {
  const history: HistoryTuple[] = [
    [NOW - 3 * HOUR, 0, 0],      // older than 2h: ignored
    [NOW - 2 * HOUR, 20, 10],
    [NOW - HOUR, 30, 10],
  ];
  const resetsSoon = iso(NOW + HOUR);
  const resetsLater = iso(NOW + 10 * HOUR);

  // 20% → 40% over 2h = 10%/h; 60% left → 6h to exhaustion
  const burn = calcBurnRate(history, 1, 40, resetsLater, NOW);
  assert.ok(burn);
  assert.equal(burn.ratePctPerHour, 10);
  assert.equal(burn.hoursToExhaustion, 6);
  assert.equal(burn.onPaceToExceed, true);

  assert.equal(calcBurnRate(history, 1, 40, resetsSoon, NOW)?.onPaceToExceed, false);
  // Flat usage → no burn rate
  assert.equal(calcBurnRate(history, 2, 10, resetsLater, NOW), null);
  // Too little history
  assert.equal(calcBurnRate([[NOW - 5 * MIN, 10, 10]], 1, 20, resetsLater, NOW), null);
});

test("appendHistoryEntry caps length and does not mutate input", () => {
  const h: HistoryTuple[] = [[1, 1, 1], [2, 2, 2], [3, 3, 3]];
  const next = appendHistoryEntry(h, [4, 4, 4], 3);
  assert.deepEqual(next, [[2, 2, 2], [3, 3, 3], [4, 4, 4]]);
  assert.equal(h.length, 3);
});

test("mergeDaily keeps peak slot1 and latest non-null slot2", () => {
  const d: DailyAggregate[] = [["2026-11-22", 50, 30], ["2026-11-23", 40, 35]];

  assert.deepEqual(mergeDaily(d, "2026-11-23", 30, 36).at(-1), ["2026-11-23", 40, 36]);
  assert.deepEqual(mergeDaily(d, "2026-11-23", 60, null).at(-1), ["2026-11-23", 60, 35]);
  assert.deepEqual(mergeDaily(d, "2026-11-23", null, null).at(-1), ["2026-11-23", 40, 35]);

  const newDay = mergeDaily(d, "2026-11-24", 5, 36, 2);
  assert.deepEqual(newDay, [["2026-11-23", 40, 35], ["2026-11-24", 5, 36]]);
  assert.deepEqual(d[1], ["2026-11-23", 40, 35], "input not mutated");
});
