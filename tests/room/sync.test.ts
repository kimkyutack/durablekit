import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_LIVE_REQUESTS_PER_PARTICIPANT,
  MAX_SYNC_FANOUT_BYTES,
} from "../../src/durable-object/room-object.js";
import {
  MAX_SYNC_FRAME_BYTES,
  connectToRoom,
  createRoom,
  getRoomInfo,
  type CreateRoomOptions,
  type ErrorResponse,
  type EventMessage,
  type ServerMessage,
  type SuccessResponse,
} from "../../src/index.js";
import { RoomTestClient, connectAs, expectError, expectOk } from "./client.js";
import type { SyncData, SyncState } from "./fixture/worker.js";

// Slice 3.2 — state synchronization (docs/SLICE_3_2_DESIGN.md). Test numbers refer to §11.1.
// Everything runs locally in workerd + SQLite; nothing here verifies Cloudflare production.

let roomCounter = 0;
async function newRoom(prefix: string, options?: CreateRoomOptions): Promise<string> {
  const id = `${prefix}-${String(++roomCounter)}`;
  const created = await createRoom(env.SYNC_ROOM, id, options);
  expect(created.ok, JSON.stringify(created)).toBe(true);
  return id;
}
const stub = (id: string) => env.SYNC_ROOM.getByName(id);

async function connect(id: string, pid: string, data?: SyncData): Promise<RoomTestClient> {
  const response = await connectToRoom(
    env.SYNC_ROOM,
    id,
    new Request("https://room.test/connect", { headers: { Upgrade: "websocket" } }),
    { id: pid, data: data ?? { name: pid } },
  );
  expect(response.status).toBe(101);
  if (response.webSocket === null) throw new Error("no WebSocket");
  return new RoomTestClient(response.webSocket);
}

async function join(id: string, pid: string, data?: SyncData): Promise<RoomTestClient> {
  const client = await connect(id, pid, data);
  await client.event("dk:welcome");
  return client;
}

type StatusFrame = EventMessage<{ stateVersion: number; state?: unknown; reason?: string }>;

const isEvent =
  (...types: string[]) =>
  (m: ServerMessage): m is StatusFrame =>
    m.kind === "event" && types.includes(m.type);

function eventsOf(client: RoomTestClient, ...types: string[]): StatusFrame[] {
  return client.received.filter(isEvent(...types));
}

/** Sync-status frames (`dk:state` and `dk:sync-error`) in arrival order. */
function statusOf(client: RoomTestClient): { type: string; v: number }[] {
  return eventsOf(client, "dk:state", "dk:sync-error").map((m) => ({
    type: m.type,
    v: m.payload?.stateVersion ?? -1,
  }));
}

function versionedEvent(client: RoomTestClient, type: string, v: number): Promise<StatusFrame> {
  return client.waitFor((m): m is StatusFrame => isEvent(type)(m) && m.payload?.stateVersion === v);
}

/** `noop` changes no state; its broadcast arrives after every earlier frame. */
async function barrier(by: RoomTestClient, ...others: RoomTestClient[]): Promise<void> {
  expectOk(await by.request("noop"));
  await Promise.all([by, ...others].map((c) => c.event("noop:done")));
}

async function version(id: string): Promise<number> {
  const info = await getRoomInfo(env.SYNC_ROOM, id);
  if (!info.ok) throw new Error(JSON.stringify(info));
  return info.value.stateVersion;
}

async function readSync(id: string): Promise<{ state: SyncState; version: number }> {
  return runInDurableObject(stub(id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string; state_version: number }>(
        "SELECT state, state_version FROM _dk_room WHERE singleton = 1",
      )
      .one();
    return { state: JSON.parse(row.state) as SyncState, version: row.state_version };
  });
}

/** Exact UTF-8 size of a `dk:state` frame at version `v` whose view JSON has `viewBytes`. */
function stateFrameBytes(v: number, viewBytes: number): number {
  return (
    `{"v":1,"kind":"event","type":"dk:state","payload":{"stateVersion":${String(v)},"state":}}`
      .length + viewBytes
  );
}

const takeErrors = (id: string) => stub(id).takeErrors();
const takeViewCalls = (id: string) => stub(id).takeViewCalls();
const takeMetrics = (id: string) => stub(id).takeMetrics();

async function syncRequest(client: RoomTestClient, id?: string) {
  return client.request("dk:sync", undefined, id);
}

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- test cast helper
function resultOf<T>(response: SuccessResponse | ErrorResponse): T {
  expectOk(response);
  return response.result as T;
}

interface View {
  counter: number;
  myHand: string[];
  handSizes: Record<string, number>;
  players: string[];
  nested: { list: string[]; obj: { key?: string } };
  name: string;
  profile: string | null;
}

/** Text of every SDK sync frame a client received (welcome, state, sync-error, dk:sync). */
function sdkSyncFrames(client: RoomTestClient, syncIds: readonly string[]): string[] {
  return client.received
    .filter(
      (m) =>
        (m.kind === "event" && m.type.startsWith("dk:")) ||
        (m.kind === "response" && m.id !== null && syncIds.includes(m.id)),
    )
    .map((m) => client.rawFrames.get(m) ?? "");
}

afterEach(async () => {
  // Never leak isolate-wide switches into the next test.
  await stub("flags-reset").setFlags({ onErrorThrows: false, metricsThrow: false });
});

// ---------------------------------------------------------------------------------------

describe("views and isolation (tests 1–5)", () => {
  it("1: B's secret never appears in any SDK sync frame A receives, across a whole scenario", async () => {
    const id = await newRoom("leak");
    const alice = await join(id, "alice");
    const syncIds: string[] = [];
    await join(id, "bob");
    expectOk(await alice.request("deal", { to: "bob", card: "SECRET-bob-2" }));
    // Rejoin of bob, a transition, a view failure for alice, then recovery.
    const bob = await join(id, "bob");
    expectOk(await bob.request("inc"));
    expectOk(await bob.request("configure", { fail: { alice: "throw" } }));
    expectOk(await bob.request("configure", { fail: {} }));
    syncIds.push(alice.send("dk:sync"));
    expectOk(await alice.response(syncIds[0] ?? ""));
    // Budget skip: eight 1 MiB fillers sort before "alice" and exhaust the budget.
    const fillers: RoomTestClient[] = [];
    for (let i = 0; i < 8; i += 1) fillers.push(await join(id, `a${String(i)}`));
    const v = (await version(id)) + 1;
    const fill = MAX_SYNC_FRAME_BYTES - stateFrameBytes(v, 0);
    const viewBytes = Object.fromEntries(fillers.map((_, i) => [`a${String(i)}`, fill]));
    const filler = fillers[0] ?? fail();
    expectOk(await filler.request("configure", { viewBytes }));
    expect(await versionedEvent(alice, "dk:sync-error", v)).toMatchObject({
      payload: { reason: "fanout-budget" },
    });
    for (const f of fillers) f.close();
    bob.close(); // leave
    await alice.event("left");
    await barrier(alice);
    expectOk(await alice.request("close"));
    await alice.waitClosed();

    const frames = sdkSyncFrames(alice, syncIds);
    expect(frames.length).toBeGreaterThan(10);
    for (const frame of frames) {
      expect(frame).not.toContain("SECRET-bob");
      expect(frame).not.toContain("SECRET-DECK");
    }
    // Alice's own secret does reach her (the view is per participant).
    expect(frames.some((f) => f.includes("SECRET-alice"))).toBe(true);
  });

  it("1b: application events are NOT filtered by view (documented boundary)", async () => {
    const id = await newRoom("leak-event");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    expectOk(await bob.request("leak", { target: "bob" }));
    const leaked = await alice.event("leaked");
    expect(JSON.stringify(leaked)).toContain("SECRET-bob");
    alice.close();
    bob.close();
  });

  it("2: dk:welcome.state is the joiner's own view; others never see it", async () => {
    const id = await newRoom("welcome-own");
    const alice = await join(id, "alice");
    const bob = await connect(id, "bob");
    const welcome = await bob.event("dk:welcome");
    const state = (welcome.payload as { state: View }).state;
    expect(state.myHand).toEqual(["SECRET-bob"]);
    expect(state.handSizes).toEqual({ alice: 1, bob: 1 });
    await barrier(bob, alice);
    expect(eventsOf(alice, "dk:welcome")).toHaveLength(1);
    const aliceState = await versionedEvent(alice, "dk:state", 2);
    expect(JSON.stringify(aliceState)).not.toContain("SECRET-bob");
    expect((aliceState.payload?.state as View).myHand).toEqual(["SECRET-alice"]);
    alice.close();
    bob.close();
  });

  it("3: a view that mutates the frozen state fails alone; the next recipient sees it unmodified", async () => {
    const id = await newRoom("freeze-state");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    for (const mode of ["state", "state-push", "state-delete"] as const) {
      const response = await alice.request("configure", { mutate: { alice: mode } });
      expectOk(response);
      const v = response.stateVersion;
      expect(await versionedEvent(alice, "dk:sync-error", v)).toMatchObject({
        payload: { stateVersion: v, code: "INTERNAL_ERROR", reason: "view-failed" },
      });
      const seen = (await versionedEvent(bob, "dk:state", v)).payload?.state as View;
      expect(seen.nested).toEqual({ list: ["a"], obj: { key: "k" } });
      expect(seen.counter).not.toBe(999_999);
    }
    const stored = await readSync(id);
    expect(stored.state.nested).toEqual({ list: ["a"], obj: { key: "k" } });
    alice.close();
    bob.close();
  });

  it("4: view gets only { id, data }, both frozen", async () => {
    const id = await newRoom("participant-shape");
    const alice = await join(id, "alice", { name: "Alice", profile: { name: "A" } });
    const response = await alice.request("configure", { echoParticipant: true });
    expectOk(response);
    const frame = await versionedEvent(alice, "dk:state", response.stateVersion);
    expect(frame.payload?.state).toEqual({
      keys: ["data", "id"],
      frozen: true,
      data: { name: "Alice", profile: { name: "A" } },
    });
    alice.close();
  });

  it("5: without sync: no dk:state, dk:sync is UNKNOWN_MESSAGE_TYPE, welcome has stateVersion only", async () => {
    const id = `nosync-${String(++roomCounter)}`;
    expect((await createRoom(env.GAME_ROOM, id)).ok).toBe(true);
    const alice = await connectAs(env.GAME_ROOM, id, "alice");
    const welcome = await alice.event("dk:welcome");
    expect(welcome.payload).toMatchObject({ stateVersion: 1 });
    expect(welcome.payload).not.toHaveProperty("state");
    expectOk(await alice.request("counter:inc", {}));
    expectError(await alice.request("dk:sync"), "UNKNOWN_MESSAGE_TYPE");
    expect(eventsOf(alice, "dk:state", "dk:sync-error")).toEqual([]);
    alice.close();
  });
});

describe("when dk:state is sent (tests 6–11)", () => {
  it("6: a state change reaches every participant once, sender included, at the response version", async () => {
    const id = await newRoom("fanout");
    const clients = [await join(id, "alice"), await join(id, "bob"), await join(id, "carol")];
    const [alice, bob, carol] = clients as [RoomTestClient, RoomTestClient, RoomTestClient];
    const response = await alice.request("inc");
    expectOk(response);
    await barrier(alice, bob, carol);
    for (const c of clients) {
      const states = eventsOf(c, "dk:state").filter(
        (m) => m.payload?.stateVersion === response.stateVersion,
      );
      expect(states).toHaveLength(1);
      expect((states[0]?.payload?.state as View).counter).toBe(1);
    }
    for (const c of clients) c.close();
  });

  it("7: a request that does not change state sends no dk:state", async () => {
    const id = await newRoom("nochange");
    const alice = await join(id, "alice");
    const before = await version(id);
    const statusBefore = statusOf(alice).length;
    await barrier(alice);
    expect(statusOf(alice).length).toBe(statusBefore);
    expect(await version(id)).toBe(before);
    alice.close();
  });

  it("8: onJoin that changes state → others get dk:state; the joiner gets only the welcome", async () => {
    const id = await newRoom("onjoin");
    const alice = await join(id, "alice");
    const bob = await connect(id, "bob");
    const welcome = await bob.event("dk:welcome");
    const v = (welcome.payload as { stateVersion: number }).stateVersion;
    expect(v).toBe(2);
    expect(await version(id)).toBe(2);
    expect((await versionedEvent(alice, "dk:state", v)).payload?.state).toMatchObject({
      players: ["alice", "bob"],
    });
    await barrier(bob, alice);
    expect(eventsOf(bob, "dk:state")).toEqual([]);
    alice.close();
    bob.close();
  });

  it("9: onLeave that changes state → the remaining participants get dk:state", async () => {
    const id = await newRoom("onleave");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    bob.close();
    await alice.event("left");
    const last = eventsOf(alice, "dk:state").at(-1);
    expect((last?.payload?.state as View).players).toEqual(["alice"]);
    expect(last?.payload?.stateVersion).toBe(await version(id));
    alice.close();
  });

  it("10: rolled-back transitions send no dk:state and no events; state is unchanged", async () => {
    const id = await newRoom("rollback");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const before = await readSync(id);
    expectError(await alice.request("fail"), "INTERNAL_ERROR");
    expectError(
      await alice.request("sized-result", { bytes: MAX_SYNC_FRAME_BYTES + 1 }),
      "INTERNAL_ERROR",
    );
    expectError(await alice.request("pad", { totalBytes: 1024 * 1024 + 1 }), "INTERNAL_ERROR");
    const statusCounts = [statusOf(alice).length, statusOf(bob).length];
    await barrier(alice, bob);
    expect([statusOf(alice).length, statusOf(bob).length]).toEqual(statusCounts);
    expect(eventsOf(bob, "should:not-arrive")).toEqual([]);
    expect(await readSync(id)).toEqual(before);
    alice.close();
    bob.close();
  });

  it("11: ctx.closeRoom: response → dk:state → events → 4410", async () => {
    const id = await newRoom("close-order");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const requestId = alice.send("close");
    expect(await alice.waitClosed()).toMatchObject({ code: 4410 });
    expect(await bob.waitClosed()).toMatchObject({ code: 4410 });
    const v = await version(id);
    const aliceTail = alice.received.slice(-3);
    expect(aliceTail.map((m) => (m.kind === "response" ? m.id : m.type))).toEqual([
      requestId,
      "dk:state",
      "closing",
    ]);
    expect((aliceTail[1] as StatusFrame).payload?.stateVersion).toBe(v);
    expect(bob.received.slice(-2).map((m) => (m.kind === "event" ? m.type : "response"))).toEqual([
      "dk:state",
      "closing",
    ]);
  });
});

describe("order (tests 12–14)", () => {
  it("12: sender gets response → dk:state → events; others dk:state → events", async () => {
    const id = await newRoom("order");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const requestId = alice.send("inc");
    const response = await alice.response(requestId);
    expectOk(response);
    await barrier(alice, bob);
    const kinds = (c: RoomTestClient) =>
      c.received
        .filter(
          (m) =>
            (m.kind === "response" && m.id === requestId) ||
            (m.kind === "event" &&
              (m.type === "counter:changed" ||
                (m.type === "dk:state" &&
                  (m as StatusFrame).payload?.stateVersion === response.stateVersion))),
        )
        .map((m) => (m.kind === "response" ? "response" : m.type));
    expect(kinds(alice)).toEqual(["response", "dk:state", "counter:changed"]);
    expect(kinds(bob)).toEqual(["dk:state", "counter:changed"]);
    alice.close();
    bob.close();
  });

  const gapFree = (seq: { v: number }[], from: number, to: number) => {
    expect(seq.map((s) => s.v)).toEqual(Array.from({ length: to - from + 1 }, (_, i) => from + i));
  };

  it("13: 20 concurrent requests from 3 connections → gap-free, strictly increasing sync status", async () => {
    const id = await newRoom("concurrent");
    const clients = [await join(id, "alice"), await join(id, "bob"), await join(id, "carol")];
    const start = (await version(id)) + 1;
    const ids = Array.from({ length: 20 }, (_, i) => {
      const c = clients[i % 3] ?? fail();
      return [c, c.send("inc", { delayMs: (i * 7) % 40 })] as const;
    });
    for (const [c, requestId] of ids) expectOk(await c.response(requestId));
    const [a, b, c] = clients as [RoomTestClient, RoomTestClient, RoomTestClient];
    await barrier(a, b, c);
    const final = await version(id);
    expect(final).toBe(start + 19);
    for (const client of clients) {
      const seq = statusOf(client).filter((s) => s.v >= start);
      gapFree(seq, start, final);
      expect(seq.every((s) => s.type === "dk:state")).toBe(true);
    }
    for (const client of clients) client.close();
  });

  it("13b: a view failing on odd counters → that participant alternates dk:state / dk:sync-error, still gap-free", async () => {
    const id = await newRoom("concurrent-fail");
    const clients = [await join(id, "alice"), await join(id, "bob"), await join(id, "carol")];
    const [alice, bob, carol] = clients as [RoomTestClient, RoomTestClient, RoomTestClient];
    expectOk(await alice.request("configure", { fail: { carol: "odd" } }));
    const start = (await version(id)) + 1;
    const ids = Array.from({ length: 20 }, (_, i) => {
      const c = clients[i % 3] ?? fail();
      return [c, c.send("inc", { delayMs: (i * 5) % 30 })] as const;
    });
    for (const [c, requestId] of ids) expectOk(await c.response(requestId));
    await barrier(alice, bob, carol);
    const final = await version(id);
    for (const client of clients)
      gapFree(
        statusOf(client).filter((s) => s.v >= start),
        start,
        final,
      );
    const counterAt = new Map(
      eventsOf(alice, "dk:state").map((m) => [
        m.payload?.stateVersion,
        (m.payload?.state as View).counter,
      ]),
    );
    const carolSeq = statusOf(carol).filter((s) => s.v >= start);
    expect(carolSeq.some((s) => s.type === "dk:sync-error")).toBe(true);
    expect(carolSeq.some((s) => s.type === "dk:state")).toBe(true);
    for (const s of carolSeq) {
      const odd = (counterAt.get(s.v) ?? 0) % 2 === 1;
      expect(s.type).toBe(odd ? "dk:sync-error" : "dk:state");
    }
    expect(statusOf(bob).every((s) => s.type === "dk:state")).toBe(true);
    for (const client of clients) client.close();
  });

  it("14: a slow validate on A while B commits → A's frames stay in commit order", async () => {
    const id = await newRoom("slow-validate");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const start = (await version(id)) + 1;
    const slow = alice.send("inc", { delayMs: 200 });
    for (let i = 0; i < 5; i += 1) expectOk(await bob.request("inc"));
    expectOk(await alice.response(slow));
    await barrier(alice, bob);
    const seq = statusOf(alice).filter((s) => s.v >= start);
    expect(seq.map((s) => s.v)).toEqual([
      start,
      start + 1,
      start + 2,
      start + 3,
      start + 4,
      start + 5,
    ]);
    alice.close();
    bob.close();
  });
});

describe("idempotency interaction (tests 15–18)", () => {
  it("15: a replay sends only the replayed response — no dk:state, no events", async () => {
    const id = await newRoom("replay");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const first = await alice.request("inc", {}, "same");
    expectOk(first);
    await barrier(alice, bob);
    const counts = [alice.received.length, bob.received.length];
    const replay = await alice.request("inc", {}, "same");
    expect(replay).toMatchObject({ ok: true, replayed: true, stateVersion: first.stateVersion });
    await barrier(alice, bob);
    // Only the replay response, the noop response and the two noop:done events are new.
    expect(alice.received.length - (counts[0] ?? 0)).toBe(3);
    expect(bob.received.length - (counts[1] ?? 0)).toBe(1);
    alice.close();
    bob.close();
  });

  it("16: lost response → reconnect → welcome already reflects it → retry replays without state", async () => {
    const id = await newRoom("lost-response");
    let alice = await join(id, "alice");
    const original = await alice.request("inc", {}, "lost");
    expectOk(original);
    alice.close(); // the client "never saw" the response
    alice = await connect(id, "alice");
    const welcome = await alice.event("dk:welcome");
    const payload = welcome.payload as { stateVersion: number; state: View };
    expect(payload.stateVersion).toBeGreaterThanOrEqual(original.stateVersion);
    expect(payload.state.counter).toBe(1);
    const replay = await alice.request("inc", {}, "lost");
    expect(replay).toMatchObject({ ok: true, replayed: true, stateVersion: original.stateVersion });
    await barrier(alice);
    expect(eventsOf(alice, "dk:state")).toEqual([]);
    alice.close();
  });

  it("17: IDEMPOTENCY_CONFLICT, REQUEST_RESULT_UNAVAILABLE and ledger RATE_LIMITED send no dk:state", async () => {
    const id = await newRoom("ledger-errors");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    expectOk(await alice.request("inc", { by: 1 }, "k1"));
    expectOk(await alice.request("sized-result", { bytes: 17 * 1024 }, "big"));
    await barrier(alice, bob);
    const counts = [statusOf(alice).length, statusOf(bob).length];
    expectError(await alice.request("inc", { by: 2 }, "k1"), "IDEMPOTENCY_CONFLICT");
    expectError(
      await alice.request("sized-result", { bytes: 17 * 1024 }, "big"),
      "REQUEST_RESULT_UNAVAILABLE",
    );
    await seedLedger(id, "alice", MAX_LIVE_REQUESTS_PER_PARTICIPANT);
    expectError(await alice.request("inc", {}, "fresh"), "RATE_LIMITED");
    await barrier(bob, alice); // alice's own ledger is full

    expect([statusOf(alice).length, statusOf(bob).length]).toEqual(counts);
    alice.close();
    bob.close();
  });

  it("18: an idempotent:false duplicate re-executes and does send dk:state", async () => {
    const id = await newRoom("non-idempotent");
    const alice = await join(id, "alice");
    const r1 = await alice.request("cursor", null, "c");
    const r2 = await alice.request("cursor", null, "c");
    expectOk(r1);
    expectOk(r2);
    expect(r2.stateVersion).toBe(r1.stateVersion + 1);
    await versionedEvent(alice, "dk:state", r1.stateVersion);
    await versionedEvent(alice, "dk:state", r2.stateVersion);
    alice.close();
  });
});

describe("welcome and rejoin (tests 19–21)", () => {
  it("19: rejoin → old connection gets 4001 and nothing more; new welcome has rejoin and current state", async () => {
    const id = await newRoom("rejoin");
    const first = await join(id, "alice");
    expectOk(await first.request("inc"));
    const second = await connect(id, "alice");
    const welcome = await second.event("dk:welcome");
    expect(welcome.payload).toMatchObject({ rejoin: true, stateVersion: await version(id) });
    expect((welcome.payload as { state: View }).state.counter).toBe(1);
    expect(await first.waitClosed()).toMatchObject({ code: 4001 });
    const frozenCount = first.received.length;
    expectOk(await second.request("inc"));
    await barrier(second);
    expect(first.received.length).toBe(frozenCount);
    second.close();
  });

  it("20: rejoin during another participant's in-flight transition → never older afterwards", async () => {
    const id = await newRoom("rejoin-inflight");
    const bob = await join(id, "bob");
    await join(id, "alice");
    const slow = bob.send("inc", { delayMs: 150 });
    const alice = await connect(id, "alice");
    const welcome = await alice.event("dk:welcome");
    const wv = (welcome.payload as { stateVersion: number }).stateVersion;
    expectOk(await bob.response(slow));
    await barrier(bob, alice);
    for (const s of statusOf(alice)) expect(s.v).toBeGreaterThan(wv);
    expect(statusOf(alice).length).toBeGreaterThan(0);
    alice.close();
    bob.close();
  });

  it("21: a joiner view that throws rolls the join back (4500, onError phase sync)", async () => {
    const id = await newRoom("welcome-fail");
    const alice = await join(id, "alice");
    await takeErrors(id);
    const before = await readSync(id);
    const bad = await connect(id, "bob", { name: "bob", failView: true });
    expect(await bad.waitClosed()).toMatchObject({ code: 4500, reason: "INTERNAL_ERROR" });
    expect(bad.received).toMatchObject([{ kind: "response", ok: false, id: null }]);
    expect(await readSync(id)).toEqual(before);
    const info = await getRoomInfo(env.SYNC_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(1);
    // The error recorder is isolate-wide: look only at this participant's sync errors.
    const errors = (await takeErrors(id)).filter((e) => e.info.participantId === "bob");
    expect(errors).toMatchObject([{ info: { phase: "sync", participantId: "bob" } }]);
    // Rejoin variant: the previous connection stays current.
    const rejoin = await connect(id, "alice", { name: "alice", failView: true });
    expect(await rejoin.waitClosed()).toMatchObject({ code: 4500 });
    expectOk(await alice.request("inc"));
    await barrier(alice);
    expect(eventsOf(alice, "joined")).toEqual([]);
    alice.close();
  });
});

describe("dk:sync (tests 22–28)", () => {
  it("22: returns the requester's own view with a matching top-level stateVersion", async () => {
    const id = await newRoom("sync-basic");
    const alice = await join(id, "alice");
    await join(id, "bob");
    const response = await syncRequest(alice);
    const result = resultOf<{ stateVersion: number; state: View }>(response);
    expect(result.stateVersion).toBe(await version(id));
    expect((response as SuccessResponse).stateVersion).toBe(result.stateVersion);
    expect(result.state.myHand).toEqual(["SECRET-alice"]);
    expect(JSON.stringify(response)).not.toContain("SECRET-bob");
    alice.close();
  });

  it("23: a non-null payload → INVALID_MESSAGE; null is accepted", async () => {
    const id = await newRoom("sync-payload");
    const alice = await join(id, "alice");
    expectError(await alice.request("dk:sync", { target: "bob" }), "INVALID_MESSAGE");
    expectOk(await alice.request("dk:sync", null));
    alice.close();
  });

  it("24: queued behind the same connection's earlier request → reflects its commit", async () => {
    const id = await newRoom("sync-queued");
    const alice = await join(id, "alice");
    const inc = alice.send("inc", { delayMs: 100 });
    const sync = alice.send("dk:sync");
    const incResponse = await alice.response(inc);
    expectOk(incResponse);
    const result = resultOf<{ stateVersion: number; state: View }>(await alice.response(sync));
    expect(result.stateVersion).toBe(incResponse.stateVersion);
    expect(result.state.counter).toBe(1);
    alice.close();
  });

  it("25: from a replaced connection → FORBIDDEN; in a closed room → ROOM_CLOSED", async () => {
    const id = await newRoom("sync-forbidden");
    const alice = await join(id, "alice");
    const out = await sendViaFakeSocket(id, "alice", "stale-connection", [syncFrame("s1")]);
    expect(out.map((t) => JSON.parse(t) as ErrorResponse)).toMatchObject([
      { id: "s1", ok: false, error: { code: "FORBIDDEN" } },
    ]);
    const connectionId = await currentConnectionId(id, "alice");
    expectOk(await alice.request("close"));
    await alice.waitClosed();
    const closed = await sendViaFakeSocket(id, "alice", connectionId, [syncFrame("s2")]);
    expect(closed.map((t) => JSON.parse(t) as ErrorResponse)).toMatchObject([
      { id: "s2", ok: false, error: { code: "ROOM_CLOSED" } },
    ]);
  });

  it("26: reusing a ledgered request id → no conflict, current snapshot, ledger unchanged", async () => {
    const id = await newRoom("sync-ledger-id");
    const alice = await join(id, "alice");
    expectOk(await alice.request("inc", {}, "used"));
    const rows = await ledgerCount(id);
    const result = resultOf<{ stateVersion: number }>(await syncRequest(alice, "used"));
    expect(result.stateVersion).toBe(await version(id));
    expect(await ledgerCount(id)).toBe(rows);
    alice.close();
  });

  it("27: does not count toward the 4,096 ledger limit", async () => {
    const id = await newRoom("sync-limit");
    const alice = await join(id, "alice");
    await seedLedger(id, "alice", MAX_LIVE_REQUESTS_PER_PARTICIPANT);
    expectError(await alice.request("inc"), "RATE_LIMITED");
    expectOk(await syncRequest(alice));
    alice.close();
  });

  it("28: a view failure → INTERNAL_ERROR response; state unchanged", async () => {
    const id = await newRoom("sync-view-fail");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    expectOk(await alice.request("configure", { fail: { bob: "throw" } }));
    const before = await readSync(id);
    await takeErrors(id);
    expectError(await syncRequest(bob), "INTERNAL_ERROR");
    expect(await readSync(id)).toEqual(before);
    expect((await takeErrors(id)).filter((e) => e.info.type === "dk:sync")).toMatchObject([
      { info: { phase: "sync", participantId: "bob", type: "dk:sync" } },
    ]);
    alice.close();
    bob.close();
  });
});

describe("failures and size (tests 29–33)", () => {
  it("29: a view throwing for one participant → only it gets dk:sync-error, then its events", async () => {
    const id = await newRoom("view-throws");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const carol = await join(id, "carol");
    await takeErrors(id);
    const response = await alice.request("configure", { fail: { bob: "throw" } });
    expectOk(response);
    const v = response.stateVersion;
    await barrier(alice, bob, carol);
    const tail = (c: RoomTestClient) =>
      c.received
        .filter(
          (m) =>
            m.kind === "event" &&
            (m.type === "configured" ||
              ((m.type === "dk:state" || m.type === "dk:sync-error") &&
                (m as StatusFrame).payload?.stateVersion === v)),
        )
        .map((m) => (m as EventMessage).type);
    expect(tail(alice)).toEqual(["dk:state", "configured"]);
    expect(tail(bob)).toEqual(["dk:sync-error", "configured"]);
    expect(tail(carol)).toEqual(["dk:state", "configured"]);
    expect(eventsOf(bob, "dk:sync-error").at(-1)?.payload).toEqual({
      stateVersion: v,
      code: "INTERNAL_ERROR",
      reason: "view-failed",
    });
    expect((await readSync(id)).version).toBe(v);
    expect(
      (await takeErrors(id)).filter((e) => e.info.phase === "sync" && e.info.stateVersion === v),
    ).toMatchObject([{ info: { phase: "sync", participantId: "bob", stateVersion: v } }]);
    for (const c of [alice, bob, carol]) c.close();
  });

  it("30: a view returning a BigInt, a cycle or a thenable is handled like a throw", async () => {
    const id = await newRoom("view-unencodable");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    for (const mode of ["bigint", "cycle", "thenable"] as const) {
      const response = await alice.request("configure", { fail: { bob: mode } });
      expectOk(response);
      expect(await versionedEvent(bob, "dk:sync-error", response.stateVersion)).toMatchObject({
        payload: { reason: "view-failed" },
      });
      await versionedEvent(alice, "dk:state", response.stateVersion);
    }
    alice.close();
    bob.close();
  });

  it("31: a frame over MAX_SYNC_FRAME_BYTES is a view failure; exactly at the limit is delivered", async () => {
    const id = await newRoom("frame-limit");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    let v = (await version(id)) + 1;
    const exact = MAX_SYNC_FRAME_BYTES - stateFrameBytes(v, 0);
    expectOk(await alice.request("configure", { viewBytes: { bob: exact } }));
    const ok = await versionedEvent(bob, "dk:state", v);
    expect(bob.frameBytes.get(ok)).toBe(MAX_SYNC_FRAME_BYTES);
    v += 1;
    const over = MAX_SYNC_FRAME_BYTES - stateFrameBytes(v, 0) + 1;
    expectOk(await alice.request("configure", { viewBytes: { bob: over } }));
    expect(await versionedEvent(bob, "dk:sync-error", v)).toMatchObject({
      payload: { reason: "view-failed" },
    });
    alice.close();
    bob.close();
  });

  it("32: maxStateBytes: at the limit commits; one byte over rolls back from every hook", async () => {
    const limit = 1024 * 1024;
    const id = await newRoom("state-limit");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    expectOk(await alice.request("pad", { totalBytes: limit }));
    const atLimit = await readSync(id);
    expect(new TextEncoder().encode(JSON.stringify(atLimit.state)).byteLength).toBe(limit);
    await barrier(alice, bob);
    const counts = [statusOf(alice).length, statusOf(bob).length];
    expectError(await alice.request("pad", { totalBytes: limit + 1 }), "INTERNAL_ERROR");
    await barrier(alice, bob);
    expect([statusOf(alice).length, statusOf(bob).length]).toEqual(counts);
    expect(await readSync(id)).toEqual(atLimit);
    expectOk(await alice.request("pad", { totalBytes: 2000 }));

    // onJoin: the join is rejected.
    const carol = await connect(id, "carol", { name: "carol", padStateTo: limit + 1 });
    expect(await carol.waitClosed()).toMatchObject({ code: 4500 });

    // onLeave: the participant is still removed, the oversized state is not stored.
    expectOk(await alice.request("configure", { padOnLeave: limit + 1 }));
    const before = await readSync(id);
    bob.close();
    await waitFor(async () => {
      const info = await getRoomInfo(env.SYNC_ROOM, id);
      return info.ok && info.value.participantCount === 1;
    });
    expect((await readSync(id)).state.pad).toBe(before.state.pad);
    alice.close();

    // initialState: createRoom fails.
    const failed = await createRoom(env.SYNC_ROOM, `state-limit-init-${String(++roomCounter)}`, {
      metadata: { padInitial: limit + 1 },
    });
    expect(failed).toMatchObject({ ok: false, error: { code: "INTERNAL_ERROR" } });
  });
});

describe("determinism and runtime immutability (tests 36–39)", () => {
  it("36: welcome, dk:state and dk:sync carry byte-identical state for the same participant and version", async () => {
    const id = await newRoom("identical");
    const alice = await join(id, "alice");
    const bob = await connect(id, "bob");
    const bobWelcome = await bob.event("dk:welcome");
    const aliceState = await versionedEvent(alice, "dk:state", 2);
    const aliceSync = await syncRequest(alice);
    const bobSync = await syncRequest(bob);
    const stateText = (client: RoomTestClient, m: ServerMessage, key: "payload" | "result") => {
      const parsed = JSON.parse(client.rawFrames.get(m) ?? "null") as Record<
        string,
        { state: unknown } | undefined
      >;
      return JSON.stringify(parsed[key]?.state);
    };
    expect(stateText(alice, aliceState, "payload")).toBe(stateText(alice, aliceSync, "result"));
    expect(stateText(bob, bobWelcome, "payload")).toBe(stateText(bob, bobSync, "result"));
    // The raw view text is embedded verbatim (not re-encoded).
    const aliceRaw = alice.rawFrames.get(aliceState) ?? "";
    const syncRaw = alice.rawFrames.get(aliceSync) ?? "";
    const viewText = aliceRaw.slice(aliceRaw.indexOf('"state":') + 8, -2);
    expect(syncRaw).toContain(viewText);
    alice.close();
    bob.close();
  });

  it("37: the determinism contract is documented, not enforced: an impure view differs at one version", async () => {
    const id = await newRoom("impure");
    const alice = await join(id, "alice");
    const response = await alice.request("configure", { counterView: true });
    expectOk(response);
    const pushed = await versionedEvent(alice, "dk:state", response.stateVersion);
    const pulled = resultOf<{ stateVersion: number; state: unknown }>(await syncRequest(alice));
    expect(pulled.stateVersion).toBe(response.stateVersion);
    expect(pulled.state).not.toEqual(pushed.payload?.state);
    alice.close();
  });

  it("38: participant.data is frozen: a mutating view fails for that participant only", async () => {
    const id = await newRoom("freeze-data");
    const alice = await join(id, "alice", { name: "alice", profile: { name: "Al" } });
    const bob = await join(id, "bob");
    for (const mode of ["data", "data-nested"] as const) {
      const response = await bob.request("configure", { mutate: { alice: mode } });
      expectOk(response);
      expect(await versionedEvent(alice, "dk:sync-error", response.stateVersion)).toMatchObject({
        payload: { reason: "view-failed" },
      });
      const bobView = (await versionedEvent(bob, "dk:state", response.stateVersion)).payload
        ?.state as View;
      expect(bobView.name).toBe("bob");
    }
    const cleared = await bob.request("configure", { mutate: {} });
    expectOk(cleared);
    const next = (await versionedEvent(alice, "dk:state", cleared.stateVersion)).payload
      ?.state as View;
    expect([next.name, next.profile]).toEqual(["alice", "Al"]);
    const stored = await runInDurableObject(stub(id), (_i, state) =>
      state.storage.sql
        .exec<{ data: string }>("SELECT data FROM _dk_participants WHERE participant_id = 'alice'")
        .one(),
    );
    expect(JSON.parse(stored.data)).toEqual({ name: "alice", profile: { name: "Al" } });
    alice.close();
    bob.close();
  });

  it("39: the state freeze covers nested arrays and objects (push, delete)", async () => {
    const id = await newRoom("freeze-nested");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    for (const mode of ["state-push", "state-delete"] as const) {
      const response = await alice.request("configure", { mutate: { alice: mode } });
      expectOk(response);
      await versionedEvent(alice, "dk:sync-error", response.stateVersion);
      const seen = (await versionedEvent(bob, "dk:state", response.stateVersion)).payload
        ?.state as View;
      expect(seen.nested).toEqual({ list: ["a"], obj: { key: "k" } });
    }
    const stored = await readSync(id);
    expect(stored.state.nested).toEqual({ list: ["a"], obj: { key: "k" } });
    alice.close();
    bob.close();
  });
});

describe("execution isolation (tests 40–43)", () => {
  it("40: an onError that throws does not stop the remaining recipients", async () => {
    const id = await newRoom("onerror-throws");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const carol = await join(id, "carol");
    await stub(id).setFlags({ onErrorThrows: true });
    const response = await alice.request("configure", { fail: { bob: "throw" } });
    expectOk(response);
    const v = response.stateVersion;
    await versionedEvent(alice, "dk:state", v);
    await versionedEvent(bob, "dk:sync-error", v);
    await versionedEvent(carol, "dk:state", v);
    await Promise.all([alice, bob, carol].map((c) => c.event("configured")));
    for (const c of [alice, bob, carol]) c.close();
  });

  it("41: a throwing ws.send() for one recipient does not stop the others", async () => {
    const id = await newRoom("send-throws");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const carol = await join(id, "carol");
    await runInDurableObject(stub(id), (_i, state) => {
      for (const socket of state.getWebSockets()) {
        const attachment = socket.deserializeAttachment() as { participantId: string };
        if (attachment.participantId !== "bob") continue;
        const attempts: string[] = [];
        (socket as unknown as { attempts: string[] }).attempts = attempts;
        socket.send = (text: string | ArrayBuffer) => {
          attempts.push(typeof text === "string" ? text : "binary");
          throw new Error("injected send failure");
        };
      }
    });
    const response = await alice.request("inc");
    expectOk(response);
    await versionedEvent(alice, "dk:state", response.stateVersion);
    await alice.event("counter:changed");
    await versionedEvent(carol, "dk:state", response.stateVersion);
    await carol.event("counter:changed");
    const attempted = await runInDurableObject(stub(id), (_i, state) =>
      state
        .getWebSockets()
        .flatMap((s) => (s as unknown as { attempts?: string[] }).attempts ?? []),
    );
    // Both of bob's frames were attempted: the first failure did not skip the second.
    expect(attempted.map((t) => (JSON.parse(t) as EventMessage).type)).toEqual([
      "dk:state",
      "counter:changed",
    ]);
    alice.close();
    bob.close();
    carol.close();
  });

  it("42: an exception in the first recipient's view (the sender) does not stop later views", async () => {
    const id = await newRoom("first-throws");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    const carol = await join(id, "carol");
    const response = await carol.request("configure", { fail: { carol: "throw" } });
    expectOk(response);
    await versionedEvent(carol, "dk:sync-error", response.stateVersion);
    await versionedEvent(alice, "dk:state", response.stateVersion);
    await versionedEvent(bob, "dk:state", response.stateVersion);
    for (const c of [alice, bob, carol]) c.close();
  });

  it("43: onMetrics gets correct, id-free counts for commit, welcome and dk:sync; a throwing hook is harmless", async () => {
    const id = await newRoom("metrics");
    await takeMetrics(id); // drop records left by earlier tests (the recorder is isolate-wide)
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    await barrier(alice, bob);
    const joined = await takeMetrics(id);
    expect(joined.filter((m) => m.trigger === "welcome")).toHaveLength(2);
    expect(joined.find((m) => m.trigger === "welcome")).toMatchObject({
      recipients: 1,
      viewsComputed: 1,
      viewFailures: 0,
      skippedByBudget: 0,
    });

    const response = await alice.request("configure", { fail: { bob: "throw" } });
    expectOk(response);
    await versionedEvent(alice, "dk:state", response.stateVersion);
    // The metrics recorder is isolate-wide: pick this commit's record.
    const commit = (await takeMetrics(id)).find(
      (m) =>
        m.trigger === "commit" && m.stateVersion === response.stateVersion && m.recipients === 2,
    );
    const aliceFrame = eventsOf(alice, "dk:state").at(-1);
    const aliceBytes = aliceFrame === undefined ? -1 : (alice.frameBytes.get(aliceFrame) ?? -1);
    expect(commit).toMatchObject({
      trigger: "commit",
      stateVersion: response.stateVersion,
      recipients: 2,
      viewsComputed: 2,
      viewFailures: 1,
      skippedByBudget: 0,
      frameBytesTotal: aliceBytes,
      frameBytesMax: aliceBytes,
    });
    expect(commit?.stateBytes).toBe(
      new TextEncoder().encode(JSON.stringify((await readSync(id)).state)).byteLength,
    );

    const sync = await syncRequest(alice);
    const pull = (await takeMetrics(id)).find((m) => m.trigger === "sync-request");
    expect(pull).toMatchObject({ trigger: "sync-request", recipients: 1, viewsComputed: 1 });
    expect(pull?.frameBytesTotal).toBe(alice.frameBytes.get(sync));
    for (const m of [...joined, commit, pull]) {
      const text = JSON.stringify(m);
      expect(text).not.toContain("alice");
      expect(text).not.toContain("SECRET");
    }

    await stub(id).setFlags({ metricsThrow: true });
    const again = await alice.request("inc");
    expectOk(again);
    await versionedEvent(alice, "dk:state", again.stateVersion);
    await alice.event("counter:changed");
    expectOk(await syncRequest(alice));
    alice.close();
    bob.close();
  });
});

// ------------------------------------------------------------------------- D9 fan-out

/** Joins `ids` in order and drains the join-time noise. */
async function joinAll(id: string, ids: readonly string[]): Promise<Map<string, RoomTestClient>> {
  const clients = new Map<string, RoomTestClient>();
  for (const pid of ids) clients.set(pid, await join(id, pid));
  await takeViewCalls(id);
  await takeErrors(id);
  await takeMetrics(id);
  return clients;
}

const pids = (n: number) =>
  Array.from({ length: n }, (_, i) => `p${String(i + 1).padStart(2, "0")}`);

describe("fan-out policy (tests 44–47 and budget boundaries)", () => {
  it("44 (room): a sync room admits 100 participants and rejects the 101st with ROOM_FULL", async () => {
    const id = await newRoom("cap");
    expect(
      await createRoom(env.SYNC_ROOM, `cap-over-${String(++roomCounter)}`, {
        maxParticipants: 101,
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    const clients: RoomTestClient[] = [];
    for (let i = 0; i < 100; i += 1) clients.push(await join(id, `u${String(i).padStart(3, "0")}`));
    const extra = await connect(id, "u100");
    expect(await extra.waitClosed()).toMatchObject({ code: 4409, reason: "ROOM_FULL" });
    const info = await getRoomInfo(env.SYNC_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(100);
    for (const c of clients) c.close();
    // Let the 100 leaves (and their fan-outs) finish before the next test.
    await waitFor(async () => {
      const now = await getRoomInfo(env.SYNC_ROOM, id);
      return now.ok && now.value.participantCount === 0;
    }, 30_000);
    await takeMetrics(id);
    await takeErrors(id);
  }, 60_000);

  it("45: the 9th frame overflows 8 MiB: its view runs but is discarded; later views never run; events still arrive", async () => {
    const id = await newRoom("budget");
    const ids = pids(12);
    const clients = await joinAll(id, ids);
    const sender = clients.get("p01") ?? fail();
    const viewBytes = Object.fromEntries(ids.map((p) => [p, 1_000_000 - 200]));
    const response = await sender.request("configure", { viewBytes });
    expectOk(response);
    const v = response.stateVersion;
    let delivered = 0;
    for (const [pid, client] of clients) {
      const index = ids.indexOf(pid);
      const frame = await client.waitFor(
        (m): m is StatusFrame =>
          isEvent("dk:state", "dk:sync-error")(m) && m.payload?.stateVersion === v,
      );
      if (index < 8) {
        expect(frame.type, pid).toBe("dk:state");
        delivered += client.frameBytes.get(frame) ?? 0;
      } else {
        expect(frame.payload, pid).toEqual({
          stateVersion: v,
          code: "INTERNAL_ERROR",
          reason: "fanout-budget",
        });
      }
      // Events still arrive, after the sync-status frame.
      const configured = await client.event("configured");
      expect(client.received.indexOf(configured)).toBeGreaterThan(client.received.indexOf(frame));
    }
    expect(delivered).toBeLessThanOrEqual(MAX_SYNC_FANOUT_BYTES);
    expect(await takeViewCalls(id)).toEqual(ids.slice(0, 9)); // p09 ran, p10–p12 did not
    const errors = await takeErrors(id);
    expect(errors.filter((e) => e.message.includes("fan-out budget"))).toHaveLength(1);
    const metrics = (await takeMetrics(id)).find(
      (m) => m.trigger === "commit" && m.stateVersion === v && m.recipients === 12,
    );
    expect(metrics).toMatchObject({ recipients: 12, viewsComputed: 9, skippedByBudget: 4 });
    expect(metrics?.frameBytesTotal).toBe(delivered);
    // No rollback.
    expect((await readSync(id)).version).toBe(v);
    expect((await readSync(id)).state.viewBytes).toEqual(viewBytes);
    for (const c of clients.values()) c.close();
  });

  it("46: the order is fixed (sender first, then ids ascending), so the same participants are skipped every time", async () => {
    const id = await newRoom("budget-order");
    const ids = pids(11);
    const clients = await joinAll(id, ids);
    const sender = clients.get("p11") ?? fail(); // sorts last, processed first
    const viewBytes = Object.fromEntries(ids.map((p) => [p, 1_000_000 - 200]));
    const skippedPerRun: string[][] = [];
    for (let run = 0; run < 2; run += 1) {
      const response = await sender.request("configure", { viewBytes });
      expectOk(response);
      const skipped: string[] = [];
      for (const [pid, client] of clients) {
        const frame = await client.waitFor(
          (m): m is StatusFrame =>
            isEvent("dk:state", "dk:sync-error")(m) &&
            m.payload?.stateVersion === response.stateVersion,
        );
        if (frame.type === "dk:sync-error") skipped.push(pid);
      }
      skippedPerRun.push(skipped.sort());
      expect(await takeViewCalls(id)).toEqual(["p11", ...ids.slice(0, 8)]);
    }
    expect(skippedPerRun[0]).toEqual(["p08", "p09", "p10"]);
    expect(skippedPerRun[1]).toEqual(skippedPerRun[0]);
    for (const c of clients.values()) c.close();
  });

  it("47: a budget-skipped participant's dk:sync returns its full snapshot", async () => {
    const id = await newRoom("budget-pull");
    const ids = pids(10);
    const clients = await joinAll(id, ids);
    const viewBytes = Object.fromEntries(ids.map((p) => [p, 1_000_000 - 200]));
    const response = await (clients.get("p01") ?? fail()).request("configure", { viewBytes });
    expectOk(response);
    const skipped = clients.get("p10") ?? fail();
    await versionedEvent(skipped, "dk:sync-error", response.stateVersion);
    const result = resultOf<{ stateVersion: number; state: string }>(await syncRequest(skipped));
    expect(result.stateVersion).toBe(response.stateVersion);
    expect(result.state.length).toBe(1_000_000 - 200 - 2);
    for (const c of clients.values()) c.close();
  });

  it("budget boundary: exactly 8 MiB is delivered; the next frame is computed and discarded; later views never run", async () => {
    const id = await newRoom("budget-exact");
    const ids = [...pids(8), "q1", "q2"];
    const clients = await joinAll(id, ids);
    const v = (await version(id)) + 1;
    const full = MAX_SYNC_FRAME_BYTES - stateFrameBytes(v, 0);
    const viewBytes: Record<string, number> = Object.fromEntries(pids(8).map((p) => [p, full]));
    viewBytes.q1 = 10;
    viewBytes.q2 = 10;
    expectOk(await (clients.get("p01") ?? fail()).request("configure", { viewBytes }));
    let delivered = 0;
    for (const pid of pids(8)) {
      const client = clients.get(pid) ?? fail();
      const frame = await versionedEvent(client, "dk:state", v);
      expect(client.frameBytes.get(frame)).toBe(MAX_SYNC_FRAME_BYTES);
      delivered += client.frameBytes.get(frame) ?? 0;
    }
    expect(delivered).toBe(MAX_SYNC_FANOUT_BYTES);
    for (const pid of ["q1", "q2"]) {
      expect(await versionedEvent(clients.get(pid) ?? fail(), "dk:sync-error", v)).toMatchObject({
        payload: { reason: "fanout-budget" },
      });
    }
    expect(await takeViewCalls(id)).toEqual([...pids(8), "q1"]);
    for (const c of clients.values()) c.close();
  });

  it("budget boundary: frames summing to exactly 8 MiB with a small last frame are all delivered", async () => {
    const id = await newRoom("budget-exact-2");
    const ids = [...pids(9), "q1"];
    const clients = await joinAll(id, ids);
    const v = (await version(id)) + 1;
    const overhead = stateFrameBytes(v, 0);
    const full = MAX_SYNC_FRAME_BYTES - overhead;
    const small = 300; // total frame bytes of p09
    const viewBytes: Record<string, number> = Object.fromEntries(pids(7).map((p) => [p, full]));
    viewBytes.p08 = full - small; // p08's frame is 1 MiB − 300
    viewBytes.p09 = small - overhead; // p09's frame is exactly 300 bytes
    viewBytes.q1 = 10;
    expectOk(await (clients.get("p01") ?? fail()).request("configure", { viewBytes }));
    let delivered = 0;
    for (const pid of pids(9)) {
      const client = clients.get(pid) ?? fail();
      const frame = await versionedEvent(client, "dk:state", v);
      delivered += client.frameBytes.get(frame) ?? 0;
    }
    expect(delivered).toBe(MAX_SYNC_FANOUT_BYTES);
    await versionedEvent(clients.get("q1") ?? fail(), "dk:sync-error", v);
    expect(await takeViewCalls(id)).toEqual([...pids(9), "q1"]);
    for (const c of clients.values()) c.close();
  });
});

// ------------------------------------------------------------------------ D10 rate limit

describe("dk:sync rate limit (tests 48–53)", () => {
  it("48: 3 immediate calls succeed, the 4th is RATE_LIMITED, one more after ~1 s", async () => {
    const id = await newRoom("rate");
    const alice = await join(id, "alice");
    for (let i = 0; i < 3; i += 1) expectOk(await syncRequest(alice));
    const limited = await syncRequest(alice);
    expectError(limited, "RATE_LIMITED");
    expect(limited.error.details).toMatchObject({ reason: "sync-rate-limited" });
    const retryAfterMs = limited.error.details?.retryAfterMs;
    expect(typeof retryAfterMs === "number" && retryAfterMs > 0 && retryAfterMs <= 1000).toBe(true);
    await scheduler.wait(1100);
    expectOk(await syncRequest(alice));
    expectError(await syncRequest(alice), "RATE_LIMITED");
    alice.close();
  });

  it("49: a rate-limited dk:sync makes no SQL call, runs no view and changes nothing", async () => {
    const id = await newRoom("rate-nosql");
    const alice = await join(id, "alice");
    for (let i = 0; i < 3; i += 1) expectOk(await syncRequest(alice));
    await takeViewCalls(id);
    const before = await readSync(id);
    const ledger = await ledgerCount(id);
    await countSql(id, true);
    expectError(await syncRequest(alice), "RATE_LIMITED");
    const calls = await countSql(id, false);
    expect(calls).toBe(0);
    expect(await takeViewCalls(id)).toEqual([]);
    expect(await readSync(id)).toEqual(before);
    expect(await ledgerCount(id)).toBe(ledger);
    alice.close();
  });

  it("50: the check runs on arrival: 47 rejections overtake a blocked request; 3 queued syncs follow it", async () => {
    const id = await newRoom("rate-arrival");
    const alice = await join(id, "alice");
    await takeViewCalls(id);
    const blocker = alice.send("noop", { delayMs: 400 });
    const syncIds = Array.from({ length: 50 }, () => alice.send("dk:sync"));
    const blocked = await alice.response(blocker, 5000);
    expectOk(blocked);
    const responses = await Promise.all(syncIds.map((s) => alice.response(s, 5000)));
    const blockedIndex = alice.received.indexOf(blocked);
    const limited = responses.filter((r) => !r.ok);
    const served = responses.filter((r) => r.ok);
    expect(limited).toHaveLength(47);
    expect(served).toHaveLength(3);
    for (const r of limited) {
      expectError(r, "RATE_LIMITED");
      expect(alice.received.indexOf(r)).toBeLessThan(blockedIndex);
    }
    const servedIndexes = served.map((r) => alice.received.indexOf(r));
    for (const i of servedIndexes) expect(i).toBeGreaterThan(blockedIndex);
    expect(servedIndexes).toEqual([...servedIndexes].sort((a, b) => a - b));
    expect(served.map((r) => r.id)).toEqual(syncIds.slice(0, 3));
    expect(await takeViewCalls(id)).toEqual(["alice", "alice", "alice"]);
    alice.close();
  });

  it("51: the bucket survives connection replacement and leave/rejoin; stale frames spend tokens and get FORBIDDEN", async () => {
    const id = await newRoom("rate-replace");
    const first = await join(id, "alice");
    for (let i = 0; i < 3; i += 1) expectOk(await syncRequest(first));
    const second = await join(id, "alice"); // replaces `first`
    expectError(await syncRequest(second), "RATE_LIMITED");
    second.close(); // leave
    await waitFor(async () => {
      const info = await getRoomInfo(env.SYNC_ROOM, id);
      return info.ok && info.value.participantCount === 0;
    });
    const third = await join(id, "alice");
    expectError(await syncRequest(third), "RATE_LIMITED");
    third.close();

    // A replaced connection's in-flight dk:sync spends a token, gets FORBIDDEN, no refund.
    const dave = await join(id, "dave");
    await takeViewCalls(id);
    const stale = await sendViaFakeSocket(id, "dave", "replaced-connection", [syncFrame("old")]);
    expect(stale.map((t) => JSON.parse(t) as ErrorResponse)).toMatchObject([
      { id: "old", error: { code: "FORBIDDEN" } },
    ]);
    expectOk(await syncRequest(dave));
    expectOk(await syncRequest(dave));
    expectError(await syncRequest(dave), "RATE_LIMITED");
    expect(await takeViewCalls(id)).toEqual(["dave", "dave"]);
    dave.close();
  });

  it("52: buckets are independent per participant", async () => {
    const id = await newRoom("rate-independent");
    const alice = await join(id, "alice");
    const bob = await join(id, "bob");
    for (let i = 0; i < 3; i += 1) expectOk(await syncRequest(alice));
    expectError(await syncRequest(alice), "RATE_LIMITED");
    for (let i = 0; i < 3; i += 1) expectOk(await syncRequest(bob));
    alice.close();
    bob.close();
  });

  it("53: without sync, rapid dk:sync calls all get UNKNOWN_MESSAGE_TYPE, never RATE_LIMITED", async () => {
    const id = `nosync-rate-${String(++roomCounter)}`;
    expect((await createRoom(env.GAME_ROOM, id)).ok).toBe(true);
    const alice = await connectAs(env.GAME_ROOM, id, "alice");
    await alice.event("dk:welcome");
    const ids = Array.from({ length: 10 }, () => alice.send("dk:sync"));
    for (const requestId of ids)
      expectError(await alice.response(requestId), "UNKNOWN_MESSAGE_TYPE");
    alice.close();
  });

  it("documented limitation: eviction resets the in-memory buckets", async () => {
    const id = await newRoom("rate-evict");
    const alice = await join(id, "alice");
    for (let i = 0; i < 3; i += 1) expectOk(await syncRequest(alice));
    expectError(await syncRequest(alice), "RATE_LIMITED");
    await evictDurableObject(stub(id));
    expectOk(await syncRequest(alice));
    alice.close();
  });
});

describe("durability (test 34)", () => {
  it("34: after eviction, welcome and dk:sync return the persisted version", async () => {
    const id = await newRoom("evict");
    const alice = await join(id, "alice");
    expectOk(await alice.request("inc"));
    expectOk(await alice.request("inc"));
    const persisted = await version(id);
    await evictDurableObject(stub(id));
    const bob = await connect(id, "bob");
    const welcome = await bob.event("dk:welcome");
    const payload = welcome.payload as { stateVersion: number; state: View };
    expect(payload.stateVersion).toBe(persisted + 1); // bob's onJoin is one more commit
    expect(payload.state.counter).toBe(2);
    const result = resultOf<{ stateVersion: number }>(await syncRequest(alice));
    expect(result.stateVersion).toBe(persisted + 1);
    alice.close();
    bob.close();
  });
});

// ------------------------------------------------------------------------------ helpers

function fail(): never {
  throw new Error("unexpected missing value");
}

function syncFrame(requestId: string): string {
  return JSON.stringify({ v: 1, type: "dk:sync", id: requestId });
}

/** Delivers frames to the room through a fake socket with the given connection id. */
async function sendViaFakeSocket(
  id: string,
  participantId: string,
  connectionId: string,
  frames: readonly string[],
): Promise<string[]> {
  return runInDurableObject(stub(id), async (instance) => {
    const out: string[] = [];
    const fake = {
      readyState: WebSocket.OPEN,
      send: (text: string) => out.push(text),
      close: () => undefined,
      deserializeAttachment: () => ({ v: 1, roomId: id, participantId, connectionId }),
    } as unknown as WebSocket;
    await Promise.all(frames.map((frame) => instance.webSocketMessage(fake, frame)));
    return out;
  });
}

async function currentConnectionId(id: string, participantId: string): Promise<string> {
  return runInDurableObject(
    stub(id),
    (_i, state) =>
      state.storage.sql
        .exec<{ c: string }>(
          "SELECT connection_id AS c FROM _dk_participants WHERE participant_id = ?",
          participantId,
        )
        .one().c,
  );
}

async function ledgerCount(id: string): Promise<number> {
  return runInDurableObject(
    stub(id),
    (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _dk_requests").one().n,
  );
}

async function seedLedger(id: string, participantId: string, count: number): Promise<void> {
  await runInDurableObject(stub(id), (_i, state) => {
    const now = Date.now();
    state.storage.transactionSync(() => {
      for (let i = 1; i <= count; i += 1) {
        state.storage.sql.exec(
          `INSERT INTO _dk_requests
             (participant_id, request_id, created_at, fingerprint, result, result_status, state_version, seq)
           VALUES (?, ?, ?, zeroblob(32), NULL, 'evicted', 0, ?)`,
          participantId,
          `seed-${String(i)}`,
          now,
          1_000_000 + i,
        );
      }
    });
  });
}

/** Installs (`true`) or removes (`false`) an SQL call counter; returns the count on removal. */
async function countSql(id: string, install: boolean): Promise<number> {
  return runInDurableObject(stub(id), (_i, state) => {
    const sql = state.storage.sql as SqlStorage & {
      exec: SqlStorage["exec"];
      dkCalls?: number;
    };
    if (install) {
      const original = sql.exec.bind(sql);
      sql.dkCalls = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        sql.dkCalls = (sql.dkCalls ?? 0) + 1;
        return original(query, ...bindings);
      }) as SqlStorage["exec"];
      return 0;
    }
    const calls = sql.dkCalls ?? -1;
    delete (sql as Partial<{ exec: unknown }>).exec;
    delete sql.dkCalls;
    return calls;
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await scheduler.wait(20);
  }
}
