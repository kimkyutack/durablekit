// Slice 4.2b — idle timeout and the SDK-handled heartbeat (ADR-0027,
// docs/SLICE_4_2B_DESIGN_REVIEW.md §9). Deadlines are made due by rewriting `seenAt` in
// the socket attachment and dropping the in-memory activity (the AL4 pattern), never by
// sleeping; no assertion depends on elapsed wall time. Local workerd only: Cloudflare
// behaviour (V-I1…V-I4, V-D1, V-M1) is not verified here.
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { CLOSE_CODES, createRoom, getRoomInfo } from "../../src/index.js";
import type { IdleView } from "../../src/durable-object/internal-test-hooks.js";
import { IDLE_TIMEOUT_MS, type SessionState } from "./fixture/worker.js";
import {
  admit,
  connectAs,
  eventually,
  expectError,
  expectOk,
  sessionRows,
  type RoomTestClient,
} from "./client.js";
import {
  FakeSocket,
  deliver,
  requestFrame,
  v2Active,
  withHooks,
  type AnyNamespace,
} from "./slice-4-1-support.js";

const NS = env.IDLE_ROOM as unknown as AnyNamespace;
const stub = (id: string) => env.IDLE_ROOM.getByName(id);
const W = IDLE_TIMEOUT_MS / 4;
/** Older than idle + W: due. */
const STALE = IDLE_TIMEOUT_MS + W + 5_000;
const PING = '{"v":1,"type":"dk:ping"}';
const PONG = '{"v":1,"type":"dk:pong"}';
const RATE_LIMITED_CLOSE = 4429;

let counter = 0;
const open: RoomTestClient[] = [];
const restores: (() => Promise<void>)[] = [];

async function newRoom(prefix: string): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(env.IDLE_ROOM, id)).ok).toBe(true);
  return id;
}

async function enter(id: string, participantId: string, token?: string) {
  const admitted = await admit(env.IDLE_ROOM, id, participantId, token);
  open.push(admitted.client);
  return admitted;
}

const view = (id: string): Promise<IdleView> => withHooks(NS, id, (h) => h.idle());

/** Rewrites the attachment fields of `participantId`'s sockets, then drops idle memory. */
async function rewrite(
  id: string,
  participantId: string,
  patch: (attachment: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    for (const ws of state.getWebSockets("dk")) {
      const a = ws.deserializeAttachment() as Record<string, unknown> | null;
      if (a?.participantId === participantId && a.phase !== "pending") {
        ws.serializeAttachment(patch(a));
      }
    }
  });
  await withHooks(NS, id, (h) => {
    h.clearIdleMemory();
  });
}

/** Makes `participantId` idle for `ageMs` (its last counted frame that long ago). */
const age = (id: string, participantId: string, ageMs = STALE) =>
  rewrite(id, participantId, (a) => ({ ...a, seenAt: Date.now() - ageMs }));

/** Runs the SDK alarm now (the slot is set to now first, as a fired alarm would be). */
async function runAlarm(id: string): Promise<void> {
  await runInDurableObject(stub(id), async (_instance, state) => {
    await state.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(stub(id));
}

async function events(id: string): Promise<string[]> {
  return runInDurableObject(stub(id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string }>("SELECT state FROM _dk_room WHERE singleton = 1")
      .one();
    return (JSON.parse(row.state) as SessionState).events;
  });
}

async function stateVersion(id: string): Promise<number> {
  return runInDurableObject(
    stub(id),
    (_instance, state) =>
      state.storage.sql
        .exec<{ v: number }>("SELECT state_version AS v FROM _dk_room WHERE singleton = 1")
        .one().v,
  );
}

async function status(id: string, participantId: string): Promise<string | undefined> {
  return (await sessionRows(stub(id))).find((r) => r.participant_id === participantId)?.status;
}

async function rawAttachments(id: string): Promise<Record<string, unknown>[]> {
  return runInDurableObject(stub(id), (_instance, state) =>
    state
      .getWebSockets("dk")
      .map((ws) => ws.deserializeAttachment() as Record<string, unknown>)
      .filter((a) => a.phase !== "pending"),
  );
}

async function failSql(id: string, shouldFail: (query: string) => boolean): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
    const original = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (shouldFail(query)) throw new Error("injected SQL failure");
      return original(query, ...bindings);
    }) as SqlStorage["exec"];
  });
  restores.push(async () => {
    await runInDurableObject(stub(id), (_instance, state) => {
      delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
    });
  });
}

const markDisconnected = (query: string) => query.includes("SET status = 'disconnected'");

const idleEvents = (log: string[]) => log.filter((e) => e.endsWith(":idle"));

afterEach(async () => {
  await Promise.all(restores.splice(0).map((restore) => restore()));
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("idle timeout (Slice 4.2b)", () => {
  it("I1: off by default — no seenAt is written and nothing is eligible", async () => {
    const id = `i1-${String(++counter)}`;
    expect((await createRoom(env.SESSION_ROOM, id)).ok).toBe(true);
    const alice = await admit(env.SESSION_ROOM, id, "alice");
    open.push(alice.client);
    expectOk(await alice.client.request("counter:inc", { by: 1 }));
    const sessionNs = env.SESSION_ROOM as unknown as AnyNamespace;
    const v = await withHooks(sessionNs, id, (h) => h.idle());
    expect(v.sockets.map((s) => [s.seenAt, s.eligible])).toEqual([[null, false]]);
    expect(v.attachmentWrites + v.stamps + v.sweeps).toBe(0);
    // The heartbeat is still answered (it is part of the protocol, not of the option).
    alice.client.sendRaw(PING);
    await alice.client.waitFor((m): m is never => (m as { type?: string }).type === "dk:pong");
  });

  it("join stamps seenAt; the deadline is seenAt + idle + W", async () => {
    const id = await newRoom("join");
    await enter(id, "alice");
    const [socket] = (await view(id)).sockets;
    expect(socket?.seenAt).not.toBeNull();
    expect(socket?.eligible).toBe(true);
    expect(socket?.deadline).toBe((socket?.seenAt ?? 0) + IDLE_TIMEOUT_MS + W);
  });

  it("I4: an ordinary message refreshes; inside idle + W nothing closes", async () => {
    const id = await newRoom("i4");
    const alice = await enter(id, "alice");
    // Older than idle, younger than idle + W: not due (fails if W is dropped).
    await age(id, "alice", IDLE_TIMEOUT_MS + W - 2_000);
    await runAlarm(id);
    expect(await status(id, "alice")).toBe("connected");
    const before = Date.now();
    expectOk(await alice.client.request("counter:inc", { by: 1 }));
    const [socket] = (await view(id)).sockets;
    expect(socket?.memSeenAt).toBeGreaterThanOrEqual(before);
    expect(socket?.deadline).toBe((socket?.memSeenAt ?? 0) + IDLE_TIMEOUT_MS + W);
    await runAlarm(id);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(idleEvents(await events(id))).toEqual([]);
  });

  it("I5: the exact dk:ping is answered and counts; it changes nothing else", async () => {
    const id = await newRoom("i5");
    const alice = await enter(id, "alice");
    await age(id, "alice");
    const version = await stateVersion(id);
    const log = await events(id);
    alice.client.sendRaw(PING);
    const pong = await alice.client.waitFor(
      (m): m is never => (m as { type?: string }).type === "dk:pong",
    );
    expect(alice.client.rawFrames.get(pong)).toBe(PONG);
    await runAlarm(id);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(await status(id, "alice")).toBe("connected");
    expect(await stateVersion(id)).toBe(version);
    expect(await events(id)).toEqual(log);
    const limiter = await withHooks(NS, id, (h) => h.limiter("alice"));
    expect(limiter?.violations ?? 0).toBe(0);
  });

  it("I6/I28: non-canonical heartbeats are INVALID_MESSAGE and not activity", async () => {
    const id = await newRoom("i6");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    for (const frame of [
      '{"v":1,"type":"dk:ping","id":"p1"}',
      '{"v":1,"type":"dk:ping","id":"p2","payload":{}}',
      '{"v":1,"type":"dk:pong","id":"p3"}',
    ]) {
      bob.client.sendRaw(frame);
      const id2 = (JSON.parse(frame) as { id: string }).id;
      const response = await bob.client.response(id2);
      expectError(response, "INVALID_MESSAGE");
      expect(response.error.details).toEqual({ reason: "heartbeat-not-canonical" });
    }
    // A due socket sending only rejected frames is closed by the lazy sweep they trigger.
    await age(id, "alice");
    alice.client.sendRaw('{"v":1,"type":"dk:ping","id":"late"}');
    expect(await alice.client.waitClosed()).toMatchObject({
      code: CLOSE_CODES.IDLE_TIMEOUT,
      reason: "IDLE_TIMEOUT",
    });
    expect(idleEvents(await events(id))).toEqual(["disconnect:alice:idle"]);
  });

  it("I6: the exact dk:ping on a pending socket closes it (1008)", async () => {
    const id = await newRoom("i6p");
    const pending = await connectAs(env.IDLE_ROOM, id, "carol");
    open.push(pending);
    pending.sendRaw(PING);
    expect(await pending.waitClosed()).toMatchObject({ code: 1008 });
  });

  it("I28: a due socket's own admitted frame keeps it open", async () => {
    const id = await newRoom("i28");
    const alice = await enter(id, "alice");
    await age(id, "alice");
    expectOk(await alice.client.request("counter:inc", { by: 1 }));
    await runAlarm(id);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(await status(id, "alice")).toBe("connected");
  });

  it("I8/I17: per-participant deadlines; a second run changes nothing", async () => {
    const id = await newRoom("i8");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    await age(id, "alice");
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({ code: CLOSE_CODES.IDLE_TIMEOUT });
    const offline = await bob.client.event("player:offline");
    expect(offline.payload).toEqual({ id: "alice", cause: "idle" });
    await runAlarm(id);
    expect(bob.client.readyState).toBe(WebSocket.OPEN);
    expect(await status(id, "alice")).toBe("disconnected");
    expect(await status(id, "bob")).toBe("connected");
    expect(idleEvents(await events(id))).toEqual(["disconnect:alice:idle"]);
  });

  it("I9: several due sockets are handled in one run", async () => {
    const id = await newRoom("i9");
    const clients = await Promise.all(["alice", "bob", "carol"].map((p) => enter(id, p)));
    for (const p of ["alice", "bob", "carol"]) await age(id, p);
    await runAlarm(id);
    for (const { client } of clients) {
      expect(await client.waitClosed()).toMatchObject({ code: CLOSE_CODES.IDLE_TIMEOUT });
    }
    expect(idleEvents(await events(id)).sort()).toEqual([
      "disconnect:alice:idle",
      "disconnect:bob:idle",
      "disconnect:carol:idle",
    ]);
    expect((await view(id)).transitions).toBe(3);
  });

  it("I10a/I16: an idle-closed participant resumes with its token", async () => {
    const id = await newRoom("i16");
    const alice = await enter(id, "alice");
    expectOk(await alice.client.request("counter:inc", { by: 2 }));
    await age(id, "alice");
    await runAlarm(id);
    await alice.client.waitClosed();
    const back = await enter(id, "alice", alice.token);
    expect(back.welcome).toMatchObject({ rejoin: true, resumed: true });
    expect(back.token).not.toBe(alice.token);
    expect(await status(id, "alice")).toBe("connected");
    expect((await events(id)).slice(-1)).toEqual(["join:alice:rejoin=true:resumed=true"]);
  });

  it("I10b/I29: a replaced socket is not eligible; only 4001, never 4408", async () => {
    const id = await newRoom("i29");
    const alice = await enter(id, "alice");
    const oldConnection = (await sessionRows(stub(id)))[0]?.connection_id;
    const back = await enter(id, "alice", alice.token);
    expect(await alice.client.waitClosed()).toMatchObject({
      code: CLOSE_CODES.SESSION_REPLACED,
    });
    // If the old socket is still listed, make it look idle: it must stay ineligible.
    await runInDurableObject(stub(id), (_instance, state) => {
      for (const ws of state.getWebSockets("dk")) {
        const a = ws.deserializeAttachment() as Record<string, unknown> | null;
        if (a?.connectionId === oldConnection) ws.serializeAttachment({ ...a, seenAt: 1 });
      }
    });
    await withHooks(NS, id, (h) => {
      h.clearIdleMemory();
    });
    await runAlarm(id);
    const v = await view(id);
    expect(v.sockets.filter((s) => s.connectionId === oldConnection && s.eligible)).toEqual([]);
    expect(back.client.readyState).toBe(WebSocket.OPEN);
    expect(idleEvents(await events(id))).toEqual([]);
  });

  it("I29: a fence miss in the sweep closes nothing", async () => {
    const id = await newRoom("i29f");
    const alice = await enter(id, "alice");
    await age(id, "alice");
    // The D22 fence: the conditional UPDATE matches no row, as if another path had won.
    await runInDurableObject(stub(id), (_instance, state) => {
      const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
      const original = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) =>
        original(
          markDisconnected(query) ? query.replace("status = 'connected'", "0 = 1") : query,
          ...bindings,
        )) as SqlStorage["exec"];
    });
    restores.push(async () => {
      await runInDurableObject(stub(id), (_instance, state) => {
        delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
      });
    });
    await runAlarm(id);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(await status(id, "alice")).toBe("connected");
    expect(idleEvents(await events(id))).toEqual([]);
    expect((await view(id)).transitions).toBe(0);
  });

  it("I11a: idle first, then the client close: one onDisconnect (idle)", async () => {
    const id = await newRoom("i11a");
    const alice = await enter(id, "alice");
    await age(id, "alice");
    await runAlarm(id);
    await alice.client.waitClosed();
    alice.client.close();
    await scheduler.wait(20);
    const log = (await events(id)).filter((e) => e.startsWith("disconnect:alice"));
    expect(log).toEqual(["disconnect:alice:idle"]);
  });

  it("I11b: client close first, then the alarm: one onDisconnect (closed)", async () => {
    const id = await newRoom("i11b");
    const alice = await enter(id, "alice");
    await age(id, "alice");
    alice.client.close();
    await eventually(async () => (await status(id, "alice")) === "disconnected");
    await runAlarm(id);
    const log = (await events(id)).filter((e) => e.startsWith("disconnect:alice"));
    expect(log).toEqual(["disconnect:alice:closed"]);
  });

  it("I12/I13: restored attachments without a usable seenAt are stamped, never closed", async () => {
    const id = await newRoom("i12");
    const clients = await Promise.all(["alice", "bob", "carol"].map((p) => enter(id, p)));
    // alice: v1; bob: v2 without seenAt (an older or non-idle writer); carol: damaged / future.
    await rewrite(id, "alice", (a) => ({
      v: 1,
      roomId: a.roomId,
      participantId: a.participantId,
      connectionId: a.connectionId,
    }));
    await rewrite(id, "bob", (a) => {
      const copy = { ...a };
      delete copy.seenAt;
      return copy;
    });
    await rewrite(id, "carol", (a) => ({ ...a, seenAt: Date.now() + 10 * 60_000 }));
    await evictDurableObject(stub(id));
    await runAlarm(id);
    for (const { client } of clients) expect(client.readyState).toBe(WebSocket.OPEN);
    const after = await rawAttachments(id);
    expect(after.map((a) => [a.participantId, a.v, a.phase, typeof a.seenAt]).sort()).toEqual([
      ["alice", 2, "active", "number"],
      ["bob", 2, "active", "number"],
      ["carol", 2, "active", "number"],
    ]);
    for (const a of after) expect(a.seenAt as number).toBeLessThanOrEqual(Date.now());
    expect(idleEvents(await events(id))).toEqual([]);
    await rewrite(id, "bob", (a) => ({ ...a, seenAt: "not-a-number" }));
    await runAlarm(id);
    expect(clients[1]?.client.readyState).toBe(WebSocket.OPEN);
  });

  it("I14: with every setAlarm failing, another socket's frame closes the due one", async () => {
    const id = await newRoom("i14");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    await runInDurableObject(stub(id), (_instance, state) => {
      const storage = state.storage as DurableObjectStorage & {
        setAlarm: DurableObjectStorage["setAlarm"];
      };
      storage.setAlarm = () => Promise.reject(new Error("injected setAlarm failure"));
    });
    restores.push(async () => {
      await runInDurableObject(stub(id), (_instance, state) => {
        delete (state.storage as Partial<{ setAlarm: unknown }>).setAlarm;
      });
    });
    await age(id, "alice");
    expectOk(await bob.client.request("counter:inc", { by: 1 }));
    expect(await alice.client.waitClosed()).toMatchObject({ code: CLOSE_CODES.IDLE_TIMEOUT });
    expect(idleEvents(await events(id))).toEqual(["disconnect:alice:idle"]);
  });

  it("I15: after eviction the deadline comes from seenAt; memory is empty", async () => {
    const id = await newRoom("i15");
    const alice = await enter(id, "alice");
    await age(id, "alice");
    await evictDurableObject(stub(id));
    const v = await view(id);
    expect(v.sockets[0]?.memSeenAt).toBeNull();
    expect(v.sockets[0]?.deadline).toBe((v.sockets[0]?.seenAt ?? 0) + IDLE_TIMEOUT_MS + W);
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({ code: CLOSE_CODES.IDLE_TIMEOUT });
  });

  it("I18/I19: closed, in-grace and pending sockets are not eligible; no past slot", async () => {
    const id = await newRoom("i18");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    const pending = await connectAs(env.IDLE_ROOM, id, "carol");
    open.push(pending);
    await age(id, "alice");
    await runAlarm(id);
    await alice.client.waitClosed();
    bob.client.close();
    await eventually(async () => (await status(id, "bob")) === "disconnected");
    await runAlarm(id);
    const v = await view(id);
    expect(v.sockets.filter((s) => s.eligible)).toEqual([]);
    expect(v.sockets.some((s) => s.participantId === "carol")).toBe(false);
    const slot = await runInDurableObject(stub(id), (_i, state) => state.storage.getAlarm());
    // The slot is the handshake deadline or a grace expiry, never an idle deadline in the past.
    expect(slot).not.toBeNull();
    expect(slot ?? 0).toBeGreaterThan(Date.now() - 1_000);
    expect(idleEvents(await events(id))).toEqual(["disconnect:alice:idle"]);
  });

  // I20 as amended by the ADR-0027 closing-socket amendment (Q-R1–Q-R3, 2026-12-04): a
  // 4429-closing socket is never idle-evaluated; reconciliation settles its row as `stale`
  // and retries the 4429 close. Previously (Q-13) the lazy path transitioned it as `idle`.
  it("I20: a 4429-closing socket is not idle-eligible; the lazy sweep neither transitions nor closes it", async () => {
    const id = await newRoom("i20");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    const seenAt = Date.now() - STALE;
    await rewrite(id, "alice", (a) => ({
      ...a,
      v: 3,
      phase: "closing",
      reason: "rate-limit",
      seenAt,
    }));
    const [before] = (await view(id)).sockets.filter((s) => s.participantId === "alice");
    expect(before).toMatchObject({ phase: "closing", seenAt, eligible: false });
    // Lazy path (another socket's admitted frame): no reconcile runs there.
    expectOk(await bob.client.request("counter:inc", { by: 1 }));
    expect(await status(id, "alice")).toBe("connected");
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(idleEvents(await events(id))).toEqual([]);
    // The seenAt of the v3 attachment survives (Q-13).
    const attachment = (await rawAttachments(id)).find((a) => a.participantId === "alice");
    expect(attachment).toMatchObject({ v: 3, phase: "closing", reason: "rate-limit", seenAt });
  });

  it("I20 (alarm path): reconciliation settles the closing row as stale once and retries 4429", async () => {
    const id = await newRoom("i20b");
    const alice = await enter(id, "alice");
    const seenAt = Date.now() - STALE;
    await rewrite(id, "alice", (a) => ({
      ...a,
      v: 3,
      phase: "closing",
      reason: "rate-limit",
      seenAt,
    }));
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({
      code: RATE_LIMITED_CLOSE,
      reason: "RATE_LIMITED",
    });
    await runAlarm(id);
    expect(await status(id, "alice")).toBe("disconnected");
    expect((await events(id)).filter((e) => e.startsWith("disconnect:alice"))).toEqual([
      "disconnect:alice:stale",
    ]);
  });

  it("I21: seenAt writes are throttled to one per W", async () => {
    const id = await newRoom("i21");
    const alice = await enter(id, "alice");
    await age(id, "alice", W + 1_000);
    const writes = (await view(id)).attachmentWrites;
    for (let i = 0; i < 10; i += 1) {
      expectOk(await alice.client.request("counter:inc", { by: 1 }));
    }
    alice.client.sendRaw(PING);
    await alice.client.waitFor((m): m is never => (m as { type?: string }).type === "dk:pong");
    expect((await view(id)).attachmentWrites - writes).toBe(1);
  });

  it("I22/I27: a failed transition keeps the socket open; the lazy path waits for the back-off", async () => {
    const id = await newRoom("i22");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    await age(id, "alice");
    await failSql(id, markDisconnected);
    const sweeps = (await view(id)).sweeps;
    expectOk(await bob.client.request("counter:inc", { by: 1 }));
    const failed = await view(id);
    expect(failed.sweeps - sweeps).toBe(1);
    expect(failed.notBefore).not.toBeNull();
    expect(failed.lazyAt ?? 0).toBeGreaterThanOrEqual(failed.notBefore ?? Infinity);
    // I27: within the back-off another frame does not retry.
    expectOk(await bob.client.request("counter:inc", { by: 1 }));
    expect((await view(id)).sweeps - sweeps).toBe(1);
    expect(alice.client.readyState).toBe(WebSocket.OPEN);
    expect(await status(id, "alice")).toBe("connected");
    const errors = await stub(id).takeErrors();
    expect(errors.some((e) => e.message === "injected SQL failure")).toBe(true);
    // I22: once storage works, the next run transitions and closes.
    await Promise.all(restores.splice(0).map((restore) => restore()));
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({ code: CLOSE_CODES.IDLE_TIMEOUT });
    expect(idleEvents(await events(id))).toEqual(["disconnect:alice:idle"]);
  });

  it("I25: the per-sweep cap is honoured, earliest deadline first, continued later", async () => {
    const id = await newRoom("i25");
    const clients = await Promise.all(["alice", "bob", "carol"].map((p) => enter(id, p)));
    await age(id, "carol", STALE);
    await age(id, "alice", STALE + 2_000);
    await age(id, "bob", STALE + 1_000);
    await withHooks(NS, id, (h) => {
      h.setIdleSweepBatch(2);
    });
    const started = Date.now();
    await runAlarm(id);
    await clients[0]?.client.waitClosed();
    await clients[1]?.client.waitClosed();
    expect(clients[2]?.client.readyState).toBe(WebSocket.OPEN);
    expect(idleEvents(await events(id))).toEqual(["disconnect:alice:idle", "disconnect:bob:idle"]);
    const v = await view(id);
    expect(v.notBefore ?? 0).toBeGreaterThanOrEqual(started + 1_000);
    await eventually(async () => {
      const slot = await runInDurableObject(stub(id), (_i, state) => state.storage.getAlarm());
      return slot !== null && slot >= started + 1_000;
    });
    await runAlarm(id);
    expect(await clients[2]?.client.waitClosed()).toMatchObject({
      code: CLOSE_CODES.IDLE_TIMEOUT,
    });
    expect(idleEvents(await events(id))).toHaveLength(3);
  });

  it("I26: the lazy gate stops sweeps while nothing is due", async () => {
    const id = await newRoom("i26");
    const alice = await enter(id, "alice");
    await withHooks(NS, id, (h) => {
      h.clearIdleMemory();
    });
    const before = (await view(id)).sweeps;
    expectOk(await alice.client.request("counter:inc", { by: 1 }));
    expectOk(await alice.client.request("counter:inc", { by: 1 }));
    expect(await getRoomInfo(env.IDLE_ROOM, id)).toMatchObject({ ok: true });
    expect((await view(id)).sweeps - before).toBe(1);
  });

  it("I30: the 4429 decision keeps seenAt in the closing attachment", async () => {
    const ns = env.SMALL_LIMIT_ROOM as unknown as AnyNamespace;
    const id = `i30-${String(++counter)}`;
    expect((await createRoom(env.SMALL_LIMIT_ROOM, id)).ok).toBe(true);
    const seenAt = Date.now() - 1_234;
    const socket = new FakeSocket({ ...v2Active(id, "alice", "c-i30"), seenAt });
    await runInDurableObject(doStubOf(ns, id), (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('alice', 'c-i30', 1, '{"name":"alice","role":"player"}')`,
      );
    });
    const frames = Array.from({ length: 40 }, (_, i) => requestFrame("echo", "x", `f${String(i)}`));
    await deliver(ns, id, socket, frames);
    expect(socket.closes.some((c) => c.code === RATE_LIMITED_CLOSE)).toBe(true);
    expect(socket.attachment).toMatchObject({ v: 3, phase: "closing", seenAt });
    await deliver(ns, id, socket, [requestFrame("echo", "x", "after")]);
    expect(socket.attachment).toMatchObject({ v: 3, phase: "closing", seenAt });
  });

  it("I23: attachments carrying seenAt are accepted as active / closing", async () => {
    const ns = env.SMALL_LIMIT_ROOM as unknown as AnyNamespace;
    const id = `i23-${String(++counter)}`;
    expect((await createRoom(env.SMALL_LIMIT_ROOM, id)).ok).toBe(true);
    await runInDurableObject(doStubOf(ns, id), (_i, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('alice', 'c-i23', 1, '{"name":"alice","role":"player"}')`,
      );
    });
    const active = new FakeSocket({ ...v2Active(id, "alice", "c-i23"), seenAt: 5 });
    await deliver(ns, id, active, [requestFrame("echo", "x", "a1")]);
    expect(active.responses()).toMatchObject([{ id: "a1", ok: true }]);
    const closing = new FakeSocket({
      v: 3,
      phase: "closing",
      reason: "rate-limit",
      roomId: id,
      participantId: "alice",
      connectionId: "c-i23",
      seenAt: 5,
    });
    await deliver(ns, id, closing, [requestFrame("echo", "x", "c1")]);
    expect(closing.sent).toEqual([]);
    expect(closing.closes.at(-1)?.code).toBe(RATE_LIMITED_CLOSE);
  });
});

function doStubOf(ns: AnyNamespace, id: string) {
  return (ns as DurableObjectNamespace<Rpc.DurableObjectBranded>).getByName(id);
}
