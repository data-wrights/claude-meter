import { test } from "node:test";
import * as assert from "node:assert/strict";
import { DEFAULT_RETRY_AFTER_MS, parseRetryAfter } from "../http";
import { aggregateBuckets, RawUsageReport, weekStartUtc } from "../adminApi";
import { normalizeResponse } from "../usageApi";
import { isExtensionError } from "../types";

const NOW = Date.UTC(2026, 10, 23, 12, 0, 0);

test("parseRetryAfter: delta-seconds", () => {
  assert.equal(parseRetryAfter("120", NOW).getTime(), NOW + 120_000);
  assert.equal(parseRetryAfter(["30"], NOW).getTime(), NOW + 30_000);
});

test("parseRetryAfter: HTTP-date", () => {
  const at = NOW + 5 * 60_000;
  assert.equal(parseRetryAfter(new Date(at).toUTCString(), NOW).getTime(), at);
  // A date in the past means "now", never a negative delay
  assert.equal(parseRetryAfter(new Date(NOW - 60_000).toUTCString(), NOW).getTime(), NOW);
});

test("parseRetryAfter: missing or garbage falls back to 60s (never NaN)", () => {
  for (const h of [undefined, "", "soon", "-5", "1.5"]) {
    const d = parseRetryAfter(h, NOW);
    assert.ok(!isNaN(d.getTime()), `NaN for ${String(h)}`);
    assert.equal(d.getTime(), NOW + DEFAULT_RETRY_AFTER_MS);
  }
});

test("weekStartUtc covers exactly 7 days including today", () => {
  assert.equal(weekStartUtc(new Date(NOW)), "2026-11-17T00:00:00.000Z");
});

test("aggregateBuckets sums input (incl. cache) and output, and finds today", () => {
  const report: RawUsageReport = {
    data: [
      {
        starting_at: "2026-11-22T00:00:00Z",
        ending_at: "2026-11-23T00:00:00Z",
        results: [{ uncached_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 10 }],
      },
      {
        starting_at: "2026-11-23T00:00:00Z",
        ending_at: "2026-11-24T00:00:00Z",
        results: [
          {
            uncached_input_tokens: 1000,
            cache_read_input_tokens: 0,
            cache_creation: { ephemeral_1h_input_tokens: 5, ephemeral_5m_input_tokens: 7 },
            output_tokens: 200,
          },
          { uncached_input_tokens: 1, output_tokens: 2 },
        ],
      },
    ],
  };
  const snap = aggregateBuckets(report, new Date(NOW));
  assert.deepEqual(snap.today, {
    startingAt: "2026-11-23T00:00:00Z",
    endingAt: "2026-11-24T00:00:00Z",
    inputTokens: 1013,
    outputTokens: 202,
  });
  assert.equal(snap.week.inputTokens, 1163);
  assert.equal(snap.week.outputTokens, 212);
  assert.equal(snap.week.startingAt, "2026-11-22T00:00:00Z");
  assert.equal(snap.week.endingAt, "2026-11-24T00:00:00Z");
});

test("aggregateBuckets: no bucket for today", () => {
  const snap = aggregateBuckets({ data: [] }, new Date(NOW));
  assert.equal(snap.today, null);
  assert.equal(snap.week.inputTokens, 0);
});

test("normalizeResponse converts 0-100 to 0-1 and drops malformed windows", () => {
  const snap = normalizeResponse({
    five_hour: { utilization: 26, resets_at: "2026-11-23T15:00:00Z" },
    seven_day: { utilization: 100, resets_at: "2026-11-28T00:00:00Z" },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: null as unknown as number, resets_at: "x" },
  });
  assert.equal(snap.fiveHour?.utilization, 0.26);
  assert.equal(snap.sevenDay?.utilization, 1);
  assert.equal(snap.sevenDayOpus, null);
  assert.equal(snap.sevenDaySonnet, null);
});

test("isExtensionError", () => {
  assert.equal(isExtensionError({ kind: "api-error", message: "x" }), true);
  assert.equal(isExtensionError({ five_hour: null }), false);
  assert.equal(isExtensionError(null), false);
  assert.equal(isExtensionError("api-error"), false);
});
