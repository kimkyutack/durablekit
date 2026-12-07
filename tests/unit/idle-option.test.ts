// Slice 4.2b: `idleTimeoutMs` option (docs/SLICE_4_2B_DESIGN_REVIEW.md §9 I1–I3, ADR-0027).
import { describe, expect, it } from "vitest";

import { CLOSE_CODES, defineRoom } from "../../src/index.js";
import { MAX_IDLE_TIMEOUT_MS, MIN_IDLE_TIMEOUT_MS } from "../../src/room/define-room.js";

const base = { initialState: () => ({}) };
const RANGE = "idleTimeoutMs must be 0 or an integer from 30000 to 3600000.";

describe("idleTimeoutMs", () => {
  it("I1: is off by default; 0 is off; the range is 30 s – 1 h", () => {
    expect([MIN_IDLE_TIMEOUT_MS, MAX_IDLE_TIMEOUT_MS]).toEqual([30_000, 3_600_000]);
    expect(() => defineRoom(base)).not.toThrow();
    expect(() => defineRoom({ ...base, idleTimeoutMs: 0 })).not.toThrow();
    for (const ok of [30_000, 120_000, 3_600_000]) {
      expect(() =>
        defineRoom({ ...base, idleTimeoutMs: ok, reconnectGraceMs: 60_000 }),
      ).not.toThrow();
    }
  });

  it("I2: rejects values outside the range and non-integers", () => {
    for (const bad of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      29_999,
      3_600_001,
      "30000" as unknown as number,
    ]) {
      expect(() => defineRoom({ ...base, idleTimeoutMs: bad, reconnectGraceMs: 60_000 })).toThrow(
        new TypeError(RANGE),
      );
    }
  });

  it("I3: requires a reconnect grace (Q-7), with no grace of its own", () => {
    for (const grace of [undefined, 0]) {
      expect(() =>
        defineRoom({
          ...base,
          idleTimeoutMs: 30_000,
          ...(grace === undefined ? {} : { reconnectGraceMs: grace }),
        }),
      ).toThrow(new TypeError("idleTimeoutMs requires reconnectGraceMs > 0."));
    }
  });

  it("Q-4: the idle close code is 4408", () => {
    expect(CLOSE_CODES.IDLE_TIMEOUT).toBe(4408);
  });
});
