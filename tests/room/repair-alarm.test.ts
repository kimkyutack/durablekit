// Repair alarm and the single alarm slot (ADR-0027 repair-alarm audit follow-up, 2026-12-04):
// A1–A6 and the F1 regression (Q-12: no idle sweep before the continuation time).
// The repair is real: a 4429 decision (#escalate → #requestRepair) or a failing reconcile.
// No assertion depends on elapsed wall time: slot times are bounded by Date.now() values
// captured around the action that set them, retries are fired through an internal hook
// instead of waited for, and the idle continuation time is moved by a hook (a clock stand-in).
// Local workerd only: alarm persistence and delivery on Cloudflare are not verified here.
import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { CLOSE_CODES, createRoom, type RoomNamespace } from "../../src/index.js";
import type { SessionState } from "./fixture/worker.js";
import { IDLE_TIMEOUT_MS } from "./fixture/worker.js";
import { admit, connectAs, eventually, sessionRows, type RoomTestClient } from "./client.js";
import { doStub, withHooks, type AnyNamespace } from "./slice-4-1-support.js";

const REPAIR_DELAY_MS = 1000;
const STALE = IDLE_TIMEOUT_MS + IDLE_TIMEOUT_MS / 4 + 5_000;
const RATE_LIMITED_CLOSE = 4429;

const SESSION = env.SESSION_ROOM as unknown as AnyNamespace;
const IDLE = env.IDLE_ROOM as unknown as AnyNamespace;

let counter = 0;
const open: RoomTestClient[] = [];
const restores: (() => Promise<void>)[] = [];

async function newRoom(ns: AnyNamespace, prefix: string): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(ns as unknown as RoomNamespace, id)).ok).toBe(true);
  return id;
}

async function enter(ns: AnyNamespace, id: string, participantId: string) {
  const admitted = await admit(ns, id, participantId);
  open.push(admitted.client);
  return admitted;
}

const slotOf = (ns: AnyNamespace, id: string) =>
  runInDurableObject(doStub(ns, id), (_i, state) => state.storage.getAlarm());

const alarmState = (ns: AnyNamespace, id: string) => withHooks(ns, id, (h) => h.alarmState());

async function waitForSlot(ns: AnyNamespace, id: string, at: number): Promise<void> {
  await eventually(async () => (await slotOf(ns, id)) === at);
}

/** Drops a client and waits for its row to become `disconnected`; returns its expiry. */
async function drop(ns: AnyNamespace, id: string, client: RoomTestClient, participantId: string) {
  client.close();
  let expiresAt: number | null = null;
  await eventually(async () => {
    const row = (await sessionRows(doStub(ns, id))).find((r) => r.participant_id === participantId);
    expiresAt = row?.status === "disconnected" ? row.expires_at : null;
    return expiresAt !== null;
  });
  return expiresAt as unknown as number;
}

/** Drives `client` past the escalation threshold: a 4429 decision requests a repair. */
async function escalate(client: RoomTestClient): Promise<{ before: number; after: number }> {
  const before = Date.now();
  for (let i = 0; i < 200; i += 1) client.send("counter:inc", { by: 1 }, `flood-${String(i)}`);
  await client.waitFor(
    (m): m is never =>
      m.kind === "response" &&
      !m.ok &&
      (m.error.details as { reason?: string } | undefined)?.reason === "rate-limit-exceeded",
  );
  return { before, after: Date.now() };
}

async function patchRateLimitClose(ns: AnyNamespace, id: string): Promise<void> {
  await runInDurableObject(doStub(ns, id), (_instance, state) => {
    const [socket] = state.getWebSockets("dk");
    if (socket === undefined) throw new Error("no socket to patch");
    const proto = Object.getPrototypeOf(socket) as {
      close: (code?: number, reason?: string) => void;
    };
    const { close } = proto;
    proto.close = function (this: WebSocket, code?: number, reason?: string) {
      if (code === RATE_LIMITED_CLOSE) throw new Error("injected close failure");
      close.call(this, code, reason);
    };
    restores.unshift(async () => {
      await runInDurableObject(doStub(ns, id), () => {
        proto.close = close;
      });
    });
  });
}

async function events(ns: AnyNamespace, id: string): Promise<string[]> {
  return runInDurableObject(doStub(ns, id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string }>("SELECT state FROM _dk_room WHERE singleton = 1")
      .one();
    return (JSON.parse(row.state) as SessionState).events;
  });
}

/** Fires the SDK alarm now, as an earlier deadline would (the slot is set to now first). */
async function fireNow(ns: AnyNamespace, id: string): Promise<void> {
  await runInDurableObject(doStub(ns, id), async (_instance, state) => {
    await state.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(doStub(ns, id));
}

afterEach(async () => {
  for (const restore of restores.splice(0)) await restore();
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("repair alarm and the single slot (A1–A6)", () => {
  it("A1: repair + expiry — the slot is the repair, then the expiry again", async () => {
    const id = await newRoom(SESSION, "a1");
    const alice = await enter(SESSION, id, "alice");
    const bob = await enter(SESSION, id, "bob");
    const bobExpiry = await drop(SESSION, id, bob.client, "bob");
    await waitForSlot(SESSION, id, bobExpiry);
    const { before, after } = await escalate(alice.client);
    const { repairAt } = await alarmState(SESSION, id);
    expect(repairAt).not.toBeNull();
    expect(repairAt ?? 0).toBeGreaterThanOrEqual(before + REPAIR_DELAY_MS);
    expect(repairAt ?? Infinity).toBeLessThanOrEqual(after + REPAIR_DELAY_MS);
    expect(repairAt ?? Infinity).toBeLessThan(bobExpiry);
    await waitForSlot(SESSION, id, repairAt ?? 0);
    await alice.client.waitClosed();
    await runDurableObjectAlarm(doStub(SESSION, id));
    expect((await alarmState(SESSION, id)).repairAt).toBeNull();
    // alice's own expiry (after her close) is later than bob's: bob's expiry owns the slot.
    await waitForSlot(SESSION, id, bobExpiry);
  });

  it("A2: repair + idle — after the repair run the slot is the idle deadline again", async () => {
    const id = await newRoom(IDLE, "a2");
    const alice = await enter(IDLE, id, "alice");
    await enter(IDLE, id, "bob");
    const { after } = await escalate(alice.client);
    const { repairAt } = await alarmState(IDLE, id);
    expect(repairAt ?? Infinity).toBeLessThanOrEqual(after + REPAIR_DELAY_MS);
    await waitForSlot(IDLE, id, repairAt ?? 0);
    await alice.client.waitClosed();
    await runDurableObjectAlarm(doStub(IDLE, id));
    const view = await withHooks(IDLE, id, (h) => h.idle());
    expect(view.transitions).toBe(0);
    const bobDeadline = view.sockets.find((s) => s.participantId === "bob")?.deadline;
    expect(bobDeadline).toBeDefined();
    const aliceExpiry = (await sessionRows(doStub(IDLE, id))).find(
      (r) => r.participant_id === "alice",
    )?.expires_at;
    await waitForSlot(IDLE, id, Math.min(bobDeadline ?? Infinity, aliceExpiry ?? Infinity));
  });

  it("A3: a handshake deadline earlier than the repair owns the slot and runs first", async () => {
    const id = await newRoom(SESSION, "a3");
    const alice = await enter(SESSION, id, "alice");
    await patchRateLimitClose(SESSION, id); // half-open: the repair stays wanted
    await escalate(alice.client);
    const { repairAt } = await alarmState(SESSION, id);
    expect(repairAt).not.toBeNull();
    const early = await connectAs(env.SESSION_ROOM, id, "carol");
    open.push(early);
    const deadline = (repairAt ?? 0) - 500;
    await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
      for (const ws of state.getWebSockets("dk")) {
        const a = ws.deserializeAttachment() as Record<string, unknown> | null;
        if (a?.phase === "pending") ws.serializeAttachment({ ...a, helloDeadline: deadline });
      }
    });
    // Any recompute now sees the earlier deadline (a second pending socket triggers one).
    const later = await connectAs(env.SESSION_ROOM, id, "dave");
    open.push(later);
    await waitForSlot(SESSION, id, deadline);
    await runDurableObjectAlarm(doStub(SESSION, id));
    expect(await early.waitClosed()).toMatchObject({ code: 1008 });
    // The same run reconciled: alice's half-open closing row is settled; the repair is done.
    expect((await alarmState(SESSION, id)).repairAt).toBeNull();
    expect((await events(SESSION, id)).filter((e) => e.startsWith("disconnect:alice"))).toEqual([
      "disconnect:alice:stale",
    ]);
    expect(later.readyState).toBe(WebSocket.OPEN);
  });

  it("A4: failing reconciliation backs the slot off 1 s → 2 s → 4 s (floor)", async () => {
    const id = await newRoom(SESSION, "a4");
    await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('ghost', 'gone', 1, '{"name":"ghost","role":"player"}')`,
      );
      const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
      const original = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (query.includes("SET status = 'disconnected'")) throw new Error("injected SQL failure");
        return original(query, ...bindings);
      }) as SqlStorage["exec"];
    });
    restores.push(async () => {
      await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
        delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
      });
    });
    for (const [failures, backoff] of [
      [1, 1000],
      [2, 2000],
      [3, 4000],
    ] as const) {
      const before = Date.now();
      await fireNow(SESSION, id);
      const after = Date.now();
      const state = await alarmState(SESSION, id);
      expect(state.failures).toBe(failures);
      expect(state.floor ?? 0).toBeGreaterThanOrEqual(before + backoff);
      expect(state.floor ?? Infinity).toBeLessThanOrEqual(after + backoff);
      // The floor wins over the 1 s repair hint: never an immediate re-run.
      expect(await slotOf(SESSION, id)).toBe(state.floor);
    }
  });

  it("A5: setAlarm failing — one attempt plus 6 retries, then no timer; the next event re-arms", async () => {
    const id = await newRoom(SESSION, "a5");
    const alice = await enter(SESSION, id, "alice");
    const bob = await enter(SESSION, id, "bob");
    let failures = 0;
    await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
      const storage = state.storage as DurableObjectStorage & {
        setAlarm: DurableObjectStorage["setAlarm"];
      };
      storage.setAlarm = () => {
        failures += 1;
        return Promise.reject(new Error("injected setAlarm failure"));
      };
    });
    const restoreSetAlarm = async () => {
      await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
        delete (state.storage as Partial<{ setAlarm: unknown }>).setAlarm;
      });
    };
    restores.push(restoreSetAlarm);
    await drop(SESSION, id, alice.client, "alice");
    await eventually(async () => (await alarmState(SESSION, id)).retryPending);
    expect((await alarmState(SESSION, id)).retries).toBe(1);
    for (let retry = 2; retry <= 6; retry += 1) {
      expect(await withHooks(SESSION, id, (h) => h.fireAlarmRetry())).toBe(true);
      expect(await alarmState(SESSION, id)).toMatchObject({ retries: retry, retryPending: true });
    }
    expect(await withHooks(SESSION, id, (h) => h.fireAlarmRetry())).toBe(true);
    expect(await alarmState(SESSION, id)).toMatchObject({ retries: 6, retryPending: false });
    expect(await withHooks(SESSION, id, (h) => h.fireAlarmRetry())).toBe(false);
    expect(failures).toBe(7);
    // The next event re-arms once storage works.
    await restoreSetAlarm();
    const bobExpiry = await drop(SESSION, id, bob.client, "bob");
    const aliceExpiry = (await sessionRows(doStub(SESSION, id))).find(
      (r) => r.participant_id === "alice",
    )?.expires_at;
    await waitForSlot(SESSION, id, Math.min(bobExpiry, aliceExpiry ?? Infinity));
    expect(await alarmState(SESSION, id)).toMatchObject({ retries: 0, retryPending: false });
  });

  it("A6: repair pending, then eviction — the constructor reconciles and re-arms", async () => {
    const id = await newRoom(SESSION, "a6");
    // A connected row without a socket whose disconnect fails: a real #requestRepair.
    await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('ghost', 'gone', 1, '{"name":"ghost","role":"player"}')`,
      );
      const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
      const original = sql.exec.bind(sql);
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        if (query.includes("SET status = 'disconnected'")) throw new Error("injected SQL failure");
        return original(query, ...bindings);
      }) as SqlStorage["exec"];
    });
    await fireNow(SESSION, id);
    expect((await alarmState(SESSION, id)).repairAt).not.toBeNull();
    await runInDurableObject(doStub(SESSION, id), (_instance, state) => {
      delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
    });
    await evictDurableObject(doStub(SESSION, id));
    // The new instance has no repair hint; its constructor reconciled the row and re-armed.
    expect((await alarmState(SESSION, id)).repairAt).toBeNull();
    const row = (await sessionRows(doStub(SESSION, id))).find((r) => r.participant_id === "ghost");
    expect(row?.status).toBe("disconnected");
    await waitForSlot(SESSION, id, row?.expires_at ?? 0);
    expect((await events(SESSION, id)).filter((e) => e.startsWith("disconnect:ghost"))).toEqual([
      "disconnect:ghost:stale",
    ]);
  });
});

describe("F1: no idle sweep before the continuation time (Q-12)", () => {
  it("an earlier handshake / expiry alarm is handled; the idle continuation is neither advanced nor repeated", async () => {
    const id = await newRoom(IDLE, "f1");
    const clients = new Map<string, RoomTestClient>();
    for (const p of ["alice", "bob", "carol"]) clients.set(p, (await enter(IDLE, id, p)).client);
    // Due in this order: alice, bob, carol. The cap stands in for 256 (lowered by a hook).
    for (const [p, extra] of [
      ["alice", 3_000],
      ["bob", 2_000],
      ["carol", 1_000],
    ] as const) {
      await runInDurableObject(doStub(IDLE, id), (_instance, state) => {
        for (const ws of state.getWebSockets("dk")) {
          const a = ws.deserializeAttachment() as Record<string, unknown> | null;
          if (a?.participantId === p)
            ws.serializeAttachment({ ...a, seenAt: Date.now() - STALE - extra });
        }
      });
    }
    await withHooks(IDLE, id, (h) => {
      h.clearIdleMemory();
      h.setIdleSweepBatch(1);
    });

    // 1. First sweep: the cap only.
    await fireNow(IDLE, id);
    expect(await clients.get("alice")?.waitClosed()).toMatchObject({
      code: CLOSE_CODES.IDLE_TIMEOUT,
    });
    const first = await withHooks(IDLE, id, (h) => h.idle());
    expect(first.transitions).toBe(1);
    const notBefore = first.notBefore;
    expect(notBefore).not.toBeNull();
    await waitForSlot(IDLE, id, notBefore ?? 0);

    // 2. An earlier handshake deadline and a due expiry fire the alarm before notBefore.
    const pending = await connectAs(env.IDLE_ROOM, id, "dave");
    open.push(pending);
    await runInDurableObject(doStub(IDLE, id), (_instance, state) => {
      for (const ws of state.getWebSockets("dk")) {
        const a = ws.deserializeAttachment() as Record<string, unknown> | null;
        if (a?.phase === "pending") ws.serializeAttachment({ ...a, helloDeadline: 0 });
      }
      state.storage.sql.exec(
        "UPDATE _dk_participants SET expires_at = ? WHERE participant_id = 'alice'",
        Date.now() - 1,
      );
    });
    await fireNow(IDLE, id);
    expect(await pending.waitClosed()).toMatchObject({ code: 1008 });
    expect((await events(IDLE, id)).filter((e) => e === "leave:alice:expired")).toHaveLength(1);
    const deferred = await withHooks(IDLE, id, (h) => h.idle());
    expect(deferred.sweeps).toBe(first.sweeps);
    expect(deferred.transitions).toBe(1);
    expect(deferred.notBefore).toBe(notBefore);
    expect(clients.get("bob")?.readyState).toBe(WebSocket.OPEN);
    expect(clients.get("carol")?.readyState).toBe(WebSocket.OPEN);
    // The continuation is kept, not advanced.
    await waitForSlot(IDLE, id, notBefore ?? 0);

    // 3. The clock reaches the continuation: the next sweep runs (cap again), then the last.
    await withHooks(IDLE, id, (h) => {
      h.setIdleNotBefore(Date.now() - 1);
    });
    await fireNow(IDLE, id);
    expect(await clients.get("bob")?.waitClosed()).toMatchObject({
      code: CLOSE_CODES.IDLE_TIMEOUT,
    });
    expect(clients.get("carol")?.readyState).toBe(WebSocket.OPEN);
    await withHooks(IDLE, id, (h) => {
      h.setIdleNotBefore(Date.now() - 1);
    });
    await fireNow(IDLE, id);
    expect(await clients.get("carol")?.waitClosed()).toMatchObject({
      code: CLOSE_CODES.IDLE_TIMEOUT,
    });
    const log = (await events(IDLE, id)).filter((e) => e.endsWith(":idle"));
    expect(log).toEqual(["disconnect:alice:idle", "disconnect:bob:idle", "disconnect:carol:idle"]);
    expect((await withHooks(IDLE, id, (h) => h.idle())).transitions).toBe(3);
  });
});
