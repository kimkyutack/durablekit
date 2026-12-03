import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { connectToRoom, createRoom } from "../../src/index.js";
import type { SessionState } from "./fixture/worker.js";
import {
  admit,
  connectAs,
  eventually,
  expectError,
  hello,
  join,
  RoomTestClient,
  sessionRows,
} from "./client.js";

// Slice 3.3 — lifecycle paths under storage failure (docs/SLICE_3_3_DESIGN.md §6.1, D2, D3).
// Faults are injected by patching `sql.exec` inside the object and restored after each test.

type Ns = typeof env.GAME_ROOM | typeof env.SESSION_ROOM;
let counter = 0;
const open: RoomTestClient[] = [];
const restores: (() => Promise<void>)[] = [];

async function newRoom(ns: Ns, prefix: string): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(ns, id)).ok).toBe(true);
  return id;
}

async function failSql(ns: Ns, id: string, shouldFail: (query: string) => boolean): Promise<void> {
  await runInDurableObject(ns.getByName(id), (_instance, state) => {
    const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
    const original = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (shouldFail(query)) throw new Error("injected SQL failure");
      return original(query, ...bindings);
    }) as SqlStorage["exec"];
  });
  restores.push(async () => {
    await runInDurableObject(ns.getByName(id), (_instance, state) => {
      delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
    });
  });
}

async function restoreAll(): Promise<void> {
  await Promise.all(restores.splice(0).map((restore) => restore()));
}

async function sessionEvents(id: string): Promise<string[]> {
  return runInDurableObject(env.SESSION_ROOM.getByName(id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string }>("SELECT state FROM _dk_room WHERE singleton = 1")
      .one();
    return (JSON.parse(row.state) as SessionState).events;
  });
}

afterEach(async () => {
  await restoreAll();
  for (const client of open.splice(0)) {
    if (client.readyState === WebSocket.OPEN) client.close();
  }
  await scheduler.wait(5);
});

describe("storage failures on lifecycle paths (F-1 – F-9)", () => {
  for (const [name, ns] of [
    ["grace 0", env.GAME_ROOM],
    ["grace > 0", env.SESSION_ROOM],
  ] as const) {
    it(`F-1 (${name}): a failing read at upgrade closes 4500; stub.fetch resolves`, async () => {
      const id = await newRoom(ns, "f1");
      await failSql(ns, id, (q) => q.includes("FROM _dk_room"));
      const response = await connectToRoom(
        ns,
        id,
        new Request("https://room.test/connect", { headers: { Upgrade: "websocket" } }),
        { id: "alice", data: { name: "alice", role: "player" } },
      );
      expect(response.status).toBe(101);
      if (response.webSocket === null) throw new Error("no socket");
      const client = new RoomTestClient(response.webSocket);
      open.push(client);
      expectError(await client.response(null), "INTERNAL_ERROR");
      expect(await client.waitClosed()).toMatchObject({ code: 4500, reason: "INTERNAL_ERROR" });
      const errors = await ns.getByName(id).takeErrors();
      expect(errors.map((e) => e.info.phase)).toContain("join");
    });
  }

  it("F-2: a failing reconciliation at admission is reported and the join proceeds", async () => {
    const id = await newRoom(env.GAME_ROOM, "f2");
    await runInDurableObject(env.GAME_ROOM.getByName(id), (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
         VALUES ('ghost', 'gone', 1, '{"name":"ghost","role":"player"}')`,
      );
    });
    await failSql(env.GAME_ROOM, id, (q) => q.includes("DELETE FROM _dk_participants WHERE"));
    await env.GAME_ROOM.getByName(id).takeErrors();
    const alice = await join(env.GAME_ROOM, id, "alice");
    open.push(alice);
    const errors = await env.GAME_ROOM.getByName(id).takeErrors();
    expect(errors.some((e) => e.info.phase === "disconnect" || e.info.phase === "leave")).toBe(
      true,
    );
    expect(await alice.request("counter:inc", {})).toMatchObject({ ok: true });
  });

  it("F-3/F-7/W6: a failing decision closes 4500, rotates nothing; the same token recovers", async () => {
    const id = await newRoom(env.SESSION_ROOM, "f3");
    const alice = await admit(env.SESSION_ROOM, id, "alice");
    alice.client.close();
    await eventually(
      async () => (await sessionRows(env.SESSION_ROOM.getByName(id)))[0]?.status === "disconnected",
    );
    const before = await sessionRows(env.SESSION_ROOM.getByName(id));
    await failSql(env.SESSION_ROOM, id, (q) => q.includes("INSERT INTO _dk_participants"));
    const failed = await connectAs(env.SESSION_ROOM, id, "alice");
    open.push(failed);
    hello(failed, alice.token);
    expectError(await failed.response(null), "INTERNAL_ERROR");
    expect(await failed.waitClosed()).toMatchObject({ code: 4500 });
    await restoreAll();
    expect(await sessionRows(env.SESSION_ROOM.getByName(id))).toEqual(before);
    const recovered = await admit(env.SESSION_ROOM, id, "alice", alice.token);
    open.push(recovered.client);
    expect(recovered.welcome).toMatchObject({ rejoin: true, resumed: true });
  });

  it("F-4/F-9: a failing disconnect write never throws; the alarm repairs it once", async () => {
    const id = await newRoom(env.SESSION_ROOM, "f4");
    const alice = await admit(env.SESSION_ROOM, id, "alice");
    await failSql(env.SESSION_ROOM, id, (q) => q.includes("SET status = 'disconnected'"));
    await env.SESSION_ROOM.getByName(id).takeErrors();
    alice.client.close();
    await eventually(async () =>
      (await env.SESSION_ROOM.getByName(id).takeErrors()).some(
        (e) => e.info.phase === "disconnect",
      ),
    );
    expect((await sessionRows(env.SESSION_ROOM.getByName(id)))[0]?.status).toBe("connected");
    // The failure scheduled a repair run.
    const slot = await runInDurableObject(env.SESSION_ROOM.getByName(id), (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(slot).not.toBeNull();
    await restoreAll();
    await runDurableObjectAlarm(env.SESSION_ROOM.getByName(id));
    expect((await sessionRows(env.SESSION_ROOM.getByName(id)))[0]?.status).toBe("disconnected");
    await runDurableObjectAlarm(env.SESSION_ROOM.getByName(id));
    expect((await sessionEvents(id)).filter((e) => e.startsWith("disconnect:"))).toEqual([
      "disconnect:alice:stale",
    ]);
  });

  it("F-5 (grace 0): a failing leave write on close never throws and is repaired on the next admission", async () => {
    const id = await newRoom(env.GAME_ROOM, "f5");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await failSql(env.GAME_ROOM, id, (q) => q.includes("DELETE FROM _dk_participants WHERE"));
    await env.GAME_ROOM.getByName(id).takeErrors();
    alice.close();
    await eventually(async () =>
      (await env.GAME_ROOM.getByName(id).takeErrors()).some((e) => e.info.phase === "disconnect"),
    );
    await restoreAll();
    const bob = await join(env.GAME_ROOM, id, "bob");
    open.push(bob);
    const rows = await sessionRows(env.GAME_ROOM.getByName(id));
    expect(rows.map((r) => r.participant_id)).toEqual(["bob"]);
  });
});
