import { DurableObject } from "cloudflare:workers";

import { RoomError } from "../core/room-error.js";
import {
  MAX_SYNC_FRAME_BYTES,
  MESSAGE_TYPE_PATTERN,
  REQUEST_ID_PATTERN,
  RESERVED_TYPE_PREFIX,
  SYNC_REQUEST_TYPE,
  errorResponse,
  eventMessage,
  PROTOCOL_VERSION,
  parseClientRequest,
  type ClientRequest,
  type ErrorBody,
  type FlatJsonObject,
  type SyncErrorPayload,
  type WelcomePayload,
} from "../protocol/envelope.js";
import {
  CLOSE_CODES,
  ERROR_CODES,
  closeCodeFor,
  httpStatusFor,
  type ErrorCode,
} from "../protocol/error-codes.js";
import type {
  BroadcastOptions,
  CreateRoomOptions,
  ErrorInfo,
  HandlerContext,
  JoinContext,
  LeaveContext,
  MutationContext,
  Participant,
  RoomInfo,
  RoomResult,
  SyncMetrics,
  ValidateContext,
} from "../room/types.js";
import { deepFreeze } from "./deep-freeze.js";
import { requestFingerprint, sameFingerprint } from "./fingerprint.js";
import { openRoomStore, type ParticipantRow, type RoomRow, type RoomStore } from "./room-store.js";
import { SyncRateLimiter } from "./sync-rate.js";

/** Internal header carrying the participant identity set by `connectToRoom` (ADR-0017). */
export const PARTICIPANT_HEADER = "x-durablekit-participant";
/** Internal header carrying the room id the Worker routed to. */
export const ROOM_HEADER = "x-durablekit-room";
/** Room ids: 1–128 chars, start alphanumeric, then letters, digits, `.` `_` `:` `-`. */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const PARTICIPANT_ID_PATTERN = REQUEST_ID_PATTERN;
/** Upper bound for participant data and room metadata, serialized as JSON (UTF-8 bytes). */
export const MAX_JSON_BYTES = 4096;
const MAX_CLOSE_REASON_LENGTH = 120;
/**
 * Upper bound for one encoded success-response frame (UTF-8 bytes). Internal for now;
 * Phase 3.1 makes result size configurable (PHASE_3_DESIGN.md §A.5).
 */
export const MAX_RESPONSE_FRAME_BYTES = 1024 * 1024;
/** Replayable results kept per participant; older ones become tombstones (Option B, D8). */
export const MAX_STORED_RESULTS_PER_PARTICIPANT = 256;
/** Live ledger rows per participant (results + tombstones + legacy); beyond → RATE_LIMITED. */
export const MAX_LIVE_REQUESTS_PER_PARTICIPANT = 4096;
/** Results larger than this (UTF-8 bytes of their JSON) are delivered but not replayable. */
export const MAX_STORED_RESULT_BYTES = 16 * 1024;
/** Cumulative bytes of `dk:state` frames one commit may send (D9, SLICE_3_2_DESIGN §8.5). */
export const MAX_SYNC_FANOUT_BYTES = 8 * 1024 * 1024;
const SOCKET_TAG = "dk";

/** Internal, type-erased message handler (see define-room.ts). */
export interface InternalMessageHandler<State, Data, Env> {
  /** `false` opts the type out of the idempotency ledger (duplicates re-execute). */
  readonly idempotent?: boolean | undefined;
  readonly payload: (input: unknown) => unknown;
  readonly validate:
    ((ctx: ValidateContext<State, Data, Env>, payload: unknown) => unknown) | undefined;
  readonly handler: (
    ctx: HandlerContext<State, Data, Env>,
    payload: unknown,
    validated: unknown,
  ) => unknown;
}

/** `sync` options after validation, with the view's types erased. */
export interface ResolvedSyncOptions {
  readonly view: (
    state: unknown,
    participant: { readonly id: string; readonly data: unknown },
  ) => unknown;
  readonly onMetrics: ((metrics: SyncMetrics) => void) | undefined;
}

/** Room definition after option validation and defaults. */
export interface ResolvedRoomDefinition<State, Data, Env> {
  readonly initialState: (init: {
    readonly roomId: string;
    readonly metadata: FlatJsonObject | null;
  }) => State;
  readonly maxParticipants: number;
  readonly maxMessageBytes: number;
  readonly requestIdRetentionMs: number;
  readonly maxStateBytes: number;
  readonly sync: ResolvedSyncOptions | undefined;
  readonly onJoin: ((ctx: JoinContext<State, Data, Env>) => unknown) | undefined;
  readonly onLeave: ((ctx: LeaveContext<State, Data, Env>) => unknown) | undefined;
  readonly onError: (error: unknown, info: ErrorInfo) => void;
  readonly handlers: ReadonlyMap<string, InternalMessageHandler<State, Data, Env>>;
}

interface ConnectionAttachmentV1 {
  readonly v: 1;
  readonly roomId: string;
  readonly participantId: string;
  readonly connectionId: string;
}

function parseAttachment(value: unknown): ConnectionAttachmentV1 | null {
  if (typeof value !== "object" || value === null) return null;
  const a = value as Record<string, unknown>;
  if (
    a.v !== 1 ||
    typeof a.roomId !== "string" ||
    typeof a.participantId !== "string" ||
    typeof a.connectionId !== "string"
  ) {
    return null;
  }
  return { v: 1, roomId: a.roomId, participantId: a.participantId, connectionId: a.connectionId };
}

const encoder = new TextEncoder();
const utf8Length = (text: string): number => encoder.encode(text).byteLength;

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isFlatJsonObject(value: unknown): value is FlatJsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(
    (entry) => isScalar(entry) || (Array.isArray(entry) && entry.every(isScalar)),
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Strict JSON encoding for values sent to clients. Throws a TypeError for values JSON would
 * reject (BigInt, circular references) **or silently corrupt** (functions, symbols,
 * non-finite numbers), instead of letting them vanish or turn into `null`.
 */
export function encodeStrictJson(value: unknown): string {
  const text = JSON.stringify(value ?? null, (key: string, entry: unknown) => {
    const where = key === "" ? "value" : `property ${JSON.stringify(key)}`;
    if (typeof entry === "bigint") throw new TypeError(`${where} is a BigInt`);
    if (typeof entry === "function") throw new TypeError(`${where} is a function`);
    if (typeof entry === "symbol") throw new TypeError(`${where} is a symbol`);
    if (typeof entry === "number" && !Number.isFinite(entry)) {
      throw new TypeError(`${where} is a non-finite number`);
    }
    return entry;
  }) as string | undefined;
  if (typeof text !== "string") throw new TypeError("value is not JSON-serializable");
  return text;
}

/** Thrown when a handler result cannot be sent; aborts the transaction (B1). */
class ResultEncodingError extends Error {
  override readonly name = "ResultEncodingError";
}

/** JSON-encodes a value, returning null if it is not serializable or exceeds `maxBytes`. */
function encodeJson(value: unknown, maxBytes: number): string | null {
  let text: string | undefined;
  try {
    text = JSON.stringify(value ?? null);
  } catch {
    return null;
  }
  if (typeof text !== "string" || utf8Length(text) > maxBytes) return null;
  return text;
}

function errorBody(code: ErrorCode, message?: string): ErrorBody {
  return { code, message: message ?? ERROR_CODES[code].description };
}

function fail<T>(code: ErrorCode, message?: string): RoomResult<T> {
  return { ok: false, error: errorBody(code, message) };
}

function decodeIdentity(
  header: string | null,
): { ok: true; id: string; dataJson: string } | { ok: false; code: ErrorCode } {
  if (header === null || header === "") return { ok: false, code: "UNAUTHORIZED" };
  try {
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof value !== "object" || value === null) return { ok: false, code: "INVALID_REQUEST" };
    const identity = value as Record<string, unknown>;
    if (typeof identity.id !== "string" || !PARTICIPANT_ID_PATTERN.test(identity.id)) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    const dataJson = encodeJson(identity.data, MAX_JSON_BYTES);
    if (dataJson === null) return { ok: false, code: "INVALID_REQUEST" };
    return { ok: true, id: identity.id, dataJson };
  } catch {
    return { ok: false, code: "INVALID_REQUEST" };
  }
}

/** Thrown inside a transaction to abort it with a stable error. */
class AbortTransition extends Error {
  constructor(
    readonly body: ErrorBody,
    /** A replay frame to send instead of the error (a commit appeared meanwhile). */
    readonly frame: string | null = null,
  ) {
    super(body.message);
  }
}

type LedgerDecision =
  | { readonly kind: "none" }
  | { readonly kind: "replay"; readonly frame: string }
  | { readonly kind: "error"; readonly error: ErrorBody };

interface InFlightClaim {
  readonly fingerprint: Uint8Array;
  /** Settles when the claiming request finishes, committed or not. */
  readonly settled: Promise<void>;
}

interface QueuedMessage {
  /** `null` = every participant. */
  readonly to: string | null;
  readonly exclude: ReadonlySet<string>;
  readonly text: string;
}

interface Outbox {
  readonly messages: QueuedMessage[];
  close: { readonly reason: string | null } | null;
  /** participantId → participant row at commit time, captured before a room close clears it. */
  recipients: ReadonlyMap<string, ParticipantRow>;
  /** The committed state, when this transition changed it and the room configures `sync`. */
  sync: { readonly stateJson: string; readonly stateVersion: number } | null;
}

/** Who is ordered first in, or left out of, a commit's snapshot fan-out. */
interface FlushOptions {
  /** The request sender: processed first (§8.5). */
  readonly sender?: string;
  /** The joiner: gets `dk:welcome.state` instead of `dk:state` (§5). */
  readonly joiner?: string;
}

interface SnapshotFanOut {
  /** participantId → `dk:state` or `dk:sync-error` frame. */
  readonly frames: ReadonlyMap<string, string>;
  readonly metrics: SyncMetrics;
}

type MutationOutcome<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly outbox: Outbox;
      /** Frame produced by `encode` inside the transaction, or `null` if none was requested. */
      readonly frame: string | null;
    }
  | { readonly ok: false; readonly error: ErrorBody; readonly frame?: string };

/**
 * The room Durable Object implementation behind `defineRoom(...).DurableObject`.
 * Applications subclass the generated class; they never construct this directly.
 */
export class RoomDurableObject<State, Data, Env> extends DurableObject<Env> {
  readonly #def: ResolvedRoomDefinition<State, Data, Env>;
  readonly #store: RoomStore | null;
  /** Per-connection FIFO of in-progress messages (ADR-0014). In memory only. */
  readonly #chains = new Map<string, Promise<void>>();
  /**
   * Claims on request ids (`participantId\0requestId`) held by requests that are running.
   * Taken only by the running head of a connection queue (docs/SLICE_3_1_DESIGN.md §3).
   */
  readonly #inFlight = new Map<string, InFlightClaim>();
  /** Interim `dk:sync` token buckets, per participant, in memory only (D10). */
  readonly #syncRate = new SyncRateLimiter();

  constructor(
    ctx: DurableObjectState,
    env: Env,
    definition: ResolvedRoomDefinition<State, Data, Env>,
  ) {
    super(ctx, env);
    this.#def = definition;
    const opened = openRoomStore(ctx.storage);
    if (opened.ok) {
      this.#store = opened.store;
      try {
        this.#reconcileParticipants();
      } catch (error) {
        this.#report(error, { phase: "startup" });
      }
    } else {
      this.#store = null;
      this.#report(new Error(opened.reason), { phase: "startup" });
    }
  }

  // ------------------------------------------------------------------ RPC methods

  /** Creates the room. Exactly one call succeeds; later calls report the existing status. */
  createRoom(roomId: string, options: CreateRoomOptions = {}): RoomResult<RoomInfo> {
    const store = this.#store;
    if (store === null) return fail("STORAGE_UNAVAILABLE");
    if (typeof roomId !== "string" || !ROOM_ID_PATTERN.test(roomId)) {
      return fail("INVALID_REQUEST", "Invalid room id.");
    }
    const routedName = this.ctx.id.name;
    if (routedName !== undefined && routedName !== roomId) {
      return fail("INVALID_REQUEST", "Room id does not match the Durable Object name.");
    }
    const existing = store.getRoom();
    if (existing !== null) {
      return existing.status === "closed" ? fail("ROOM_CLOSED") : fail("ROOM_ALREADY_EXISTS");
    }

    const maxParticipants = options.maxParticipants ?? this.#def.maxParticipants;
    if (
      !Number.isInteger(maxParticipants) ||
      maxParticipants < 1 ||
      maxParticipants > this.#def.maxParticipants
    ) {
      return fail(
        "INVALID_REQUEST",
        `maxParticipants must be an integer from 1 to ${String(this.#def.maxParticipants)}.`,
      );
    }
    const metadataJson =
      options.metadata === undefined || !isFlatJsonObject(options.metadata)
        ? null
        : encodeJson(options.metadata, MAX_JSON_BYTES);
    if (options.metadata !== undefined && metadataJson === null) {
      return fail(
        "INVALID_REQUEST",
        "metadata must be a flat object of JSON scalars (or scalar arrays), at most 4 KiB.",
      );
    }
    const metadata = metadataJson === null ? null : (JSON.parse(metadataJson) as FlatJsonObject);

    try {
      const state = this.#def.initialState({ roomId, metadata });
      if (isThenable(state)) throw new TypeError("initialState must be synchronous.");
      const stateJson = JSON.stringify(state);
      if (typeof stateJson !== "string") throw new TypeError("initialState must return JSON.");
      this.#checkStateSize(stateJson);
      store.transaction(() => {
        store.insertRoom({
          roomId,
          createdAt: Date.now(),
          maxParticipants,
          metadataJson,
          stateJson,
          stateVersion: 0,
        });
      });
    } catch (error) {
      return { ok: false, error: this.#toErrorBody(error, { phase: "create" }) };
    }
    return this.getRoomInfo();
  }

  getRoomInfo(): RoomResult<RoomInfo> {
    const store = this.#store;
    if (store === null) return fail("STORAGE_UNAVAILABLE");
    const room = store.getRoom();
    return room === null ? fail("ROOM_NOT_FOUND") : { ok: true, value: this.#info(room) };
  }

  /** Closes the room: no new connections or messages; every socket closes with 4410. */
  closeRoom(reason?: string): RoomResult<RoomInfo> {
    const store = this.#store;
    if (store === null) return fail("STORAGE_UNAVAILABLE");
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 120)) {
      return fail("INVALID_REQUEST", "reason must be a string of at most 120 characters.");
    }
    const room = store.getRoom();
    if (room === null) return fail("ROOM_NOT_FOUND");
    if (room.status === "closed") return fail("ROOM_CLOSED");
    store.transaction(() => {
      store.closeRoom(Date.now(), reason ?? null);
    });
    this.#closeAllSockets();
    return this.getRoomInfo();
  }

  // ------------------------------------------------------------------ admission

  override fetch(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: errorBody("UPGRADE_REQUIRED") },
        { status: httpStatusFor("UPGRADE_REQUIRED") },
      );
    }
    const store = this.#store;
    if (store === null) return this.#rejectUpgrade(errorBody("STORAGE_UNAVAILABLE"));

    const identity = decodeIdentity(request.headers.get(PARTICIPANT_HEADER));
    if (!identity.ok) return this.#rejectUpgrade(errorBody(identity.code));

    const room = store.getRoom();
    if (room === null) return this.#rejectUpgrade(errorBody("ROOM_NOT_FOUND"));
    if (request.headers.get(ROOM_HEADER) !== room.roomId) {
      return this.#rejectUpgrade(errorBody("INVALID_REQUEST", "Room routing mismatch."));
    }
    if (room.status === "closed") return this.#rejectUpgrade(errorBody("ROOM_CLOSED"));

    this.#reconcileParticipants();
    const previous = store.getParticipant(identity.id);
    if (previous === null && store.countParticipants() >= room.maxParticipants) {
      return this.#rejectUpgrade(errorBody("ROOM_FULL"));
    }

    const now = Date.now();
    const row: ParticipantRow = {
      participantId: identity.id,
      connectionId: crypto.randomUUID(),
      joinedAt: previous?.joinedAt ?? now,
      dataJson: identity.dataJson,
    };
    const participant = this.#toParticipant(row);
    const rejoin = previous !== null;
    const onJoin = this.#def.onJoin;
    const sync = this.#def.sync;
    const pending: { metrics: SyncMetrics | null } = { metrics: null };
    const outcome = this.#mutate(
      { phase: "join", participantId: identity.id },
      () => {
        store.upsertParticipant(row);
      },
      (base) => {
        const ctx: JoinContext<State, Data, Env> = { ...base, participant, rejoin };
        return { ctx, value: onJoin === undefined ? undefined : onJoin(ctx) };
      },
      (_value, { stateVersion, stateJson }) => {
        // Built inside the join transaction, after onJoin, so it shows the committed version
        // (§5.2). A failing joiner view rolls the join back.
        const welcome: WelcomePayload = {
          protocolVersion: PROTOCOL_VERSION,
          roomId: room.roomId,
          participantId: row.participantId,
          connectionId: row.connectionId,
          rejoin,
          stateVersion,
        };
        if (sync === undefined) return encodeStrictJson(eventMessage("dk:welcome", welcome));
        const started = Date.now();
        let frame: string;
        let bytes: number;
        try {
          const viewJson = this.#viewJson(sync, deepFreeze(JSON.parse(stateJson)), row);
          const head = JSON.stringify(welcome);
          frame =
            `{"v":${String(PROTOCOL_VERSION)},"kind":"event","type":"dk:welcome",` +
            `"payload":${head.slice(0, -1)},"state":${viewJson}}}`;
          bytes = checkSyncFrame(frame);
        } catch (error) {
          pending.metrics = singleMetrics("welcome", stateVersion, stateJson, 0, started);
          this.#report(error, { phase: "sync", participantId: row.participantId, stateVersion });
          throw new AbortTransition(errorBody("INTERNAL_ERROR"));
        }
        pending.metrics = singleMetrics("welcome", stateVersion, stateJson, bytes, started);
        return frame;
      },
    );
    if (!outcome.ok) {
      const rejected = this.#rejectUpgrade(outcome.error);
      if (sync !== undefined && pending.metrics !== null) this.#emitMetrics(sync, pending.metrics);
      return rejected;
    }

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [SOCKET_TAG]);
    const attachment: ConnectionAttachmentV1 = {
      v: 1,
      roomId: room.roomId,
      participantId: row.participantId,
      connectionId: row.connectionId,
    };
    server.serializeAttachment(attachment);

    if (previous !== null) {
      for (const socket of this.#socketsFor(previous.participantId, previous.connectionId)) {
        this.#safeClose(socket, CLOSE_CODES.SESSION_REPLACED, "SESSION_REPLACED");
      }
    }
    if (outcome.frame !== null) this.#safeSend(server, outcome.frame);
    this.#flush(outcome.outbox, { joiner: row.participantId });
    if (sync !== undefined && pending.metrics !== null) this.#emitMetrics(sync, pending.metrics);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Admission failures are delivered as a WebSocket close (4000 + HTTP status, reason =
   * error code) because browsers cannot read the status of a failed upgrade (ADR-0015).
   */
  #rejectUpgrade(error: ErrorBody): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    this.#safeSend(server, this.#encodeErrorFrame(null, error, { phase: "join" }));
    this.#safeClose(server, closeCodeFor(error.code), error.code);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ------------------------------------------------------------------ messages

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.#store === null) {
      this.#sendError(ws, null, errorBody("STORAGE_UNAVAILABLE"));
      this.#safeClose(ws, closeCodeFor("STORAGE_UNAVAILABLE"), "STORAGE_UNAVAILABLE");
      return;
    }
    const attachment = parseAttachment(ws.deserializeAttachment());
    if (attachment === null) {
      this.#safeClose(ws, CLOSE_CODES.INTERNAL, "missing connection metadata");
      return;
    }
    if (typeof message !== "string") {
      this.#sendError(ws, null, errorBody("INVALID_MESSAGE", "Binary frames are not supported."));
      return;
    }
    if (utf8Length(message) > this.#def.maxMessageBytes) {
      this.#safeClose(ws, CLOSE_CODES.MESSAGE_TOO_LARGE, "message too large");
      return;
    }
    const parsed = parseClientRequest(message);
    if (!parsed.ok) {
      this.#sendError(ws, parsed.requestId, {
        code: parsed.code,
        message: parsed.message,
        ...(parsed.details === undefined ? {} : { details: parsed.details }),
      });
      return;
    }

    const request = parsed.request;
    // D10: `dk:sync` is rate-limited on arrival, before queueing, from memory only. A
    // rejected request never enters the queue and touches no storage, view or ledger.
    if (request.type === SYNC_REQUEST_TYPE && this.#def.sync !== undefined) {
      const taken = this.#syncRate.take(attachment.participantId, Date.now());
      if (!taken.ok) {
        this.#sendError(ws, request.id, {
          ...errorBody("RATE_LIMITED", "Too many dk:sync requests; retry later."),
          details: { reason: "sync-rate-limited", retryAfterMs: taken.retryAfterMs },
        });
        return;
      }
    }
    // Duplicate detection happens inside the queue link (#processRequest), never on arrival:
    // claiming on arrival would let a queued claim holder wait behind a waiting head.
    const connectionId = attachment.connectionId;
    const previous = this.#chains.get(connectionId) ?? Promise.resolve();
    // Each link waits for its predecessor to *settle*, never for it to succeed, so one
    // failed request cannot cancel the requests queued behind it (B1b). The guarded runner
    // itself never rejects; the catch is defence in depth.
    const current = previous
      .catch(() => undefined)
      .then(() => this.#runRequest(ws, attachment, request));
    this.#chains.set(connectionId, current);
    try {
      await current;
    } finally {
      if (this.#chains.get(connectionId) === current) this.#chains.delete(connectionId);
    }
  }

  /**
   * Runs one request and guarantees it ends with exactly one response, even when an
   * unexpected error (e.g. a storage read failure) escapes the guarded pipeline steps.
   * Any transaction already rolled back on its own; this only answers and reports.
   */
  async #runRequest(
    ws: WebSocket,
    attachment: ConnectionAttachmentV1,
    request: ClientRequest,
  ): Promise<void> {
    const info: { -readonly [K in keyof ErrorInfo]: ErrorInfo[K] } = {
      phase: "payload",
      type: request.type,
      requestId: request.id,
      participantId: attachment.participantId,
    };
    // An object (not a `let`) so the flag set inside `respond` is visible to the type checker.
    const progress = { answered: false };
    const respond = (frame: string): void => {
      progress.answered = true;
      this.#safeSend(ws, frame);
    };
    try {
      await this.#processRequest(attachment, request, info, respond);
    } catch (error) {
      this.#report(error, { ...info });
      if (!progress.answered) {
        respond(this.#encodeErrorFrame(request.id, errorBody("INTERNAL_ERROR"), { ...info }));
      }
    }
  }

  async #processRequest(
    attachment: ConnectionAttachmentV1,
    request: ClientRequest,
    info: { -readonly [K in keyof ErrorInfo]: ErrorInfo[K] },
    respond: (frame: string) => void,
  ): Promise<void> {
    const store = this.#store;
    if (store === null) {
      respond(this.#encodeErrorFrame(request.id, errorBody("STORAGE_UNAVAILABLE"), info));
      return;
    }
    const reply = (error: ErrorBody): void => {
      respond(this.#encodeErrorFrame(request.id, error, info));
    };
    const sync = this.#def.sync;
    if (request.type === SYNC_REQUEST_TYPE && sync !== undefined) {
      this.#answerSync(store, sync, attachment, request, info, respond);
      return;
    }
    // Without `sync`, `dk:sync` is an unknown type here, exactly as before Slice 3.2.
    const definition = this.#def.handlers.get(request.type);
    if (definition === undefined) {
      reply(errorBody("UNKNOWN_MESSAGE_TYPE"));
      return;
    }

    // A. The sender must be the session's current connection (Q8).
    const active = this.#checkActive(store, attachment);
    if (!active.ok) {
      reply(active.error);
      return;
    }
    if (definition.idempotent === false) {
      await this.#execute(store, attachment, request, definition, null, info, respond);
      return;
    }

    // B. Fingerprint of type + raw payload (async; outside every transaction).
    const fingerprint = await requestFingerprint(request.type, request.payload);
    const key = `${attachment.participantId}\u0000${request.id}`;

    // C–D. Claim the id. Only the running head of a connection queue reaches this point, and
    // a request that holds a claim never waits for another one, so waits cannot form a cycle.
    let release: (() => void) | undefined;
    while (release === undefined) {
      const recheck = this.#checkActive(store, attachment);
      if (!recheck.ok) {
        reply(recheck.error);
        return;
      }
      const holder = this.#inFlight.get(key);
      if (holder === undefined) {
        let resolve: () => void = () => undefined;
        const settled = new Promise<void>((done) => {
          resolve = done;
        });
        this.#inFlight.set(key, { fingerprint, settled });
        release = () => {
          this.#inFlight.delete(key);
          resolve();
        };
        continue;
      }
      if (!sameFingerprint(holder.fingerprint, fingerprint)) {
        reply(errorBody("IDEMPOTENCY_CONFLICT"));
        return;
      }
      // The same request is in progress on another connection: wait for it to settle, then
      // re-run every check (this connection may have been replaced meanwhile).
      await holder.settled;
    }

    try {
      // E. Decide against committed SQLite state: replay, conflict, unavailable or limit.
      const decision = this.#ledgerDecision(
        store,
        attachment.participantId,
        request.id,
        fingerprint,
      );
      if (decision.kind === "replay") {
        respond(decision.frame);
        return;
      }
      if (decision.kind === "error") {
        reply(decision.error);
        return;
      }
      await this.#execute(store, attachment, request, definition, fingerprint, info, respond);
    } finally {
      release();
    }
  }

  /** Payload → validate → critical section (state, ledger, response frame) → send. */
  async #execute(
    store: RoomStore,
    attachment: ConnectionAttachmentV1,
    request: ClientRequest,
    definition: InternalMessageHandler<State, Data, Env>,
    fingerprint: Uint8Array | null,
    info: { -readonly [K in keyof ErrorInfo]: ErrorInfo[K] },
    respond: (frame: string) => void,
  ): Promise<void> {
    const reply = (error: ErrorBody): void => {
      respond(this.#encodeErrorFrame(request.id, error, info));
    };
    const precheck = this.#checkActive(store, attachment);
    if (!precheck.ok) {
      reply(precheck.error);
      return;
    }

    let payload: unknown;
    try {
      payload = definition.payload(request.payload);
      if (isThenable(payload)) throw new TypeError("payload parsers must be synchronous.");
    } catch (error) {
      const body =
        error instanceof RoomError
          ? this.#toErrorBody(error, info)
          : errorBody("INVALID_MESSAGE", "Payload failed validation.");
      reply(body);
      return;
    }

    // Asynchronous pre-check on a snapshot; other events may run while it awaits.
    let validated: unknown = undefined;
    if (definition.validate !== undefined) {
      info.phase = "validate";
      try {
        const room = precheck.room;
        const ctx: ValidateContext<State, Data, Env> = {
          room: this.#info(room),
          env: this.env,
          now: Date.now(),
          participants: store.listParticipants().map((row) => this.#toParticipant(row)),
          stateVersion: room.stateVersion,
          state: JSON.parse(room.stateJson) as ValidateContext<State, Data, Env>["state"],
          sender: precheck.sender,
          type: request.type,
          requestId: request.id,
        };
        validated = await definition.validate(ctx, payload);
      } catch (error) {
        reply(this.#toErrorBody(error, { ...info }));
        return;
      }
    }

    // Critical section: synchronous, one transaction, latest state (ADR-0011, ADR-0014).
    info.phase = "handler";
    const retention = this.#def.requestIdRetentionMs;
    const outcome = this.#mutate(
      { ...info },
      () => {
        const recheck = this.#checkActive(store, attachment);
        if (!recheck.ok) throw new AbortTransition(recheck.error);
        if (fingerprint === null) return;
        const decision = this.#ledgerDecision(
          store,
          attachment.participantId,
          request.id,
          fingerprint,
        );
        if (decision.kind === "error") throw new AbortTransition(decision.error);
        if (decision.kind === "replay") {
          throw new AbortTransition(errorBody("INTERNAL_ERROR"), decision.frame);
        }
      },
      (base) => {
        const ctx: HandlerContext<State, Data, Env> = {
          ...base,
          sender: precheck.sender,
          type: request.type,
          requestId: request.id,
        };
        return { ctx, value: definition.handler(ctx, payload, validated) };
      },
      (value, { now, stateVersion }) => {
        // Encoded before commit (B1): a failure here rolls back state and the ledger row.
        let resultJson: string;
        try {
          resultJson = encodeStrictJson(value);
        } catch (error) {
          throw new ResultEncodingError(
            `Handler result is not JSON-serializable: ${describeError(error)}`,
          );
        }
        const frame = successFrame(request.id, resultJson, stateVersion, false);
        const bytes = utf8Length(frame);
        if (bytes > MAX_RESPONSE_FRAME_BYTES) {
          throw new ResultEncodingError(
            `Handler result is too large: ${String(bytes)} bytes exceeds ${String(MAX_RESPONSE_FRAME_BYTES)}.`,
          );
        }
        if (fingerprint !== null) {
          const storable = utf8Length(resultJson) <= MAX_STORED_RESULT_BYTES;
          store.recordRequest(
            {
              participantId: attachment.participantId,
              requestId: request.id,
              now,
              notBefore: now - retention,
              fingerprint,
              result: storable ? resultJson : null,
              resultStatus: storable ? "stored" : "too-large",
              stateVersion,
            },
            MAX_STORED_RESULTS_PER_PARTICIPANT,
          );
        }
        return frame;
      },
    );
    if (!outcome.ok) {
      if (outcome.frame !== undefined) respond(outcome.frame);
      else reply(outcome.error);
      return;
    }
    // No serialization happens after commit: the frame was produced inside the transaction.
    if (outcome.frame !== null) respond(outcome.frame);
    this.#flush(outcome.outbox, { sender: attachment.participantId });
  }

  /**
   * `dk:sync`: the requester's own current snapshot (§6). Read-only and synchronous: no
   * transaction, no ledger, no in-flight claim, no events.
   */
  #answerSync(
    store: RoomStore,
    sync: ResolvedSyncOptions,
    attachment: ConnectionAttachmentV1,
    request: ClientRequest,
    info: { -readonly [K in keyof ErrorInfo]: ErrorInfo[K] },
    respond: (frame: string) => void,
  ): void {
    const reply = (error: ErrorBody): void => {
      respond(this.#encodeErrorFrame(request.id, error, info));
    };
    const active = this.#checkActive(store, attachment);
    if (!active.ok) {
      reply(active.error);
      return;
    }
    if (request.payload !== undefined && request.payload !== null) {
      reply(errorBody("INVALID_MESSAGE", "dk:sync takes no payload (absent or null)."));
      return;
    }
    const { room, row } = active;
    const stateVersion = room.stateVersion;
    info.phase = "sync";
    info.stateVersion = stateVersion;
    const started = Date.now();
    let frame: string;
    let bytes: number;
    try {
      const viewJson = this.#viewJson(sync, deepFreeze(JSON.parse(room.stateJson)), row);
      const resultJson = `{"stateVersion":${String(stateVersion)},"state":${viewJson}}`;
      frame = successFrame(request.id, resultJson, stateVersion, false);
      bytes = checkSyncFrame(frame);
    } catch (error) {
      this.#report(error, { ...info });
      reply(errorBody("INTERNAL_ERROR"));
      this.#emitMetrics(
        sync,
        singleMetrics("sync-request", stateVersion, room.stateJson, 0, started),
      );
      return;
    }
    respond(frame);
    this.#emitMetrics(
      sync,
      singleMetrics("sync-request", stateVersion, room.stateJson, bytes, started),
    );
  }

  /** Room open and the sender still the participant's current connection (Q8). */
  #checkActive(
    store: RoomStore,
    attachment: ConnectionAttachmentV1,
  ):
    | { ok: true; room: RoomRow; row: ParticipantRow; sender: Participant<Data> }
    | { ok: false; error: ErrorBody } {
    const room = store.getRoom();
    if (room === null) return { ok: false, error: errorBody("ROOM_NOT_FOUND") };
    if (room.status === "closed") return { ok: false, error: errorBody("ROOM_CLOSED") };
    const row = store.getParticipant(attachment.participantId);
    if (row?.connectionId !== attachment.connectionId) {
      return {
        ok: false,
        error: errorBody("FORBIDDEN", "This connection is no longer an active participant."),
      };
    }
    return { ok: true, room, row, sender: this.#toParticipant(row) };
  }

  /**
   * Idempotency decision for `(participant, request id, fingerprint)` from committed SQLite
   * state (docs/SLICE_3_1_DESIGN.md §2, §6). Legacy rows are never replayed or re-executed.
   */
  #ledgerDecision(
    store: RoomStore,
    participantId: string,
    requestId: string,
    fingerprint: Uint8Array,
  ): LedgerDecision {
    const notBefore = Date.now() - this.#def.requestIdRetentionMs;
    const row = store.getRequest(participantId, requestId, notBefore);
    if (row !== null) {
      if (row.fingerprint === null) return unavailable("legacy");
      if (!sameFingerprint(row.fingerprint, fingerprint)) {
        return { kind: "error", error: errorBody("IDEMPOTENCY_CONFLICT") };
      }
      if (row.resultStatus === "stored" && row.result !== null && row.stateVersion !== null) {
        return {
          kind: "replay",
          frame: successFrame(requestId, row.result, row.stateVersion, true),
        };
      }
      return unavailable(row.resultStatus === "too-large" ? "result-too-large" : "evicted");
    }
    if (store.countLiveRequests(participantId, notBefore) >= MAX_LIVE_REQUESTS_PER_PARTICIPANT) {
      return {
        kind: "error",
        error: {
          ...errorBody(
            "RATE_LIMITED",
            "Too many recent requests for this participant; retry after older ones expire.",
          ),
          details: { reason: "idempotency-ledger-full" },
        },
      };
    }
    return { kind: "none" };
  }

  // ------------------------------------------------------------------ disconnects

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    // Always reciprocate (ADR-0012, PLATFORM_SPIKE F3).
    const reciprocable =
      code >= 1000 &&
      code <= 4999 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006 &&
      code !== 1015;
    if (reciprocable) this.#safeClose(ws, code, reason);
    else this.#safeClose(ws);
    this.#handleDisconnect(ws);
  }

  override webSocketError(ws: WebSocket): void {
    this.#handleDisconnect(ws);
  }

  #handleDisconnect(ws: WebSocket): void {
    const store = this.#store;
    if (store === null) return;
    const attachment = parseAttachment(ws.deserializeAttachment());
    if (attachment === null) return;
    const row = store.getParticipant(attachment.participantId);
    if (row?.connectionId !== attachment.connectionId) return;
    this.#leave(store, row, "disconnected");
  }

  /** Removes participants whose connection no longer exists (abrupt drops skip webSocketClose). */
  #reconcileParticipants(): void {
    const store = this.#store;
    if (store === null) return;
    const room = store.getRoom();
    if (room?.status !== "open") return;
    const live = new Set<string>();
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      const attachment = parseAttachment(socket.deserializeAttachment());
      if (attachment !== null) live.add(attachment.connectionId);
    }
    for (const row of store.listParticipants()) {
      if (!live.has(row.connectionId)) this.#leave(store, row, "stale");
    }
  }

  #leave(store: RoomStore, row: ParticipantRow, reason: "disconnected" | "stale"): void {
    const participant = this.#toParticipant(row);
    const onLeave = this.#def.onLeave;
    const outcome = this.#mutate(
      { phase: "leave", participantId: row.participantId },
      () => {
        store.deleteParticipant(row.participantId, row.connectionId);
      },
      (base) => {
        const ctx: LeaveContext<State, Data, Env> = { ...base, participant, reason };
        return { ctx, value: onLeave === undefined ? undefined : onLeave(ctx) };
      },
    );
    if (outcome.ok) {
      this.#flush(outcome.outbox);
    } else {
      // The participant must still leave even if the application hook failed.
      store.transaction(() => store.deleteParticipant(row.participantId, row.connectionId));
    }
  }

  // ------------------------------------------------------------------ transitions

  /**
   * Runs one synchronous state transition in a single storage transaction:
   * `before` (guards / writes) → hook on a draft of the latest state → persist state →
   * `after` (writes) → optional room close. Throws inside roll everything back, and the
   * queued outbox is discarded. Never throws.
   */
  #mutate(
    info: ErrorInfo,
    before: () => void,
    run: (base: MutationContext<State, Data, Env>) => {
      ctx: MutationContext<State, Data, Env>;
      value: unknown;
    },
    finish?: (
      value: unknown,
      commit: { now: number; stateVersion: number; stateJson: string },
    ) => string | null,
  ): MutationOutcome<unknown> {
    const store = this.#store;
    if (store === null) return { ok: false, error: errorBody("STORAGE_UNAVAILABLE") };
    const outbox: Outbox = { messages: [], close: null, recipients: new Map(), sync: null };
    let frame: string | null = null;
    try {
      const value = store.transaction(() => {
        before();
        const room = store.getRoom();
        if (room === null) throw new AbortTransition(errorBody("ROOM_NOT_FOUND"));
        const now = Date.now();
        const base: MutationContext<State, Data, Env> = {
          room: this.#info(room),
          env: this.env,
          now,
          participants: store.listParticipants().map((row) => this.#toParticipant(row)),
          stateVersion: room.stateVersion,
          state: JSON.parse(room.stateJson) as State,
          broadcast: (type: string, payload?: unknown, options?: BroadcastOptions) => {
            outbox.messages.push({
              to: null,
              exclude: new Set(options?.exclude ?? []),
              text: encodeEvent(type, payload),
            });
          },
          sendTo: (participantId: string, type: string, payload?: unknown) => {
            outbox.messages.push({
              to: participantId,
              exclude: new Set(),
              text: encodeEvent(type, payload),
            });
          },
          closeRoom: (reason?: string) => {
            outbox.close = { reason: reason?.slice(0, MAX_CLOSE_REASON_LENGTH) ?? null };
          },
        };
        const { ctx, value } = run(base);
        if (isThenable(value)) {
          Promise.resolve(value).catch(() => undefined);
          throw new TypeError(
            "Room hooks and handlers must be synchronous; move async work to `validate`.",
          );
        }
        const nextJson: unknown = JSON.stringify(ctx.state);
        if (typeof nextJson !== "string") throw new TypeError("Room state must be JSON.");
        // Any transition that leaves the state above the limit rolls back (§8.2–8.3).
        this.#checkStateSize(nextJson);
        let stateVersion = room.stateVersion;
        if (nextJson !== room.stateJson) {
          stateVersion += 1;
          store.writeState(nextJson, stateVersion);
          if (this.#def.sync !== undefined) outbox.sync = { stateJson: nextJson, stateVersion };
        }
        // Encode (and record) whatever is sent for this result *before* commit, so an
        // unencodable or oversized result rolls the whole transition back (B1).
        if (finish !== undefined) frame = finish(value, { now, stateVersion, stateJson: nextJson });
        if (outbox.messages.length > 0 || outbox.sync !== null) {
          outbox.recipients = new Map(
            store.listParticipants().map((row) => [row.participantId, row]),
          );
        }
        if (outbox.close !== null) store.closeRoom(now, outbox.close.reason);
        return value;
      });
      return { ok: true, value, outbox, frame };
    } catch (error) {
      if (error instanceof AbortTransition && error.frame !== null) {
        return { ok: false, error: error.body, frame: error.frame };
      }
      return { ok: false, error: this.#toErrorBody(error, info) };
    }
  }

  /**
   * Sends a committed transition's frames, then performs a requested room close. Runs in
   * the same synchronous turn as the commit. Recipient-major: each recipient gets its
   * sync-status frame (`dk:state` or `dk:sync-error`) first, then its events (§7).
   */
  #flush(outbox: Outbox, options: FlushOptions = {}): void {
    const sync = this.#def.sync;
    const snapshot = sync === undefined ? null : outbox.sync;
    if (outbox.messages.length > 0 || snapshot !== null) {
      const current = outbox.recipients;
      let fanOut: SnapshotFanOut | null = null;
      if (sync !== undefined && snapshot !== null) {
        const rows = [...current.values()].filter((row) => row.participantId !== options.joiner);
        fanOut = this.#buildSnapshots(sync, snapshot, rows, options.sender);
      }
      const sockets = this.ctx.getWebSockets(SOCKET_TAG).flatMap((socket) => {
        const attachment = parseAttachment(socket.deserializeAttachment());
        return attachment !== null &&
          current.get(attachment.participantId)?.connectionId === attachment.connectionId
          ? [{ socket, participantId: attachment.participantId }]
          : [];
      });
      for (const { socket, participantId } of sockets) {
        const syncFrame = fanOut?.frames.get(participantId);
        if (syncFrame !== undefined) this.#safeSend(socket, syncFrame);
        for (const message of outbox.messages) {
          if (message.to !== null && message.to !== participantId) continue;
          if (message.exclude.has(participantId)) continue;
          this.#safeSend(socket, message.text);
        }
      }
      // After every frame is sent, so metrics can never delay or reorder delivery.
      if (sync !== undefined && fanOut !== null) this.#emitMetrics(sync, fanOut.metrics);
    }
    if (outbox.close !== null) this.#closeAllSockets();
  }

  // ------------------------------------------------------------------ state sync

  /**
   * Post-commit snapshot fan-out (§4.4, §8.5). Parses and deep-freezes the committed state
   * once, then builds one frame per recipient in a fixed order (sender first, then
   * `participantId` ascending). Each recipient has its own `try/catch`. The cumulative byte
   * budget is checked after each frame is serialized; the frame that would overflow it is
   * discarded, and no further view is called. Never throws and never rolls anything back.
   */
  #buildSnapshots(
    sync: ResolvedSyncOptions,
    snapshot: { readonly stateJson: string; readonly stateVersion: number },
    rows: readonly ParticipantRow[],
    sender: string | undefined,
  ): SnapshotFanOut {
    const started = Date.now();
    const { stateVersion } = snapshot;
    const ordered = [...rows].sort((a, b) => compareIds(a.participantId, b.participantId));
    const senderIndex = ordered.findIndex((row) => row.participantId === sender);
    if (senderIndex > 0) ordered.unshift(...ordered.splice(senderIndex, 1));

    const frames = new Map<string, string>();
    const state: unknown = deepFreeze(JSON.parse(snapshot.stateJson));
    let used = 0;
    let exhausted = false;
    let viewsComputed = 0;
    let viewFailures = 0;
    let skippedByBudget = 0;
    let frameBytesMax = 0;
    for (const row of ordered) {
      const participantId = row.participantId;
      if (exhausted) {
        frames.set(participantId, syncErrorFrame(stateVersion, "fanout-budget"));
        skippedByBudget += 1;
        continue;
      }
      let frame: string;
      let bytes: number;
      try {
        viewsComputed += 1;
        frame = stateFrame(stateVersion, this.#viewJson(sync, state, row));
        bytes = checkSyncFrame(frame);
      } catch (error) {
        viewFailures += 1;
        frames.set(participantId, syncErrorFrame(stateVersion, "view-failed"));
        this.#report(error, { phase: "sync", participantId, stateVersion });
        continue;
      }
      if (used + bytes <= MAX_SYNC_FANOUT_BYTES) {
        frames.set(participantId, frame);
        used += bytes;
        frameBytesMax = Math.max(frameBytesMax, bytes);
      } else {
        // Discard the overflowing frame: the total sent never exceeds the budget.
        exhausted = true;
        frames.set(participantId, syncErrorFrame(stateVersion, "fanout-budget"));
        skippedByBudget += 1;
      }
    }
    if (exhausted) {
      this.#report(
        new RangeError(
          `Sync fan-out budget of ${String(MAX_SYNC_FANOUT_BYTES)} bytes exhausted at state ` +
            `version ${String(stateVersion)}: ${String(skippedByBudget)} of ` +
            `${String(ordered.length)} recipients got dk:sync-error.`,
        ),
        { phase: "sync", stateVersion },
      );
    }
    return {
      frames,
      metrics: {
        trigger: "commit",
        stateVersion,
        stateBytes: utf8Length(snapshot.stateJson),
        recipients: ordered.length,
        viewsComputed,
        viewFailures,
        skippedByBudget,
        frameBytesTotal: used,
        frameBytesMax,
        elapsedMs: Date.now() - started,
      },
    };
  }

  /**
   * Calls `view` for one participant with a frozen `{ id, data }` (a fresh parse of its
   * stored data) and strictly encodes the result. Throws on any failure (§9.1).
   */
  #viewJson(
    sync: ResolvedSyncOptions,
    state: unknown,
    row: Pick<ParticipantRow, "participantId" | "dataJson">,
  ): string {
    const data: unknown = deepFreeze(JSON.parse(row.dataJson));
    const participant = Object.freeze({ id: row.participantId, data });
    const view = sync.view(state, participant);
    if (isThenable(view)) {
      Promise.resolve(view).catch(() => undefined);
      throw new TypeError("sync.view must be synchronous.");
    }
    return encodeStrictJson(view);
  }

  #emitMetrics(sync: ResolvedSyncOptions, metrics: SyncMetrics): void {
    if (sync.onMetrics === undefined) return;
    try {
      sync.onMetrics(metrics);
    } catch (error) {
      this.#report(error, { phase: "sync", stateVersion: metrics.stateVersion });
    }
  }

  #checkStateSize(stateJson: string): void {
    const max = this.#def.maxStateBytes;
    // UTF-8 needs at most 3 bytes per UTF-16 code unit: skip encoding when it cannot exceed.
    if (stateJson.length * 3 <= max) return;
    const bytes = utf8Length(stateJson);
    if (bytes > max) {
      throw new RangeError(
        `Room state is ${String(bytes)} bytes; it exceeds maxStateBytes (${String(max)}).`,
      );
    }
  }

  // ------------------------------------------------------------------ helpers

  #closeAllSockets(): void {
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      this.#safeClose(socket, closeCodeFor("ROOM_CLOSED"), "ROOM_CLOSED");
    }
  }

  *#socketsFor(participantId: string, connectionId: string): Generator<WebSocket> {
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      const attachment = parseAttachment(socket.deserializeAttachment());
      if (attachment?.participantId === participantId && attachment.connectionId === connectionId) {
        yield socket;
      }
    }
  }

  #info(room: RoomRow): RoomInfo {
    return {
      id: room.roomId,
      status: room.status,
      createdAt: room.createdAt,
      closedAt: room.closedAt,
      closeReason: room.closeReason,
      maxParticipants: room.maxParticipants,
      metadata:
        room.metadataJson === null ? null : (JSON.parse(room.metadataJson) as FlatJsonObject),
      participantCount: this.#store?.countParticipants() ?? 0,
      stateVersion: room.stateVersion,
    };
  }

  #toParticipant(row: ParticipantRow): Participant<Data> {
    return {
      id: row.participantId,
      connectionId: row.connectionId,
      joinedAt: row.joinedAt,
      data: JSON.parse(row.dataJson) as Data,
    };
  }

  #toErrorBody(error: unknown, info: ErrorInfo): ErrorBody {
    if (error instanceof AbortTransition) return error.body;
    if (error instanceof RoomError) {
      return {
        code: error.code,
        message: error.message,
        ...(error.details === undefined ? {} : { details: error.details }),
      };
    }
    this.#report(error, info);
    return errorBody("INTERNAL_ERROR");
  }

  #report(error: unknown, info: ErrorInfo): void {
    try {
      this.#def.onError(error, info);
    } catch {
      // An error reporter must never break the room.
    }
  }

  #sendError(
    ws: WebSocket,
    requestId: string | null,
    error: ErrorBody,
    info: ErrorInfo = { phase: "payload" },
  ): void {
    this.#safeSend(ws, this.#encodeErrorFrame(requestId, error, info));
  }

  /**
   * Encodes an error response. Application-supplied `RoomError` details may be unencodable;
   * then the client gets a plain `INTERNAL_ERROR` and the problem goes to `onError`.
   */
  #encodeErrorFrame(requestId: string | null, error: ErrorBody, info: ErrorInfo): string {
    try {
      return encodeStrictJson(errorResponse(requestId, error));
    } catch (encodingError) {
      this.#report(
        new TypeError(
          `Error response for code ${error.code} could not be encoded: ${describeError(encodingError)}`,
        ),
        info,
      );
      return encodeStrictJson(errorResponse(requestId, errorBody("INTERNAL_ERROR")));
    }
  }

  #safeSend(ws: WebSocket, text: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(text);
    } catch {
      // The peer went away between the readyState check and send.
    }
  }

  #safeClose(ws: WebSocket, code?: number, reason?: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Success response frame from an already strictly-encoded result. Built by concatenation so
 * the stored result text is replayed byte-for-byte; key order matches `SuccessResponse`.
 */
function successFrame(
  requestId: string,
  resultJson: string,
  stateVersion: number,
  replayed: boolean,
): string {
  return (
    `{"v":${String(PROTOCOL_VERSION)},"kind":"response","id":${JSON.stringify(requestId)},` +
    `"ok":true,"result":${resultJson},"stateVersion":${String(stateVersion)}` +
    `${replayed ? ',"replayed":true' : ""}}`
  );
}

function unavailable(reason: "legacy" | "evicted" | "result-too-large"): LedgerDecision {
  return {
    kind: "error",
    error: { ...errorBody("REQUEST_RESULT_UNAVAILABLE"), details: { reason } },
  };
}

function encodeEvent(type: string, payload: unknown): string {
  if (!MESSAGE_TYPE_PATTERN.test(type) || type.startsWith(RESERVED_TYPE_PREFIX)) {
    throw new TypeError(
      `Invalid event type ${JSON.stringify(type)}: must match ${MESSAGE_TYPE_PATTERN.source} and not start with "${RESERVED_TYPE_PREFIX}".`,
    );
  }
  return JSON.stringify(eventMessage(type, payload));
}

/** UTF-16 code-unit order (plain JavaScript string comparison), as documented in §8.5. */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `dk:state` frame by concatenation, so the view JSON is sent byte-for-byte. */
function stateFrame(stateVersion: number, viewJson: string): string {
  return (
    `{"v":${String(PROTOCOL_VERSION)},"kind":"event","type":"dk:state",` +
    `"payload":{"stateVersion":${String(stateVersion)},"state":${viewJson}}}`
  );
}

function syncErrorFrame(stateVersion: number, reason: SyncErrorPayload["reason"]): string {
  const payload: SyncErrorPayload = { stateVersion, code: "INTERNAL_ERROR", reason };
  return JSON.stringify(eventMessage("dk:sync-error", payload));
}

/** Returns the frame's UTF-8 size, or throws if it exceeds `MAX_SYNC_FRAME_BYTES`. */
function checkSyncFrame(frame: string): number {
  const bytes = utf8Length(frame);
  if (bytes > MAX_SYNC_FRAME_BYTES) {
    throw new RangeError(
      `Sync frame is ${String(bytes)} bytes; it exceeds ${String(MAX_SYNC_FRAME_BYTES)}.`,
    );
  }
  return bytes;
}

/** Metrics for a single-recipient fan-out (`welcome`, `sync-request`); 0 bytes = failed. */
function singleMetrics(
  trigger: "welcome" | "sync-request",
  stateVersion: number,
  stateJson: string,
  frameBytes: number,
  started: number,
): SyncMetrics {
  return {
    trigger,
    stateVersion,
    stateBytes: utf8Length(stateJson),
    recipients: 1,
    viewsComputed: 1,
    viewFailures: frameBytes === 0 ? 1 : 0,
    skippedByBudget: 0,
    frameBytesTotal: frameBytes,
    frameBytesMax: frameBytes,
    elapsedMs: Date.now() - started,
  };
}
