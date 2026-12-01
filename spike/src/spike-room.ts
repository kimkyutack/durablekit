import { DurableObject } from "cloudflare:workers";

/**
 * Phase 1 platform spike — NOT DurableKit's public API.
 *
 * A deliberately small SQLite-backed Durable Object used to verify, against the real
 * workerd runtime, the platform behaviours the SDK will depend on:
 *
 * - SQLite storage: schema migration, parameterised SQL, `transactionSync` rollback.
 * - Concurrency: synchronous SQL vs. read-await-write interleaving.
 * - Lifecycle: in-memory state is lost on eviction; durable state is not.
 * - Hibernatable WebSockets: `ctx.acceptWebSocket`, handler methods, attachments, tags,
 *   auto-response, close/error handling — compared with the standard `ws.accept()` model.
 */

/** Maximum accepted inbound WebSocket frame in the spike (UTF-8 bytes). */
export const MAX_MESSAGE_BYTES = 4096;

/** Tag applied to every hibernatable socket accepted by this object. */
const HIBERNATABLE_TAG = "hibernatable";

const LABEL_PATTERN = /^[a-z0-9-]{1,32}$/;

/** Versioned connection metadata persisted with `ws.serializeAttachment()` (max 16 KiB). */
export interface ConnectionAttachmentV1 {
  readonly v: 1;
  readonly connectionId: string;
  readonly label: string;
  readonly connectedAt: number;
}

/** Runtime snapshot returned to tests. */
export interface RuntimeInfo {
  /** Random per-instance id; changes whenever the constructor runs again. */
  readonly instanceId: string;
  /** In-memory only; resets to 0 on every new instance. */
  readonly memoryCounter: number;
  /** Durable count of constructor executions. */
  readonly constructions: number;
  readonly schemaVersion: number;
  readonly hibernatableSockets: number;
  readonly standardSockets: number;
}

export interface SocketEvent {
  readonly kind: "open" | "message" | "close" | "error";
  readonly connectionId: string | null;
  readonly code: number | null;
  readonly detail: string | null;
}

/**
 * Ordered schema migrations. Each entry upgrades the schema by one version and is applied
 * atomically together with the version bump.
 */
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`,
    `CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT`,
  ],
  [
    `CREATE TABLE socket_events (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       kind TEXT NOT NULL,
       connection_id TEXT,
       code INTEGER,
       detail TEXT
     ) STRICT`,
  ],
];

export function parseAttachment(value: unknown): ConnectionAttachmentV1 | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    record.v !== 1 ||
    typeof record.connectionId !== "string" ||
    typeof record.label !== "string" ||
    typeof record.connectedAt !== "number"
  ) {
    return null;
  }
  return {
    v: 1,
    connectionId: record.connectionId,
    label: record.label,
    connectedAt: record.connectedAt,
  };
}

type SpikeClientMessage =
  | { readonly type: "echo"; readonly data: string }
  | { readonly type: "whoami" }
  | { readonly type: "relabel"; readonly label: string }
  | { readonly type: "broadcast"; readonly data: string }
  | { readonly type: "close"; readonly code: number; readonly reason: string }
  | { readonly type: "throw" };

function parseClientMessage(text: string): SpikeClientMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const m = value as Record<string, unknown>;
  switch (m.type) {
    case "echo":
    case "broadcast":
      return typeof m.data === "string" ? { type: m.type, data: m.data } : null;
    case "whoami":
      return { type: "whoami" };
    case "throw":
      return { type: "throw" };
    case "relabel":
      return typeof m.label === "string" && LABEL_PATTERN.test(m.label)
        ? { type: "relabel", label: m.label }
        : null;
    case "close":
      return typeof m.code === "number" &&
        Number.isInteger(m.code) &&
        m.code >= 3000 &&
        m.code <= 4999 &&
        typeof m.reason === "string"
        ? { type: "close", code: m.code, reason: m.reason.slice(0, 120) }
        : null;
    default:
      return null;
  }
}

/** Close codes that may be echoed back in a Close frame (1004-1006 and 1015 are reserved). */
function isReciprocableCloseCode(code: number): boolean {
  return (
    code >= 1000 && code <= 4999 && code !== 1004 && code !== 1005 && code !== 1006 && code !== 1015
  );
}

function jsonError(status: number, code: string): Response {
  return Response.json({ error: { code } }, { status });
}

export class SpikeRoom extends DurableObject {
  // ---- In-memory state: a cache that is lost whenever the instance is evicted. ----
  readonly #instanceId = crypto.randomUUID();
  #memoryCounter = 0;
  /** Standard (non-hibernatable) sockets can only be tracked in memory. */
  readonly #standardSockets = new Set<WebSocket>();
  readonly #constructions: number;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // SQLite calls are synchronous, so the constructor needs no blockConcurrencyWhile():
    // no other event can interleave with code that never awaits.
    this.#migrate();
    this.#constructions = ctx.storage.transactionSync(() => {
      const next = this.#readCounter("constructions") + 1;
      this.#writeCounter("constructions", next);
      return next;
    });
    // Answered by the runtime without waking (or invoking) this object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------------------------------------------------------------- SQLite storage

  #migrate(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL) STRICT`);
    const current = sql.exec<{ version: number }>(`SELECT version FROM _schema`).toArray()[0];
    let version = current?.version ?? 0;
    if (current === undefined) sql.exec(`INSERT INTO _schema (version) VALUES (0)`);
    for (const steps of MIGRATIONS.slice(version)) {
      this.ctx.storage.transactionSync(() => {
        for (const statement of steps) sql.exec(statement);
        version += 1;
        sql.exec(`UPDATE _schema SET version = ?`, version);
      });
    }
  }

  #readCounter(name: string): number {
    const row = this.ctx.storage.sql
      .exec<{ value: number }>(`SELECT value FROM counters WHERE name = ?`, name)
      .toArray()[0];
    return row?.value ?? 0;
  }

  #writeCounter(name: string, value: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO counters (name, value) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
      name,
      value,
    );
  }

  #recordEvent(
    kind: SocketEvent["kind"],
    connectionId: string | null,
    code: number | null,
    detail: string | null,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO socket_events (kind, connection_id, code, detail) VALUES (?, ?, ?, ?)`,
      kind,
      connectionId,
      code,
      detail,
    );
  }

  putValue(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO kv (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  getValue(key: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>(`SELECT value FROM kv WHERE key = ?`, key)
      .toArray()[0];
    return row?.value ?? null;
  }

  /** Atomic read-modify-write: fully synchronous, so it cannot interleave with other events. */
  incrementCounter(name: string): number {
    const next = this.#readCounter(name) + 1;
    this.#writeCounter(name, next);
    return next;
  }

  /**
   * Anti-pattern on purpose: read, await a non-storage operation (a timer), then write.
   * Other events may run during the await, so concurrent calls can lose updates.
   */
  async incrementCounterWithTimerGap(name: string): Promise<number> {
    const read = this.#readCounter(name);
    await scheduler.wait(5);
    this.#writeCounter(name, read + 1);
    return read + 1;
  }

  getCounter(name: string): number {
    return this.#readCounter(name);
  }

  /**
   * Moves `amount` between two counters inside one `transactionSync`. When `failMidway`
   * is true the closure throws after the debit, which must roll the debit back.
   *
   * The failure is caught here and returned as data: an exception thrown across the RPC
   * boundary is also reported by the runtime as an uncaught exception (finding F7).
   */
  transfer(
    from: string,
    to: string,
    amount: number,
    failMidway: boolean,
  ): { ok: true } | { ok: false; error: string } {
    try {
      this.ctx.storage.transactionSync(() => {
        this.#writeCounter(from, this.#readCounter(from) - amount);
        if (failMidway) throw new Error("spike: simulated failure inside transaction");
        this.#writeCounter(to, this.#readCounter(to) + amount);
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "unknown" };
    }
  }

  bumpMemoryCounter(): number {
    this.#memoryCounter += 1;
    return this.#memoryCounter;
  }

  getRuntimeInfo(): RuntimeInfo {
    const schema = this.ctx.storage.sql
      .exec<{ version: number }>(`SELECT version FROM _schema`)
      .one();
    return {
      instanceId: this.#instanceId,
      memoryCounter: this.#memoryCounter,
      constructions: this.#constructions,
      schemaVersion: schema.version,
      hibernatableSockets: this.ctx.getWebSockets(HIBERNATABLE_TAG).length,
      standardSockets: this.#standardSockets.size,
    };
  }

  getSocketEvents(): SocketEvent[] {
    return this.ctx.storage.sql
      .exec<{
        kind: SocketEvent["kind"];
        connection_id: string | null;
        code: number | null;
        detail: string | null;
      }>(`SELECT kind, connection_id, code, detail FROM socket_events ORDER BY id`)
      .toArray()
      .map((row) => ({
        kind: row.kind,
        connectionId: row.connection_id,
        code: row.code,
        detail: row.detail,
      }));
  }

  // ------------------------------------------------------------- WebSocket upgrade

  override fetch(request: Request): Response {
    const url = new URL(request.url);
    const mode = url.pathname.endsWith("/ws-standard") ? "standard" : "hibernatable";

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonError(426, "UPGRADE_REQUIRED");
    }
    const label = url.searchParams.get("label") ?? "anonymous";
    if (!LABEL_PATTERN.test(label)) {
      return jsonError(400, "INVALID_LABEL");
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

    if (mode === "standard") {
      this.#acceptStandard(server);
    } else {
      // Hibernation API: the runtime owns the socket; never call server.accept() here.
      this.ctx.acceptWebSocket(server, [HIBERNATABLE_TAG, `label:${label}`]);
      const attachment: ConnectionAttachmentV1 = {
        v: 1,
        connectionId: crypto.randomUUID(),
        label,
        connectedAt: Date.now(),
      };
      server.serializeAttachment(attachment);
      this.#recordEvent("open", attachment.connectionId, null, label);
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  /** Standard model, for comparison: the instance must stay in memory to keep these alive. */
  #acceptStandard(server: WebSocket): void {
    server.accept();
    this.#standardSockets.add(server);
    server.addEventListener("message", (event) => {
      const data = typeof event.data === "string" ? event.data : "<binary>";
      server.send(JSON.stringify({ type: "echo", data, instanceId: this.#instanceId }));
    });
    server.addEventListener("close", () => this.#standardSockets.delete(server));
    server.addEventListener("error", () => this.#standardSockets.delete(server));
  }

  // --------------------------------------------- Hibernatable WebSocket handlers

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    const attachment = parseAttachment(ws.deserializeAttachment());
    if (attachment === null) {
      // Metadata must be validated: a missing/foreign attachment is a protocol error.
      ws.close(1011, "missing connection metadata");
      return;
    }
    if (typeof message !== "string") {
      ws.send(JSON.stringify({ type: "error", code: "BINARY_NOT_SUPPORTED" }));
      return;
    }
    if (new TextEncoder().encode(message).byteLength > MAX_MESSAGE_BYTES) {
      this.#recordEvent("error", attachment.connectionId, 1009, "message too large");
      ws.close(1009, "message too large");
      return;
    }

    const parsed = parseClientMessage(message);
    this.#recordEvent("message", attachment.connectionId, null, parsed?.type ?? "invalid");
    if (parsed === null) {
      ws.send(JSON.stringify({ type: "error", code: "INVALID_MESSAGE" }));
      return;
    }

    switch (parsed.type) {
      case "echo":
        ws.send(JSON.stringify({ type: "echo", data: parsed.data, instanceId: this.#instanceId }));
        return;
      case "whoami":
        ws.send(
          JSON.stringify({
            type: "whoami",
            attachment,
            tags: this.ctx.getTags(ws),
            instanceId: this.#instanceId,
            constructions: this.#constructions,
            hibernatableSockets: this.ctx.getWebSockets(HIBERNATABLE_TAG).length,
          }),
        );
        return;
      case "relabel": {
        const updated: ConnectionAttachmentV1 = { ...attachment, label: parsed.label };
        ws.serializeAttachment(updated);
        ws.send(JSON.stringify({ type: "relabeled", label: parsed.label }));
        return;
      }
      case "broadcast": {
        const payload = JSON.stringify({
          type: "broadcast",
          from: attachment.connectionId,
          data: parsed.data,
        });
        for (const socket of this.ctx.getWebSockets(HIBERNATABLE_TAG)) {
          // getWebSockets() may include sockets that are already CLOSING.
          if (socket.readyState === WebSocket.OPEN) socket.send(payload);
        }
        return;
      }
      case "close":
        ws.close(parsed.code, parsed.reason);
        return;
      case "throw":
        throw new Error("spike: deliberate failure inside webSocketMessage");
    }
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    const attachment = parseAttachment(ws.deserializeAttachment());
    this.#recordEvent(
      "close",
      attachment?.connectionId ?? null,
      code,
      `${wasClean ? "clean" : "unclean"}:${reason}`,
    );
    // Always reciprocate the close. The docs say `web_socket_auto_reply_to_close` (default from
    // compatibility date 2026-04-07) makes this optional and repeated calls are ignored, but the
    // spike observed no automatic reply locally (docs/PLATFORM_SPIKE.md, finding F3): without
    // this call the client stays in CLOSING and never receives a close event.
    if (isReciprocableCloseCode(code)) ws.close(code, reason);
    else ws.close();
  }

  override webSocketError(ws: WebSocket, error: unknown): void {
    const attachment = parseAttachment(ws.deserializeAttachment());
    // Never forward raw error details to clients; store a coarse description only.
    this.#recordEvent(
      "error",
      attachment?.connectionId ?? null,
      null,
      error instanceof Error ? error.name : "unknown",
    );
  }
}
