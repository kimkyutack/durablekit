// Slice 4.2a accounting (docs/SLICE_4_2_DESIGN.md §4.8.8, §4.8.9, §4.8.12, §4.8.14):
// orphan ownership, the split allowance / pool release, and the validate limits VP, VS
// and VRA. Pure, deterministic tests of `AdmissionAccounting`; the room tests cover the
// same rules end to end.
import { describe, expect, it } from "vitest";

import {
  ALLOWANCE_POOL_COST,
  AdmissionAccounting,
  VALIDATES_PER_PARTICIPANT,
  VALIDATE_POOL_LINKS,
  type AdmissionRecord,
  type AdmissionSnapshot,
} from "../../src/durable-object/admission.js";

const SMALL = 1_256; // a 100-byte frame (§4.8.5)
const S_DEFAULT = 4_194_304; // shared pool, M = 16 KiB
const M_LARGE = 1024 * 1024; // S = F(M) = 5 638 016

function admitted(accounting: AdmissionAccounting, p: string, seated: boolean, cost: number) {
  const result = accounting.admitFrame(p, seated, cost);
  if (!result.ok) throw new Error(`not admitted: ${result.reason}`);
  return result.record;
}

/** Checks that no counter is negative. */
function expectNonNegative(s: AdmissionSnapshot): void {
  const usages = [
    ...Object.values(s.pools),
    ...Object.values(s.participants),
    ...Object.values(s.sockets),
    ...Object.values(s.orphans),
    ...Object.values(s.allowances),
    s.validates.shared,
    s.validates.allowance,
  ];
  for (const u of usages) {
    expect(u.au).toBeGreaterThanOrEqual(0);
    expect(u.links).toBeGreaterThanOrEqual(0);
  }
  expect(s.returnedRecords).toBeLessThanOrEqual(s.admittedRecords);
}

function expectDrained(s: AdmissionSnapshot): void {
  expectNonNegative(s);
  for (const pool of Object.values(s.pools)) expect(pool).toEqual({ au: 0, links: 0 });
  expect(s.participants).toEqual({});
  expect(s.sockets).toEqual({});
  expect(s.orphans).toEqual({});
  expect(s.allowances).toEqual({});
  expect(s.validates).toEqual({
    shared: { au: 0, links: 0 },
    allowance: { au: 0, links: 0 },
    participants: {},
  });
  expect(s.returnedRecords).toBe(s.admittedRecords);
}

describe("Q-A8: orphan ownership and the split release (§4.8.12)", () => {
  it("FG1/FG19: the deadline frees the participant quota and the allowance, not the pool", () => {
    const a = new AdmissionAccounting(4, 16_384);
    const record = admitted(a, "p", true, SMALL);
    expect(record.pool).toBe("allowance");
    const before = a.snapshot();
    expect(before.allowances.p).toEqual({ au: SMALL, links: 1 });

    a.orphan(record);
    const after = a.snapshot();
    expect(after.participants.p).toBeUndefined(); // −1 link, −c
    expect(after.orphans.p).toEqual({ au: SMALL, links: 1 }); // +1, +c
    expect(after.allowances.p).toBeUndefined(); // I1: returned now
    expect(after.pools).toEqual(before.pools); // I2: pool unchanged
    expect(after.admittedRecords).toBe(before.admittedRecords);
    expect(after.returnedRecords).toBe(before.returnedRecords);
    expect(record.allowanceReleased).toBe(true);
    expect(record.released).toBe(false);
    expectNonNegative(after);
  });

  it("FG20: a late settle returns the pool once and never the allowance again", () => {
    const a = new AdmissionAccounting(4, 16_384);
    const record = admitted(a, "p", true, SMALL);
    a.orphan(record);
    // p uses its returned allowance again before the orphan settles.
    const live = admitted(a, "p", true, SMALL);
    expect(live.pool).toBe("allowance");
    expect(a.snapshot().allowances.p).toEqual({ au: SMALL, links: 1 });

    a.release(record); // I3
    let s = a.snapshot();
    expect(s.pools.allowance).toEqual({ au: SMALL, links: 1 }); // only `live` left
    expect(s.allowances.p).toEqual({ au: SMALL, links: 1 }); // I4: not decremented twice
    expect(s.orphans).toEqual({});
    expect(s.returnedRecords).toBe(1);

    a.release(record); // second call: no-op
    a.orphan(record); // orphan after release: no-op
    s = a.snapshot();
    expect(s.returnedRecords).toBe(1);
    expect(s.allowances.p).toEqual({ au: SMALL, links: 1 });

    a.release(live);
    expectDrained(a.snapshot());
  });

  it("FG3: a shared-pool orphan returns the shared pool once, at settle", () => {
    const a = new AdmissionAccounting(4, 16_384);
    const record = admitted(a, "p", false, SMALL); // unseated: shared pool only
    expect(record.pool).toBe("shared");
    a.orphan(record);
    expect(a.snapshot().pools.shared).toEqual({ au: SMALL, links: 1 });
    a.release(record);
    a.release(record);
    expectDrained(a.snapshot());
  });

  it("a second orphan() call is a no-op; a socket-owned record is never orphaned", () => {
    const a = new AdmissionAccounting(4, 16_384);
    const record = admitted(a, "p", true, SMALL);
    a.orphan(record);
    const once = a.snapshot();
    a.orphan(record);
    expect(a.snapshot()).toEqual(once);

    const backlog = a.admitBacklog("c1", 100);
    if (backlog === null) throw new Error("backlog refused");
    const sockets = a.snapshot().sockets;
    a.orphan(backlog);
    expect(a.snapshot().sockets).toEqual(sockets);
    expect(a.snapshot().orphans.p).toEqual(once.orphans.p);
    a.release(backlog);
    a.release(record);
    expectDrained(a.snapshot());
  });

  it("4.1 behaviour is unchanged for records that are never orphaned", () => {
    const a = new AdmissionAccounting(4, 16_384);
    const records: AdmissionRecord[] = [];
    for (let i = 0; i < 10; i += 1) records.push(admitted(a, "p", true, SMALL));
    const leave = a.admitLeave("p", true, 1_000);
    if (leave === null) throw new Error("leave refused");
    const hello = a.admitHello("c1");
    if (hello === null) throw new Error("hello refused");
    for (const r of records) a.release(r);
    a.release(leave);
    a.release(hello);
    expectDrained(a.snapshot());
    expect(records.every((r) => r.allowanceReleased && r.released)).toBe(true);
  });

  it("FG12: hasRecords stays true while only orphans of p exist", () => {
    const a = new AdmissionAccounting(4, 16_384);
    const record = admitted(a, "p", true, SMALL);
    a.orphan(record);
    expect(a.snapshot().participants.p).toBeUndefined();
    expect(a.hasRecords("p")).toBe(true);
    a.release(record);
    expect(a.hasRecords("p")).toBe(false);
  });

  it("FG21: a never-settling validate does not keep p's allowance", () => {
    // N = 1000: a_cost = 4 194 au, a_links = 1 — one small frame fills p's allowance.
    const a = new AdmissionAccounting(1000, 16_384);
    const hung = admitted(a, "p", true, SMALL);
    expect(hung.pool).toBe("allowance");
    expect(admitted(a, "p", true, SMALL).pool).toBe("shared"); // allowance full
    a.orphan(hung); // never released afterwards
    expect(admitted(a, "p", true, SMALL).pool).toBe("allowance"); // I5
  });

  it("FG23: with zero spare allowance capacity, q's frame falls through to the shared pool", () => {
    // N = 2: 2 · a_cost = RES exactly, so an orphan's usage displaces q (R17). M = 1 MiB so
    // that one frame may cost a whole allowance (P_cost = 5 638 016 au).
    const a = new AdmissionAccounting(2, M_LARGE);
    const aCost = Math.floor(ALLOWANCE_POOL_COST / 2);
    const big = 4 * 4_000 + 784; // fits a_cost
    const orphaned = admitted(a, "p", true, big);
    a.orphan(orphaned);
    // p refills its whole allowance with live frames (cost exactly a_cost in total).
    expect(admitted(a, "p", true, aCost).pool).toBe("allowance");
    // q's frame fits its own allowance, but not the pool total: shared, not rejected.
    const q = admitted(a, "q", true, aCost);
    expect(q.pool).toBe("shared");
    a.release(orphaned);
    expect(admitted(a, "q", true, aCost).pool).toBe("allowance");
  });
});

describe("Q-A9 / §4.8.12: validate limits VP, VS and VRA", () => {
  it("FG13–FG15: empty exception, refusal while held, admission after the hold ends", () => {
    const a = new AdmissionAccounting(8, M_LARGE);
    const sharedQuarter = Math.floor(5_638_016 / 4);
    const big = sharedQuarter + 4; // > S/4 and > a_cost: shared pool
    const first = admitted(a, "p", true, big);
    expect(first.pool).toBe("shared");
    expect(a.validateRefusal("p", first)).toBeNull(); // FG13: VS.links = 0
    const hold = a.startValidate("p", first);
    expect(a.snapshot().validates.shared).toEqual({ au: big, links: 1 });

    const second = admitted(a, "q", true, SMALL + 1_000_000);
    expect(second.pool).toBe("shared");
    expect(a.validateRefusal("q", second)).toBe("room-overloaded"); // FG14

    a.endValidate(hold);
    a.endValidate(hold); // idempotent
    expect(a.validateRefusal("q", second)).toBeNull(); // FG15
  });

  it("FG16: an orphan keeps its VS share; a second shared validate stays refused", () => {
    const a = new AdmissionAccounting(8, M_LARGE);
    const big = Math.floor(5_638_016 / 4) + 4;
    const first = admitted(a, "p", true, big);
    const hold = a.startValidate("p", first);
    a.orphan(first); // deadline: VS unchanged
    expect(a.snapshot().validates.shared).toEqual({ au: big, links: 1 });
    const second = admitted(a, "q", true, SMALL + 1_000_000);
    expect(a.validateRefusal("q", second)).toBe("room-overloaded");
    // The orphan settles: pool and hold are returned once.
    a.release(first);
    a.endValidate(hold);
    expect(a.validateRefusal("q", second)).toBeNull();
  });

  it("FG17: allowance and shared validates are counted apart", () => {
    const a = new AdmissionAccounting(8, M_LARGE);
    const inAllowance = admitted(a, "a", true, SMALL);
    const inShared = admitted(a, "b", true, Math.floor(5_638_016 / 4) + 4);
    expect([inAllowance.pool, inShared.pool]).toEqual(["allowance", "shared"]);
    const ha = a.startValidate("a", inAllowance);
    const hb = a.startValidate("b", inShared);
    let s = a.snapshot();
    expect(s.validates.allowance).toEqual({ au: SMALL, links: 1 });
    expect(s.validates.shared).toEqual({ au: inShared.cost, links: 1 });
    // VS is full for big frames, but a's next allowance validate is not refused.
    const next = admitted(a, "a", true, SMALL);
    expect(a.validateRefusal("a", next)).toBeNull();
    // Timing out a's validate changes a's allowance, not VS and not the shared pool.
    const sharedBefore = s.pools.shared;
    a.orphan(inAllowance);
    s = a.snapshot();
    expect(s.allowances.a).toEqual({ au: SMALL, links: 1 }); // `next` only
    expect(s.validates.shared).toEqual({ au: inShared.cost, links: 1 });
    expect(s.pools.shared).toEqual(sharedBefore);
    a.release(inAllowance);
    a.endValidate(ha);
    a.endValidate(hb);
    a.release(inShared);
    a.release(next);
    expectDrained(a.snapshot());
  });

  it("VP(p): the ninth outstanding validate of one participant is queue-full", () => {
    const a = new AdmissionAccounting(1, 16_384);
    const holds = [];
    for (let i = 0; i < VALIDATES_PER_PARTICIPANT; i += 1) {
      const r = admitted(a, "p", true, SMALL);
      expect(a.validateRefusal("p", r)).toBeNull();
      holds.push(a.startValidate("p", r));
    }
    const ninth = admitted(a, "p", true, SMALL);
    expect(a.validateRefusal("p", ninth)).toBe("queue-full");
    expect(a.validateRefusal("q", admitted(a, "q", true, SMALL))).toBeNull();
    expect(a.snapshot().validates.participants).toEqual({ p: 8 });
  });

  it("FG22: the 257th allowance-pool validate room-wide is room-overloaded", () => {
    // N = 1000 seats, 33 participants with 8 small allowance validates each would be 264.
    const a = new AdmissionAccounting(1000, 16_384);
    let started = 0;
    let refused = 0;
    for (let p = 0; p < 300; p += 1) {
      const r = admitted(a, `p${String(p)}`, true, SMALL);
      expect(r.pool).toBe("allowance");
      if (a.validateRefusal(`p${String(p)}`, r) === null) {
        a.startValidate(`p${String(p)}`, r);
        started += 1;
      } else refused += 1;
    }
    expect(started).toBe(VALIDATE_POOL_LINKS);
    expect(refused).toBe(300 - VALIDATE_POOL_LINKS);
    expect(a.snapshot().validates.allowance.links).toBe(VALIDATE_POOL_LINKS);
    // A frame without validate from a refused participant is still admitted.
    expect(admitted(a, "p299", true, SMALL).pool).toBe("shared");
  });

  it("FG5/FG18: a burst never exceeds 256 links or a quarter of the pool (except one hold)", () => {
    const a = new AdmissionAccounting(1000, 16_384);
    const quarter = Math.floor(S_DEFAULT / 4);
    const costs = [800_000, 300_000, 5_000, SMALL, SMALL];
    for (let i = 0; i < 2_000; i += 1) {
      const p = `p${String(i)}`;
      const cost = costs[i % costs.length] ?? SMALL;
      const result = a.admitFrame(p, false, cost); // unseated: shared pool
      if (!result.ok) continue;
      if (a.validateRefusal(p, result.record) === null) a.startValidate(p, result.record);
      const vs = a.snapshot().validates.shared;
      expect(vs.links).toBeLessThanOrEqual(VALIDATE_POOL_LINKS);
      if (vs.links > 1) expect(vs.au).toBeLessThanOrEqual(quarter);
    }
  });

  it("FG6: a frame larger than a quarter of the pool validates only alone", () => {
    const a = new AdmissionAccounting(8, M_LARGE);
    const huge = admitted(a, "p", true, 3_000_000);
    expect(huge.pool).toBe("shared");
    const hold = a.startValidate("p", huge);
    expect(a.snapshot().validates.shared.au).toBeGreaterThan(Math.floor(5_638_016 / 4));
    expect(a.validateRefusal("q", admitted(a, "q", false, SMALL))).toBe("room-overloaded");
    a.endValidate(hold);
  });
});
