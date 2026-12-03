import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import {
  createRoom,
  defineRoom,
  encodeLeave,
  getRoomInfo,
  type WelcomePayload,
} from "../../src/index.js";
import type { PlayerData, SessionState } from "./fixture/worker.js";
import {
  admit,
  connectAs,
  eventually,
  expectError,
  expectOk,
  hello,
  join,
  sessionRows,
  type RoomTestClient,
} from "./client.js";

// Slice 3.3 — sessions, resume tokens, grace period, dk:leave (docs/SLICE_3_3_DESIGN.md).

let counter = 0;
const open: RoomTestClient[] = [];
const stub = (id: string) => env.SESSION_ROOM.getByName(id);
const player = (name: string, role: PlayerData["role"] = "player"): PlayerData => ({ name, role });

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

async function enter(id: string, participantId: string, token?: string | null, data?: PlayerData) {
  const admitted = await admit(env.SESSION_ROOM, id, participantId, token, data);
  open.push(admitted.client);
  return admitted;
}

/** Opens a socket, sends a hello and returns the client without waiting for the outcome. */
async function attempt(
  id: string,
  participantId: string,
  token?: string | null,
  data?: PlayerData,
) {
  const client = await connectAs(env.SESSION_ROOM, id, participantId, data);
  open.push(client);
  hello(client, token);
  return client;
}

async function roomState(id: string): Promise<{ state: SessionState; version: number }> {
  return runInDurableObject(stub(id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string; state_version: number }>(
        "SELECT state, state_version FROM _dk_room WHERE singleton = 1",
      )
      .one();
    return { state: JSON.parse(row.state) as SessionState, version: row.state_version };
  });
}

async function events(id: string): Promise<string[]> {
  return (await roomState(id)).state.events;
}

/** Moves a disconnected participant's grace deadline to `now + offsetMs`. */
async function setExpiry(id: string, participantId: string, offsetMs: number): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    state.storage.sql.exec(
      `UPDATE _dk_participants SET expires_at = ? WHERE participant_id = ?`,
      Date.now() + offsetMs,
      participantId,
    );
  });
}

async function waitStatus(id: string, participantId: string, status: string): Promise<void> {
  await eventually(async () => {
    const row = (await sessionRows(stub(id))).find((r) => r.participant_id === participantId);
    return row?.status === status;
  });
}

async function info(id: string) {
  const result = await getRoomInfo(env.SESSION_ROOM, id);
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

afterEach(async () => {
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("resume authentication (A1–A7)", () => {
  it("A1: a token presented by another participant is rejected; nothing changes", async () => {
    const id = await newRoom("a1");
    const alice = await enter(id, "alice");
    const before = await sessionRows(stub(id));
    const bob = await attempt(id, "bob", alice.token);
    expectError(await bob.response(null), "RESUME_REJECTED");
    expect(await bob.waitClosed()).toMatchObject({ code: 4401, reason: "RESUME_REJECTED" });
    expect(await sessionRows(stub(id))).toEqual(before);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
  });

  it("A2: random, malformed and empty tokens are rejected the same way", async () => {
    const id = await newRoom("a2");
    await enter(id, "alice");
    const version = (await roomState(id)).version;
    for (const token of ["B".repeat(43), "short", "", "x".repeat(200)]) {
      const client = await connectAs(env.SESSION_ROOM, id, "alice");
      open.push(client);
      client.sendRaw(JSON.stringify({ v: 1, type: "dk:hello", payload: { resumeToken: token } }));
      const error = await client.response(null);
      expectError(error, "RESUME_REJECTED");
      expect(error.error.message).toBe(
        "The resume token is not valid for this participant's session (unknown, already used, expired or revoked). Delete it and reconnect without a token.",
      );
      expect(await client.waitClosed()).toMatchObject({ code: 4401 });
    }
    expect((await roomState(id)).version).toBe(version);
  });

  it("A3/D23: a token after expires_at expires the row once, then RESUME_REJECTED", async () => {
    const id = await newRoom("a3");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    await setExpiry(id, "alice", -1);
    const late = await attempt(id, "alice", alice.token);
    expectError(await late.response(null), "RESUME_REJECTED");
    expect((await events(id)).filter((e) => e.startsWith("leave:"))).toEqual([
      "leave:alice:expired",
    ]);
    expect(await sessionRows(stub(id))).toEqual([]);
  });

  it("A4: a token is single-use; the rotated token works", async () => {
    const id = await newRoom("a4");
    const first = await enter(id, "alice");
    const second = await enter(id, "alice", first.token);
    expect(second.welcome).toMatchObject({ rejoin: true, resumed: true });
    expect(second.token).not.toBe(first.token);
    const replay = await attempt(id, "alice", first.token);
    expectError(await replay.response(null), "RESUME_REJECTED");
    const third = await enter(id, "alice", second.token);
    expect(third.welcome.resumed).toBe(true);
  });

  it("A5: two hellos with one token back to back: one recovers, one is rejected", async () => {
    const id = await newRoom("a5");
    const alice = await enter(id, "alice");
    const [x, y] = await Promise.all([
      attempt(id, "alice", alice.token),
      attempt(id, "alice", alice.token),
    ]);
    const outcomes = await Promise.all(
      [x, y].map((c) =>
        c.waitFor(
          (m): m is never =>
            (m.kind === "event" && m.type === "dk:welcome") || (m.kind === "response" && !m.ok),
        ),
      ),
    );
    const welcomes = outcomes.filter((m) => (m as { kind: string }).kind === "event");
    expect(welcomes).toHaveLength(1);
    expect(outcomes.filter((m) => (m as { kind: string }).kind === "response")).toHaveLength(1);
  });

  it("A6: dk:leave and supersede revoke the token; room close answers 4410", async () => {
    const id = await newRoom("a6");
    const alice = await enter(id, "alice");
    alice.client.sendRaw(encodeLeave("bye"));
    expectOk(await alice.client.response("bye"));
    await alice.client.waitClosed();
    const afterLeave = await attempt(id, "alice", alice.token);
    expectError(await afterLeave.response(null), "RESUME_REJECTED");

    const bob = await enter(id, "bob");
    await enter(id, "bob"); // supersede (no token) rotates the hash
    const afterSupersede = await attempt(id, "bob", bob.token);
    expectError(await afterSupersede.response(null), "RESUME_REJECTED");

    const carol = await enter(id, "carol");
    expect((await stub(id).closeRoom()).ok).toBe(true);
    const afterClose = await connectAs(env.SESSION_ROOM, id, "carol");
    open.push(afterClose);
    expect(await afterClose.waitClosed()).toMatchObject({ code: 4410 });
    expect(carol.token).toBeTruthy();
  });

  it("A7: recovery while still connected closes the old socket 4001 without disconnect or leave", async () => {
    const id = await newRoom("a7");
    const first = await enter(id, "alice");
    const second = await enter(id, "alice", first.token);
    expect(second.welcome).toMatchObject({ rejoin: true, resumed: true });
    expect(await first.client.waitClosed()).toMatchObject({ code: 4001 });
    await scheduler.wait(20);
    expect(await events(id)).toEqual([
      "join:alice:rejoin=false:resumed=false",
      "join:alice:rejoin=true:resumed=true",
    ]);
  });
});

describe("token loss and state preservation (T1–T5)", () => {
  it("T2: a token-less hello during grace supersedes: seat, joinedAt and state kept, no onLeave", async () => {
    const id = await newRoom("t2");
    const alice = await enter(id, "alice");
    expectOk(await alice.client.request("counter:inc", { by: 5 }));
    const [row] = await sessionRows(stub(id));
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    const again = await enter(id, "alice");
    expect(again.welcome).toMatchObject({ rejoin: true, resumed: false });
    const [after] = await sessionRows(stub(id));
    expect(after?.joined_at).toBe(row?.joined_at);
    expect(after?.status).toBe("connected");
    expect((await roomState(id)).state.counter).toBe(5);
    expect(await events(id)).toEqual([
      "join:alice:rejoin=false:resumed=false",
      "disconnect:alice:closed",
      "join:alice:rejoin=true:resumed=false",
    ]);
  });

  it("T3: token lost and grace expired → onLeave(expired), then a new join", async () => {
    const id = await newRoom("t3");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    await setExpiry(id, "alice", -1);
    const again = await enter(id, "alice");
    expect(again.welcome).toMatchObject({ rejoin: false, resumed: false });
    expect((await events(id)).slice(-2)).toEqual([
      "leave:alice:expired",
      "join:alice:rejoin=false:resumed=false",
    ]);
  });

  it("T4: an application can refuse token-less takeovers in onJoin", async () => {
    const id = await newRoom("t4");
    const alice = await enter(id, "alice", undefined, player("alice", "strict"));
    const before = await sessionRows(stub(id));
    const thief = await attempt(id, "alice", null, player("alice", "strict"));
    expectError(await thief.response(null), "FORBIDDEN");
    expect(await thief.waitClosed()).toMatchObject({ code: 4403 });
    expect(await sessionRows(stub(id))).toEqual(before);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    // The token holder still recovers.
    const resumed = await enter(id, "alice", alice.token, player("alice", "strict"));
    expect(resumed.welcome.resumed).toBe(true);
  });

  it("T5: two tabs, one token: one recovers, the other supersedes and the first gets 4001", async () => {
    const id = await newRoom("t5");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    const tab1 = await enter(id, "alice", alice.token);
    const tab2 = await attempt(id, "alice", alice.token);
    expectError(await tab2.response(null), "RESUME_REJECTED");
    const tab2b = await enter(id, "alice");
    expect(tab2b.welcome).toMatchObject({ rejoin: true, resumed: false });
    expect(await tab1.client.waitClosed()).toMatchObject({ code: 4001 });
  });
});

describe("welcome lost after rotation (W1–W9)", () => {
  it("W1: recovery whose welcome is lost: old token rejected, token-less hello supersedes, state equal", async () => {
    const id = await newRoom("w1");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    // The recovery commits, but the client drops the socket without reading the welcome.
    const dropped = await attempt(id, "alice", alice.token);
    await waitStatus(id, "alice", "connected");
    dropped.close();
    await waitStatus(id, "alice", "disconnected");
    const versionBefore = (await roomState(id)).version;
    const rowBefore = (await sessionRows(stub(id)))[0];

    const stale = await attempt(id, "alice", alice.token);
    expectError(await stale.response(null), "RESUME_REJECTED");
    expect((await roomState(id)).version).toBe(versionBefore);
    const superseded = await enter(id, "alice");
    expect(superseded.welcome).toMatchObject({ rejoin: true, resumed: false });
    const rowAfter = (await sessionRows(stub(id)))[0];
    expect(rowAfter?.data).toBe(rowBefore?.data);
    expect(rowAfter?.joined_at).toBe(rowBefore?.joined_at);
  });

  it("W4: a new join whose welcome is lost: the next token-less hello supersedes (one seat)", async () => {
    const id = await newRoom("w4", 1);
    const dropped = await attempt(id, "alice");
    await waitStatus(id, "alice", "connected");
    dropped.close();
    await waitStatus(id, "alice", "disconnected");
    const again = await enter(id, "alice");
    expect(again.welcome).toMatchObject({ rejoin: true, resumed: false });
    expect((await info(id)).participantCount).toBe(1);
  });

  it("W7: both hook orders of §3.8 end in the same row and state", async () => {
    const id = await newRoom("w7");
    const alice = await enter(id, "alice");
    // Order: the next hello is processed before the dead socket's close.
    const recovered = await enter(id, "alice", alice.token);
    const superseded = await enter(id, "alice");
    expect(superseded.welcome).toMatchObject({ rejoin: true, resumed: false });
    await recovered.client.waitClosed();
    await scheduler.wait(20);
    expect(await events(id)).toEqual([
      "join:alice:rejoin=false:resumed=false",
      "join:alice:rejoin=true:resumed=true",
      "join:alice:rejoin=true:resumed=false",
    ]);
    const rows = await sessionRows(stub(id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("connected");
  });

  it("W8/W9: flags are exact and participant.data is refreshed identically on every path", async () => {
    const id = await newRoom("w8");
    const first = await enter(id, "alice", undefined, player("v1"));
    const recovered = await enter(id, "alice", first.token, player("v2"));
    expect(JSON.parse((await sessionRows(stub(id)))[0]?.data ?? "null")).toEqual(player("v2"));
    await enter(id, "alice", undefined, player("v3"));
    expect(JSON.parse((await sessionRows(stub(id)))[0]?.data ?? "null")).toEqual(player("v3"));
    expect(recovered.welcome.rejoin).toBe(true);
    expect((await events(id)).map((e) => e.split(":").slice(2).join(":"))).toEqual([
      "rejoin=false:resumed=false",
      "rejoin=true:resumed=true",
      "rejoin=true:resumed=false",
    ]);
  });
});

describe("session recovery (S)", () => {
  it("recovers within grace with resumed: true and keeps the seat during grace", async () => {
    const id = await newRoom("s1", 2);
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    expect(await info(id)).toMatchObject({ participantCount: 2, connectedCount: 1 });
    // The seat is held: a third participant does not fit.
    const carol = await attempt(id, "carol");
    expectError(await carol.response(null), "ROOM_FULL");
    const back = await enter(id, "alice", alice.token);
    expect(back.welcome).toMatchObject({ rejoin: true, resumed: true });
    expect(await bob.client.event("player:offline")).toMatchObject({
      payload: { id: "alice", cause: "closed" },
    });
    expect(await info(id)).toMatchObject({ participantCount: 2, connectedCount: 2 });
  });

  it("expires by alarm: onLeave(expired) once; an early or duplicate alarm does nothing", async () => {
    const id = await newRoom("s2");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    await runDurableObjectAlarm(stub(id)); // early: nothing due
    expect((await sessionRows(stub(id))).map((r) => r.participant_id)).toEqual(["alice", "bob"]);
    await setExpiry(id, "alice", -1);
    await runDurableObjectAlarm(stub(id));
    await runDurableObjectAlarm(stub(id)); // duplicate
    expect(await bob.client.event("player:left")).toMatchObject({
      payload: { id: "alice", reason: "expired" },
    });
    expect((await events(id)).filter((e) => e.startsWith("leave:"))).toEqual([
      "leave:alice:expired",
    ]);
  });

  it("boundary: expires_at == now cannot resume (strict >), the future can", async () => {
    const id = await newRoom("s3");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    await setExpiry(id, "alice", 5_000);
    const ok = await enter(id, "alice", alice.token);
    expect(ok.welcome.resumed).toBe(true);
    ok.client.close();
    await waitStatus(id, "alice", "disconnected");
    await setExpiry(id, "alice", 0);
    const late = await attempt(id, "alice", ok.token);
    expectError(await late.response(null), "RESUME_REJECTED");
  });

  it("D11: a retry on the new connection does not wait for the dropped connection's slow request", async () => {
    const id = await newRoom("s-d11");
    const alice = await enter(id, "alice");
    alice.client.send("counter:inc", { delayMs: 400 }, "X");
    await scheduler.wait(30);
    alice.client.close();
    const back = await enter(id, "alice", alice.token);
    const started = Date.now();
    const response = await back.client.request("counter:inc", {}, "X");
    expect(response).toMatchObject({ ok: true, result: { counter: 1 } });
    expect(Date.now() - started).toBeLessThan(350);
    await scheduler.wait(450);
    expect((await roomState(id)).state.counter).toBe(1);
  });

  it("ledger survives supersede and expiry within retention (D13)", async () => {
    const id = await newRoom("s-ledger");
    const alice = await enter(id, "alice");
    const original = await alice.client.request("counter:inc", { by: 2 }, "L");
    expectOk(original);
    const again = await enter(id, "alice");
    expect(await again.client.request("counter:inc", { by: 2 }, "L")).toEqual({
      ...original,
      replayed: true,
    });
    again.client.close();
    await waitStatus(id, "alice", "disconnected");
    await setExpiry(id, "alice", -1);
    await runDurableObjectAlarm(stub(id));
    const fresh = await enter(id, "alice");
    expect(await fresh.client.request("counter:inc", { by: 2 }, "L")).toMatchObject({
      replayed: true,
    });
  });

  it("eviction during grace keeps the disconnected session; recovery works afterwards", async () => {
    const id = await newRoom("s-evict");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    await evictDurableObject(stub(id));
    expect((await sessionRows(stub(id)))[0]?.status).toBe("disconnected");
    const back = await enter(id, "alice", alice.token);
    expect(back.welcome.resumed).toBe(true);
  });

  it("reconciliation marks a connected row without a socket disconnected (cause stale)", async () => {
    const id = await newRoom("s-stale");
    const bob = await enter(id, "bob");
    await runInDurableObject(stub(id), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('ghost', 'gone', 1, '{"name":"ghost","role":"player"}')`,
      );
    });
    const room = await info(id); // getRoomInfo reconciles first (D28)
    expect(room).toMatchObject({ participantCount: 2, connectedCount: 1 });
    expect(await bob.client.event("player:offline")).toMatchObject({
      payload: { id: "ghost", cause: "stale" },
    });
    expect((await sessionRows(stub(id))).find((r) => r.participant_id === "ghost")).toMatchObject({
      status: "disconnected",
    });
  });

  it("sync recipients exclude disconnected participants and pending sockets (D14)", async () => {
    const id = await newRoom("s-sync");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    bob.client.close();
    await waitStatus(id, "bob", "disconnected");
    const pending = await connectAs(env.SESSION_ROOM, id, "carol");
    open.push(pending);
    expectOk(await alice.client.request("counter:inc", {}));
    await alice.client.event("dk:state");
    await scheduler.wait(20);
    expect(pending.received).toEqual([]);
  });

  it("Participant and RoomInfo expose the connection status", async () => {
    const id = await newRoom("s-info");
    const alice = await enter(id, "alice");
    await enter(id, "bob");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    expect(await info(id)).toMatchObject({
      participantCount: 2,
      connectedCount: 1,
      pendingCount: 0,
    });
  });
});

describe("exactly-once disconnect and old connections (C, E)", () => {
  it("C1/C2: close, reconciliation and alarm produce one onDisconnect", async () => {
    const id = await newRoom("c1");
    const alice = await enter(id, "alice");
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    await info(id);
    await runDurableObjectAlarm(stub(id));
    expect((await events(id)).filter((e) => e.startsWith("disconnect:"))).toEqual([
      "disconnect:alice:closed",
    ]);
  });

  it("C3: onDisconnect throws → still disconnected; the error is reported", async () => {
    const id = await newRoom("c3");
    const alice = await enter(id, "alice", undefined, player("throw-disconnect"));
    await stub(id).takeErrors();
    alice.client.close();
    await waitStatus(id, "alice", "disconnected");
    const errors = await stub(id).takeErrors();
    expect(errors).toContainEqual({
      message: "onDisconnect exploded",
      info: { phase: "disconnect", participantId: "alice" },
    });
    // The hook's state change rolled back with it.
    expect(await events(id)).toEqual(["join:alice:rejoin=false:resumed=false"]);
  });

  it("E1/E2/E3: events of a replaced connection have no effect", async () => {
    const id = await newRoom("e1");
    const first = await enter(id, "alice");
    first.client.send("counter:inc", { delayMs: 150 }, "late");
    await scheduler.wait(20);
    const second = await enter(id, "alice", first.token);
    await first.client.waitClosed();
    await scheduler.wait(200);
    expect((await sessionRows(stub(id)))[0]?.status).toBe("connected");
    expect((await events(id)).some((e) => e.startsWith("disconnect:"))).toBe(false);
    expect((await roomState(id)).state.counter).toBe(0);
    expect(second.client.readyState).toBe(WebSocket.OPEN);
  });
});

describe("late frames of a lost connection (E3)", () => {
  it("E3: a request still queued when its connection closed never commits after the disconnect", async () => {
    const id = await newRoom("e3");
    const alice = await enter(id, "alice");
    alice.client.send("counter:inc", { delayMs: 150 }, "late");
    await scheduler.wait(20);
    alice.client.close(); // disconnect commits while the request is still validating
    await waitStatus(id, "alice", "disconnected");
    await scheduler.wait(250);
    expect((await roomState(id)).state.counter).toBe(0);
    const ledger = await runInDurableObject(stub(id), (_instance, state) =>
      state.storage.sql.exec(`SELECT request_id FROM _dk_requests`).toArray(),
    );
    expect(ledger).toEqual([]);
  });
});

describe("dk:leave (L1–L8)", () => {
  it("L1: response null → state/events to others → close 1000; onLeave(left)", async () => {
    const id = await newRoom("l1");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    alice.client.sendRaw(encodeLeave("bye"));
    const response = await alice.client.response("bye");
    expect(response).toMatchObject({ ok: true, result: null });
    expect(await alice.client.waitClosed()).toMatchObject({ code: 1000 });
    expect(await bob.client.event("player:left")).toMatchObject({
      payload: { id: "alice", reason: "left" },
    });
    expect(await sessionRows(stub(id))).toHaveLength(1);
  });

  it("L2/L3: queued behind a slow request; a duplicate leave is refused", async () => {
    const id = await newRoom("l2");
    const alice = await enter(id, "alice");
    alice.client.send("counter:inc", { delayMs: 100 }, "slow");
    alice.client.sendRaw(encodeLeave("bye-1"));
    alice.client.sendRaw(encodeLeave("bye-2"));
    expect(await alice.client.response("slow")).toMatchObject({ ok: true });
    expect(await alice.client.response("bye-1")).toMatchObject({ ok: true });
    await alice.client.waitClosed();
    expect((await events(id)).filter((e) => e.startsWith("leave:"))).toEqual(["leave:alice:left"]);
  });

  it("L5: onLeave throws → still removed, success response", async () => {
    const id = await newRoom("l5");
    const alice = await enter(id, "alice", undefined, player("throw-leave"));
    alice.client.sendRaw(encodeLeave("bye"));
    expect(await alice.client.response("bye")).toMatchObject({ ok: true });
    expect(await sessionRows(stub(id))).toEqual([]);
    expect(await stub(id).takeErrors()).toContainEqual({
      message: "onLeave exploded",
      info: { phase: "leave", participantId: "alice" },
    });
  });

  it("L7: dk:leave works in grace 0 rooms (reason left)", async () => {
    const id = `l7-${String(++counter)}`;
    expect((await createRoom(env.GAME_ROOM, id)).ok).toBe(true);
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    alice.sendRaw(encodeLeave("bye"));
    expect(await alice.response("bye")).toMatchObject({ ok: true, result: null });
    expect(await alice.waitClosed()).toMatchObject({ code: 1000 });
    expect(await bob.event("player:left")).toMatchObject({
      payload: { id: "alice", reason: "left" },
    });
    bob.close();
  });

  it("L8: dk:leave as the first frame of a pending socket closes 1008", async () => {
    const id = await newRoom("l8");
    const client = await connectAs(env.SESSION_ROOM, id, "alice");
    open.push(client);
    client.sendRaw(encodeLeave("bye"));
    expect(await client.waitClosed()).toMatchObject({ code: 1008, reason: "HANDSHAKE_REQUIRED" });
  });

  it("dk:leave with a payload is INVALID_MESSAGE and changes nothing", async () => {
    const id = await newRoom("l-payload");
    const alice = await enter(id, "alice");
    expectError(await alice.client.request("dk:leave", { now: true }), "INVALID_MESSAGE");
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(await sessionRows(stub(id))).toHaveLength(1);
  });
});

describe("defineRoom validation", () => {
  it("validates reconnectGraceMs and onDisconnect", () => {
    const base = { initialState: () => ({}) };
    expect(() => defineRoom({ ...base, reconnectGraceMs: -1 })).toThrow(TypeError);
    expect(() => defineRoom({ ...base, reconnectGraceMs: 1.5 })).toThrow(TypeError);
    expect(() => defineRoom({ ...base, reconnectGraceMs: 3_600_001 })).toThrow(TypeError);
    expect(() =>
      defineRoom({ ...base, reconnectGraceMs: 2000, requestIdRetentionMs: 1000 }),
    ).toThrow(/must not exceed requestIdRetentionMs/);
    expect(() => defineRoom({ ...base, onDisconnect: 1 as never })).toThrow(TypeError);
    expect(() => defineRoom({ ...base, reconnectGraceMs: 0 })).not.toThrow();
    expect(() =>
      defineRoom({ ...base, reconnectGraceMs: 3_600_000, requestIdRetentionMs: 3_600_000 }),
    ).not.toThrow();
  });

  it("the welcome of a grace room carries resume info; WelcomePayload stays compatible", async () => {
    const id = await newRoom("welcome");
    const alice = await enter(id, "alice");
    const welcome: WelcomePayload = alice.welcome;
    expect(welcome).toMatchObject({
      rejoin: false,
      resumed: false,
      resume: { graceMs: 60_000 },
    });
  });
});
