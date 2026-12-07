// Closing-socket lifecycle (ADR-0027 amendment of 2026-12-04, design decisions Q-R1–Q-R4).
// One classification for reconciliation and the idle sweep: no socket → `stale`; closing
// (v3 attachment or memory mark) → `stale` + 4429 retried; active and idle-due → `idle` +
// 4408; otherwise kept. Deadlines are made due by rewriting `seenAt` / `expires_at`, never
// by sleeping. Faults (attachment write, close) are injected on the WebSocket prototype
// inside the object's isolate. Local workerd only: Cloudflare behaviour is not verified.
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { CLOSE_CODES, createRoom, getRoomInfo } from "../../src/index.js";
import { IDLE_TIMEOUT_MS, type SessionState } from "./fixture/worker.js";
import {
  admit,
  expectError,
  expectOk,
  join,
  readState,
  sessionRows,
  type RoomTestClient,
} from "./client.js";
import { doStub, withHooks, type AnyNamespace } from "./slice-4-1-support.js";

const NS = env.IDLE_ROOM as unknown as AnyNamespace;
const stub = (id: string) => env.IDLE_ROOM.getByName(id);
const W = IDLE_TIMEOUT_MS / 4;
const STALE = IDLE_TIMEOUT_MS + W + 5_000;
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

type Attachment = Record<string, unknown>;

async function rewrite(
  ns: AnyNamespace,
  id: string,
  participantId: string,
  patch: (attachment: Attachment) => Attachment,
): Promise<void> {
  await runInDurableObject(doStub(ns, id), (_instance, state) => {
    for (const ws of state.getWebSockets("dk")) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a?.participantId === participantId && a.phase !== "pending") {
        ws.serializeAttachment(patch(a));
      }
    }
  });
}

/** Rewrites the socket's attachment as a v3 closing one (as `#escalate` writes it). */
const markClosing = (id: string, participantId: string, seenAt: number) =>
  rewrite(NS, id, participantId, (a) => ({
    ...a,
    v: 3,
    phase: "closing",
    reason: "rate-limit",
    seenAt,
  }));

/** Makes `participantId` idle-due (and drops the in-memory activity). */
async function age(id: string, participantId: string): Promise<void> {
  await rewrite(NS, id, participantId, (a) => ({ ...a, seenAt: Date.now() - STALE }));
  await withHooks(NS, id, (h) => {
    h.clearIdleMemory();
  });
}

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

const disconnectsOf = async (id: string, participantId: string) =>
  (await events(id)).filter((e) => e.startsWith(`disconnect:${participantId}:`));

async function rowOf(id: string, participantId: string) {
  return (await sessionRows(stub(id))).find((r) => r.participant_id === participantId);
}

/** Closes seen by the client so far, without waiting (`null` while open). */
async function closeOf(client: RoomTestClient): Promise<{ code: number; reason: string } | null> {
  await scheduler.wait(10);
  return client.readyState === WebSocket.OPEN ? null : client.waitClosed(1_000);
}

/** Injects faults on the hibernatable WebSocket prototype of the object's isolate. */
async function injectSocketFaults(
  id: string,
  faults: { closingAttachment?: boolean; rateLimitClose?: boolean },
): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    const [socket] = state.getWebSockets("dk");
    if (socket === undefined) throw new Error("no socket to patch");
    const proto = Object.getPrototypeOf(socket) as {
      serializeAttachment: (value: unknown) => void;
      close: (code?: number, reason?: string) => void;
    };
    const { serializeAttachment, close } = proto;
    if (faults.closingAttachment === true) {
      proto.serializeAttachment = function (this: WebSocket, value: unknown) {
        if ((value as Attachment | null)?.phase === "closing") {
          throw new Error("injected attachment failure");
        }
        serializeAttachment.call(this, value);
      };
    }
    if (faults.rateLimitClose === true) {
      proto.close = function (this: WebSocket, code?: number, reason?: string) {
        if (code === RATE_LIMITED_CLOSE) throw new Error("injected close failure");
        close.call(this, code, reason);
      };
    }
    restores.unshift(async () => {
      await runInDurableObject(stub(id), () => {
        proto.serializeAttachment = serializeAttachment;
        proto.close = close;
      });
    });
  });
}

/** Floods `client` past the escalation threshold (default bucket: 80 violations). */
async function floodUntilEscalated(id: string, participantId: string, client: RoomTestClient) {
  for (let i = 0; i < 200; i += 1) client.send("counter:inc", { by: 1 }, `flood-${String(i)}`);
  await client.waitFor(
    (m): m is never =>
      m.kind === "response" &&
      !m.ok &&
      (m.error.details as { reason?: string } | undefined)?.reason === "rate-limit-exceeded",
  );
  const closing = await withHooks(NS, id, (h) => h.closingConnections());
  expect(closing).toContain((await rowOf(id, participantId))?.connection_id);
}

async function failMarkDisconnected(id: string): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
    const original = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (query.includes("SET status = 'disconnected'")) throw new Error("injected SQL failure");
      return original(query, ...bindings);
    }) as SqlStorage["exec"];
  });
  restores.push(async () => {
    await runInDurableObject(stub(id), (_instance, state) => {
      delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
    });
  });
}

afterEach(async () => {
  for (const restore of restores.splice(0)) await restore();
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("closing-socket lifecycle (Q-R1–Q-R4)", () => {
  it("R1: closing + idle deadline not reached — reconciliation settles it as stale and retries 4429", async () => {
    const id = await newRoom("r1");
    const alice = await enter(id, "alice");
    await markClosing(id, "alice", Date.now());
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({
      code: RATE_LIMITED_CLOSE,
      reason: "RATE_LIMITED",
    });
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
    expect((await rowOf(id, "alice"))?.status).toBe("disconnected");
  });

  it("R2: closing + idle deadline reached — never idle, never 4408 (lazy, info and alarm paths)", async () => {
    const id = await newRoom("r2");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    await markClosing(id, "alice", Date.now() - STALE);
    await withHooks(NS, id, (h) => {
      h.clearIdleMemory();
    });
    // Lazy path: the closing socket is no idle candidate.
    expectOk(await bob.client.request("counter:inc", { by: 1 }));
    expect(await closeOf(alice.client)).toBeNull();
    expect((await rowOf(id, "alice"))?.status).toBe("connected");
    // An info read reconciles (D28): stale + 4429.
    expect((await getRoomInfo(env.IDLE_ROOM, id)).ok).toBe(true);
    expect(await alice.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
    await runAlarm(id);
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
    expect(bob.client.readyState).toBe(WebSocket.OPEN);
  });

  it("R3: alarm and lazy sweep around each other — one transition per row, right cause each", async () => {
    const id = await newRoom("r3");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    const carol = await enter(id, "carol");
    await markClosing(id, "carol", Date.now() - STALE);
    await age(id, "alice");
    expectOk(await bob.client.request("counter:inc", { by: 1 })); // lazy: alice only
    expect(await alice.client.waitClosed()).toMatchObject({ code: CLOSE_CODES.IDLE_TIMEOUT });
    await runAlarm(id); // reconcile: carol
    expect(await carol.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
    expectOk(await bob.client.request("counter:inc", { by: 1 }));
    await runAlarm(id);
    await runAlarm(id);
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:idle"]);
    expect(await disconnectsOf(id, "carol")).toEqual(["disconnect:carol:stale"]);
    expect(await disconnectsOf(id, "bob")).toEqual([]);
  });

  it("R4: memory closing mark + v2 active attachment — no 4408; reconciliation sends 4429", async () => {
    const id = await newRoom("r4");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    await age(id, "alice");
    const connectionId = (await rowOf(id, "alice"))?.connection_id ?? "";
    await withHooks(NS, id, (h) => {
      h.markClosingInMemory(connectionId);
    });
    const [socket] = (await withHooks(NS, id, (h) => h.idle())).sockets.filter(
      (s) => s.participantId === "alice",
    );
    expect(socket).toMatchObject({ phase: "active", eligible: false });
    expectOk(await bob.client.request("counter:inc", { by: 1 })); // lazy sweep
    expect(await closeOf(alice.client)).toBeNull();
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({
      code: RATE_LIMITED_CLOSE,
      reason: "RATE_LIMITED",
    });
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
  });

  it("R5: after the grace period onLeave(expired) runs exactly once", async () => {
    const id = await newRoom("r5");
    const alice = await enter(id, "alice");
    await markClosing(id, "alice", Date.now());
    await runAlarm(id);
    await alice.client.waitClosed();
    await runInDurableObject(stub(id), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE _dk_participants SET expires_at = ? WHERE participant_id = 'alice'",
        Date.now() - 1,
      );
    });
    await runAlarm(id);
    await runAlarm(id);
    const log = await events(id);
    expect(log.filter((e) => e === "leave:alice:expired")).toHaveLength(1);
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
    expect(await rowOf(id, "alice")).toBeUndefined();
  });

  it("R6: resume and supersede next to a closing socket — the new connection is untouched", async () => {
    const id = await newRoom("r6");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    await markClosing(id, "alice", Date.now() - STALE);
    await markClosing(id, "bob", Date.now() - STALE);
    // Resume: the hello path reconciles first (stale + 4429), then the token is valid.
    const back = await enter(id, "alice", alice.token);
    expect(back.welcome).toMatchObject({ rejoin: true, resumed: true });
    expect(await alice.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
    // Supersede (no token) of bob.
    const bob2 = await enter(id, "bob");
    expect(bob2.welcome).toMatchObject({ rejoin: true, resumed: false });
    expect(await bob.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
    await runAlarm(id);
    await runAlarm(id);
    expect(back.client.readyState).toBe(WebSocket.OPEN);
    expect(bob2.client.readyState).toBe(WebSocket.OPEN);
    expectOk(await back.client.request("counter:inc", { by: 1 }));
    expect((await rowOf(id, "alice"))?.status).toBe("connected");
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
    expect(await disconnectsOf(id, "bob")).toEqual(["disconnect:bob:stale"]);
  });

  it("R7: a failing 4429 retry keeps the committed transition; no 4408, no second event", async () => {
    const id = await newRoom("r7");
    const alice = await enter(id, "alice");
    await markClosing(id, "alice", Date.now() - STALE);
    await injectSocketFaults(id, { rateLimitClose: true });
    await runAlarm(id);
    expect((await rowOf(id, "alice"))?.status).toBe("disconnected");
    expect(await closeOf(alice.client)).toBeNull();
    await runAlarm(id);
    expect(await closeOf(alice.client)).toBeNull();
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
  });

  it("R8: a failing transition leaves the closing socket alone; the next run settles it", async () => {
    const id = await newRoom("r8");
    const alice = await enter(id, "alice");
    await markClosing(id, "alice", Date.now() - STALE);
    await failMarkDisconnected(id);
    await runAlarm(id);
    expect((await rowOf(id, "alice"))?.status).toBe("connected");
    expect(await closeOf(alice.client)).toBeNull();
    const errors = await stub(id).takeErrors();
    expect(errors.some((e) => e.message === "injected SQL failure")).toBe(true);
    for (const restore of restores.splice(0)) await restore();
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
  });

  it("R9: after eviction a v3 attachment restores the rule (stale + 4429, never 4408)", async () => {
    const id = await newRoom("r9");
    const alice = await enter(id, "alice");
    const seenAt = Date.now() - STALE;
    await markClosing(id, "alice", seenAt);
    await evictDurableObject(stub(id));
    await runAlarm(id);
    expect(await alice.client.waitClosed()).toMatchObject({
      code: RATE_LIMITED_CLOSE,
      reason: "RATE_LIMITED",
    });
    expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
  });

  it("R10: grace 0 — a closing row leaves once with onLeave(stale) and gets 4429", async () => {
    const ns = env.SMALL_LIMIT_ROOM as unknown as AnyNamespace;
    const id = `r10-${String(++counter)}`;
    expect((await createRoom(env.SMALL_LIMIT_ROOM, id)).ok).toBe(true);
    const alice = await join(env.SMALL_LIMIT_ROOM, id, "alice");
    open.push(alice);
    await rewrite(ns, id, "alice", (a) => ({ ...a, v: 3, phase: "closing", reason: "rate-limit" }));
    expect((await getRoomInfo(env.SMALL_LIMIT_ROOM, id)).ok).toBe(true);
    expect(await alice.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
    expect((await getRoomInfo(env.SMALL_LIMIT_ROOM, id)).ok).toBe(true);
    const { state } = await readState(doStub(ns, id));
    expect(state.leaves).toEqual(["alice:stale"]);
  });

  describe("v3 attachment write failure at the 4429 decision (Q-R4)", () => {
    it("C1: close succeeds — settled at once as stale; the close event adds nothing", async () => {
      const id = await newRoom("c1");
      const alice = await enter(id, "alice");
      await injectSocketFaults(id, { closingAttachment: true });
      await floodUntilEscalated(id, "alice", alice.client);
      expect(await alice.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
      expect((await rowOf(id, "alice"))?.status).toBe("disconnected");
      for (const restore of restores.splice(0)) await restore();
      await evictDurableObject(stub(id));
      await runAlarm(id);
      expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
      const errors = await stub(id).takeErrors();
      expect(errors.some((e) => e.message === "injected attachment failure")).toBe(true);
    });

    it("C2: close fails, then eviction restores v2 active — no 4408, frames FORBIDDEN, one onDisconnect", async () => {
      const id = await newRoom("c2");
      const alice = await enter(id, "alice");
      const bob = await enter(id, "bob");
      await injectSocketFaults(id, { closingAttachment: true, rateLimitClose: true });
      await floodUntilEscalated(id, "alice", alice.client);
      expect((await rowOf(id, "alice"))?.status).toBe("disconnected");
      expect(await closeOf(alice.client)).toBeNull();
      for (const restore of restores.splice(0)) await restore();
      await evictDurableObject(stub(id));
      // The restored attachment is v2 active (the v3 write failed) and the memory mark is gone.
      const restored = (await withHooks(NS, id, (h) => h.idle())).sockets.find(
        (s) => s.participantId === "alice",
      );
      expect(restored).toMatchObject({ phase: "active", eligible: false });
      await age(id, "alice");
      await runAlarm(id);
      expectOk(await bob.client.request("counter:inc", { by: 1 })); // lazy sweep
      expect(await closeOf(alice.client)).toBeNull(); // never 4408
      expectError(await alice.client.request("counter:inc", { by: 1 }), "FORBIDDEN");
      expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
      // R5 on this path: the grace ends once.
      await runInDurableObject(stub(id), (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE _dk_participants SET expires_at = ? WHERE participant_id = 'alice'",
          Date.now() - 1,
        );
      });
      await runAlarm(id);
      await runAlarm(id);
      expect((await events(id)).filter((e) => e === "leave:alice:expired")).toHaveLength(1);
    });

    it("C4: v3 written but the close fails (half-open) — a repair alarm is scheduled; it settles the row", async () => {
      const id = await newRoom("c4");
      const alice = await enter(id, "alice");
      await injectSocketFaults(id, { rateLimitClose: true });
      const decided = Date.now();
      await floodUntilEscalated(id, "alice", alice.client);
      expect((await rowOf(id, "alice"))?.status).toBe("connected");
      // The slot is the repair time (1 s), far before any idle (37.5 s) or grace deadline.
      let slot: number | null = null;
      for (let i = 0; i < 50 && slot === null; i += 1) {
        slot = await runInDurableObject(stub(id), (_i, state) => state.storage.getAlarm());
        if (slot === null) await scheduler.wait(10);
      }
      expect(slot).not.toBeNull();
      expect(slot ?? Infinity).toBeLessThan(decided + IDLE_TIMEOUT_MS);
      for (const restore of restores.splice(0)) await restore();
      await runDurableObjectAlarm(stub(id));
      expect(await alice.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
      expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
    });

    it("C3: close fails and the immediate transition fails — reconciliation settles it while the instance lives", async () => {
      const id = await newRoom("c3");
      const alice = await enter(id, "alice");
      await injectSocketFaults(id, { closingAttachment: true, rateLimitClose: true });
      await failMarkDisconnected(id);
      await floodUntilEscalated(id, "alice", alice.client);
      expect((await rowOf(id, "alice"))?.status).toBe("connected");
      for (const restore of restores.splice(0)) await restore();
      await runAlarm(id);
      expect(await alice.client.waitClosed()).toMatchObject({ code: RATE_LIMITED_CLOSE });
      expect(await disconnectsOf(id, "alice")).toEqual(["disconnect:alice:stale"]);
    });
  });
});
