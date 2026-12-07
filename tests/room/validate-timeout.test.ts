// Slice 4.2a — validate deadline, orphan accounting, validate limits and shared snapshots
// (docs/SLICE_4_2_DESIGN.md §4, §4.8.12–§4.8.14). Real workerd + SQLite. Ordering is
// forced with gates (deferred promises) and recorded events, never with elapsed-time
// assertions: the only real waits are the fixtures' 100 ms validate deadlines.
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ValidateContext } from "../../src/index.js";
import { FIXTURE_VALIDATE_TIMEOUT_MS, type PlayerData, type TestState } from "./fixture/worker.js";
import { contextOf, eventsWithPrefix, openGate, releaseGate } from "./fixture/gates.js";
import { expectError, expectOk, join, readState, type RoomTestClient } from "./client.js";
import {
  doStub,
  expectConsistent,
  expectDrained,
  ledgerIds,
  newRoomIn,
  requestFrame,
  withHooks,
  type AnyNamespace,
} from "./slice-4-1-support.js";

type Ctx = ValidateContext<TestState, PlayerData, unknown>;

const TIMEOUT_ROOM = env.VALIDATE_TIMEOUT_ROOM as unknown as AnyNamespace;
const GAME = env.GAME_ROOM as unknown as AnyNamespace;
const LARGE = env.LARGE_FRAME_ROOM as unknown as AnyNamespace;
const BUDGET = env.SNAPSHOT_BUDGET_ROOM as unknown as AnyNamespace;

// Events are awaited with `eventRecorded` (below), not `waitForEvent`: a promise the room
// object resolves continues the test in that object's I/O context, where workerd refuses
// to use the test's sockets. Every test uses its own room; sockets are left to the runner.

/**
 * Waits until `event` was recorded, polling the event log from the test's own I/O context
 * (a timer created here), so the test continues in its own context. This waits for an
 * event; it asserts nothing about elapsed time. Fails after `limit` polls.
 */
async function eventRecorded(event: string, limit = 5_000): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    if (eventsWithPrefix(event).length > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`event not recorded: ${event}`);
}

/** Runs `fn` inside the room object's I/O context (gates must be created there). */
function inRoom<T>(ns: AnyNamespace, id: string, fn: () => T): Promise<T> {
  return runInDurableObject(doStub(ns, id), () => fn());
}

function reasonOf(response: unknown): unknown {
  return (response as { error?: { details?: { reason?: unknown } } }).error?.details?.reason;
}

async function expectTimeout(client: RoomTestClient, rid: string): Promise<void> {
  const response = await client.response(rid, 5_000);
  expectError(response, "REQUEST_TIMEOUT");
  expect(reasonOf(response)).toBe("validate-timeout");
}

/** A `gate:inc` frame whose admission cost is exactly `cost` au (4·U + 784, see T13). */
function gateFrameOfCost(cost: number, rid: string, gate: string): string {
  const bytes = (cost - 784) / 4;
  if (!Number.isInteger(bytes)) throw new RangeError(`cost ${String(cost)} is not reachable`);
  const base = JSON.stringify({ v: 1, type: "gate:inc", id: rid, payload: { gate, pad: "" } });
  return JSON.stringify({
    v: 1,
    type: "gate:inc",
    id: rid,
    payload: { gate, pad: "x".repeat(bytes - base.length) },
  });
}

describe("validate deadline (§4.1–§4.4)", () => {
  it("VT1: answers REQUEST_TIMEOUT, advances the queue, never applies the late result", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "vt1");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`vt1-${id}`));
    const alice = await join(TIMEOUT_ROOM, id, "alice");

    alice.sendRaw(requestFrame("gate:inc", { gate }, "x"));
    await expectTimeout(alice, "x");
    expect(eventsWithPrefix(`${gate}/x:`)).toEqual([`${gate}/x:validate-start`]);

    // The queue advanced: the next request is answered while the orphan still runs.
    expectOk(await alice.request("counter:inc", { by: 5 }, "y"));

    // Orphan accounting right after the deadline (§4.8.12 I1, I2).
    const held = await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting());
    expectConsistent(held);
    expect(held.orphans.alice).toBeDefined();
    expect(held.orphans.alice?.links).toBe(1);
    expect(held.allowances.alice).toBeUndefined();
    expect(held.pools.allowance.links).toBe(1); // the orphan's pool usage stays
    expect(held.validates.participants).toEqual({ alice: 1 });
    expect(held.admittedRecords - held.returnedRecords).toBe(1);

    // The orphan settles: its result is ignored, the pool is returned once (I3, I4).
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
    await eventRecorded(`${gate}/x:validate-end`);
    expectDrained(await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting()));
    expect(eventsWithPrefix(`${gate}/x:handler`)).toEqual([]);
    const { state } = await readState(doStub(TIMEOUT_ROOM, id));
    expect(state.counter).toBe(5);
    expect(state.log).toEqual(["y"]);
    expect(await ledgerIds(TIMEOUT_ROOM, id)).toEqual(["y"]); // a timeout is not recorded

    // A retry with the same id runs validate again and applies once (§4.4).
    const retried = await alice.request("gate:inc", { gate }, "x");
    expectOk(retried);
    expect(retried.result).toEqual({ counter: 6 });
    expect(eventsWithPrefix(`${gate}/x:handler`)).toEqual([`${gate}/x:handler`]);
  });

  it("VT2: reports the timeout once to onError (phase validate)", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "vt2");
    const stub = env.VALIDATE_TIMEOUT_ROOM.getByName(id);
    await stub.takeErrors();
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`vt2-${id}`));
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    alice.sendRaw(requestFrame("gate:inc", { gate }, "t"));
    await expectTimeout(alice, "t");
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
    await eventRecorded(`${gate}/t:validate-end`);
    const errors = (await stub.takeErrors()).filter((e) => e.info.requestId === "t");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.info.phase).toBe("validate");
    expect(errors[0]?.message).toBe(
      `validate did not settle within ${String(FIXTURE_VALIDATE_TIMEOUT_MS)} ms.`,
    );
  });

  it("FG4: a validate settling right after the deadline gives exactly one outcome", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "fg4");
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    const outcomes: string[] = [];
    for (const afterMs of [FIXTURE_VALIDATE_TIMEOUT_MS - 1, FIXTURE_VALIDATE_TIMEOUT_MS]) {
      const rid = `race-${String(afterMs)}`;
      const response = await alice.request("validate:after", { afterMs }, rid);
      await eventRecorded(`after/${rid}:validate-end`);
      const handled = eventsWithPrefix(`after/${rid}:handler`);
      if (response.ok) {
        expect(handled).toHaveLength(1);
        outcomes.push("applied");
      } else {
        expectError(response, "REQUEST_TIMEOUT");
        expect(handled).toEqual([]);
        outcomes.push("timeout");
      }
    }
    expect(outcomes).toHaveLength(2);
    // Whatever won, the record and the hold were returned exactly once.
    expectDrained(await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting()));
    const { state } = await readState(doStub(TIMEOUT_ROOM, id));
    expect(state.counter).toBe(outcomes.filter((o) => o === "applied").length);
  });

  it("FG21/VP: hung validates keep only the outstanding count; the 9th is queue-full", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "vp");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`vp-${id}`));
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    for (let i = 0; i < 8; i += 1) {
      alice.sendRaw(requestFrame("gate:inc", { gate }, `h${String(i)}`));
      await expectTimeout(alice, `h${String(i)}`);
    }
    const hung = await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting());
    expect(hung.validates.participants).toEqual({ alice: 8 });
    expect(hung.orphans.alice?.links).toBe(8);
    expect(hung.participants.alice).toBeUndefined(); // the quota holds live work only
    expect(hung.allowances.alice).toBeUndefined(); // I5: no allowance held by orphans

    alice.sendRaw(requestFrame("gate:inc", { gate }, "ninth"));
    const ninth = await alice.response("ninth", 5_000);
    expectError(ninth, "RATE_LIMITED");
    expect(reasonOf(ninth)).toBe("queue-full");
    expect(eventsWithPrefix(`${gate}/ninth:`)).toEqual([]); // validate not invoked
    // Messages without validate still work.
    expectOk(await alice.request("gate:plain", { gate }, "plain"));

    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
    for (let i = 0; i < 8; i += 1) await eventRecorded(`${gate}/h${String(i)}:validate-end`);
    expectDrained(await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting()));
  });

  it("FG7: replacing the connection keeps the orphan counters of the participant", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "fg7");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`fg7-${id}`));
    const first = await join(TIMEOUT_ROOM, id, "alice");
    first.sendRaw(requestFrame("gate:inc", { gate }, "o1"));
    await expectTimeout(first, "o1");
    const before = await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting());

    await join(TIMEOUT_ROOM, id, "alice"); // replaces `first`
    expect((await first.waitClosed()).code).toBe(4001);
    const after = await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting());
    expect(after.validates.participants).toEqual(before.validates.participants);
    expect(after.orphans.alice).toEqual(before.orphans.alice);
    expect(after.pools.allowance).toEqual(before.pools.allowance);

    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
    await eventRecorded(`${gate}/o1:validate-end`);
    expectDrained(await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting()));
  });

  it("FG8: an instance reset starts every counter at zero", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "fg8");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`fg8-${id}`));
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    alice.sendRaw(requestFrame("gate:inc", { gate }, "o"));
    await expectTimeout(alice, "o");
    expect((await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting())).orphans.alice).toBeDefined();

    await evictDurableObject(doStub(TIMEOUT_ROOM, id));
    const fresh = await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting());
    expectDrained(fresh);
    expect(fresh.admittedRecords).toBe(0);
    // OR9: a new connection's request runs validate in the new instance.
    const again = await join(TIMEOUT_ROOM, id, "alice");
    const open = await inRoom(TIMEOUT_ROOM, id, () => openGate(`fg8b-${id}`));
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(open);
    });
    expectOk(await again.request("gate:inc", { gate: open }, "after-reset"));
    // The old instance's gate stays unreleased: nothing of it can reach the new instance.
  });
});

describe("design §9 VT / OR scenarios", () => {
  it("VT3: a rejection after the deadline is swallowed (no second frame, no report)", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "vt3");
    const stub = env.VALIDATE_TIMEOUT_ROOM.getByName(id);
    await stub.takeErrors();
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    alice.sendRaw(requestFrame("validate:after", { afterMs: 300, reject: true }, "late"));
    await expectTimeout(alice, "late");
    await eventRecorded("after/late:validate-end");
    // A later request's answer proves the connection still works after the rejection.
    expectOk(await alice.request("counter:inc", {}, "next"));
    const forLate = alice.received.filter((m) => m.kind === "response" && m.id === "late");
    expect(forLate).toHaveLength(1);
    const errors = (await stub.takeErrors()).filter((e) => e.info.requestId === "late");
    expect(errors.map((e) => e.message)).toEqual([
      `validate did not settle within ${String(FIXTURE_VALIDATE_TIMEOUT_MS)} ms.`,
    ]);
    expectDrained(await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting()));
  });

  it("VT6: a retry queued before the deadline runs after it and applies once", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "vt6");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`vt6-${id}`));
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    alice.sendRaw(requestFrame("gate:first", { gate }, "X"));
    alice.sendRaw(requestFrame("gate:first", { gate }, "X"));
    await expectTimeout(alice, "X");
    const retried = await alice.response("X", 5_000);
    expectOk(retried);
    expect(retried.replayed).not.toBe(true);
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
    await eventRecorded(`${gate}/X:validate-end`);
    expect(eventsWithPrefix(`${gate}/X:handler`)).toHaveLength(1);
    expect(await ledgerIds(TIMEOUT_ROOM, id)).toEqual(["X"]);
  });

  it("VT10: after a replacement, the retry applies and the original never commits", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "vt10");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`vt10-${id}`));
    const original = await join(TIMEOUT_ROOM, id, "alice");
    original.sendRaw(requestFrame("gate:first", { gate }, "X"));
    await eventRecorded(`${gate}/X:validate-start`);
    const fresh = await join(TIMEOUT_ROOM, id, "alice");
    expect((await original.waitClosed()).code).toBe(4001);
    const retried = await fresh.request("gate:first", { gate }, "X");
    expectOk(retried);
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
    // Both runs of X ended; only the retry's handler ran.
    await eventRecorded(`${gate}/X:validate-end`);
    expect(eventsWithPrefix(`${gate}/X:handler`)).toHaveLength(1);
    expect(await ledgerIds(TIMEOUT_ROOM, id)).toEqual(["X"]);
    const { state } = await readState(doStub(TIMEOUT_ROOM, id));
    expect(state.counter).toBe(1);
  });

  it("OR2/OR3/OR7: replacement keeps the limit; settling one frees one; no violations", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "or2");
    const gates: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      gates.push(await inRoom(TIMEOUT_ROOM, id, () => openGate(`or2-${id}-${String(i)}`)));
    }
    const first = await join(TIMEOUT_ROOM, id, "alice");
    for (const [i, gate] of gates.entries()) {
      first.sendRaw(requestFrame("gate:inc", { gate }, `h${String(i)}`));
      await expectTimeout(first, `h${String(i)}`);
    }
    const second = await join(TIMEOUT_ROOM, id, "alice");
    const spare = await inRoom(TIMEOUT_ROOM, id, () => openGate(`or2-${id}-spare`));
    second.sendRaw(requestFrame("gate:inc", { gate: spare }, "after-replace"));
    const refused = await second.response("after-replace", 5_000);
    expectError(refused, "RATE_LIMITED");
    expect(reasonOf(refused)).toBe("queue-full"); // OR2
    expect((await withHooks(TIMEOUT_ROOM, id, (h) => h.limiter("alice")))?.violations).toBe(0);

    const one = gates[0] ?? "";
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(one);
    });
    await eventRecorded(`${one}/h0:validate-end`);
    expect(
      (await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting())).validates.participants,
    ).toEqual({ alice: 7 });
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(spare);
    });
    expectOk(await second.request("gate:inc", { gate: spare }, "freed")); // OR3
    expect(eventsWithPrefix(`${spare}/freed:validate-start`)).toHaveLength(1);
    await inRoom(TIMEOUT_ROOM, id, () => {
      for (const gate of gates) releaseGate(gate);
    });
    for (let i = 1; i < 8; i += 1)
      await eventRecorded(`${gates[i] ?? ""}/h${String(i)}:validate-end`);
    expectDrained(await withHooks(TIMEOUT_ROOM, id, (h) => h.accounting()));
  });

  it("OR6: same-id retries after timeouts cannot exceed the limit", async () => {
    const id = await newRoomIn(TIMEOUT_ROOM, "or6");
    const gate = await inRoom(TIMEOUT_ROOM, id, () => openGate(`or6-${id}`));
    const alice = await join(TIMEOUT_ROOM, id, "alice");
    for (let i = 0; i < 8; i += 1) {
      alice.sendRaw(requestFrame("gate:inc", { gate }, "same"));
      await expectTimeout(alice, "same");
    }
    alice.sendRaw(requestFrame("gate:inc", { gate }, "same"));
    const ninth = await alice.response("same", 5_000);
    expectError(ninth, "RATE_LIMITED");
    expect(reasonOf(ninth)).toBe("queue-full");
    expect(eventsWithPrefix(`${gate}/same:validate-start`)).toHaveLength(8);
    expect(eventsWithPrefix(`${gate}/same:handler`)).toEqual([]);
    await inRoom(TIMEOUT_ROOM, id, () => {
      releaseGate(gate);
    });
  });
});

describe("validate limits end to end (Q-A9, §4.8.14)", () => {
  it("FG13–FG15: one large shared validate alone, the next refused, then admitted", async () => {
    // LARGE_FRAME_ROOM: N = 8, M = 1 MiB, S = 5 638 016 au (¼ = 1 409 504), a_cost = 524 288.
    const id = await newRoomIn(LARGE, "fg13");
    const gate = await inRoom(LARGE, id, () => openGate(`fg13-${id}`));
    const alice = await join(LARGE, id, "alice");
    const bob = await join(LARGE, id, "bob");
    const cost = 1_500_000; // > S/4 and > a_cost: shared pool

    alice.sendRaw(gateFrameOfCost(cost, "big1", gate));
    await eventRecorded(`${gate}/big1:validate-start`);
    const one = await withHooks(LARGE, id, (h) => h.accounting());
    expect(one.validates.shared).toEqual({ au: cost, links: 1 }); // FG13

    bob.sendRaw(gateFrameOfCost(cost, "big2", gate));
    const refused = await bob.response("big2", 5_000);
    expectError(refused, "RATE_LIMITED");
    expect(reasonOf(refused)).toBe("room-overloaded"); // FG14
    expect(eventsWithPrefix(`${gate}/big2:`)).toEqual([]);
    const afterRefusal = await withHooks(LARGE, id, (h) => h.accounting());
    expect(afterRefusal.pools.shared).toEqual(one.pools.shared); // its record was returned

    await inRoom(LARGE, id, () => {
      releaseGate(gate);
    });
    expectOk(await alice.response("big1", 5_000));
    bob.sendRaw(gateFrameOfCost(cost, "big3", gate));
    expectOk(await bob.response("big3", 5_000)); // FG15
    expectDrained(await withHooks(LARGE, id, (h) => h.accounting()));
  });
});

describe("shared immutable snapshots (Q-A10, Q-A11, §4.8.13)", () => {
  it("FG9/FG24: one frozen state and one frozen participant list per version", async () => {
    const id = await newRoomIn(GAME, "fg9");
    const gate = await inRoom(GAME, id, () => openGate(`fg9-${id}`));
    const alice = await join(GAME, id, "alice");
    const bob = await join(GAME, id, "bob");
    alice.sendRaw(requestFrame("ctx:probe", { gate }, "a"));
    bob.sendRaw(requestFrame("ctx:probe", { gate }, "b"));
    await eventRecorded(`${gate}/a:validate-start`);
    await eventRecorded(`${gate}/b:validate-start`);

    await inRoom(GAME, id, () => {
      const a = contextOf(`${gate}/a`) as Ctx;
      const b = contextOf(`${gate}/b`) as Ctx;
      expect(a.state).toBe(b.state);
      expect(a.participants).toBe(b.participants);
      expect(Object.isFrozen(a.state)).toBe(true);
      expect(Object.isFrozen(a.state.log)).toBe(true);
      expect(Object.isFrozen(a.state.players)).toBe(true);
      expect(Object.isFrozen(a.participants)).toBe(true);
      for (const p of a.participants) {
        expect(Object.isFrozen(p)).toBe(true);
        expect(Object.isFrozen(p.data)).toBe(true);
      }
      expect(a.sender).toBe(a.participants.find((p) => p.id === "alice"));
      expect(b.sender).toBe(a.participants.find((p) => p.id === "bob"));
      expect(a.sender.data).toEqual({ name: "alice", role: "player" });
    });
    const pinned = await withHooks(GAME, id, (h) => h.validateSnapshots());
    expect(Object.values(pinned.state.entries)).toEqual([2]);
    expect(Object.values(pinned.participants.entries)).toEqual([2]);

    await inRoom(GAME, id, () => {
      releaseGate(gate);
    });
    expectOk(await alice.response("a", 5_000));
    expectOk(await bob.response("b", 5_000));
    const released = await withHooks(GAME, id, (h) => h.validateSnapshots());
    expect(released.state).toEqual({ entries: {}, bytes: 0 });
    expect(released.participants).toEqual({ entries: {}, bytes: 0 });
  });

  it("FG9: mutating any part of the validate context fails with INTERNAL_ERROR", async () => {
    const id = await newRoomIn(GAME, "fg9m");
    const gate = await inRoom(GAME, id, () => openGate(`fg9m-${id}`));
    await inRoom(GAME, id, () => {
      releaseGate(gate);
    });
    const alice = await join(GAME, id, "alice");
    for (const mutate of ["state", "state-nested", "data", "participants", "sender"]) {
      const response = await alice.request("ctx:probe", { gate, mutate }, `m-${mutate}`);
      expectError(response, "INTERNAL_ERROR");
    }
    const { state } = await readState(doStub(GAME, id));
    expect(state.counter).toBe(0);
    expect(state.log).toEqual([]);
    const after = await join(GAME, id, "bob");
    expectOk(await after.request("ctx:probe", { gate }, "clean"));
  });

  it("FG10/FG25: a commit gives later validates a new object; pinned ones never change", async () => {
    const id = await newRoomIn(GAME, "fg10");
    const g1 = await inRoom(GAME, id, () => openGate(`fg10a-${id}`));
    const g2 = await inRoom(GAME, id, () => openGate(`fg10b-${id}`));
    const alice = await join(GAME, id, "alice");
    const bob = await join(GAME, id, "bob");

    alice.sendRaw(requestFrame("ctx:probe", { gate: g1 }, "a"));
    await eventRecorded(`${g1}/a:validate-start`);
    expectOk(await bob.request("counter:inc", { by: 3 }, "commit-1"));
    expectOk(await bob.request("counter:inc", { by: 4 }, "commit-2"));
    bob.sendRaw(requestFrame("ctx:probe", { gate: g2 }, "b"));
    await eventRecorded(`${g2}/b:validate-start`);

    await inRoom(GAME, id, () => {
      const a = contextOf(`${g1}/a`) as Ctx;
      const b = contextOf(`${g2}/b`) as Ctx;
      expect(b.state).not.toBe(a.state);
      expect(b.stateVersion).toBe(a.stateVersion + 2);
      expect(a.state.counter).toBe(0);
      expect(b.state.counter).toBe(7);
    });
    const pinned = await withHooks(GAME, id, (h) => h.validateSnapshots());
    expect(Object.keys(pinned.state.entries)).toHaveLength(2);

    await inRoom(GAME, id, () => {
      releaseGate(g1);
    });
    await eventRecorded(`${g1}/a:validate-end`);
    await inRoom(GAME, id, () => {
      // FG25: the orphan-free run kept its own version until it ended.
      expect(contextOf(`${g1}/a:after`)).toBe((contextOf(`${g1}/a`) as Ctx).state);
      releaseGate(g2);
    });
    expectOk(await alice.response("a", 5_000));
    expectOk(await bob.response("b", 5_000));
  });

  it("Q-A11: a membership change gives a new participant list; pinned lists stay as they were", async () => {
    const id = await newRoomIn(GAME, "qa11");
    const gate = await inRoom(GAME, id, () => openGate(`qa11-${id}`));
    const alice = await join(GAME, id, "alice");
    alice.sendRaw(requestFrame("ctx:probe", { gate }, "a"));
    await eventRecorded(`${gate}/a:validate-start`);
    const carol = await join(GAME, id, "carol");
    carol.sendRaw(requestFrame("ctx:probe", { gate }, "c"));
    await eventRecorded(`${gate}/c:validate-start`);

    await inRoom(GAME, id, () => {
      const a = contextOf(`${gate}/a`) as Ctx;
      const c = contextOf(`${gate}/c`) as Ctx;
      expect(c.participants).not.toBe(a.participants);
      expect(a.participants.map((p) => p.id)).toEqual(["alice"]);
      expect(c.participants.map((p) => p.id)).toEqual(["alice", "carol"]);
      releaseGate(gate);
    });
    expectOk(await alice.response("a", 5_000));
    expectOk(await carol.response("c", 5_000));
  });

  it("FG26: pinned state versions over 2 × maxStateBytes refuse new validates until a pin ends", async () => {
    // SNAPSHOT_BUDGET_ROOM: maxStateBytes = 1 024, so the pinned-state budget is 2 048 bytes.
    const id = await newRoomIn(BUDGET, "fg26");
    const gate = await inRoom(BUDGET, id, () => openGate(`fg26-${id}`));
    const alice = await join(BUDGET, id, "alice");
    const bob = await join(BUDGET, id, "bob");

    expectOk(await alice.request("state:pad", { bytes: 700 }, "pad-1"));
    alice.sendRaw(requestFrame("ctx:probe", { gate }, "v1"));
    await eventRecorded(`${gate}/v1:validate-start`);
    expectOk(await bob.request("state:pad", { bytes: 701 }, "pad-2"));
    bob.sendRaw(requestFrame("ctx:probe", { gate }, "v2"));
    await eventRecorded(`${gate}/v2:validate-start`);
    // Both time out and stay pinned as orphans.
    await expectTimeout(alice, "v1");
    await expectTimeout(bob, "v2");
    const two = await withHooks(BUDGET, id, (h) => h.validateSnapshots());
    expect(Object.keys(two.state.entries)).toHaveLength(2);
    expect(two.state.bytes).toBeLessThanOrEqual(2 * 1024);

    expectOk(await alice.request("state:pad", { bytes: 702 }, "pad-3"));
    alice.sendRaw(requestFrame("ctx:probe", { gate }, "v3"));
    const refused = await alice.response("v3", 5_000);
    expectError(refused, "RATE_LIMITED");
    expect(reasonOf(refused)).toBe("room-overloaded");
    expect(eventsWithPrefix(`${gate}/v3:`)).toEqual([]);

    await inRoom(BUDGET, id, () => {
      releaseGate(gate);
    });
    await eventRecorded(`${gate}/v1:validate-end`);
    await eventRecorded(`${gate}/v2:validate-end`);
    expect((await withHooks(BUDGET, id, (h) => h.validateSnapshots())).state.entries).toEqual({});
    const admitted = await alice.request("ctx:probe", { gate }, "v4");
    expectOk(admitted);
    expectDrained(await withHooks(BUDGET, id, (h) => h.accounting()));
  });
});
