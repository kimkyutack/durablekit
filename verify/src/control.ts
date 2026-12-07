import { DurableObject } from "cloudflare:workers";

import type { VerifyEnv } from "./env.js";

/** A ticket is valid for 60 s and can be redeemed once. */
export const TICKET_TTL_MS = 60_000;
/** Ticket issuance limit, per minute, for the whole Worker. */
export const TICKETS_PER_MINUTE = 120;
/** New room names per UTC day, for the whole Worker. */
export const ROOMS_PER_DAY = 500;

export type IssueResult =
  | { readonly ok: true; readonly expiresAt: number }
  | { readonly ok: false; readonly reason: "rate-limited" | "room-quota" };

export type RedeemResult =
  | { readonly ok: true; readonly participantId: string }
  | { readonly ok: false; readonly reason: "unknown" | "expired" | "room-mismatch" };

/**
 * Single instance (`getByName("control")`) that stores ticket hashes, issuance counters and
 * room names. It never sees a raw ticket: the Worker passes the SHA-256 hash only.
 */
export class VerifyControl extends DurableObject<VerifyEnv> {
  readonly #sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: VerifyEnv) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS tickets (
        hash TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        participant TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS issue_minutes (minute INTEGER PRIMARY KEY, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms (name TEXT PRIMARY KEY, day TEXT NOT NULL);
    `);
  }

  /** Records a ticket hash bound to `room` and `participant`. Synchronous, so atomic. */
  issue(hash: string, room: string, participant: string): IssueResult {
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    this.#sql.exec("DELETE FROM tickets WHERE expires_at <= ?", now);
    this.#sql.exec("DELETE FROM issue_minutes WHERE minute < ?", minute);

    const issued =
      this.#sql
        .exec<{ count: number }>("SELECT count FROM issue_minutes WHERE minute = ?", minute)
        .toArray()[0]?.count ?? 0;
    if (issued >= TICKETS_PER_MINUTE) return { ok: false, reason: "rate-limited" };

    const known = this.#sql.exec("SELECT 1 FROM rooms WHERE name = ?", room).toArray().length > 0;
    if (!known) {
      const day = new Date(now).toISOString().slice(0, 10);
      const today = this.#sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms WHERE day = ?", day)
        .one().n;
      if (today >= ROOMS_PER_DAY) return { ok: false, reason: "room-quota" };
      this.#sql.exec("INSERT INTO rooms (name, day) VALUES (?, ?)", room, day);
    }

    this.#sql.exec(
      `INSERT INTO issue_minutes (minute, count) VALUES (?, 1)
       ON CONFLICT (minute) DO UPDATE SET count = count + 1`,
      minute,
    );
    const expiresAt = now + TICKET_TTL_MS;
    this.#sql.exec(
      "INSERT INTO tickets (hash, room, participant, expires_at) VALUES (?, ?, ?, ?)",
      hash,
      room,
      participant,
      expiresAt,
    );
    return { ok: true, expiresAt };
  }

  /**
   * Consumes a ticket. Lookup and delete run in one synchronous call, so two concurrent
   * redemptions of the same ticket cannot both succeed. A ticket presented for the wrong
   * room is consumed as well.
   */
  redeem(hash: string, room: string): RedeemResult {
    const row = this.#sql
      .exec<{ room: string; participant: string; expires_at: number }>(
        "SELECT room, participant, expires_at FROM tickets WHERE hash = ?",
        hash,
      )
      .toArray()[0];
    if (row === undefined) return { ok: false, reason: "unknown" };
    this.#sql.exec("DELETE FROM tickets WHERE hash = ?", hash);
    if (row.expires_at <= Date.now()) return { ok: false, reason: "expired" };
    if (row.room !== room) return { ok: false, reason: "room-mismatch" };
    return { ok: true, participantId: row.participant };
  }
}
