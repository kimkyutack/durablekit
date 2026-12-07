import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { connectToRoom, encodeLeave, type ErrorResponse } from "../../src/index.js";
import {
  INTERNAL_TEST_HOOKS,
  type InternalTestHooks,
} from "../../src/durable-object/internal-test-hooks.js";
import { SMALL_RATE_LIMIT } from "./fixture/worker.js";
import {
  eventsWithPrefix,
  openGate,
  recordEvent,
  releaseGate,
  waitForEvent,
} from "./fixture/gates.js";
import { RoomTestClient, admit, expectError, expectOk, join, readState } from "./client.js";
import {
  FakeSocket,
  LIMIT,
  connectionIdOf,
  deliver,
  doStub,
  expectConsistent,
  expectDrained,
  flood,
  ledgerIds,
  newRoomIn,
  requestFrame,
  v2Active,
  withHooks,
  type AnyNamespace,
} from "./slice-4-1-support.js";

// docs/SLICE_4_1_DESIGN.md §12.3 T10–T13, plus the reason split of sync.test.ts test 50.
//
// Every test in this file needs the Slice 4.1 implementation (the limiter, the 4429
// escalation, the admission accounting and the internal test hooks). Until then they fail;
// none of them is weakened to pass. Eviction here is the local `evictDurableObject`, not
// real hibernation on Cloudflare (V4).
//
// T12 (mutation check of the T11 protection) — manual procedure, no mutation tool:
//   T11 (FakeSocket) must fail when the protection it relies on is removed. Two mutations,
//   each applied alone to src/durable-object/room-object.ts and reverted afterwards:
//   M1 (I2): delete the closing-mark check at the top of `#checkActive`.
//   M2 (I4 boundary): delete the `#checkActive` re-check that is the first statement of the
//       transaction callback in `#execute`, so the last check before the commit is the one
//       that ran before `validate`.
//   An `await` between that re-check and the commit cannot be inserted: the callback runs
//   inside the synchronous `transactionSync`, and an async callback is a thenable, which
//   rolls back (C1, C2). Inserting `await` before `#mutate` does not cross the boundary.
//   Run: npx vitest run --project room tests/room/rate-limit-state.test.ts -t "T11:"
//   Expected: passes unmutated, fails under M1 and under M2. Revert, check the diff, rerun.

const SMALL = env.SMALL_LIMIT_ROOM;
const RATE_LIMITED_CLOSE = 4429;

async function roomWithAlice(ns: AnyNamespace, prefix: string) {
  const id = await newRoomIn(ns, prefix);
  const alice = await join(ns, id, "alice");
  const connectionId = await connectionIdOf(ns, id, "alice");
  return { id, alice, connectionId };
}

const echoFrames = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => requestFrame("echo", "x", `${prefix}-${String(i)}`));

describe("T10: state after eviction (local)", () => {
  it("(needs Slice 4.1) the closing state survives in the attachment; the counter is 0 and the bucket full", async () => {
    const { id, alice, connectionId } = await roomWithAlice(SMALL, "t10");
    const socket = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(SMALL, id, socket, echoFrames(40, "t10"));
    expect(socket.closes.some((c) => c.code === RATE_LIMITED_CLOSE)).toBe(true);
    expect(await withHooks(SMALL, id, (h) => h.closingConnections())).toContain(connectionId);

    await evictDurableObject(SMALL.getByName(id));

    // Memory is gone (Q-14: memory-only limiter state, documented limitation).
    const limiter = await withHooks(SMALL, id, (h) => h.limiter("alice"));
    if (limiter !== null) {
      expect(limiter.violations).toBe(0);
      expect(limiter.tokens).toBe(limiter.burst);
      expect(limiter.burst).toBe(SMALL_RATE_LIMIT.burst);
    }
    expect(await withHooks(SMALL, id, (h) => h.closingConnections())).toEqual([]);

    // The attachment restores the closing state on the next frame.
    const sent = socket.sent.length;
    await deliver(SMALL, id, socket, echoFrames(1, "after"));
    expect(socket.sent.length).toBe(sent);
    expect(socket.closes.at(-1)?.code).toBe(RATE_LIMITED_CLOSE);
    expect(await withHooks(SMALL, id, (h) => h.closingConnections())).toContain(connectionId);
    alice.close();
  });
});

/**
 * Runs `fn` inside the room object's I/O context. Gates must be created, awaited and
 * released there: workerd does not let one context resolve a promise another one awaits.
 */
const inRoom = <T>(ns: AnyNamespace, id: string, fn: () => T | Promise<T>): Promise<T> =>
  runInDurableObject(doStub(ns, id), () => fn());

async function participantRow(ns: AnyNamespace, id: string, participantId: string) {
  return runInDurableObject(doStub(ns, id), (_i, state) =>
    state.storage.sql
      .exec<{ connection_id: string; status: string }>(
        "SELECT connection_id, status FROM _dk_participants WHERE participant_id = ?",
        participantId,
      )
      .toArray(),
  );
}

describe("T11: a 4429 decided while validate is awaiting", () => {
  it("(FakeSocket, deterministic) validate finishes after the close; the request never commits", async () => {
    // The fake socket shares alice's connection id, and its close() does not take effect,
    // so no real close and no disconnect happen: alice stays a connected member, and the
    // only thing that can stop the commit is the closing state (I2) checked inside the
    // transaction after validate resumes (I3/I4). Ordering is controlled by a gate.
    const { id, alice, connectionId } = await roomWithAlice(SMALL, "t11");
    const gate = await inRoom(SMALL, id, () => openGate(`t11-${id}`));
    const before = await readState(SMALL.getByName(id));
    const socket = new FakeSocket(v2Active(id, "alice", connectionId));
    const fake = socket as unknown as WebSocket;
    const floodFrames = echoFrames(40, "t11");

    await runInDurableObject(doStub(SMALL, id), async (instance) => {
      const room = instance as unknown as {
        webSocketMessage(ws: WebSocket, message: string): Promise<void>;
      };
      const hooks = (instance as unknown as Record<symbol, InternalTestHooks>)[INTERNAL_TEST_HOOKS];
      if (hooks === undefined) throw new Error("internal test hooks are not installed");

      // 1. The slow request is admitted, reaches validate and waits on the gate.
      const slow = room.webSocketMessage(fake, requestFrame("gate:inc", { gate }, "slow"));
      await waitForEvent(`${gate}/slow:validate-start`);

      // 2. The flood arrives while validate waits. Arrival is synchronous up to the
      //    admission record, so the 4429 decision is made inside these calls.
      const rest = floodFrames.map((frame) => room.webSocketMessage(fake, frame));
      expect(socket.closes.some((c) => c.code === RATE_LIMITED_CLOSE)).toBe(true);
      expect((socket.attachment as { v?: unknown; phase?: unknown }).v).toBe(3);
      expect(hooks.closingConnections()).toContain(connectionId);
      expect(eventsWithPrefix(`${gate}/`)).toEqual([`${gate}/slow:validate-start`]);
      recordEvent(`${gate}/test:closing-decided`);

      // 3. Only now does validate finish; then everything queued drains.
      releaseGate(gate);
      await slow;
      await Promise.all(rest);
    });

    // Order: validate started, the close was decided, validate finished, no handler ran.
    expect(eventsWithPrefix(`${gate}/`)).toEqual([
      `${gate}/slow:validate-start`,
      `${gate}/test:closing-decided`,
      `${gate}/slow:validate-end`,
    ]);
    // The response attempt for the queued request is FORBIDDEN (§7.4.1 state 3), and the
    // three frames queued behind it did not run either.
    const responses = socket.responses();
    expect(responses.find((r) => r.id === "slow")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    for (const rid of ["t11-0", "t11-1", "t11-2"]) {
      expect(responses.find((r) => r.id === rid)).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
    }
    // Authoritative state unchanged in full (counter, log, players, leaves) and its version.
    const after = await readState(SMALL.getByName(id));
    expect(after.state).toEqual(before.state);
    expect(after.version).toBe(before.version);
    expect(await ledgerIds(SMALL, id)).toEqual([]);
    // Membership untouched: still connected on the same connection; onLeave never ran.
    expect(await participantRow(SMALL, id, "alice")).toEqual([
      { connection_id: connectionId, status: "connected" },
    ]);
    expect(after.state.leaves).toEqual([]);
    alice.close();
  });

  it("T11b (real socket): the close ends the membership; the waiting request still never commits", async () => {
    // Supplementary. With a real socket the client completes the close, so the room also
    // ends alice's membership (grace 0: onLeave "disconnected"), and that alone would fence
    // the request. It therefore does not single out I2/I4 (T11 above does); it checks the
    // end-to-end outcome. State may change only by that disconnect transition.
    const { id, alice } = await roomWithAlice(SMALL, "t11b");
    const gate = await inRoom(SMALL, id, () => openGate(`t11b-${id}`));
    const before = await readState(SMALL.getByName(id));
    alice.send("gate:inc", { gate }, "slow");
    await inRoom(SMALL, id, () => waitForEvent(`${gate}/slow:validate-start`));
    flood(alice, 40, "t11b");
    const closed = await alice.waitClosed(2_000);
    expect(closed.code).toBe(RATE_LIMITED_CLOSE);
    await inRoom(SMALL, id, () => {
      releaseGate(gate);
    });
    await inRoom(SMALL, id, () => waitForEvent(`${gate}/slow:validate-end`));

    const after = await readState(SMALL.getByName(id));
    expect(eventsWithPrefix(`${gate}/slow:handler`)).toEqual([]);
    expect(after.state.counter).toBe(before.state.counter);
    expect(after.state.log).toEqual(before.state.log);
    const added = after.state.leaves.slice(before.state.leaves.length);
    expect(added.every((entry) => entry === "alice:disconnected")).toBe(true);
    expect(added.length).toBeLessThanOrEqual(1);
    expect(after.version).toBe(before.version + added.length);
    expect(await ledgerIds(SMALL, id)).toEqual([]);
  });
});

describe("T13: admission accounting returns to zero", () => {
  it("(needs Slice 4.1) GAME_ROOM: queued links drain with ROOM_CLOSED and every charge returns once", async () => {
    const ns = env.GAME_ROOM;
    const id = await newRoomIn(ns, "t13-close");
    const host = await join(ns, id, "host", { name: "host", role: "host" });
    const alice = await join(ns, id, "alice");
    for (let i = 0; i < 5; i += 1) alice.send("counter:inc", { delayMs: 100 }, `q${String(i)}`);
    const during = await withHooks(ns, id, (h) => h.accounting());
    expectConsistent(during);
    expect(during.participants.alice?.links ?? 0).toBeGreaterThan(0);

    expectOk(await host.request("room:close", {}));
    await alice.waitClosed(3_000);
    await host.waitClosed(3_000);
    await scheduler.wait(700);
    expectDrained(await withHooks(ns, id, (h) => h.accounting()));
  });

  it("(needs Slice 4.1) SESSION_ROOM: a replaced connection drains and its charges return exactly once", async () => {
    const ns = env.SESSION_ROOM;
    const id = await newRoomIn(ns, "t13-replace");
    const first = await admit(ns, id, "alice");
    for (let i = 0; i < 4; i += 1) {
      first.client.send("counter:inc", { delayMs: 100 }, `old-${String(i)}`);
    }
    const second = await admit(ns, id, "alice", first.token);
    expectOk(await second.client.request("counter:inc", {}, "new-1"));
    await scheduler.wait(700); // the old connection's links have finished by now
    const snapshot = await withHooks(ns, id, (h) => h.accounting());
    expectDrained(snapshot);
    second.client.close();
  });

  it("(needs Slice 4.1) when the room pools are full, dk:leave still works through its own slot", async () => {
    // Corrected test (Slice 4.1 implementation review): GAME_ROOM (N = 8, M = 16 KiB) can
    // never fill its pools — eight participant quotas (8 × 786 944 au) are below
    // RES + shared (8 388 608 au). LARGE_FRAME_ROOM (N = 8, M = 1 MiB) is used instead, and
    // both pools are filled to the last admission unit with frames held by a gate, so the
    // leave can only be admitted through its own slot.
    //
    // Slice 4.2 (§4.8.9, §4.8.12): at most a quarter of each pool can be held by validates,
    // so the pools can no longer be filled with frames that are all inside `validate`. Each
    // connection now holds one small gated `validate` at its head, and the frames that fill
    // the pools wait behind it in the connection's FIFO (`gate:plain`: the same frame shape
    // and cost formula, no `validate`). The pools are filled exactly as before.
    //
    // Capacities from the approved formulas (admission.ts, ingress.ts), N = 8, M = 1 MiB:
    const N = 8;
    const M = 1024 * 1024;
    const RES = 4_194_304; // allowance pool total
    const allowancePerParticipant = Math.floor(RES / N); // r_cost = 524 288 au
    const frameBound = 4 * M + Math.min(44 * M, 88 * LIMIT) + 512; // F_K(M) = 5 638 016 au
    const shared = Math.max(4_194_304, frameBound); // S(M) = 5 638 016 au
    const participantQuota = Math.max(262_144, frameBound); // P_cost = 5 638 016 au, 32 links
    expect([allowancePerParticipant, frameBound, shared]).toEqual([524_288, 5_638_016, 5_638_016]);
    // One small gated head per connection, in its own allowance (8 × 2 000 au ≤ ¼ RES).
    const headCost = 2_000;
    // Shared fillers: 4 × 1 300 000 + 438 016 = 5 638 016 au (exactly full).
    const sharedCosts = [1_300_000, 1_300_000, 1_300_000, 1_300_000, shared - 4 * 1_300_000];
    // Per sender: 524 288 + at most 1 300 000 au and 2 links, far inside P_cost / 32 links.
    expect(allowancePerParticipant + 1_300_000).toBeLessThan(participantQuota);

    const ns = env.LARGE_FRAME_ROOM;
    const id = await newRoomIn(ns, "t13-leave");
    const gate = await inRoom(ns, id, () => openGate(`t13-${id}`));
    const senders: RoomTestClient[] = [];
    for (let i = 0; i < 7; i += 1) senders.push(await join(ns, id, `s${String(i)}`));
    const alice = await join(ns, id, "alice");
    const everyone = [...senders, alice];

    // 1. Fill the room. Each participant's own allowance exactly (head + filler, so the
    //    allowance pool is exactly RES), then the shared pool exactly, all held by the gate.
    const held: [RoomTestClient, string][] = [];
    for (const [i, client] of everyone.entries()) {
      const head = `head-${String(i)}`;
      client.sendRaw(gateFrameOfCost(headCost, head, gate));
      held.push([client, head]);
      const rid = `allowance-${String(i)}`;
      client.sendRaw(gateFrameOfCost(allowancePerParticipant - headCost, rid, gate, "gate:plain"));
      held.push([client, rid]);
    }
    for (const [k, cost] of sharedCosts.entries()) {
      const rid = `shared-${String(k)}`;
      const sender = senders[k];
      if (sender === undefined) throw new Error("missing sender");
      sender.sendRaw(gateFrameOfCost(cost, rid, gate, "gate:plain"));
      held.push([sender, rid]);
    }
    // A marker answered on arrival proves that everything sent before it on that socket
    // has been through admission (one socket's frames arrive in order).
    for (const [i, client] of everyone.entries()) await marker(client, `m-${String(i)}`);
    const full = await withHooks(ns, id, (h) => h.accounting());
    expectConsistent(full);
    expect(full.pools.allowance).toEqual({ au: RES, links: 2 * N });
    expect(full.pools.shared).toEqual({ au: shared, links: sharedCosts.length });
    expect(full.pools.leave).toEqual({ au: 0, links: 0 });
    expect(full.admittedRecords).toBe(2 * N + sharedCosts.length);
    // Only the heads are inside `validate`, all in their own allowances.
    expect(full.validates.allowance).toEqual({ au: N * headCost, links: N });
    expect(full.validates.shared).toEqual({ au: 0, links: 0 });

    // 2. One more ordinary request is refused: own allowance used, pool total and shared full.
    const probe = senders[5];
    if (probe === undefined) throw new Error("missing sender");
    probe.sendRaw(requestFrame("gate:inc", { gate }, "probe"));
    const refused = await probe.response("probe", 5_000);
    expectError(refused, "RATE_LIMITED");
    expect((refused.error.details as { reason?: unknown } | undefined)?.reason).toBe(
      "room-overloaded",
    );
    const afterProbe = await withHooks(ns, id, (h) => h.accounting());
    expect(afterProbe.admittedRecords).toBe(full.admittedRecords);
    expect(afterProbe.pools).toEqual(full.pools);

    // 3. In the same saturated state, alice's dk:leave is admitted through her leave slot.
    //    It queues behind her own held request (FIFO), so the slot is observable.
    alice.sendRaw(encodeLeave("bye"));
    await marker(alice, "m-alice-after-leave");
    const leaving = await withHooks(ns, id, (h) => h.accounting());
    expectConsistent(leaving);
    expect(leaving.pools.leave.links).toBe(1);
    expect(leaving.pools.leave.au).toBeGreaterThan(0);
    expect(leaving.pools.leave.au).toBeLessThanOrEqual(2_048);
    expect(leaving.pools.allowance).toEqual(full.pools.allowance);
    expect(leaving.pools.shared).toEqual(full.pools.shared);
    expect(leaving.participants.alice).toEqual({
      au: allowancePerParticipant + leaving.pools.leave.au,
      links: 3,
    });
    expect(leaving.admittedRecords).toBe(full.admittedRecords + 1);

    // 4. Release the held requests: alice's request, then her leave, run in order.
    await inRoom(ns, id, () => {
      releaseGate(gate);
    });
    for (const [client, rid] of held) expectOk(await client.response(rid, 10_000));
    const left = await alice.response("bye", 10_000);
    expectOk(left);
    expect(left.result).toBeNull();
    expect((await alice.waitClosed(3_000)).code).toBe(1000);
    expect((await readState(ns.getByName(id))).state.leaves).toContain("alice:left");

    // 5. Every charge came back exactly once; nothing is negative; alice holds nothing.
    const drained = await withHooks(ns, id, (h) => h.accounting());
    expectDrained(drained);
    expect(drained.participants.alice).toBeUndefined();
    expect(drained.admittedRecords).toBe(2 * N + sharedCosts.length + 1);
    for (const sender of senders) sender.close();
  });
});

/**
 * A `gate:inc` request whose admission cost is exactly `cost` au. Its values are root, v,
 * type, id, payload, gate and pad (L = 6, B = 2), so cost = 4·U + 24·6 + 64·2 + 512 =
 * 4·U + 784 with U its byte length (ASCII). The accounting snapshot cross-checks this.
 */
function gateFrameOfCost(cost: number, rid: string, gate: string, type = "gate:inc"): string {
  const bytes = (cost - 784) / 4;
  if (!Number.isInteger(bytes)) throw new RangeError(`cost ${String(cost)} is not reachable`);
  const base = JSON.stringify({ v: 1, type, id: rid, payload: { gate, pad: "" } });
  const frame = JSON.stringify({
    v: 1,
    type,
    id: rid,
    payload: { gate, pad: "x".repeat(bytes - base.length) },
  });
  expect(frame.length).toBe(bytes);
  return frame;
}

/** Sends a frame that is answered on arrival (invalid `type`) and waits for the answer. */
async function marker(client: RoomTestClient, rid: string): Promise<void> {
  client.sendRaw(JSON.stringify({ v: 1, type: "!", id: rid }));
  expectError(await client.response(rid, 5_000), "INVALID_MESSAGE");
}

describe("sync.test.ts test 50, reasons separated (that test itself is unchanged)", () => {
  async function syncJoin(id: string, pid: string): Promise<RoomTestClient> {
    const response = await connectToRoom(
      env.SYNC_ROOM,
      id,
      new Request("https://room.test/connect", { headers: { Upgrade: "websocket" } }),
      { id: pid, data: { name: pid } },
    );
    if (response.webSocket === null) throw new Error("no WebSocket");
    const client = new RoomTestClient(response.webSocket);
    await client.event("dk:welcome");
    return client;
  }

  it("(needs Slice 4.1) 51 frames: the ingress bucket and the dk:sync bucket each reject some, with their own reason", async () => {
    const id = await newRoomIn(env.SYNC_ROOM, "sync-reasons");
    const alice = await syncJoin(id, "alice");
    const blocker = alice.send("noop", { delayMs: 400 });
    const syncIds = Array.from({ length: 50 }, () => alice.send("dk:sync"));
    expectOk(await alice.response(blocker, 5_000));
    const responses = await Promise.all(syncIds.map((s) => alice.response(s, 5_000)));
    const reasons = responses
      .filter((r): r is ErrorResponse => !r.ok)
      .map((r) => {
        expectError(r, "RATE_LIMITED");
        return (r.error.details as { reason?: unknown } | undefined)?.reason;
      });
    for (const reason of reasons) {
      expect(["message-rate-limited", "sync-rate-limited"]).toContain(reason);
    }
    const ingress = reasons.filter((r) => r === "message-rate-limited").length;
    const sync = reasons.filter((r) => r === "sync-rate-limited").length;
    // 51 frames against burst 40: at least 1 and at most 11 frames find the ingress bucket
    // empty (refill during sending can only lower the number). Not asserted as exact.
    expect(ingress).toBeGreaterThanOrEqual(1);
    expect(ingress).toBeLessThanOrEqual(11);
    expect(sync).toBeGreaterThan(0);
    expect(responses.filter((r) => r.ok)).toHaveLength(3);
    expect(ingress + sync).toBe(47);
    // Below T = 80 violations: the connection stays open.
    expect(alice.readyState).toBe(WebSocket.OPEN);
    alice.close();
  });
});
