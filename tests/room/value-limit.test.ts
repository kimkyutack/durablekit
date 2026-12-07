import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import { expectError, expectOk, join, readState } from "./client.js";
import {
  LIMIT,
  countFrame,
  duplicateKeyFrame,
  largeStringFrame,
  ledgerIds,
  newRoomIn,
  watchJsonParse,
  withHooks,
} from "./slice-4-1-support.js";

// docs/SLICE_4_1_DESIGN.md §12.3, T3 (room level) and T4–T8: the value-count limit
// (Q-13: LIMIT = K + 16 = 16 400, K = 16 384; the 16 is a design margin, not measured).
//
// Written before the implementation. Tests that need Slice 4.1 behaviour fail until it
// exists; they are marked "(needs Slice 4.1)" in their names. Tests without the mark
// describe behaviour that must hold both before and after the implementation.

const LARGE = env.LARGE_FRAME_ROOM;
const QUICK = 1_500;

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

describe("T4: one large string versus many values (M = 1 MiB)", () => {
  it("a ≈ 1 MB string payload (5 values) is limited only by maxMessageBytes, not by the value limit", async () => {
    const id = await newRoomIn(LARGE, "t4-string");
    const alice = await join(LARGE, id, "alice");
    alice.sendRaw(largeStringFrame(1_000_000, "big"));
    expectOk(await alice.response("big", 10_000));
    alice.close();
  });

  it("a frame above the scan trigger (U ≥ 32 801) with few values is accepted: the trigger is not a rejection", async () => {
    const id = await newRoomIn(LARGE, "t4-trigger");
    const alice = await join(LARGE, id, "alice");
    const frame = largeStringFrame(40_000, "above-trigger");
    expect(frame.length).toBeGreaterThanOrEqual(2 * LIMIT + 1);
    alice.sendRaw(frame);
    expectOk(await alice.response("above-trigger", 5_000));
    alice.close();
  });

  it("(needs Slice 4.1) a frame of a similar size with LIMIT + 1 values is rejected", async () => {
    const id = await newRoomIn(LARGE, "t4-values");
    const alice = await join(LARGE, id, "alice");
    alice.sendRaw(countFrame(LIMIT + 1, "many"));
    expectError(await alice.response(null, QUICK), "INVALID_MESSAGE");
    alice.close();
  });
});

describe("T5: LIMIT − 1, LIMIT, LIMIT + 1 on the scan path", () => {
  it("LIMIT − 1 and LIMIT values are accepted", async () => {
    const id = await newRoomIn(LARGE, "t5-ok");
    const alice = await join(LARGE, id, "alice");
    for (const [n, rid] of [
      [LIMIT - 1, "below"],
      [LIMIT, "at"],
    ] as const) {
      const frame = countFrame(n, rid);
      expect(frame.length).toBeGreaterThanOrEqual(2 * LIMIT - 3);
      alice.sendRaw(frame);
      expectOk(await alice.response(rid, 5_000));
    }
    alice.close();
  });

  it("(needs Slice 4.1) LIMIT + 1 values are rejected before parsing: INVALID_MESSAGE, id null", async () => {
    const id = await newRoomIn(LARGE, "t5-over");
    const alice = await join(LARGE, id, "alice");
    const frame = countFrame(LIMIT + 1, "over");
    expect(frame.length).toBeGreaterThanOrEqual(2 * LIMIT + 1); // on the scan path
    alice.sendRaw(frame);
    const response = await alice.response(null, QUICK);
    expectError(response, "INVALID_MESSAGE");
    expect(response.error.details).toBeUndefined(); // no new reason (Q-13)
    alice.close();
  });
});

describe("T6: default room (M = 16 KiB) never reaches the limit", () => {
  it("the densest envelope-valid frame (8 177 values, 16 383 bytes) is accepted", async () => {
    const id = await newRoomIn(env.GAME_ROOM, "t6-dense");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const frame = countFrame(8_177, "i"); // one-character id, as in §5.9.2
    expect(frame.length).toBe(16_383);
    alice.sendRaw(frame);
    expectOk(await alice.response("i", 5_000));
    alice.close();
  });

  it("the theoretical bound (8 192 values) is a non-request text, rejected after parsing by envelope validation", async () => {
    const id = await newRoomIn(env.GAME_ROOM, "t6-bound");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const text = "[" + new Array<string>(8_191).fill("0").join(",") + "]";
    expect(text.length).toBe(16_383);
    const parse = watchJsonParse();
    restore = () => {
      parse.restore();
    };
    alice.sendRaw(text);
    expectError(await alice.response(null, 5_000), "INVALID_MESSAGE");
    // Below the scan trigger the frame reaches JSON.parse: it was not a value-limit rejection.
    expect(parse.parsed(text)).toBe(true);
    alice.close();
  });
});

describe("T7: a pre-scan rejection never reaches JSON.parse", () => {
  it("(needs Slice 4.1) the rejected text is never a JSON.parse argument; id null; no ledger row; no state change", async () => {
    const id = await newRoomIn(LARGE, "t7");
    const alice = await join(LARGE, id, "alice");
    const before = await readState(LARGE.getByName(id));
    const frame = countFrame(LIMIT + 1, "t7-over");
    const parse = watchJsonParse();
    restore = () => {
      parse.restore();
    };
    alice.sendRaw(frame);
    const response = await alice.response(null, QUICK);
    expectError(response, "INVALID_MESSAGE");
    expect(response.id).toBeNull();
    expect(parse.parsed(frame)).toBe(false);
    expect(await ledgerIds(LARGE, id)).not.toContain("t7-over");
    expect((await readState(LARGE.getByName(id))).version).toBe(before.version);
    alice.close();
  });

  it("(needs Slice 4.1) the rejection is not a violation (the ingress token was spent)", async () => {
    const id = await newRoomIn(LARGE, "t7-violation");
    const alice = await join(LARGE, id, "alice");
    alice.sendRaw(countFrame(LIMIT + 1, "t7-v"));
    expectError(await alice.response(null, QUICK), "INVALID_MESSAGE");
    const limiter = await withHooks(LARGE, id, (hooks) => hooks.limiter("alice"));
    expect(limiter?.violations ?? 0).toBe(0);
    alice.close();
  });
});

describe("T3 (room level): duplicate keys are counted by occurrence", () => {
  it("(needs Slice 4.1) LIMIT + 1 occurrences but 6 parsed values is rejected by the scanner", async () => {
    const id = await newRoomIn(LARGE, "t3-dup");
    const alice = await join(LARGE, id, "alice");
    const frame = duplicateKeyFrame(LIMIT + 1, "dup");
    alice.sendRaw(frame);
    // A post-parse check alone would see 6 values and accept the frame.
    expectError(await alice.response(null, QUICK), "INVALID_MESSAGE");
    expect(await ledgerIds(LARGE, id)).not.toContain("dup");
    alice.close();
  });
});

describe("T8: the post-parse check backs up the parsed count", () => {
  it("(needs Slice 4.1) with the scanner disabled, LIMIT + 1 parsed values are rejected with the frame's id; LIMIT passes", async () => {
    const id = await newRoomIn(LARGE, "t8");
    const alice = await join(LARGE, id, "alice");
    await withHooks(LARGE, id, (hooks) => {
      hooks.setScannerOverride(() => false);
    });
    try {
      alice.sendRaw(countFrame(LIMIT + 1, "pp-over"));
      const response = await alice.response("pp-over", QUICK);
      expectError(response, "INVALID_MESSAGE");
      expect(response.id).toBe("pp-over");
      expect(await ledgerIds(LARGE, id)).not.toContain("pp-over");
      alice.sendRaw(countFrame(LIMIT, "pp-at"));
      expectOk(await alice.response("pp-at", 5_000));
    } finally {
      await withHooks(LARGE, id, (hooks) => {
        hooks.setScannerOverride(null);
      });
      alice.close();
    }
  });
});
