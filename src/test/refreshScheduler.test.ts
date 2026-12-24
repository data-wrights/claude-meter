import { test } from "node:test";
import * as assert from "node:assert/strict";
import {
  clampRetryDelay, DEFAULT_RETRY_DELAY_MS, MIN_RETRY_DELAY_MS, RefreshScheduler,
} from "../refreshScheduler";

test("clampRetryDelay guards NaN, negatives and tiny delays", () => {
  assert.equal(clampRetryDelay(NaN), DEFAULT_RETRY_DELAY_MS);
  assert.equal(clampRetryDelay(Infinity), DEFAULT_RETRY_DELAY_MS);
  assert.equal(clampRetryDelay(-5), MIN_RETRY_DELAY_MS);
  assert.equal(clampRetryDelay(0), MIN_RETRY_DELAY_MS);
  assert.equal(clampRetryDelay(30_000), 30_000);
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

test("trigger coalesces concurrent calls into one follow-up run", async () => {
  let calls = 0;
  const gates = [deferred(), deferred()];
  const scheduler = new RefreshScheduler(async () => {
    await gates[calls++].promise;
  });

  const first = scheduler.trigger();
  const second = scheduler.trigger();
  const third = scheduler.trigger();
  assert.equal(calls, 1, "only one run while in flight");

  gates[0].resolve();
  await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2, "exactly one queued follow-up");

  gates[1].resolve();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2);
  scheduler.dispose();
});

test("trigger survives a throwing callback and reports it", async () => {
  const errors: unknown[] = [];
  const scheduler = new RefreshScheduler(() => Promise.reject(new Error("boom")), (e) => errors.push(e));
  await scheduler.trigger();
  await scheduler.trigger();
  assert.equal(errors.length, 2);
  scheduler.dispose();
});
