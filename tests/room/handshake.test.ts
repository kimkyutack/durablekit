import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import {
  createRoom,
  encodeHello,
  getRoomInfo,
  HANDSHAKE_CLOSE_REASONS,
  MAX_HELLO_BYTES,
} from "../../src/index.js";
import type { SessionState } from "./fixture/worker.js";
import {
  admit,
  connectAs,
  eventually,
  expectError,
  hello,
  join,
  sessionRows,
  type RoomTestClient,
} from "./client.js";

// Slice 3.3 — two-phase admission with `dk:hello` (docs/SLICE_3_3_DESIGN.md §3.5, D26, D30).
// Deadlines are moved inside the pending attachment instead of waiting 10 s.

let counter = 0;
const open: RoomTestClient[] = [];
const stub = (id: string) => env.SESSION_ROOM.getByName(id);

async function newRoom(prefix: string, maxParticipants?: number): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  const created = await createRoom(
    env.SESSION_ROOM,
    id,
    maxParticipants === undefined ? {} : { maxParticipants },
  );
  expect(created.ok).toBe(true);
  return id;
}

async function connect(id: string, participantId: string): Promise<RoomTestClient> {
  const client = await connectAs(env.SESSION_ROOM, id, participantId);
  open.push(client);
  return client;
}

async function snapshot(id: string) {
  return runInDurableObject(stub(id), (_instance, state) => {
    const sql = state.storage.sql;
    const room = sql
      .exec<{ state: string; state_version: number }>(
        "SELECT state, state_version FROM _dk_room WHERE singleton = 1",
      )
      .one();
    return {
      version: room.state_version,
      state: JSON.parse(room.state) as SessionState,
      participants: sql.exec(`SELECT * FROM _dk_participants`).toArray().length,
      ledger: sql.exec(`SELECT * FROM _dk_requests`).toArray().length,
    };
  });
}

async function pendingAttachments(id: string): Promise<number> {
  return runInDurableObject(
    stub(id),
    (_instance, state) =>
      state.getWebSockets("dk").filter((ws) => {
        const a = ws.deserializeAttachment() as { phase?: string } | null;
        return ws.readyState === WebSocket.OPEN && a?.phase === "pending";
      }).length,
  );
}

/** Moves the deadline of every pending socket of `participantId` to `now + offsetMs`. */
async function moveDeadline(id: string, participantId: string, offsetMs: number): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    for (const ws of state.getWebSockets("dk")) {
      const a = ws.deserializeAttachment() as Record<string, unknown> | null;
      if (a?.phase === "pending" && a.participantId === participantId) {
        ws.serializeAttachment({ ...a, helloDeadline: Date.now() + offsetMs });
      }
    }
  });
}

async function pendingCount(id: string): Promise<number> {
  const info = await getRoomInfo(env.SESSION_ROOM, id);
  if (!info.ok) throw new Error(info.error.code);
  return info.value.pendingCount;
}

afterEach(async () => {
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("handshake (H1–H13)", () => {
  it("H1/P10: a hello at or after the deadline closes 1008 HANDSHAKE_TIMEOUT and writes nothing", async () => {
    const id = await newRoom("h1");
    const before = await snapshot(id);
    const late = await connect(id, "alice");
    await eventually(async () => (await pendingAttachments(id)) === 1);
    await moveDeadline(id, "alice", 0); // deadline == arrival: timeout wins (D30)
    hello(late);
    expect(await late.waitClosed()).toMatchObject({
      code: 1008,
      reason: HANDSHAKE_CLOSE_REASONS.timeout,
    });
    expect(late.received).toEqual([]);
    expect(await snapshot(id)).toEqual(before);
  });

  it("H1/AL2: a silent pending socket past its deadline is closed by the alarm", async () => {
    const id = await newRoom("h1-alarm");
    const silent = await connect(id, "alice");
    await eventually(async () => (await pendingAttachments(id)) === 1);
    await moveDeadline(id, "alice", -1);
    expect(await runDurableObjectAlarm(stub(id))).toBe(true);
    expect(await silent.waitClosed()).toMatchObject({
      code: 1008,
      reason: HANDSHAKE_CLOSE_REASONS.timeout,
    });
    expect((await snapshot(id)).participants).toBe(0);
  });

  it("H2: anything but dk:hello as the first frame closes 1008 HANDSHAKE_REQUIRED unprocessed", async () => {
    const id = await newRoom("h2");
    const before = await snapshot(id);
    const frames: (string | ArrayBuffer)[] = [
      JSON.stringify({ v: 1, type: "counter:inc", id: "r1", payload: {} }),
      JSON.stringify({ v: 1, type: "dk:sync", id: "r2" }),
      JSON.stringify({ v: 1, type: "dk:leave", id: "r3" }),
      new Uint8Array([1, 2, 3]).buffer,
      `{"v":1,"type":"dk:hello","payload":{"pad":"${"x".repeat(MAX_HELLO_BYTES)}"}}`,
      "not json",
      JSON.stringify({ v: 1, type: "dk:hello", payload: { resumeToken: 42 } }),
    ];
    for (const frame of frames) {
      const client = await connect(id, "alice");
      client.sendRaw(frame);
      expect(await client.waitClosed()).toMatchObject({
        code: 1008,
        reason: HANDSHAKE_CLOSE_REASONS.required,
      });
      expect(client.received).toEqual([]);
    }
    expect(await snapshot(id)).toEqual(before);
    expect(await pendingCount(id)).toBe(0);
  });

  it("H3/R9: a pending socket does not touch the live session of the same participant", async () => {
    const id = await newRoom("h3");
    const alice = await admit(env.SESSION_ROOM, id, "alice");
    open.push(alice.client);
    const rowsBefore = await sessionRows(stub(id));
    const pending = await connect(id, "alice");
    await eventually(async () => (await pendingAttachments(id)) === 1);
    expect(await sessionRows(stub(id))).toEqual(rowsBefore);
    // The live session keeps working while the other socket is pending.
    expect(await alice.client.request("counter:inc", {})).toMatchObject({ ok: true });
    pending.close();
    await pending.waitClosed();
    expect((await sessionRows(stub(id)))[0]?.connection_id).toBe(rowsBefore[0]?.connection_id);
  });

  it("H4: a second dk:hello is answered handshake-complete and changes nothing", async () => {
    const id = await newRoom("h4");
    const client = await connect(id, "alice");
    hello(client);
    hello(client); // queued behind the decision
    await client.event("dk:welcome");
    const queued = await client.response(null);
    expectError(queued, "INVALID_MESSAGE");
    expect(queued.error.details).toEqual({ reason: "handshake-complete" });
    const before = await snapshot(id);
    hello(client); // after admission
    const after = await client.response(null);
    expect(!after.ok && after.error.details).toEqual({ reason: "handshake-complete" });
    expect(await snapshot(id)).toEqual(before);
  });

  it("H5: frames sent right after dk:hello run after the decision, in order", async () => {
    const id = await newRoom("h5");
    const client = await connect(id, "alice");
    hello(client);
    const ids = ["a", "b", "c"].map((rid) => client.send("counter:inc", {}, rid));
    await client.event("dk:welcome");
    const results = await Promise.all(ids.map((rid) => client.response(rid)));
    expect(results.map((r) => r.ok && (r.result as { counter: number }).counter)).toEqual([
      1, 2, 3,
    ]);
    // The welcome came first.
    expect(client.received[0]).toMatchObject({ type: "dk:welcome" });
  });

  it("H5: frames queued behind a failing hello are dropped with the socket", async () => {
    const id = await newRoom("h5-fail");
    const client = await connect(id, "alice");
    hello(client, "A".repeat(43)); // well-formed but wrong token
    client.send("counter:inc", {}, "x");
    const error = await client.response(null);
    expectError(error, "RESUME_REJECTED");
    expect(await client.waitClosed()).toMatchObject({ code: 4401, reason: "RESUME_REJECTED" });
    expect((await snapshot(id)).state.counter).toBe(0);
    expect((await snapshot(id)).ledger).toBe(0);
  });

  it("H6/P4: a pending socket that closes before its hello writes nothing", async () => {
    const id = await newRoom("h6");
    const before = await snapshot(id);
    const client = await connect(id, "alice");
    await eventually(async () => (await pendingCount(id)) === 1);
    client.close();
    await client.waitClosed();
    await eventually(async () => (await pendingCount(id)) === 0);
    expect(await snapshot(id)).toEqual(before);
  });

  it("H7/P1: at most 64 sockets may wait for dk:hello; the rest close 4429", async () => {
    const id = await newRoom("h7");
    const clients = await Promise.all(
      Array.from({ length: 70 }, (_, i) => connect(id, `p${String(i)}`)),
    );
    const rejected = clients.filter((c) => c.readyState !== WebSocket.OPEN || c.received.length);
    await eventually(async () =>
      Promise.resolve(clients.filter((c) => c.received.length > 0).length === 6),
    );
    for (const client of clients.filter((c) => c.received.length > 0)) {
      const error = await client.response(null);
      expectError(error, "RATE_LIMITED");
      expect(error.error.details).toEqual({ reason: "handshake-pending-limit" });
      expect(await client.waitClosed()).toMatchObject({ code: 4429, reason: "RATE_LIMITED" });
    }
    expect(rejected.length).toBeLessThanOrEqual(6);
    expect(await pendingCount(id)).toBe(64);
    expect(await pendingAttachments(id)).toBe(64);

    // P2: refill — one completes, one closes, one times out; then 4 new upgrades.
    const waiting = clients.filter((c) => c.received.length === 0);
    const [completes, closes, times] = waiting as [RoomTestClient, RoomTestClient, RoomTestClient];
    hello(completes);
    await completes.event("dk:welcome");
    closes.close();
    await closes.waitClosed();
    const timedOutId = clients.indexOf(times);
    await moveDeadline(id, `p${String(timedOutId)}`, -1);
    await runDurableObjectAlarm(stub(id));
    await times.waitClosed();
    expect(await pendingCount(id)).toBe(61);
    const extra = await Promise.all(
      Array.from({ length: 4 }, (_, i) => connect(id, `q${String(i)}`)),
    );
    await eventually(async () =>
      Promise.resolve(extra.filter((c) => c.received.length > 0).length === 1),
    );
    expect(await pendingCount(id)).toBe(64);
  });

  it("H8: the room closing closes pending sockets 4410; a hello to a closed room gets 4410", async () => {
    const id = await newRoom("h8");
    const pending = await connect(id, "alice");
    const late = await connect(id, "bob");
    await eventually(async () => (await pendingCount(id)) === 2);
    expect((await stub(id).closeRoom()).ok).toBe(true);
    expect(await pending.waitClosed()).toMatchObject({ code: 4410 });
    expect(await late.waitClosed()).toMatchObject({ code: 4410 });
    const after = await connectAs(env.SESSION_ROOM, id, "carol");
    expect(await after.waitClosed()).toMatchObject({ code: 4410 });
  });

  it("H9/P12: capacity counts seats, not pending sockets; pendingCount is separate", async () => {
    const id = await newRoom("h9", 2);
    const pendings = await Promise.all(
      Array.from({ length: 10 }, (_, i) => connect(id, `new${String(i)}`)),
    );
    const alice = await admit(env.SESSION_ROOM, id, "alice");
    const bob = await admit(env.SESSION_ROOM, id, "bob");
    open.push(alice.client, bob.client);
    const info = await getRoomInfo(env.SESSION_ROOM, id);
    expect(info.ok && info.value).toMatchObject({
      participantCount: 2,
      connectedCount: 2,
      pendingCount: 10,
    });
    // Recovery of an existing participant is not blocked by the pending sockets.
    const again = await admit(env.SESSION_ROOM, id, "alice", alice.token);
    open.push(again.client);
    expect(again.welcome.resumed).toBe(true);
    for (const client of pendings) {
      hello(client);
      expectError(await client.response(null), "ROOM_FULL");
      expect(await client.waitClosed()).toMatchObject({ code: 4409 });
    }
    expect(await pendingCount(id)).toBe(0);
  });

  it(
    "H11/P7: the handshake timer keeps the object resident; eviction waits and the deadline closes 1008",
    { timeout: 30_000 },
    async () => {
      // Accepted cost (§3.5): a pending socket's backstop timer prevents hibernation, so an
      // eviction drains only after the deadline fired. Nothing is written either way.
      const id = await newRoom("h11");
      const client = await connect(id, "alice");
      await eventually(async () => (await pendingCount(id)) === 1);
      const started = Date.now();
      await evictDurableObject(stub(id));
      expect(Date.now() - started).toBeGreaterThanOrEqual(9000);
      expect(await client.waitClosed()).toMatchObject({
        code: 1008,
        reason: HANDSHAKE_CLOSE_REASONS.timeout,
      });
      expect(await pendingCount(id)).toBe(0);
      expect((await snapshot(id)).participants).toBe(0);
    },
  );

  it("P8: the attachment deadline is enforced on the next frame without the timer", async () => {
    const id = await newRoom("p8");
    const client = await connect(id, "alice");
    await eventually(async () => (await pendingCount(id)) === 1);
    await moveDeadline(id, "alice", -1);
    hello(client);
    expect(await client.waitClosed()).toMatchObject({
      code: 1008,
      reason: HANDSHAKE_CLOSE_REASONS.timeout,
    });
    expect((await snapshot(id)).participants).toBe(0);
  });

  it("P9: a hello that arrives just before the deadline completes even if the deadline passes while hashing", async () => {
    const id = await newRoom("p9");
    const client = await connect(id, "alice");
    await eventually(async () => (await pendingCount(id)) === 1);
    await moveDeadline(id, "alice", 30);
    hello(client);
    await client.event("dk:welcome");
    await scheduler.wait(60);
    // Neither the alarm nor anything else closes the admitted socket afterwards.
    await runDurableObjectAlarm(stub(id));
    expect(client.readyState).toBe(WebSocket.OPEN);
    expect(await client.request("counter:inc", {})).toMatchObject({ ok: true });
  });

  it("P11: alarm and frame for the same expired pending socket close it once", async () => {
    const id = await newRoom("p11");
    const client = await connect(id, "alice");
    await eventually(async () => (await pendingCount(id)) === 1);
    await moveDeadline(id, "alice", -1);
    await runDurableObjectAlarm(stub(id));
    try {
      hello(client);
    } catch {
      // Already closing.
    }
    expect(await client.waitClosed()).toMatchObject({ code: 1008 });
    expect(await pendingCount(id)).toBe(0);
  });

  it("H12: grace 0 rooms keep single-phase admission; dk:hello is handshake-not-enabled", async () => {
    const id = `h12-${String(++counter)}`;
    expect((await createRoom(env.GAME_ROOM, id)).ok).toBe(true);
    const alice = await join(env.GAME_ROOM, id, "alice");
    const before = await getRoomInfo(env.GAME_ROOM, id);
    alice.sendRaw(encodeHello());
    const error = await alice.response(null);
    expectError(error, "INVALID_MESSAGE");
    expect(error.error.details).toEqual({ reason: "handshake-not-enabled" });
    const welcome = alice.received.find((m) => m.kind === "event" && m.type === "dk:welcome");
    expect(welcome).toBeDefined();
    expect(welcome?.kind === "event" && welcome.payload).not.toHaveProperty("resume");
    expect(await getRoomInfo(env.GAME_ROOM, id)).toEqual(before);
    alice.close();
  });

  it("H13: the token appears only in the joiner's welcome; SQLite holds a 32-byte hash", async () => {
    const id = await newRoom("h13");
    const bob = await admit(env.SESSION_ROOM, id, "bob");
    open.push(bob.client);
    const alice = await admit(env.SESSION_ROOM, id, "alice");
    open.push(alice.client);
    expect(alice.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await bob.client.event("player:joined");
    for (const raw of bob.client.rawFrames.values()) expect(raw).not.toContain(alice.token);
    const rows = await sessionRows(stub(id));
    expect(rows.map((r) => r.hash_bytes)).toEqual([32, 32]);
    expect(JSON.stringify(rows)).not.toContain(alice.token);
    const info = await getRoomInfo(env.SESSION_ROOM, id);
    expect(JSON.stringify(info)).not.toContain(alice.token);
    const errors = await stub(id).takeErrors();
    expect(JSON.stringify(errors)).not.toContain(alice.token);
  });
});
