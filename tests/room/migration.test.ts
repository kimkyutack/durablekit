import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createRoom, getRoomInfo } from "../../src/index.js";
import { expectError, expectOk, join, readState } from "./client.js";

// Slice 3.1 — non-destructive ledger migration v1 → v2 (docs/SLICE_3_1_DESIGN.md §1–2, D10).
// A real v1 database is produced by recreating the exact v1 `_dk_requests` DDL with rows and
// `_dk_schema.version = 1`, then evicting the object so the new code migrates it on startup.

type Ns = typeof env.GAME_ROOM | typeof env.SHORT_RETENTION_ROOM;
let counter = 0;

interface LegacyRow {
  readonly participantId: string;
  readonly requestId: string;
  /** Milliseconds before "now". */
  readonly ageMs?: number;
}

async function v1Room(
  prefix: string,
  rows: LegacyRow[],
  ns: Ns = env.GAME_ROOM,
  options: { readonly obstacle?: boolean } = {},
): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(ns, id)).ok).toBe(true);
  await runInDurableObject(ns.getByName(id), (_instance, state) => {
    const sql = state.storage.sql;
    state.storage.transactionSync(() => {
      sql.exec(`DROP TABLE _dk_requests`);
      // Exact schema v1 DDL (src/durable-object/room-store.ts, migration step 1).
      sql.exec(`CREATE TABLE _dk_requests (
         participant_id TEXT NOT NULL,
         request_id TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         PRIMARY KEY (participant_id, request_id)
       ) STRICT, WITHOUT ROWID`);
      sql.exec(`CREATE INDEX _dk_requests_created_at ON _dk_requests (created_at)`);
      const now = Date.now();
      for (const row of rows) {
        sql.exec(
          `INSERT INTO _dk_requests (participant_id, request_id, created_at) VALUES (?, ?, ?)`,
          row.participantId,
          row.requestId,
          now - (row.ageMs ?? 0),
        );
      }
      sql.exec(`UPDATE _dk_schema SET version = 1`);
      if (options.obstacle === true) {
        // Occupies the name of the last v2 migration statement, so the migration step fails
        // after its ALTER TABLE statements have already run (they must roll back).
        sql.exec(`CREATE INDEX _dk_requests_participant_seq ON _dk_participants (participant_id)`);
      }
    });
  });
  await evictDurableObject(ns.getByName(id));
  return id;
}

async function inspect(id: string, ns: Ns = env.GAME_ROOM) {
  return runInDurableObject(ns.getByName(id), (_instance, state) => {
    const sql = state.storage.sql;
    const columns = sql
      .exec<{ name: string }>(`SELECT name FROM pragma_table_info('_dk_requests')`)
      .toArray()
      .map((c) => c.name);
    // On a v1 table every row is legacy by definition (there is no fingerprint column).
    const legacy = columns.includes("fingerprint") ? "fingerprint IS NULL" : "1";
    return {
      version: sql.exec<{ version: number }>(`SELECT version FROM _dk_schema`).one().version,
      columns,
      rows: sql
        .exec<{ participant_id: string; request_id: string; legacy: number }>(
          `SELECT participant_id, request_id, ${legacy} AS legacy
           FROM _dk_requests ORDER BY participant_id, request_id`,
        )
        .toArray(),
    };
  });
}

describe("ledger migration v1 → v2 (M1–M4)", () => {
  it("M1: preserves legacy rows, which are never replayed or re-executed", async () => {
    const id = await v1Room("m1", [
      { participantId: "alice", requestId: "old-1" },
      { participantId: "bob", requestId: "old-2" },
    ]);
    expect((await getRoomInfo(env.GAME_ROOM, id)).ok).toBe(true); // triggers startup migration

    const after = await inspect(id);
    expect(after.version).toBe(2);
    expect(after.columns).toEqual([
      "participant_id",
      "request_id",
      "created_at",
      "fingerprint",
      "result",
      "result_status",
      "state_version",
      "seq",
    ]);
    expect(after.rows).toEqual([
      { participant_id: "alice", request_id: "old-1", legacy: 1 },
      { participant_id: "bob", request_id: "old-2", legacy: 1 },
    ]);

    const alice = await join(env.GAME_ROOM, id, "alice");
    const before = await readState(env.GAME_ROOM.getByName(id));
    for (const payload of [{}, { by: 9 }]) {
      const response = await alice.request("counter:inc", payload, "old-1");
      expectError(response, "REQUEST_RESULT_UNAVAILABLE");
      expect(response.error.details).toEqual({ reason: "legacy" });
    }
    expectError(await alice.request("echo", "x", "old-1"), "REQUEST_RESULT_UNAVAILABLE");
    expect((await readState(env.GAME_ROOM.getByName(id))).state).toEqual(before.state);
    // Unrelated ids work normally after the migration.
    expectOk(await alice.request("counter:inc", {}, "new-1"));
    alice.close();
  });

  it("M2: legacy rows are exempt from the result cap and expire only by time", async () => {
    const id = await v1Room("m2", [{ participantId: "alice", requestId: "old-1" }]);
    const alice = await join(env.GAME_ROOM, id, "alice");
    const ids = Array.from({ length: 260 }, (_, i) => `n${String(i)}`);
    for (const rid of ids) alice.send("counter:inc", {}, rid);
    await Promise.all(ids.map((rid) => alice.response(rid)));
    expect(
      (await alice.request("counter:inc", {}, "old-1")) as { error?: { details?: unknown } },
    ).toMatchObject({ ok: false, error: { details: { reason: "legacy" } } });
    alice.close();

    const shortId = await v1Room(
      "m2-ttl",
      [{ participantId: "alice", requestId: "old-1" }],
      env.SHORT_RETENTION_ROOM,
    );
    const shortAlice = await join(env.SHORT_RETENTION_ROOM, shortId, "alice");
    expectError(await shortAlice.request("counter:inc", {}, "old-1"), "REQUEST_RESULT_UNAVAILABLE");
    await scheduler.wait(300);
    expect(await shortAlice.request("counter:inc", {}, "old-1")).toMatchObject({
      ok: true,
      result: { counter: 1 },
    });
    shortAlice.close();
  });

  it("M3: a failing migration rolls back, keeps the v1 data, and succeeds once fixed", async () => {
    const id = await v1Room("m3", [{ participantId: "alice", requestId: "old-1" }], env.GAME_ROOM, {
      obstacle: true,
    });
    const roomStub = env.GAME_ROOM.getByName(id);

    expect(await getRoomInfo(env.GAME_ROOM, id)).toMatchObject({
      ok: false,
      error: { code: "STORAGE_UNAVAILABLE" },
    });
    const failed = await inspect(id);
    expect(failed.version).toBe(1);
    expect(failed.columns).toEqual(["participant_id", "request_id", "created_at"]);
    expect(failed.rows).toEqual([{ participant_id: "alice", request_id: "old-1", legacy: 1 }]);

    await runInDurableObject(roomStub, (_instance, state) => {
      state.storage.sql.exec(`DROP INDEX _dk_requests_participant_seq`);
    });
    await evictDurableObject(roomStub);
    expect((await getRoomInfo(env.GAME_ROOM, id)).ok).toBe(true);
    const fixed = await inspect(id);
    expect(fixed.version).toBe(2);
    expect(fixed.rows).toEqual([{ participant_id: "alice", request_id: "old-1", legacy: 1 }]);
  });

  it("M4: repeated startups after the migration change nothing", async () => {
    const id = await v1Room("m4", [{ participantId: "alice", requestId: "old-1" }]);
    expect((await getRoomInfo(env.GAME_ROOM, id)).ok).toBe(true);
    const first = await inspect(id);
    for (let i = 0; i < 3; i += 1) {
      await evictDurableObject(env.GAME_ROOM.getByName(id));
      expect((await getRoomInfo(env.GAME_ROOM, id)).ok).toBe(true);
    }
    expect(await inspect(id)).toEqual(first);
    const schemaRows = await runInDurableObject(env.GAME_ROOM.getByName(id), (_i, state) =>
      state.storage.sql.exec(`SELECT version FROM _dk_schema`).toArray(),
    );
    expect(schemaRows).toEqual([{ version: 2 }]);
  });
});
