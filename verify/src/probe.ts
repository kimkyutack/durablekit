import { DurableObject } from "cloudflare:workers";

import type { VerifyEnv } from "./env.js";
import { log } from "./log.js";

/** Longest delay `arm` accepts (10 minutes). */
export const MAX_PROBE_DELAY_MS = 600_000;
/** Most induced failures `arm` accepts (the platform documents up to 6 retries). */
export const MAX_PROBE_FAILURES = 10;
/** Runs kept in `status()`. */
const MAX_RUNS = 100;

export interface ProbeRun {
  readonly seq: number;
  readonly t: number;
  readonly retryCount: number;
  readonly isRetry: boolean;
  readonly outcome: "threw" | "ok";
}

export interface ProbeStatus {
  readonly instance: string;
  readonly alarm: number | null;
  readonly failRemaining: number;
  readonly runs: readonly ProbeRun[];
}

export type ArmResult =
  | { readonly ok: true; readonly scheduledAt: number }
  | { readonly ok: false; readonly reason: "invalid" };

/**
 * PLAN 2.2 `AlarmProbe`: a plain Durable Object that does **not** use DurableKit. It owns its
 * `alarm()`, so it can observe the platform's retry of a throwing alarm (I1-6) and whether a
 * pending alarm keeps hibernatable sockets from hibernating (I2-2 a1–a3). Nothing in the SDK
 * path is changed or overridden.
 *
 * Whether storage writes made by an `alarm()` that then throws are kept is not documented;
 * `runs` records each attempt before throwing, and I1-6 compares it with the `probe-alarm`
 * log lines, which do not depend on storage.
 */
export class AlarmProbe extends DurableObject<VerifyEnv> {
  readonly #sql: SqlStorage;
  readonly #instance = crypto.randomUUID();

  constructor(ctx: DurableObjectState, env: VerifyEnv) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS probe_config (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        fail_remaining INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS probe_runs (seq INTEGER PRIMARY KEY AUTOINCREMENT,
        t INTEGER NOT NULL, retry_count INTEGER NOT NULL, is_retry INTEGER NOT NULL,
        outcome TEXT NOT NULL);
    `);
    log(env.VERIFY_VERSION, { ev: "ctor", kind: "probe", instance: this.#instance });
  }

  #failRemaining(): number {
    return (
      this.#sql
        .exec<{ n: number }>("SELECT fail_remaining AS n FROM probe_config WHERE singleton = 1")
        .toArray()[0]?.n ?? 0
    );
  }

  /** Schedules the alarm `delayMs` from now; the first `failTimes` runs throw. */
  async arm(delayMs: number, failTimes: number): Promise<ArmResult> {
    if (
      !Number.isInteger(delayMs) ||
      delayMs < 0 ||
      delayMs > MAX_PROBE_DELAY_MS ||
      !Number.isInteger(failTimes) ||
      failTimes < 0 ||
      failTimes > MAX_PROBE_FAILURES
    ) {
      return { ok: false, reason: "invalid" };
    }
    this.#sql.exec(
      "INSERT INTO probe_config (singleton, fail_remaining) VALUES (1, ?) " +
        "ON CONFLICT (singleton) DO UPDATE SET fail_remaining = excluded.fail_remaining",
      failTimes,
    );
    const scheduledAt = Date.now() + delayMs;
    await this.ctx.storage.setAlarm(scheduledAt);
    log(this.env.VERIFY_VERSION, { ev: "probe-arm", delayMs, failTimes, scheduledAt });
    return { ok: true, scheduledAt };
  }

  async status(): Promise<ProbeStatus> {
    const runs = this.#sql
      .exec<{ seq: number; t: number; retry_count: number; is_retry: number; outcome: string }>(
        "SELECT seq, t, retry_count, is_retry, outcome FROM probe_runs ORDER BY seq",
      )
      .toArray()
      .map((r) => ({
        seq: r.seq,
        t: r.t,
        retryCount: r.retry_count,
        isRetry: r.is_retry === 1,
        outcome: r.outcome === "ok" ? ("ok" as const) : ("threw" as const),
      }));
    return {
      instance: this.#instance,
      alarm: await this.ctx.storage.getAlarm(),
      failRemaining: this.#failRemaining(),
      runs,
    };
  }

  /** Cancels the alarm and forgets every run (cleanup, RUNBOOK R7). */
  async reset(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    this.#sql.exec("DELETE FROM probe_config; DELETE FROM probe_runs;");
  }

  override alarm(alarmInfo?: AlarmInvocationInfo): void {
    const t = Date.now();
    const retryCount = alarmInfo?.retryCount ?? 0;
    const isRetry = alarmInfo?.isRetry ?? false;
    const remaining = this.#failRemaining();
    const outcome = remaining > 0 ? "threw" : "ok";
    this.#sql.exec(
      "INSERT INTO probe_runs (t, retry_count, is_retry, outcome) VALUES (?, ?, ?, ?)",
      t,
      retryCount,
      isRetry ? 1 : 0,
      outcome,
    );
    this.#sql.exec(
      "DELETE FROM probe_runs WHERE seq <= (SELECT MAX(seq) FROM probe_runs) - ?",
      MAX_RUNS,
    );
    log(this.env.VERIFY_VERSION, {
      ev: "probe-alarm",
      instance: this.#instance,
      retryCount,
      isRetry,
      outcome,
    });
    if (remaining > 0) {
      this.#sql.exec(
        "UPDATE probe_config SET fail_remaining = fail_remaining - 1 WHERE singleton = 1",
      );
      throw new Error("AlarmProbe: induced failure");
    }
  }

  /** Hibernatable WebSocket endpoint (I2-2 a1–a3). The Worker checks the ticket first. */
  override fetch(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "UPGRADE_REQUIRED" }, { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["probe"]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Text `whoami` → `{instance, serverT, alarm}`; anything else is ignored. */
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message !== "whoami") return;
    ws.send(
      JSON.stringify({
        instance: this.#instance,
        serverT: Date.now(),
        alarm: await this.ctx.storage.getAlarm(),
      }),
    );
  }

  override webSocketClose(ws: WebSocket, code: number): void {
    // Complete the closing handshake; 1005/1006 cannot be sent back.
    ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
  }
}
