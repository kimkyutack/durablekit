// Slice 4.2a snapshot table (docs/SLICE_4_2_DESIGN.md §4.8.13, FG24–FG27): reference
// counting per key, removal at zero, the pinned-size budget and its empty exception.
import { describe, expect, it } from "vitest";

import { SnapshotTable, utf8ByteLength } from "../../src/durable-object/validate-snapshots.js";

describe("SnapshotTable", () => {
  it("FG24: one entry per key, shared by leases, removed when the last lease ends", () => {
    const table = new SnapshotTable<object>();
    let builds = 0;
    const build = () => {
      builds += 1;
      return Object.freeze({ n: builds });
    };
    const a = table.lease("1:5", 100, 1_000, build);
    const b = table.lease("1:5", 100, 1_000, build);
    if (a === null || b === null) throw new Error("refused");
    expect(a.value).toBe(b.value);
    expect(builds).toBe(1);
    expect(table.view()).toEqual({ entries: { "1:5": 2 }, bytes: 100 });
    a.end();
    a.end(); // idempotent
    expect(table.view()).toEqual({ entries: { "1:5": 1 }, bytes: 100 });
    b.end();
    expect(table.view()).toEqual({ entries: {}, bytes: 0 });
    const c = table.lease("1:5", 100, 1_000, build);
    expect(c?.value).not.toBe(a.value); // a new object after removal
    expect(builds).toBe(2);
  });

  it("FG26: a new key beyond the budget is refused until a pin ends", () => {
    const table = new SnapshotTable<string>();
    const budget = 2 * 1_024;
    const v1 = table.lease("v1", 900, budget, () => "v1");
    const v2 = table.lease("v2", 900, budget, () => "v2");
    expect(v1).not.toBeNull();
    expect(v2).not.toBeNull();
    expect(table.admits("v3", 900, budget)).toBe(false);
    expect(table.lease("v3", 900, budget, () => "v3")).toBeNull();
    // A pinned key is still shared without any check.
    expect(table.lease("v2", 900, budget, () => "x")?.value).toBe("v2");
    v1?.end();
    expect(table.lease("v3", 900, budget, () => "v3")?.value).toBe("v3");
  });

  it("FG27: with nothing pinned, any size is admitted", () => {
    const table = new SnapshotTable<string>();
    expect(table.admits("big", 10_000, 2_048)).toBe(true);
    const big = table.lease("big", 10_000, 2_048, () => "big");
    expect(big).not.toBeNull();
    expect(table.lease("other", 1, 2_048, () => "other")).toBeNull();
  });

  it("never removes a referenced entry; a failed build pins nothing", () => {
    const table = new SnapshotTable<string>();
    const held = table.lease("k", 10, 100, () => "k");
    expect(() =>
      table.lease("bad", 10, 100, () => {
        throw new Error("parse failed");
      }),
    ).toThrow("parse failed");
    expect(table.view()).toEqual({ entries: { k: 1 }, bytes: 10 });
    expect(held?.value).toBe("k");
  });

  it("utf8ByteLength matches TextEncoder", () => {
    const encoder = new TextEncoder();
    for (const text of ["", "abc", "é", "한글", "😀", "a😀b", "\ud800", "x\udc00y"]) {
      expect(utf8ByteLength(text)).toBe(encoder.encode(text).byteLength);
    }
  });
});
