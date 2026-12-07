import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createRoom, getRoomInfo } from "../../src/index.js";
import { expectError, expectOk, join, readState, sessionRows } from "./client.js";
import { sendWindowed } from "./slice-4-1-support.js";

// Slice 3.1 — non-destructive ledger migration v1 → v2 (docs/SLICE_3_1_DESIGN.md §1–2, D10).
// A real v1 database is produced by recreating the exact v1 `_dk_requests` DDL with rows and
// `_dk_schema.version = 1`, then evicting the object so the new code migrates it on startup.

type Ns = typeof env.GAME_ROOM | typeof env.SHORT_RETENTION_ROOM | typeof env.BULK_GAME_ROOM;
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
      // Schema v1 also had the v1 participants table (no session columns, Slice 3.3).
      sql.exec(`DROP TABLE _dk_participants`);
      sql.exec(`CREATE TABLE _dk_participants (
         participant_id TEXT PRIMARY KEY,
         connection_id TEXT NOT NULL,
         joined_at INTEGER NOT NULL,
         data TEXT NOT NULL
       ) STRICT`);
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
    expect(after.version).toBe(3);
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
    // Slice 4.1 (Q-1, docs/SLICE_4_1_DESIGN.md §12.2): BULK_GAME_ROOM and a window of at
    // most 32 outstanding requests instead of fire-all; every response must be ok.
    const id = await v1Room(
      "m2",
      [{ participantId: "alice", requestId: "old-1" }],
      env.BULK_GAME_ROOM,
    );
    const alice = await join(env.BULK_GAME_ROOM, id, "alice");
    const ids = Array.from({ length: 260 }, (_, i) => `n${String(i)}`);
    const sent = await sendWindowed(alice, "counter:inc", {}, ids);
    for (const response of sent) expectOk(response);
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
    expect(fixed.version).toBe(3);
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
    expect(schemaRows).toEqual([{ version: 3 }]);
  });
});

// Slice 3.3 — non-destructive participants migration v2 → v3 (docs/SLICE_3_3_DESIGN.md §3.2).

/** Recreates the exact v2 participants table with `rows` and sets `_dk_schema.version = 2`. */
async function v2Room(
  prefix: string,
  rows: { id: string; connectionId: string; joinedAt: number; data: string }[],
  options: { readonly obstacle?: boolean } = {},
): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(env.SESSION_ROOM, id)).ok).toBe(true);
  await runInDurableObject(env.SESSION_ROOM.getByName(id), (_instance, state) => {
    const sql = state.storage.sql;
    state.storage.transactionSync(() => {
      sql.exec(`DROP TABLE _dk_participants`);
      // Exact schema v1/v2 DDL of _dk_participants (room-store.ts, migration step 1).
      sql.exec(`CREATE TABLE _dk_participants (
         participant_id TEXT PRIMARY KEY,
         connection_id TEXT NOT NULL,
         joined_at INTEGER NOT NULL,
         data TEXT NOT NULL
       ) STRICT`);
      for (const row of rows) {
        sql.exec(
          `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data) VALUES (?, ?, ?, ?)`,
          row.id,
          row.connectionId,
          row.joinedAt,
          row.data,
        );
      }
      sql.exec(`UPDATE _dk_schema SET version = 2`);
      if (options.obstacle === true) {
        // Occupies the name of the last v3 statement: the step fails after its ALTERs ran.
        sql.exec(`CREATE INDEX _dk_participants_expiry ON _dk_requests (created_at)`);
      }
    });
  });
  await evictDurableObject(env.SESSION_ROOM.getByName(id));
  return id;
}

async function participantsTable(id: string) {
  return runInDurableObject(env.SESSION_ROOM.getByName(id), (_instance, state) => {
    const sql = state.storage.sql;
    return {
      version: sql.exec<{ version: number }>(`SELECT version FROM _dk_schema`).one().version,
      columns: sql
        .exec<{ name: string }>(`SELECT name FROM pragma_table_info('_dk_participants')`)
        .toArray()
        .map((c) => c.name),
      rows: sql
        .exec(
          `SELECT participant_id, connection_id, joined_at, data FROM _dk_participants ORDER BY participant_id`,
        )
        .toArray(),
    };
  });
}

describe("participants migration v2 → v3 (MG1–MG5)", () => {
  const data = '{"name":"ünï","role":"player"}';

  it("MG1: keeps every row byte-for-byte; rows without a socket become disconnected", async () => {
    const id = await v2Room("mg1", [
      { id: "alice", connectionId: "c-a", joinedAt: 111, data },
      { id: "bob", connectionId: "c-b", joinedAt: 222, data: '{"name":"bob","role":"host"}' },
    ]);
    const after = await participantsTable(id);
    expect(after.version).toBe(3);
    expect(after.columns).toEqual([
      "participant_id",
      "connection_id",
      "joined_at",
      "data",
      "status",
      "disconnected_at",
      "expires_at",
      "resume_token_hash",
    ]);
    expect(after.rows).toEqual([
      { participant_id: "alice", connection_id: "c-a", joined_at: 111, data },
      {
        participant_id: "bob",
        connection_id: "c-b",
        joined_at: 222,
        data: '{"name":"bob","role":"host"}',
      },
    ]);
    // No socket survived the upgrade: the constructor reconciled both rows (grace > 0).
    const rows = await sessionRows(env.SESSION_ROOM.getByName(id));
    expect(rows.map((r) => [r.status, r.hash_bytes])).toEqual([
      ["disconnected", null],
      ["disconnected", null],
    ]);
  });

  it("MG2/MG3: a failing v3 step rolls back to v2; fixing it migrates on the next start", async () => {
    const id = await v2Room("mg2", [{ id: "alice", connectionId: "c-a", joinedAt: 1, data }], {
      obstacle: true,
    });
    expect(await getRoomInfo(env.SESSION_ROOM, id)).toMatchObject({
      ok: false,
      error: { code: "STORAGE_UNAVAILABLE" },
    });
    const failed = await participantsTable(id);
    expect(failed.version).toBe(2);
    expect(failed.columns).toEqual(["participant_id", "connection_id", "joined_at", "data"]);
    expect(failed.rows).toEqual([
      { participant_id: "alice", connection_id: "c-a", joined_at: 1, data },
    ]);

    await runInDurableObject(env.SESSION_ROOM.getByName(id), (_instance, state) => {
      state.storage.sql.exec(`DROP INDEX _dk_participants_expiry`);
    });
    await evictDurableObject(env.SESSION_ROOM.getByName(id));
    expect((await getRoomInfo(env.SESSION_ROOM, id)).ok).toBe(true);
    const fixed = await participantsTable(id);
    expect(fixed.version).toBe(3);
    expect(fixed.rows).toEqual(failed.rows);
  });

  it("MG4: a database newer than the code is refused untouched", async () => {
    const id = `mg4-${String(++counter)}`;
    expect((await createRoom(env.SESSION_ROOM, id)).ok).toBe(true);
    await runInDurableObject(env.SESSION_ROOM.getByName(id), (_instance, state) => {
      state.storage.sql.exec(`UPDATE _dk_schema SET version = 4`);
    });
    await evictDurableObject(env.SESSION_ROOM.getByName(id));
    expect(await getRoomInfo(env.SESSION_ROOM, id)).toMatchObject({
      ok: false,
      error: { code: "STORAGE_UNAVAILABLE" },
    });
    await runInDurableObject(env.SESSION_ROOM.getByName(id), (_instance, state) => {
      state.storage.sql.exec(`UPDATE _dk_schema SET version = 3`);
    });
  });

  it("MG5: a live socket with a v1 attachment is read as an admitted connection", async () => {
    const id = `mg5-${String(++counter)}`;
    expect((await createRoom(env.GAME_ROOM, id)).ok).toBe(true);
    const alice = await join(env.GAME_ROOM, id, "alice");
    await runInDurableObject(env.GAME_ROOM.getByName(id), (_instance, state) => {
      for (const ws of state.getWebSockets("dk")) {
        const a = ws.deserializeAttachment() as Record<string, unknown>;
        ws.serializeAttachment({
          v: 1,
          roomId: a.roomId,
          participantId: a.participantId,
          connectionId: a.connectionId,
        });
      }
    });
    await evictDurableObject(env.GAME_ROOM.getByName(id));
    expect(await alice.request("counter:inc", {})).toMatchObject({ ok: true });
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(1);
    alice.close();
  });
});
