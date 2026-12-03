/**
 * Internal SQLite schema and synchronous data access for one room Durable Object.
 * See ADR-0011 (synchronous critical sections) and ADR-0016 (schema, startup check).
 * Not public API.
 */

export const STORAGE_SCHEMA_VERSION = 2;

/** Ordered migrations; entry `i` upgrades the schema from version `i` to `i + 1`. */
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE _dk_room (
       singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
       room_id TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
       created_at INTEGER NOT NULL,
       closed_at INTEGER,
       close_reason TEXT,
       max_participants INTEGER NOT NULL,
       metadata TEXT,
       state TEXT NOT NULL,
       state_version INTEGER NOT NULL
     ) STRICT`,
    `CREATE TABLE _dk_participants (
       participant_id TEXT PRIMARY KEY,
       connection_id TEXT NOT NULL,
       joined_at INTEGER NOT NULL,
       data TEXT NOT NULL
     ) STRICT`,
    `CREATE TABLE _dk_requests (
       participant_id TEXT NOT NULL,
       request_id TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (participant_id, request_id)
     ) STRICT, WITHOUT ROWID`,
    `CREATE INDEX _dk_requests_created_at ON _dk_requests (created_at)`,
  ],
  // v1 → v2: idempotency v2 (docs/SLICE_3_1_DESIGN.md §1). Non-destructive: existing rows
  // are kept and become "legacy" rows (fingerprint NULL), which are never re-executed.
  [
    `ALTER TABLE _dk_requests ADD COLUMN fingerprint BLOB`,
    `ALTER TABLE _dk_requests ADD COLUMN result TEXT`,
    `ALTER TABLE _dk_requests ADD COLUMN result_status TEXT`,
    `ALTER TABLE _dk_requests ADD COLUMN state_version INTEGER`,
    `ALTER TABLE _dk_requests ADD COLUMN seq INTEGER`,
    `CREATE INDEX _dk_requests_participant ON _dk_requests (participant_id, created_at)`,
    `CREATE INDEX _dk_requests_participant_seq ON _dk_requests (participant_id, seq)`,
  ],
];

/** How a ledger row's result is held (NULL for legacy rows). */
export type ResultStatus = "stored" | "evicted" | "too-large";

/** One idempotency ledger row. `fingerprint === null` marks a legacy (pre-v2) row. */
export interface RequestRecord {
  readonly fingerprint: Uint8Array | null;
  /** Encoded JSON result when `resultStatus === "stored"`, otherwise `null`. */
  readonly result: string | null;
  readonly resultStatus: ResultStatus | null;
  readonly stateVersion: number | null;
}

export interface NewRequestRecord {
  readonly participantId: string;
  readonly requestId: string;
  readonly now: number;
  /** Rows created before this instant are expired. */
  readonly notBefore: number;
  readonly fingerprint: Uint8Array;
  readonly result: string | null;
  readonly resultStatus: ResultStatus;
  readonly stateVersion: number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export type RoomStatus = "open" | "closed";

export interface RoomRow {
  readonly roomId: string;
  readonly status: RoomStatus;
  readonly createdAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly maxParticipants: number;
  readonly metadataJson: string | null;
  readonly stateJson: string;
  readonly stateVersion: number;
}

export interface ParticipantRow {
  readonly participantId: string;
  readonly connectionId: string;
  readonly joinedAt: number;
  readonly dataJson: string;
}

export type StoreOpenResult =
  | { readonly ok: true; readonly store: RoomStore }
  | { readonly ok: false; readonly reason: string };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Startup storage check (ADR-0016): verifies SQL storage exists, refuses unknown or newer
 * schema states, and applies pending migrations. Never throws.
 */
export function openRoomStore(storage: DurableObjectStorage): StoreOpenResult {
  let sql: SqlStorage;
  try {
    sql = storage.sql;
    sql.exec("SELECT 1").toArray();
  } catch (error) {
    return {
      ok: false,
      reason:
        "SQL storage is not available for this Durable Object class. Declare it SQLite-backed: " +
        '`"exports": { "<Class>": { "type": "durable-object", "storage": "sqlite" } }` ' +
        '(Wrangler >= 4.107.0) or `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["<Class>"] }]`. ' +
        `Runtime error: ${describe(error)}`,
    };
  }

  try {
    sql.exec(`CREATE TABLE IF NOT EXISTS _dk_schema (version INTEGER NOT NULL) STRICT`);
    const rows = sql.exec<{ version: number }>(`SELECT version FROM _dk_schema`).toArray();
    if (rows.length > 1) {
      return { ok: false, reason: "Malformed DurableKit schema table (_dk_schema has >1 row)." };
    }
    let version = rows[0]?.version ?? 0;
    if (!Number.isInteger(version) || version < 0) {
      return { ok: false, reason: `Invalid DurableKit schema version ${String(version)}.` };
    }
    if (version > STORAGE_SCHEMA_VERSION) {
      return {
        ok: false,
        reason:
          `Stored DurableKit schema version ${String(version)} is newer than this code supports ` +
          `(${String(STORAGE_SCHEMA_VERSION)}). Refusing to touch the data; deploy a compatible version.`,
      };
    }
    const hasRow = rows.length === 1;
    for (const steps of MIGRATIONS.slice(version)) {
      const target = version + 1;
      storage.transactionSync(() => {
        for (const statement of steps) sql.exec(statement);
        if (hasRow || target > 1) sql.exec(`UPDATE _dk_schema SET version = ?`, target);
        else sql.exec(`INSERT INTO _dk_schema (version) VALUES (?)`, target);
      });
      version = target;
    }
  } catch (error) {
    return { ok: false, reason: `DurableKit schema migration failed: ${describe(error)}` };
  }

  return { ok: true, store: new RoomStore(storage) };
}

/** Thin synchronous wrapper over the SDK tables. Every value is bound as a parameter. */
export class RoomStore {
  readonly #storage: DurableObjectStorage;
  readonly #sql: SqlStorage;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#sql = storage.sql;
  }

  transaction<T>(fn: () => T): T {
    return this.#storage.transactionSync(fn);
  }

  getRoom(): RoomRow | null {
    const row = this.#sql
      .exec<{
        room_id: string;
        status: RoomStatus;
        created_at: number;
        closed_at: number | null;
        close_reason: string | null;
        max_participants: number;
        metadata: string | null;
        state: string;
        state_version: number;
      }>(`SELECT * FROM _dk_room WHERE singleton = 1`)
      .toArray()[0];
    if (row === undefined) return null;
    return {
      roomId: row.room_id,
      status: row.status,
      createdAt: row.created_at,
      closedAt: row.closed_at,
      closeReason: row.close_reason,
      maxParticipants: row.max_participants,
      metadataJson: row.metadata,
      stateJson: row.state,
      stateVersion: row.state_version,
    };
  }

  insertRoom(room: Omit<RoomRow, "status" | "closedAt" | "closeReason">): void {
    this.#sql.exec(
      `INSERT INTO _dk_room
         (singleton, room_id, status, created_at, max_participants, metadata, state, state_version)
       VALUES (1, ?, 'open', ?, ?, ?, ?, ?)`,
      room.roomId,
      room.createdAt,
      room.maxParticipants,
      room.metadataJson,
      room.stateJson,
      room.stateVersion,
    );
  }

  writeState(stateJson: string, stateVersion: number): void {
    this.#sql.exec(
      `UPDATE _dk_room SET state = ?, state_version = ? WHERE singleton = 1`,
      stateJson,
      stateVersion,
    );
  }

  closeRoom(closedAt: number, reason: string | null): void {
    this.#sql.exec(
      `UPDATE _dk_room SET status = 'closed', closed_at = ?, close_reason = ? WHERE singleton = 1`,
      closedAt,
      reason,
    );
    this.#sql.exec(`DELETE FROM _dk_participants`);
  }

  listParticipants(): ParticipantRow[] {
    return this.#sql
      .exec<{ participant_id: string; connection_id: string; joined_at: number; data: string }>(
        `SELECT participant_id, connection_id, joined_at, data FROM _dk_participants ORDER BY joined_at, participant_id`,
      )
      .toArray()
      .map((row) => ({
        participantId: row.participant_id,
        connectionId: row.connection_id,
        joinedAt: row.joined_at,
        dataJson: row.data,
      }));
  }

  getParticipant(participantId: string): ParticipantRow | null {
    const row = this.#sql
      .exec<{ connection_id: string; joined_at: number; data: string }>(
        `SELECT connection_id, joined_at, data FROM _dk_participants WHERE participant_id = ?`,
        participantId,
      )
      .toArray()[0];
    return row === undefined
      ? null
      : {
          participantId,
          connectionId: row.connection_id,
          joinedAt: row.joined_at,
          dataJson: row.data,
        };
  }

  countParticipants(): number {
    return this.#sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM _dk_participants`).one().n;
  }

  upsertParticipant(row: ParticipantRow): void {
    this.#sql.exec(
      `INSERT INTO _dk_participants (participant_id, connection_id, joined_at, data)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (participant_id) DO UPDATE SET
         connection_id = excluded.connection_id, data = excluded.data`,
      row.participantId,
      row.connectionId,
      row.joinedAt,
      row.dataJson,
    );
  }

  deleteParticipant(participantId: string, connectionId: string): boolean {
    return (
      this.#sql.exec(
        `DELETE FROM _dk_participants WHERE participant_id = ? AND connection_id = ?`,
        participantId,
        connectionId,
      ).rowsWritten > 0
    );
  }

  /** The live (unexpired) ledger row for a request id, if any. */
  getRequest(participantId: string, requestId: string, notBefore: number): RequestRecord | null {
    const row = this.#sql
      .exec<{
        fingerprint: ArrayBuffer | null;
        result: string | null;
        result_status: ResultStatus | null;
        state_version: number | null;
      }>(
        `SELECT fingerprint, result, result_status, state_version FROM _dk_requests WHERE participant_id = ? AND request_id = ? AND created_at >= ?`,
        participantId,
        requestId,
        notBefore,
      )
      .toArray()[0];
    if (row === undefined) return null;
    return {
      fingerprint: row.fingerprint === null ? null : new Uint8Array(row.fingerprint),
      result: row.result,
      resultStatus: row.result_status,
      stateVersion: row.state_version,
    };
  }

  /** Live ledger rows of one participant: stored results, tombstones and legacy rows. */
  countLiveRequests(participantId: string, notBefore: number): number {
    return this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM _dk_requests WHERE participant_id = ? AND created_at >= ?`,
        participantId,
        notBefore,
      )
      .one().n;
  }

  /**
   * Records an applied request inside the caller's transaction:
   * prune expired rows → insert (with a per-participant insertion sequence) → keep at most
   * `maxStoredResults` replayable results by turning the oldest into `evicted` tombstones
   * (fingerprint kept, result dropped). Legacy rows are never touched by the cap.
   */
  recordRequest(entry: NewRequestRecord, maxStoredResults: number): void {
    this.#sql.exec(`DELETE FROM _dk_requests WHERE created_at < ?`, entry.notBefore);
    const seq =
      this.#sql
        .exec<{ seq: number | null }>(
          `SELECT MAX(seq) AS seq FROM _dk_requests WHERE participant_id = ?`,
          entry.participantId,
        )
        .one().seq ?? 0;
    this.#sql.exec(
      `INSERT INTO _dk_requests
         (participant_id, request_id, created_at, fingerprint, result, result_status, state_version, seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (participant_id, request_id) DO UPDATE SET
         created_at = excluded.created_at, fingerprint = excluded.fingerprint,
         result = excluded.result, result_status = excluded.result_status,
         state_version = excluded.state_version, seq = excluded.seq`,
      entry.participantId,
      entry.requestId,
      entry.now,
      toArrayBuffer(entry.fingerprint),
      entry.result,
      entry.resultStatus,
      entry.stateVersion,
      seq + 1,
    );
    if (entry.resultStatus !== "stored") return;
    const stored = this.#sql
      .exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM _dk_requests WHERE participant_id = ? AND result_status = 'stored'`,
        entry.participantId,
      )
      .one().n;
    if (stored <= maxStoredResults) return;
    this.#sql.exec(
      `UPDATE _dk_requests SET result = NULL, result_status = 'evicted'
       WHERE participant_id = ? AND result_status = 'stored' AND seq IN (
         SELECT seq FROM _dk_requests
         WHERE participant_id = ? AND result_status = 'stored'
         ORDER BY seq LIMIT ?
       )`,
      entry.participantId,
      entry.participantId,
      stored - maxStoredResults,
    );
  }
}
