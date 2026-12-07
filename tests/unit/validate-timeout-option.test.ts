// Slice 4.2a: `validateTimeoutMs` option (docs/SLICE_4_2_DESIGN.md §4.7, Q-A1).
import { describe, expect, it } from "vitest";

import { defineRoom } from "../../src/index.js";
import {
  DEFAULT_VALIDATE_TIMEOUT_MS,
  MAX_VALIDATE_TIMEOUT_MS,
  MIN_VALIDATE_TIMEOUT_MS,
} from "../../src/room/define-room.js";

const base = { initialState: () => ({}) };

describe("validateTimeoutMs", () => {
  it("defaults to 10 s within 100 ms – 60 s", () => {
    expect([DEFAULT_VALIDATE_TIMEOUT_MS, MIN_VALIDATE_TIMEOUT_MS, MAX_VALIDATE_TIMEOUT_MS]).toEqual(
      [10_000, 100, 60_000],
    );
    expect(() => defineRoom(base)).not.toThrow();
    for (const ok of [100, 10_000, 60_000]) {
      expect(() => defineRoom({ ...base, validateTimeoutMs: ok })).not.toThrow();
    }
  });

  it("rejects values outside the range, non-integers and 0 (no switch to disable it)", () => {
    for (const bad of [0, 99, 60_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => defineRoom({ ...base, validateTimeoutMs: bad })).toThrow(
        "validateTimeoutMs must be an integer from 100 to 60000.",
      );
    }
  });
});
