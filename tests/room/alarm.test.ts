import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { createRoom, getRoomInfo } from "../../src/index.js";
import type { SessionState } from "./fixture/worker.js";
import { admit, connectAs, eventually, sessionRows, type RoomTestClient } from "./client.js";

// Slice 3.3 — one alarm slot, recomputed from SQLite and live sockets (D20, D21, D28).

let counter = 0;
const open: RoomTestClient[] = [];
const restores: (() => Promise<void>)[] = [];
const session = (id: string) => env.SESSION_ROOM.getByName(id);

async function newRoom(prefix: string): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(env.SESSION_ROOM, id)).ok).toBe(true);
  return id;
}

async function enter(id: string, participantId: string, token?: string) {
  const admitted = await admit(env.SESSION_ROOM, id, participantId, token);
  open.push(admitted.client);
  return admitted;
}

async function drop(id: string, client: RoomTestClient, participantId: string): Promise<void> {
  client.close();
  await eventually(async () =>
    (await sessionRows(session(id))).some(
      (r) => r.participant_id === participantId && r.status === "disconnected",
    ),
  );
}

async function alarmAt(id: string): Promise<number | null> {
  return runInDurableObject(session(id), (_instance, state) => state.storage.getAlarm());
}

async function expiryOf(id: string, participantId: string): Promise<number | null> {
  const row = (await sessionRows(session(id))).find((r) => r.participant_id === participantId);
  return row?.expires_at ?? null;
}

async function setExpiry(id: string, participantId: string, at: number): Promise<void> {
  await runInDurableObject(session(id), (_instance, state) => {
    state.storage.sql.exec(
      `UPDATE _dk_participants SET expires_at = ? WHERE participant_id = ?`,
      at,
      participantId,
    );
  });
}

async function events(id: string): Promise<string[]> {
  return runInDurableObject(session(id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string }>("SELECT state FROM _dk_room WHERE singleton = 1")
      .one();
    return (JSON.parse(row.state) as SessionState).events;
  });
}

afterEach(async () => {
  await Promise.all(restores.splice(0).map((restore) => restore()));
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("alarm scheduling (AL1–AL15)", () => {
  it("AL1/AL5: the slot is the earliest deadline, then the next, then deleted", async () => {
    const id = await newRoom("al1");
    const alice = await enter(id, "alice");
    const bob = await enter(id, "bob");
    expect(await alarmAt(id)).toBeNull();
    await drop(id, bob.client, "bob");
    await drop(id, alice.client, "alice");
    const bobExpiry = await expiryOf(id, "bob");
    await eventually(async () => (await alarmAt(id)) === bobExpiry);

    // Make bob due: the run expires bob only, and the slot moves to alice's deadline.
    await setExpiry(id, "bob", Date.now() - 1);
    expect(await runDurableObjectAlarm(session(id))).toBe(true);
    const aliceExpiry = await expiryOf(id, "alice");
    await eventually(async () => (await alarmAt(id)) === aliceExpiry);
    expect((await sessionRows(session(id))).map((r) => r.participant_id)).toEqual(["alice"]);

    // Recovery clears the last deadline: the slot is deleted.
    await enter(id, "alice", alice.token);
    await eventually(async () => (await alarmAt(id)) === null);
  });

  it("AL2: a handshake deadline earlier than any expiry owns the slot", async () => {
    const id = await newRoom("al2");
    const alice = await enter(id, "alice");
    await drop(id, alice.client, "alice");
    const pending = await connectAs(env.SESSION_ROOM, id, "bob");
    open.push(pending);
    await eventually(async () => {
      const at = await alarmAt(id);
      const expiry = await expiryOf(id, "alice");
      return at !== null && expiry !== null && at < expiry;
    });
  });

  it("AL4/AL6: one run handles repair, expiry and handshake together; a rerun adds no hooks", async () => {
    const id = await newRoom("al4");
    const alice = await enter(id, "alice");
    await drop(id, alice.client, "alice");
    await setExpiry(id, "alice", Date.now() - 1);
    const pending = await connectAs(env.SESSION_ROOM, id, "bob");
    open.push(pending);
    await eventually(async () => (await getRoomInfo(env.SESSION_ROOM, id)).ok);
    await runInDurableObject(session(id), (_instance, state) => {
      for (const ws of state.getWebSockets("dk")) {
        const a = ws.deserializeAttachment() as Record<string, unknown> | null;
        if (a?.phase === "pending") ws.serializeAttachment({ ...a, helloDeadline: 0 });
      }
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('ghost', 'gone', 1, '{"name":"ghost","role":"player"}')`,
      );
    });
    await runDurableObjectAlarm(session(id));
    await runDurableObjectAlarm(session(id));
    expect(await pending.waitClosed()).toMatchObject({ code: 1008 });
    const log = await events(id);
    expect(log.filter((e) => e === "leave:alice:expired")).toHaveLength(1);
    expect(log.filter((e) => e === "disconnect:ghost:stale")).toHaveLength(1);
  });

  it("AL7/F-6: storage failing inside the handler never escapes; the next run expires the row", async () => {
    const id = await newRoom("al7");
    const alice = await enter(id, "alice");
    await drop(id, alice.client, "alice");
    await setExpiry(id, "alice", Date.now() - 1);
    await failSql(id, (q) => q.includes("DELETE FROM _dk_participants"));
    await session(id).takeErrors();
    expect(await runDurableObjectAlarm(session(id))).toBe(true);
    expect((await sessionRows(session(id))).map((r) => r.participant_id)).toEqual(["alice"]);
    expect((await session(id).takeErrors()).map((e) => e.info.phase)).toContain("leave");
    await Promise.all(restores.splice(0).map((restore) => restore()));
    await runDurableObjectAlarm(session(id));
    expect(await sessionRows(session(id))).toEqual([]);
    expect((await events(id)).filter((e) => e === "leave:alice:expired")).toHaveLength(1);
  });

  it(
    "AL8: setAlarm failures are retried with back-off and the slot ends correct",
    { timeout: 15_000 },
    async () => {
      const id = await newRoom("al8");
      const alice = await enter(id, "alice");
      let failures = 2;
      await runInDurableObject(session(id), (_instance, state) => {
        const storage = state.storage as DurableObjectStorage & {
          setAlarm: DurableObjectStorage["setAlarm"];
        };
        const original = storage.setAlarm.bind(storage);
        storage.setAlarm = (...args: Parameters<DurableObjectStorage["setAlarm"]>) => {
          if (failures > 0) {
            failures -= 1;
            return Promise.reject(new Error("injected setAlarm failure"));
          }
          return original(...args);
        };
      });
      restores.push(async () => {
        await runInDurableObject(session(id), (_instance, state) => {
          delete (state.storage as Partial<{ setAlarm: unknown }>).setAlarm;
        });
      });
      await session(id).takeErrors();
      await drop(id, alice.client, "alice");
      const expiry = await expiryOf(id, "alice");
      await eventually(async () => (await alarmAt(id)) === expiry, 6000);
      const errors = await session(id).takeErrors();
      expect(errors.filter((e) => e.message === "injected setAlarm failure")).toHaveLength(2);
      expect(errors.every((e) => e.info.phase === "alarm")).toBe(true);
    },
  );

  it("AL9: with no alarm at all, a due row is still expired lazily at the next admission", async () => {
    const id = await newRoom("al9");
    const alice = await enter(id, "alice");
    await drop(id, alice.client, "alice");
    await runInDurableObject(session(id), async (_instance, state) => {
      await state.storage.deleteAlarm();
    });
    await setExpiry(id, "alice", Date.now() - 1);
    const back = await enter(id, "alice");
    expect(back.welcome).toMatchObject({ rejoin: false, resumed: false });
    expect((await events(id)).slice(-2)).toEqual([
      "leave:alice:expired",
      "join:alice:rejoin=false:resumed=false",
    ]);
  });

  it("AL10/AL15: after eviction the constructor reconciles and re-arms; the alarm wakes it", async () => {
    const id = await newRoom("al10");
    await runInDurableObject(session(id), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('ghost', 'gone', 1, '{"name":"ghost","role":"player"}')`,
      );
    });
    await evictDurableObject(session(id));
    // The next event constructs the object, which reconciles the row without a socket.
    await eventually(async () =>
      (await sessionRows(session(id))).some((r) => r.status === "disconnected"),
    );
    await eventually(async () => (await alarmAt(id)) !== null);
    await setExpiry(id, "ghost", Date.now() - 1);
    await evictDurableObject(session(id));
    await runDurableObjectAlarm(session(id));
    expect(await sessionRows(session(id))).toEqual([]);
  });

  it("AL12: a subclass alarm() override is ignored and reported once", async () => {
    const id = `al12-${String(++counter)}`;
    const ns = env.ALARM_OVERRIDE_ROOM;
    expect((await createRoom(ns, id)).ok).toBe(true);
    const alice = await admit(ns, id, "alice");
    alice.client.close();
    await eventually(async () =>
      (await sessionRows(ns.getByName(id))).some((r) => r.status === "disconnected"),
    );
    await runInDurableObject(ns.getByName(id), (_instance, state) => {
      state.storage.sql.exec(`UPDATE _dk_participants SET expires_at = ?`, Date.now() - 1);
    });
    expect(await runDurableObjectAlarm(ns.getByName(id))).toBe(true);
    expect(await sessionRows(ns.getByName(id))).toEqual([]);
    expect(await ns.getByName(id).overrideCalls()).toEqual([]);
    const startup = (await ns.getByName(id).takeErrors()).filter((e) => e.info.phase === "startup");
    expect(startup.length).toBeGreaterThanOrEqual(1);
    expect(startup[0]?.message).toBe(
      "alarm() is owned by DurableKit; the subclass override is ignored.",
    );
  });

  it("AL13: the SDK alarm cannot be reassigned on the instance", async () => {
    const id = await newRoom("al13");
    await runInDurableObject(session(id), (instance) => {
      const target = instance as unknown as { alarm: unknown };
      const before = target.alarm;
      expect(() => {
        target.alarm = () => undefined;
      }).toThrow(TypeError);
      expect(target.alarm).toBe(before);
    });
  });

  it("AL14: onError throwing does not stop disconnects, recomputes or alarm runs", async () => {
    const id = await newRoom("al14");
    const alice = await admit(env.SESSION_ROOM, id, "alice", undefined, {
      name: "throw-disconnect",
      role: "player",
    });
    await session(id).setFlags({ onErrorThrows: true });
    try {
      await drop(id, alice.client, "alice");
      const expiry = await expiryOf(id, "alice");
      await eventually(async () => (await alarmAt(id)) === expiry);
      await setExpiry(id, "alice", Date.now() - 1);
      expect(await runDurableObjectAlarm(session(id))).toBe(true);
      expect(await sessionRows(session(id))).toEqual([]);
    } finally {
      await session(id).setFlags({ onErrorThrows: false });
    }
  });
});

async function failSql(id: string, shouldFail: (query: string) => boolean): Promise<void> {
  await runInDurableObject(session(id), (_instance, state) => {
    const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
    const original = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (shouldFail(query)) throw new Error("injected SQL failure");
      return original(query, ...bindings);
    }) as SqlStorage["exec"];
  });
  restores.push(async () => {
    await runInDurableObject(session(id), (_instance, state) => {
      delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
    });
  });
}
