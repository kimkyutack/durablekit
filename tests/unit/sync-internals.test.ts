import { describe, expect, it } from "vitest";

import { deepFreeze } from "../../src/durable-object/deep-freeze.js";
import {
  SYNC_RATE_CAPACITY,
  SYNC_RATE_REFILL_MS,
  SyncRateLimiter,
} from "../../src/durable-object/sync-rate.js";

// Slice 3.2 internals (docs/SLICE_3_2_DESIGN.md §2.5, §6.5). Not public API.

describe("deepFreeze", () => {
  it("freezes every reachable object and array, iteratively", () => {
    const value = JSON.parse('{"a":{"b":[1,{"c":2}]},"d":[[3]]}') as {
      a: { b: [number, { c: number }] };
      d: number[][];
    };
    deepFreeze(value);
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.a)).toBe(true);
    expect(Object.isFrozen(value.a.b)).toBe(true);
    expect(Object.isFrozen(value.a.b[1])).toBe(true);
    expect(Object.isFrozen(value.d[0])).toBe(true);
    expect(() => {
      value.a.b[1].c = 9;
    }).toThrow(TypeError);
  });

  it("handles very deep nesting without recursion and passes scalars through", () => {
    let deep: unknown = 0;
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    expect(() => deepFreeze(deep)).not.toThrow();
    expect(deepFreeze(5)).toBe(5);
    expect(deepFreeze(null)).toBe(null);
  });
});

describe("SyncRateLimiter", () => {
  it("allows a burst of 3, then refills 1 token per second", () => {
    expect([SYNC_RATE_CAPACITY, SYNC_RATE_REFILL_MS]).toEqual([3, 1000]);
    const limiter = new SyncRateLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i += 1) expect(limiter.take("a", t0)).toEqual({ ok: true });
    expect(limiter.take("a", t0)).toEqual({ ok: false, retryAfterMs: 1000 });
    expect(limiter.take("a", t0 + 400)).toEqual({ ok: false, retryAfterMs: 600 });
    expect(limiter.take("a", t0 + 1000)).toEqual({ ok: true });
    expect(limiter.take("a", t0 + 1000)).toMatchObject({ ok: false });
    // Never more than capacity, however long the wait.
    for (let i = 0; i < 3; i += 1) expect(limiter.take("a", t0 + 60_000)).toEqual({ ok: true });
    expect(limiter.take("a", t0 + 60_000)).toMatchObject({ ok: false });
  });

  it("keeps participants independent and never grants tokens when the clock goes back", () => {
    const limiter = new SyncRateLimiter();
    for (let i = 0; i < 3; i += 1) limiter.take("a", 5000);
    expect(limiter.take("a", 5000)).toMatchObject({ ok: false });
    expect(limiter.take("b", 5000)).toEqual({ ok: true });
    expect(limiter.take("a", 1000)).toMatchObject({ ok: false });
  });

  it("prunes only full buckets above 256 entries, which never grants extra tokens", () => {
    const limiter = new SyncRateLimiter();
    for (let i = 0; i < 3; i += 1) limiter.take("drained", 0);
    for (let i = 0; i < 300; i += 1) limiter.take(`p${String(i)}`, 0);
    expect(limiter.size).toBeLessThanOrEqual(301);
    // Long after: every bucket is full again, so a sweep may drop them all.
    for (let i = 0; i < 300; i += 1) limiter.take(`q${String(i)}`, 10_000);
    expect(limiter.size).toBeLessThan(600);
    // A drained bucket that has not refilled is never dropped.
    const fresh = new SyncRateLimiter();
    for (let i = 0; i < 3; i += 1) fresh.take("drained", 0);
    for (let i = 0; i < 300; i += 1) fresh.take(`p${String(i)}`, 0);
    expect(fresh.take("drained", 0)).toMatchObject({ ok: false });
  });
});
