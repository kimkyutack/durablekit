import { DurableObject } from "cloudflare:workers";

import { RoomError } from "../core/room-error.js";
import {
  HANDSHAKE_CLOSE_REASONS,
  HELLO_TIMEOUT_MS,
  LEAVE_MESSAGE_TYPE,
  MAX_HELLO_BYTES,
  PING_FRAME,
  PING_MESSAGE_TYPE,
  PONG_FRAME,
  PONG_MESSAGE_TYPE,
  MAX_SYNC_FRAME_BYTES,
  MESSAGE_TYPE_PATTERN,
  RESUME_TOKEN_PATTERN,
  REQUEST_ID_PATTERN,
  RESERVED_TYPE_PREFIX,
  SYNC_REQUEST_TYPE,
  errorResponse,
  eventMessage,
  PROTOCOL_VERSION,
  parseClientFrame,
  parseHello,
  type ClientRequest,
  type ErrorBody,
  type FlatJsonObject,
  type ResumeInfo,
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
  DisconnectContext,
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
import {
  AdmissionAccounting,
  LEAVE_SLOT_COST,
  type AdmissionRecord,
  type ValidateHold,
} from "./admission.js";
import { deepFreeze } from "./deep-freeze.js";
import { requestFingerprint, sameFingerprint } from "./fingerprint.js";
import { SCAN_TRIGGER_BYTES, VALUE_LIMIT, admissionCost, scanExceeds } from "./ingress.js";
import { IngressLimiter } from "./ingress-limiter.js";
import {
  INTERNAL_TEST_HOOKS,
  internalTestHooksEnabled,
  type IdleView,
  type InternalTestHooks,
  type ScanExceeds,
} from "./internal-test-hooks.js";
import { generateResumeToken, hashResumeToken, sameTokenHash } from "./resume-token.js";
import { openRoomStore, type ParticipantRow, type RoomRow, type RoomStore } from "./room-store.js";
import { SyncRateLimiter } from "./sync-rate.js";
import {
  PARTICIPANT_ROW_BYTES,
  SNAPSHOT_BUDGET_FACTOR,
  SnapshotTable,
  utf8ByteLength,
  type SnapshotLease,
} from "./validate-snapshots.js";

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
/** Tag of sockets accepted only to deliver an admission error (never participants). */
const REJECTED_SOCKET_TAG = "dk-rejected";
/** Most sockets per room that may wait for `dk:hello` at once (D26). */
export const MAX_PENDING_CONNECTIONS = 64;
/** Delay before a failed lifecycle write is repaired by the alarm (D3, D28). */
const REPAIR_DELAY_MS = 1000;
/** `setAlarm` retry back-off (D28): 6 attempts, then wait for the next event. */
const ALARM_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16_000, 32_000] as const;
/** Upper bound of the back-off after failed alarm runs. */
const MAX_ALARM_BACKOFF_MS = 32_000;
/** Runtime self-check (D21): a grace period overdue by this much without an alarm run is reported. */
const ALARM_OVERDUE_REPORT_MS = 60_000;
/** Close reason of every 4429 close (Slice 4.1 §10.2). */
const RATE_LIMITED_CLOSE_REASON = "RATE_LIMITED";
/** Frames of at most this many bytes are read for `id`/`type` when no token is left (§4.2). */
const REJECTION_PEEK_BYTES = 4096;
/** Slice 4.2b (ADR-0027, Q-12): sockets transitioned or stamped per idle sweep. */
const IDLE_SWEEP_BATCH = 256;
/** Q-12: a sweep that hit the batch limit is continued this much later, never at once. */
const IDLE_SWEEP_CONTINUE_MS = 1000;
/** A `seenAt` further in the future than this is unusable: treated as missing and re-stamped. */
const SEEN_AT_FUTURE_SLACK_MS = 1000;
/** Close reason of the 4408 idle close (Q-4). */
const IDLE_CLOSE_REASON = "IDLE_TIMEOUT";
/** An eligible `dk:leave` is a string frame of at most this many bytes (§4.4). */
const LEAVE_FRAME_BYTES = 1024;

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
  /** 0 = single-phase admission, no tokens; > 0 = handshake and grace period (Slice 3.3). */
  readonly reconnectGraceMs: number;
  readonly maxStateBytes: number;
  /** Deadline for one `validate` run, 100 – 60 000 ms (Slice 4.2 §4.7). */
  readonly validateTimeoutMs: number;
  /** Slice 4.2b: 0 = off, else 30 000 – 3 600 000 (grace > 0 guaranteed by defineRoom). */
  readonly idleTimeoutMs: number;
  readonly sync: ResolvedSyncOptions | undefined;
  /** Per-participant ingress token bucket (Slice 4.1 §9), validated. */
  readonly rateLimit: { readonly messagesPerSecond: number; readonly burst: number };
  readonly onJoin: ((ctx: JoinContext<State, Data, Env>) => unknown) | undefined;
  readonly onLeave: ((ctx: LeaveContext<State, Data, Env>) => unknown) | undefined;
  readonly onDisconnect: ((ctx: DisconnectContext<State, Data, Env>) => unknown) | undefined;
  readonly onError: (error: unknown, info: ErrorInfo) => void;
  readonly handlers: ReadonlyMap<string, InternalMessageHandler<State, Data, Env>>;
}

/** An admitted connection (attachment v2 `active`, or any v1 attachment). */
interface ActiveAttachment {
  readonly phase: "active";
  readonly roomId: string;
  readonly participantId: string;
  readonly connectionId: string;
  /** Slice 4.2b: last counted frame (throttled), or `null` when absent or not a finite number. */
  readonly seenAt: number | null;
}

/**
 * A connection waiting for `dk:hello` (grace > 0). Holds the Worker-authenticated identity
 * so the handshake survives hibernation; nothing about it is in SQLite (D26).
 */
interface PendingAttachment {
  readonly phase: "pending";
  readonly roomId: string;
  readonly participantId: string;
  readonly connectionId: string;
  readonly dataJson: string;
  readonly helloDeadline: number;
}

/**
 * A connection the SDK decided to close for sustained rate-limit violations (Slice 4.1,
 * attachment v3, §7.6, D-2). Frames on it are discarded; the close is attempted again.
 */
interface ClosingAttachment {
  readonly phase: "closing";
  readonly roomId: string;
  readonly participantId: string;
  readonly connectionId: string;
  /** Slice 4.2b: copied from the active attachment at the 4429 decision; never refreshed. */
  readonly seenAt: number | null;
}

type ConnectionAttachment = ActiveAttachment | PendingAttachment | ClosingAttachment;

/** The shared lifecycle classification of one `connected` row (ADR-0027 amendment, Q-R1). */
type ConnectionVerdict =
  | { readonly kind: "stale"; readonly row: ParticipantRow }
  | { readonly kind: "closing"; readonly row: ParticipantRow; readonly socket: WebSocket }
  | {
      readonly kind: "active";
      readonly row: ParticipantRow;
      readonly socket: WebSocket;
      readonly attachment: ActiveAttachment;
      /** Usable `seenAt` (idle only). */
      readonly seenAt: number | null;
      /** Idle deadline, or `null` when the idle timeout does not apply to this socket. */
      readonly deadline: number | null;
    };

/** A socket accepted by the idle eligibility predicate, with its deadline (Slice 4.2b §4.3). */
interface IdleCandidate {
  readonly socket: WebSocket;
  readonly attachment: ActiveAttachment;
  readonly row: ParticipantRow;
  /** Usable `seenAt`, or `null` (the socket is stamped, never closed). */
  readonly seenAt: number | null;
  readonly deadline: number;
}

function activeAttachment(
  roomId: string,
  participantId: string,
  connectionId: string,
  seenAt: number | null = null,
): Record<string, unknown> {
  // Slice 4.2b: `seenAt` is optional on the same version; older parsers ignore it.
  return {
    v: 2,
    phase: "active",
    roomId,
    participantId,
    connectionId,
    ...(seenAt === null ? {} : { seenAt }),
  };
}

/** The v3 attachment keeps the socket's `seenAt` (Slice 4.2b, Q-13): never dropped. */
function closingAttachment(
  roomId: string,
  participantId: string,
  connectionId: string,
  seenAt: number | null,
): Record<string, unknown> {
  return {
    v: 3,
    phase: "closing",
    roomId,
    participantId,
    connectionId,
    reason: "rate-limit",
    ...(seenAt === null ? {} : { seenAt }),
  };
}

/**
 * Accepts exactly: v1, v2 `active`, v2 `pending` and v3 `closing` with reason `rate-limit`.
 * Anything else is `null`, which closes the socket with 1011 (fail closed, §7.6).
 */
function parseAttachment(value: unknown): ConnectionAttachment | null {
  if (typeof value !== "object" || value === null) return null;
  const a = value as Record<string, unknown>;
  if (
    typeof a.roomId !== "string" ||
    typeof a.participantId !== "string" ||
    typeof a.connectionId !== "string"
  ) {
    return null;
  }
  const ids = { roomId: a.roomId, participantId: a.participantId, connectionId: a.connectionId };
  const seenAt = typeof a.seenAt === "number" && Number.isFinite(a.seenAt) ? a.seenAt : null;
  // v1 attachments were written by code before Slice 3.3: always admitted connections.
  if (a.v === 1 || (a.v === 2 && a.phase === "active")) return { phase: "active", ...ids, seenAt };
  if (
    a.v === 2 &&
    a.phase === "pending" &&
    typeof a.dataJson === "string" &&
    typeof a.helloDeadline === "number"
  ) {
    return { phase: "pending", ...ids, dataJson: a.dataJson, helloDeadline: a.helloDeadline };
  }
  if (a.v === 3 && a.phase === "closing" && a.reason === "rate-limit") {
    return { phase: "closing", ...ids, seenAt };
  }
  return null;
}

/** The socket's attachment; a throwing `deserializeAttachment` counts as damaged (`null`). */
function readAttachment(socket: WebSocket): ConnectionAttachment | null {
  let value: unknown;
  try {
    value = socket.deserializeAttachment();
  } catch {
    return null;
  }
  return parseAttachment(value);
}

function parseActive(socket: WebSocket): ActiveAttachment | null {
  const attachment = readAttachment(socket);
  return attachment?.phase === "active" ? attachment : null;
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

/**
 * Reported to `onError` once when a `validate` passes its deadline (Slice 4.2 §4.7). Not
 * exported; identify it by `name === "ValidateTimeoutError"`.
 */
class ValidateTimeoutError extends Error {
  override readonly name = "ValidateTimeoutError";
}

/** Shared, frozen participant list of one participant revision (Slice 4.2 §4.8.13). */
interface ParticipantSnapshot<Data> {
  readonly list: readonly Participant<Data>[];
  readonly byId: ReadonlyMap<string, Participant<Data>>;
}

/** A lifecycle fence that found nothing to do (no-op, no hook). */
const FENCED: ErrorBody = { code: "FORBIDDEN", message: "The transition no longer applies." };

type LedgerDecision =
  | { readonly kind: "none" }
  | { readonly kind: "replay"; readonly frame: string }
  | { readonly kind: "error"; readonly error: ErrorBody };

interface InFlightClaim {
  readonly fingerprint: Uint8Array;
  /** The holder's connection: a waiter takes over a claim of a non-current connection (D11). */
  readonly connectionId: string;
  /** Identity of this claim, so a superseded holder's release cannot remove its successor. */
  readonly token: symbol;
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

type LifecycleResult =
  | { readonly ok: true; readonly outbox: Outbox | null; readonly frame: string | null }
  | { readonly ok: false; readonly error: ErrorBody };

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

/** A frame admitted to a connection queue together with its admission record (§5.7). */
interface AdmittedLink {
  readonly request: ClientRequest;
  readonly record: AdmissionRecord;
}

/**
 * The admission record of one queue link. The link's `finally` returns the record unless a
 * `validate` deadline handed it to the orphan (`handedOff`), whose settlement returns it
 * (Slice 4.2 §4.3, §4.8.12).
 */
interface QueueLink {
  readonly record: AdmissionRecord;
  handedOff: boolean;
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
  /** Per-participant ingress bucket and violation counter (Slice 4.1 §7.3), memory only. */
  readonly #limiter: IngressLimiter;
  /** Admission accounting of queued links (Slice 4.1 §5); created on first use. */
  #admission: AdmissionAccounting | null = null;
  /** Frozen state snapshots pinned by outstanding validates, by store and version (Q-A10). */
  readonly #stateSnapshots = new SnapshotTable<unknown>();
  /** Frozen participant lists pinned by outstanding validates, by store and revision (Q-A11). */
  readonly #participantSnapshots = new SnapshotTable<ParticipantSnapshot<Data>>();
  /**
   * Connections the SDK decided to close for sustained violations (I1). Backed by the v3
   * attachment, which restores the mark after hibernation (§7.6).
   */
  readonly #closing = new Set<string>();
  /** Closed connections whose mark is dropped once their queue has drained. */
  readonly #closingDrain = new Set<string>();
  /** Test-only replacement of the pre-parse scanner (T8); `null` in production. */
  #scanOverride: ScanExceeds | null = null;
  /** Pending connections whose `dk:hello` arrived in time and is being decided (D30). */
  readonly #deciding = new Set<string>();
  /** Per pending connection: the handshake-timeout backstop timer (D26). */
  readonly #handshakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Serializes alarm recomputation; each step reads the wanted time when it runs (D20). */
  #alarmChain: Promise<void> = Promise.resolve();
  /** The alarm time last written (`null` = deleted), or `undefined` when unknown. */
  #alarmWritten: number | null | undefined = undefined;
  /** `setAlarm` retry state (D28). */
  #alarmRetries = 0;
  #alarmRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive alarm runs that failed; delays the next run (no tight loop on bad storage). */
  #alarmFailures = 0;
  #alarmFloor: number | null = null;
  /** Earliest wanted repair run after a failed lifecycle write; an optimization only (D28). */
  #repairAt: number | null = null;
  /** Runtime self-check of alarm dispatch (D21). */
  #alarmHandlerRan = false;
  #alarmOverdueReported = false;
  /** Slice 4.2b: last counted frame per connection id (memory only; `seenAt` lags by ≤ W). */
  readonly #memSeenAt = new Map<string, number>();
  /** Earliest time the idle term may fire again (batch continuation or failure back-off). */
  #idleNotBefore: number | null = null;
  /** Q-10 gate: no lazy idle sweep before this time. A fresh instance sweeps on its first event. */
  #idleLazyAt = Number.NEGATIVE_INFINITY;
  /** Deadline base for a socket whose `seenAt` could not be written (§7.3 rule 3). */
  readonly #instanceStart = Date.now();
  /** Per-sweep cap (Q-12); changed only through the internal test hooks. */
  #idleBatch = IDLE_SWEEP_BATCH;
  readonly #idleStats = { attachmentWrites: 0, stamps: 0, sweeps: 0, transitions: 0 };

  constructor(
    ctx: DurableObjectState,
    env: Env,
    definition: ResolvedRoomDefinition<State, Data, Env>,
  ) {
    super(ctx, env);
    this.#def = definition;
    this.#limiter = new IngressLimiter(
      definition.rateLimit.messagesPerSecond,
      definition.rateLimit.burst,
    );
    if (internalTestHooksEnabled(env)) {
      Object.defineProperty(this, INTERNAL_TEST_HOOKS, {
        value: this.#testHooks(),
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
    // D21: the SDK owns alarm(). An own, non-writable, non-configurable property is found
    // before any subclass prototype method, so an override cannot take the slot.
    Object.defineProperty(this, "alarm", {
      value: (): Promise<void> => this.#runAlarm(),
      writable: false,
      configurable: false,
      enumerable: false,
    });
    for (
      let proto: unknown = Object.getPrototypeOf(this);
      proto !== null && proto !== RoomDurableObject.prototype;
      proto = Object.getPrototypeOf(proto)
    ) {
      if (Object.prototype.hasOwnProperty.call(proto, "alarm")) {
        this.#report(
          new TypeError("alarm() is owned by DurableKit; the subclass override is ignored."),
          { phase: "startup" },
        );
        break;
      }
    }
    const opened = openRoomStore(ctx.storage);
    if (opened.ok) {
      this.#store = opened.store;
      try {
        this.#reconcileParticipants();
        this.#closeTimedOutHandshakes(Date.now());
        // Slice 4.2b §7.3: sockets without a usable `seenAt` are stamped, never closed.
        this.#stampUnseen(Date.now());
      } catch (error) {
        this.#report(error, { phase: "startup" });
      }
      this.#scheduleAlarm();
    } else {
      this.#store = null;
      this.#report(new Error(opened.reason), { phase: "startup" });
    }
  }

  /** Owned by DurableKit (D21); replaced per instance by the constructor. Never throws. */
  override alarm(): Promise<void> {
    return this.#runAlarm();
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
    // D28: the info paths observe seats, so they repair stale rows first (guarded).
    this.#tryReconcile();
    this.#lazyIdleSweep();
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
    this.#scheduleAlarm();
    return this.getRoomInfo();
  }

  // ------------------------------------------------------------------ admission

  /**
   * WebSocket admission. Never throws to the Worker (D2): an unexpected failure is reported
   * (`phase: "join"`) and the client gets an `INTERNAL_ERROR` frame and close 4500.
   */
  override fetch(request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: errorBody("UPGRADE_REQUIRED") },
        { status: httpStatusFor("UPGRADE_REQUIRED") },
      );
    }
    const pair: { client: WebSocket | null; server: WebSocket | null } = {
      client: null,
      server: null,
    };
    try {
      return this.#admit(request, pair);
    } catch (error) {
      this.#report(error, { phase: "join" });
      try {
        if (pair.server !== null) {
          return this.#rejectAccepted(pair.client, pair.server, errorBody("INTERNAL_ERROR"));
        }
        return this.#rejectUpgrade(errorBody("INTERNAL_ERROR"));
      } catch {
        return Response.json(
          { error: errorBody("INTERNAL_ERROR") },
          { status: httpStatusFor("INTERNAL_ERROR") },
        );
      }
    }
  }

  #admit(request: Request, pair: { client: WebSocket | null; server: WebSocket | null }): Response {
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

    if (this.#def.reconnectGraceMs > 0) {
      // Two-phase admission (§3.5): nothing is written until `dk:hello` is decided.
      if (this.#pendingSockets().length >= MAX_PENDING_CONNECTIONS) {
        return this.#rejectUpgrade({
          ...errorBody("RATE_LIMITED", "Too many connections are waiting for dk:hello."),
          details: { reason: "handshake-pending-limit" },
        });
      }
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, [SOCKET_TAG]);
      pair.client = client;
      pair.server = server;
      const connectionId = crypto.randomUUID();
      server.serializeAttachment({
        v: 2,
        phase: "pending",
        roomId: room.roomId,
        participantId: identity.id,
        connectionId,
        dataJson: identity.dataJson,
        helloDeadline: Date.now() + HELLO_TIMEOUT_MS,
      });
      this.#handshakeTimers.set(
        connectionId,
        setTimeout(() => {
          this.#handshakeTimers.delete(connectionId);
          this.#timeoutHandshake(server);
        }, HELLO_TIMEOUT_MS),
      );
      this.#scheduleAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }

    // Single-phase admission (D4): reconcile → lazy expiry → accept → capacity → join.
    this.#tryReconcile();
    this.#expireDue(store);
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [SOCKET_TAG]);
    pair.client = client;
    pair.server = server;
    const connectionId = crypto.randomUUID();
    server.serializeAttachment(activeAttachment(room.roomId, identity.id, connectionId));

    const previous = store.getParticipant(identity.id);
    if (previous === null && store.countParticipants() >= room.maxParticipants) {
      return this.#rejectAccepted(client, server, errorBody("ROOM_FULL"));
    }
    const joined = this.#join(server, room, previous, {
      participantId: identity.id,
      connectionId,
      dataJson: identity.dataJson,
      tokenHash: null,
      resume: null,
      resumed: false,
    });
    if (!joined.ok) return this.#rejectAccepted(client, server, joined.error);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * The join transaction shared by single-phase admission and the handshake decision:
   * upsert the row, `onJoin`, state, welcome frame (built inside the transaction, §5.2 of
   * Slice 3.2). On success the socket is made active, the replaced socket closes with 4001,
   * the welcome is sent and the outbox flushed. Never throws for expected failures.
   */
  #join(
    socket: WebSocket,
    room: RoomRow,
    previous: ParticipantRow | null,
    admission: {
      readonly participantId: string;
      readonly connectionId: string;
      readonly dataJson: string;
      readonly tokenHash: Uint8Array | null;
      readonly resume: ResumeInfo | null;
      readonly resumed: boolean;
    },
  ): { ok: true } | { ok: false; error: ErrorBody } {
    const store = this.#store;
    if (store === null) return { ok: false, error: errorBody("STORAGE_UNAVAILABLE") };
    const now = Date.now();
    const row: ParticipantRow = {
      participantId: admission.participantId,
      connectionId: admission.connectionId,
      joinedAt: previous?.joinedAt ?? now,
      dataJson: admission.dataJson,
      status: "connected",
      disconnectedAt: null,
      expiresAt: null,
      tokenHash: admission.tokenHash,
    };
    const participant = this.#toParticipant(row);
    const rejoin = previous !== null;
    const resumed = admission.resumed;
    const onJoin = this.#def.onJoin;
    const sync = this.#def.sync;
    const pending: { metrics: SyncMetrics | null } = { metrics: null };
    const outcome = this.#mutate(
      { phase: "join", participantId: row.participantId },
      () => {
        store.upsertParticipant(row);
      },
      (base) => {
        const ctx: JoinContext<State, Data, Env> = { ...base, participant, rejoin, resumed };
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
          ...(admission.resume === null ? {} : { resume: admission.resume, resumed }),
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
      if (sync !== undefined && pending.metrics !== null) this.#emitMetrics(sync, pending.metrics);
      return { ok: false, error: outcome.error };
    }

    const joinedAt = Date.now();
    const idle = this.#idleOn();
    socket.serializeAttachment(
      activeAttachment(room.roomId, row.participantId, row.connectionId, idle ? joinedAt : null),
    );
    if (idle) {
      // Slice 4.2b: admission is a counted frame; the lazy gate must not miss this socket.
      this.#memSeenAt.set(row.connectionId, joinedAt);
      this.#idleLazyAt = Math.min(
        this.#idleLazyAt,
        joinedAt + this.#def.idleTimeoutMs + this.#idleMargin(),
      );
    }
    // O6 (Slice 4.1 §5.7): frames queued behind dk:hello now belong to the participant.
    this.#admission?.transfer(row.connectionId, row.participantId);
    if (previous !== null) {
      for (const old of this.#socketsFor(previous.participantId, previous.connectionId)) {
        this.#safeClose(old, CLOSE_CODES.SESSION_REPLACED, "SESSION_REPLACED");
      }
    }
    if (outcome.frame !== null) this.#safeSend(socket, outcome.frame);
    this.#flush(outcome.outbox, { joiner: row.participantId });
    if (sync !== undefined && pending.metrics !== null) this.#emitMetrics(sync, pending.metrics);
    return { ok: true };
  }

  /**
   * Admission failures before any socket was accepted are delivered as a WebSocket close
   * (4000 + HTTP status, reason = error code) because browsers cannot read the status of a
   * failed upgrade (ADR-0015). The socket is hibernatable but never a participant (D4).
   */
  #rejectUpgrade(error: ErrorBody): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    try {
      this.ctx.acceptWebSocket(server, [REJECTED_SOCKET_TAG]);
    } catch {
      server.accept();
    }
    return this.#rejectAccepted(client, server, error);
  }

  /** Error frame, then close with the error's close code, on an already accepted socket. */
  #rejectAccepted(client: WebSocket | null, server: WebSocket, error: ErrorBody): Response {
    this.#rejectSocket(server, error, { phase: "join" });
    return new Response(null, { status: 101, webSocket: client });
  }

  #rejectSocket(socket: WebSocket, error: ErrorBody, info: ErrorInfo): void {
    this.#safeSend(socket, this.#encodeErrorFrame(null, error, info));
    this.#safeClose(socket, closeCodeFor(error.code), error.code);
  }

  // ------------------------------------------------------------------ handshake (grace > 0)

  /** Live sockets that have not completed the handshake. Derived, never counted (D30). */
  #pendingSockets(): { socket: WebSocket; attachment: PendingAttachment }[] {
    return this.ctx.getWebSockets(SOCKET_TAG).flatMap((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return [];
      const attachment = readAttachment(socket);
      return attachment?.phase === "pending" ? [{ socket, attachment }] : [];
    });
  }

  #clearHandshakeTimer(connectionId: string): void {
    const timer = this.#handshakeTimers.get(connectionId);
    if (timer !== undefined) clearTimeout(timer);
    this.#handshakeTimers.delete(connectionId);
  }

  /** Timer backstop: closes the socket if it is still pending and not deciding. */
  #timeoutHandshake(socket: WebSocket): void {
    try {
      const attachment = readAttachment(socket);
      if (attachment?.phase !== "pending" || socket.readyState !== WebSocket.OPEN) return;
      if (this.#deciding.has(attachment.connectionId)) return;
      this.#safeClose(socket, CLOSE_CODES.POLICY_VIOLATION, HANDSHAKE_CLOSE_REASONS.timeout);
      this.#scheduleAlarm();
    } catch (error) {
      this.#report(error, { phase: "handshake" });
    }
  }

  /** Closes pending sockets past their deadline (constructor and alarm; D26 (2), (3)). */
  #closeTimedOutHandshakes(now: number): void {
    for (const { socket, attachment } of this.#pendingSockets()) {
      if (this.#deciding.has(attachment.connectionId) || attachment.helloDeadline > now) continue;
      this.#clearHandshakeTimer(attachment.connectionId);
      this.#safeClose(socket, CLOSE_CODES.POLICY_VIOLATION, HANDSHAKE_CLOSE_REASONS.timeout);
    }
  }

  /**
   * A frame on a pending socket. Synchronous until the decision is queued, so the deadline
   * is judged by arrival time (D30). Only a `dk:hello` of at most 1 024 bytes is accepted.
   */
  #onPendingFrame(
    ws: WebSocket,
    attachment: PendingAttachment,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const connectionId = attachment.connectionId;
    if (this.#deciding.has(connectionId)) return this.#onBacklogFrame(ws, attachment, message);
    this.#clearHandshakeTimer(connectionId);
    const policyClose = (reason: string): Promise<void> => {
      this.#safeClose(ws, CLOSE_CODES.POLICY_VIOLATION, reason);
      this.#scheduleAlarm();
      return Promise.resolve();
    };
    if (Date.now() >= attachment.helloDeadline) {
      return policyClose(HANDSHAKE_CLOSE_REASONS.timeout);
    }
    if (typeof message !== "string" || utf8Length(message) > MAX_HELLO_BYTES) {
      return policyClose(HANDSHAKE_CLOSE_REASONS.required);
    }
    const hello = parseHello(message);
    if (!hello.ok) return policyClose(HANDSHAKE_CLOSE_REASONS.required);
    // §4.3: the decision link holds a hello slot owned by the socket; never transferred.
    const slot = this.#accounting().admitHello(connectionId);
    if (slot === null) {
      this.#sendError(
        ws,
        null,
        {
          ...errorBody("RATE_LIMITED", "Too many connections are waiting for dk:hello."),
          details: { reason: "handshake-pending-limit" },
        },
        { phase: "handshake", participantId: attachment.participantId },
      );
      this.#closeRateLimited(ws);
      this.#scheduleAlarm();
      return Promise.resolve();
    }
    this.#deciding.add(connectionId);
    return this.#enqueue(connectionId, async () => {
      try {
        await this.#runHello(ws, attachment, hello.resumeToken);
      } finally {
        this.#accounting().release(slot);
      }
    });
  }

  /**
   * A frame that arrived while `dk:hello` is being decided (§4.3, H2). It stays unparsed and
   * is charged the parse-free bound to the shared pool, owned by the socket, at most 4 such
   * frames per socket. Overflow closes with 4429 (`handshake-backlog`), so the decision
   * finds the socket closed and stops. After the welcome the link takes an ingress token and
   * runs like an ordinary frame; it is not admitted a second time. If the handshake fails it
   * is dropped unanswered (ADR-0020 as amended by Slice 4.1).
   */
  #onBacklogFrame(
    ws: WebSocket,
    attachment: PendingAttachment,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const connectionId = attachment.connectionId;
    const bytes = typeof message === "string" ? utf8Length(message) : message.byteLength;
    if (bytes > this.#def.maxMessageBytes) {
      this.#safeClose(ws, CLOSE_CODES.MESSAGE_TOO_LARGE, "message too large");
      return Promise.resolve();
    }
    const record = this.#accounting().admitBacklog(connectionId, bytes);
    if (record === null) {
      this.#sendError(
        ws,
        null,
        {
          ...errorBody("RATE_LIMITED", "Too many frames before dk:welcome."),
          details: { reason: "handshake-backlog" },
        },
        { phase: "handshake", participantId: attachment.participantId },
      );
      this.#closeRateLimited(ws);
      return Promise.resolve();
    }
    const link: QueueLink = { record, handedOff: false };
    return this.#enqueue(connectionId, async () => {
      try {
        const current = parseActive(ws);
        if (current === null || ws.readyState !== WebSocket.OPEN) return;
        if (this.#closing.has(current.connectionId)) return;
        const request = this.#runBacklogChecks(ws, current, message, bytes);
        if (request !== null) await this.#runRequest(ws, current, request, link);
      } finally {
        // Slice 4.2: an orphaned validate returns the record when it settles instead.
        if (!link.handedOff) this.#accounting().release(record);
      }
    });
  }

  /** §4.3 "backlog link runs after H5": token, then §4.1 steps 4–5, no second admission. */
  #runBacklogChecks(
    ws: WebSocket,
    attachment: ActiveAttachment,
    message: string | ArrayBuffer,
    bytes: number,
  ): ClientRequest | null {
    const participantId = attachment.participantId;
    const now = Date.now();
    const taken = this.#limiter.take(participantId, now);
    if (!taken.ok) {
      // An eligible dk:leave is exempt from the ingress bucket (§4.4).
      if (!this.#isSmallLeave(message, bytes)) {
        this.#violation(ws, attachment, peekRequestId(message, bytes), taken.retryAfterMs, now);
        return null;
      }
    }
    const frame = this.#parseFrame(ws, message, bytes);
    if (frame === null) return null;
    if (frame.request.type === LEAVE_MESSAGE_TYPE && taken.ok) {
      if (bytes <= LEAVE_FRAME_BYTES && frame.cost <= LEAVE_SLOT_COST) {
        this.#limiter.refund(participantId);
      }
    }
    if (!this.#takeSyncToken(ws, participantId, frame.request, now)) return null;
    return frame.request;
  }

  #isSmallLeave(message: string | ArrayBuffer, bytes: number): boolean {
    if (typeof message !== "string" || bytes > LEAVE_FRAME_BYTES) return false;
    const parsed = parseClientFrame(message, VALUE_LIMIT);
    return (
      parsed.ok &&
      parsed.request.type === LEAVE_MESSAGE_TYPE &&
      admissionCost(bytes, parsed.counts) <= LEAVE_SLOT_COST
    );
  }

  /** Hashes (async, no storage), then decides synchronously in one transaction (§3.6). */
  async #runHello(
    ws: WebSocket,
    pending: PendingAttachment,
    presented: string | null,
  ): Promise<void> {
    const info: ErrorInfo = { phase: "handshake", participantId: pending.participantId };
    try {
      const token = generateResumeToken();
      const wellFormed = presented !== null && RESUME_TOKEN_PATTERN.test(presented);
      const [presentedHash, tokenHash] = await Promise.all([
        wellFormed ? hashResumeToken(presented) : Promise.resolve(null),
        hashResumeToken(token),
      ]);
      // R10: the socket may have closed (or the room been closed) while hashing.
      const current = readAttachment(ws);
      if (
        ws.readyState !== WebSocket.OPEN ||
        current?.phase !== "pending" ||
        current.connectionId !== pending.connectionId
      ) {
        return;
      }
      this.#decideHello(ws, pending, presented !== null, presentedHash, token, tokenHash);
    } catch (error) {
      this.#report(error, info);
      this.#rejectSocket(ws, errorBody("INTERNAL_ERROR"), info);
    } finally {
      this.#deciding.delete(pending.connectionId);
      this.#scheduleAlarm();
    }
  }

  #decideHello(
    ws: WebSocket,
    pending: PendingAttachment,
    tokenPresented: boolean,
    presentedHash: Uint8Array | null,
    token: string,
    tokenHash: Uint8Array,
  ): void {
    const info: ErrorInfo = { phase: "handshake", participantId: pending.participantId };
    const store = this.#store;
    if (store === null) {
      this.#rejectSocket(ws, errorBody("STORAGE_UNAVAILABLE"), info);
      return;
    }
    const room = store.getRoom();
    if (room === null) {
      this.#rejectSocket(ws, errorBody("ROOM_NOT_FOUND"), info);
      return;
    }
    if (room.status === "closed") {
      this.#rejectSocket(ws, errorBody("ROOM_CLOSED"), info);
      return;
    }
    if (room.roomId !== pending.roomId) {
      this.#rejectSocket(ws, errorBody("INVALID_REQUEST", "Room routing mismatch."), info);
      return;
    }
    this.#tryReconcile();
    // D23: due rows expire before the token check, so an expired session cannot resume.
    this.#expireDue(store);
    // Slice 4.2b Q-10: due idle connections are handled lazily too (gated).
    this.#lazyIdleSweep();
    const now = Date.now();
    const previous = store.getParticipant(pending.participantId);
    if (tokenPresented) {
      const valid =
        presentedHash !== null &&
        previous !== null &&
        previous.tokenHash !== null &&
        sameTokenHash(previous.tokenHash, presentedHash) &&
        (previous.status === "connected" ||
          (previous.expiresAt !== null && previous.expiresAt > now));
      if (!valid) {
        // One frame and code for every cause: no oracle (§3.5).
        this.#rejectSocket(ws, errorBody("RESUME_REJECTED"), info);
        return;
      }
    }
    if (previous === null && store.countParticipants() >= room.maxParticipants) {
      this.#rejectSocket(ws, errorBody("ROOM_FULL"), info);
      return;
    }
    const joined = this.#join(ws, room, previous, {
      participantId: pending.participantId,
      connectionId: pending.connectionId,
      dataJson: pending.dataJson,
      tokenHash,
      resume: { token, graceMs: this.#def.reconnectGraceMs },
      resumed: tokenPresented,
    });
    if (!joined.ok) this.#rejectSocket(ws, joined.error, info);
  }

  // ------------------------------------------------------------------ messages

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.#store === null) {
      this.#sendError(ws, null, errorBody("STORAGE_UNAVAILABLE"));
      this.#safeClose(ws, closeCodeFor("STORAGE_UNAVAILABLE"), "STORAGE_UNAVAILABLE");
      return;
    }
    // A missing, damaged or unknown attachment (or a throwing deserializeAttachment) is
    // never treated as an active connection (Slice 4.1 §7.6: fail closed).
    const attachment = readAttachment(ws);
    if (attachment === null) {
      this.#safeClose(ws, CLOSE_CODES.INTERNAL, "missing connection metadata");
      return;
    }
    if (attachment.phase === "closing") {
      // §7.6: the v3 attachment restores the mark (e.g. after hibernation). The frame is
      // discarded unanswered, unparsed and uncharged; the close is attempted again.
      this.#closing.add(attachment.connectionId);
      this.#closeRateLimited(ws);
      return;
    }
    if (attachment.phase === "pending") {
      await this.#onPendingFrame(ws, attachment, message);
      return;
    }
    const link = this.#arrive(ws, attachment, message);
    // Slice 4.2b Q-10: after #arrive, so this frame's activity (if counted, Q-8) is recorded.
    this.#lazyIdleSweep();
    if (link === null) return;
    // Duplicate detection happens inside the queue link (#processRequest), never on arrival:
    // claiming on arrival would let a queued claim holder wait behind a waiting head.
    const queued: QueueLink = { record: link.record, handedOff: false };
    await this.#enqueue(attachment.connectionId, async () => {
      try {
        await this.#runRequest(ws, attachment, link.request, queued);
      } finally {
        // §5.7: the record is returned once, here, against its current owner and pool —
        // unless a validate deadline handed it to the orphan (Slice 4.2 §4.3).
        if (!queued.handedOff) this.#accounting().release(link.record);
      }
    });
  }

  /**
   * Arrival of one frame on an admitted connection (Slice 4.1 §4.1, steps 1–6). Synchronous
   * from the size check to the admission record: no `await` between check and reservation.
   * Answers and returns `null` for every frame that does not enter the queue; such
   * rejections can overtake responses still queued on the connection.
   */
  #arrive(
    ws: WebSocket,
    attachment: ActiveAttachment,
    message: string | ArrayBuffer,
  ): AdmittedLink | null {
    // 1. Size (no token): a frame above maxMessageBytes closes the connection.
    const bytes = typeof message === "string" ? utf8Length(message) : message.byteLength;
    if (bytes > this.#def.maxMessageBytes) {
      this.#safeClose(ws, CLOSE_CODES.MESSAGE_TOO_LARGE, "message too large");
      return null;
    }
    // 2. Connection the SDK already decided to close (§7.4): discard unanswered.
    if (this.#closing.has(attachment.connectionId)) {
      this.#closeRateLimited(ws);
      return null;
    }
    // 3. Ingress token, before any full parse.
    const participantId = attachment.participantId;
    const now = Date.now();
    const taken = this.#limiter.take(participantId, now);
    if (this.#limiter.wantsPrune) {
      const accounting = this.#accounting();
      this.#limiter.prune(now, (id) => id === participantId || accounting.hasRecords(id));
    }
    if (!taken.ok) {
      this.#rejectWithoutToken(ws, attachment, message, bytes, taken.retryAfterMs, now);
      return null;
    }
    // Slice 4.2b (ADR-0027): the canonical heartbeat, after its token and before any parse.
    // It is never queued; it counts as activity (Q-8) and changes nothing else.
    if (message === PING_FRAME) {
      this.#recordActivity(ws, attachment, now);
      this.#safeSend(ws, PONG_FRAME);
      return null;
    }
    // 4. Binary, pre-parse scan, parse with the post-parse value check.
    const frame = this.#parseFrame(ws, message, bytes);
    if (frame === null) return null;
    const { request } = frame;
    // Q-9: any other `dk:ping`, and a client `dk:pong`, is rejected and not activity (Q-8).
    if (request.type === PING_MESSAGE_TYPE || request.type === PONG_MESSAGE_TYPE) {
      this.#sendError(ws, request.id, {
        ...errorBody(
          "INVALID_MESSAGE",
          `The heartbeat must be exactly ${PING_FRAME}; dk:pong is sent by the server only.`,
        ),
        details: { reason: "heartbeat-not-canonical" },
      });
      return null;
    }
    if (
      request.type === LEAVE_MESSAGE_TYPE &&
      this.#leaveEligible(participantId, bytes, frame.cost)
    ) {
      // §4.4: exempt from the ingress bucket only; it never counts as a violation.
      this.#limiter.refund(participantId);
      return this.#admitLeave(
        ws,
        participantId,
        this.#isSeated(participantId),
        request,
        frame.cost,
      );
    }
    // 5. `dk:sync` also takes a sync token (§4.5). A rejection here touches no storage (D10).
    if (!this.#takeSyncToken(ws, participantId, request, now)) return null;
    // 6. Admission (§5.6). The seat lookup is the first storage read of the arrival path.
    const admitted = this.#accounting().admitFrame(
      participantId,
      this.#isSeated(participantId),
      frame.cost,
    );
    if (!admitted.ok) {
      this.#sendError(ws, request.id, admissionError(admitted.reason));
      return null;
    }
    // Slice 4.2b Q-8: only now — authenticated, valid, within the ingress limits, admitted.
    this.#recordActivity(ws, attachment, now);
    // 7. Queued by the caller; the record is returned in the link's finally.
    return { request, record: admitted.record };
  }

  /**
   * §4.1 step 4 for a text the connection may process: binary frames, the pre-parse value
   * scan (frames of at least 2·LIMIT + 1 bytes), `JSON.parse` with the post-parse value
   * check, envelope validation. Answers and returns `null` on failure.
   */
  #parseFrame(
    ws: WebSocket,
    message: string | ArrayBuffer,
    bytes: number,
  ): { readonly request: ClientRequest; readonly cost: number } | null {
    if (typeof message !== "string") {
      this.#sendError(ws, null, errorBody("INVALID_MESSAGE", "Binary frames are not supported."));
      return null;
    }
    if (bytes >= SCAN_TRIGGER_BYTES && (this.#scanOverride ?? scanExceeds)(message, VALUE_LIMIT)) {
      // Nothing was parsed, so no id can be returned (§10.3). Not a violation.
      this.#sendError(
        ws,
        null,
        errorBody("INVALID_MESSAGE", `Frame has more than ${String(VALUE_LIMIT)} JSON values.`),
      );
      return null;
    }
    const parsed = parseClientFrame(message, VALUE_LIMIT);
    if (!parsed.ok) {
      let details = parsed.details;
      if (details?.reason === "handshake-unexpected") {
        details = {
          reason: this.#def.reconnectGraceMs > 0 ? "handshake-complete" : "handshake-not-enabled",
        };
      }
      this.#sendError(ws, parsed.requestId, {
        code: parsed.code,
        message: parsed.message,
        ...(details === undefined ? {} : { details }),
      });
      return null;
    }
    return { request: parsed.request, cost: admissionCost(bytes, parsed.counts) };
  }

  /**
   * D10: `dk:sync` is rate-limited on arrival, before queueing, from memory only. A
   * rejected request never enters the queue and touches no storage, view or ledger.
   */
  #takeSyncToken(
    ws: WebSocket,
    participantId: string,
    request: ClientRequest,
    now: number,
  ): boolean {
    if (request.type !== SYNC_REQUEST_TYPE || this.#def.sync === undefined) return true;
    const taken = this.#syncRate.take(participantId, now);
    if (taken.ok) return true;
    this.#sendError(ws, request.id, {
      ...errorBody("RATE_LIMITED", "Too many dk:sync requests; retry later."),
      details: { reason: "sync-rate-limited", retryAfterMs: taken.retryAfterMs },
    });
    return false;
  }

  /** §4.4: a string of at most 1 KiB, cost within the leave slot, the slot not occupied. */
  #leaveEligible(participantId: string, bytes: number, cost: number): boolean {
    return (
      bytes <= LEAVE_FRAME_BYTES &&
      cost <= LEAVE_SLOT_COST &&
      this.#accounting().leaveSlotFree(participantId)
    );
  }

  /** Leave admission: leave slot, then allowance, then shared (§4.4); else `room-overloaded`. */
  #admitLeave(
    ws: WebSocket,
    participantId: string,
    seated: boolean,
    request: ClientRequest,
    cost: number,
  ): AdmittedLink | null {
    const record = this.#accounting().admitLeave(participantId, seated, cost);
    if (record === null) {
      this.#sendError(ws, request.id, admissionError("room-overloaded"));
      return null;
    }
    return { request, record };
  }

  /**
   * §4.2: the participant has no ingress token. A frame of at most min(4 KiB, M) bytes is
   * read for `id` and `type` only (an eligible `dk:leave` still gets through); everything
   * else is answered `message-rate-limited`, which counts as one violation (§7.3).
   */
  #rejectWithoutToken(
    ws: WebSocket,
    attachment: ActiveAttachment,
    message: string | ArrayBuffer,
    bytes: number,
    retryAfterMs: number,
    now: number,
  ): AdmittedLink | null {
    let requestId: string | null = null;
    if (
      typeof message === "string" &&
      bytes <= Math.min(REJECTION_PEEK_BYTES, this.#def.maxMessageBytes)
    ) {
      let value: unknown;
      try {
        value = JSON.parse(message);
      } catch {
        value = undefined;
      }
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const frame = value as Record<string, unknown>;
        if (typeof frame.id === "string" && REQUEST_ID_PATTERN.test(frame.id)) {
          requestId = frame.id;
        }
        if (frame.type === LEAVE_MESSAGE_TYPE && bytes <= LEAVE_FRAME_BYTES) {
          const parsed = parseClientFrame(message, VALUE_LIMIT);
          if (parsed.ok && parsed.request.type === LEAVE_MESSAGE_TYPE) {
            const cost = admissionCost(bytes, parsed.counts);
            if (this.#leaveEligible(attachment.participantId, bytes, cost)) {
              const seated = this.#isSeated(attachment.participantId);
              return this.#admitLeave(ws, attachment.participantId, seated, parsed.request, cost);
            }
          }
        }
      }
    }
    this.#violation(ws, attachment, requestId, retryAfterMs, now);
    return null;
  }

  /**
   * One `message-rate-limited` violation (§7.3). Crossing the threshold closes the
   * connection with 4429 instead of answering the frame (§7.4).
   */
  #violation(
    ws: WebSocket,
    attachment: ActiveAttachment,
    requestId: string | null,
    retryAfterMs: number,
    now: number,
  ): void {
    const violations = this.#limiter.violate(attachment.participantId, now);
    if (violations > this.#limiter.threshold) {
      this.#escalate(ws, attachment);
      return;
    }
    this.#sendError(ws, requestId, {
      ...errorBody("RATE_LIMITED", "Too many messages; retry later."),
      details: { reason: "message-rate-limited", retryAfterMs },
    });
  }

  /**
   * §7.4: closes a connection for sustained violations. The mark is set first and
   * synchronously (I1), in memory and in the socket attachment (v3), before the error
   * frame and the close. Queued links of the connection then fail `#checkActive` (I2), and
   * later frames on it are discarded unanswered. The violation counter is not reset.
   */
  #escalate(ws: WebSocket, attachment: ActiveAttachment): void {
    this.#closing.add(attachment.connectionId);
    let durable = true;
    try {
      ws.serializeAttachment(
        closingAttachment(
          attachment.roomId,
          attachment.participantId,
          attachment.connectionId,
          attachment.seenAt,
        ),
      );
    } catch (error) {
      // The memory mark still holds; only a hibernation could lose it (§7.6 fail-open row).
      durable = false;
      this.#report(error, { phase: "disconnect", participantId: attachment.participantId });
    }
    this.#sendError(ws, null, {
      ...errorBody("RATE_LIMITED", "Too many rate-limited messages; the connection is closed."),
      details: { reason: "rate-limit-exceeded" },
    });
    this.#closeRateLimited(ws);
    // Closing-socket rule (ADR-0027 amendment, Q-R4): without the v3 attachment an eviction
    // would restore this socket as `active`. The row is settled now (`stale`), so a restored
    // socket finds no connected row: never idle-eligible (no 4408), its frames get FORBIDDEN.
    if (!durable) this.#settleClosing(attachment);
    // A close event that never arrives (half-open) must not leave the row connected: the
    // reconcile that this repair runs disconnects it (`stale`) and retries the 4429 close.
    this.#requestRepair();
  }

  /** Q-R4: immediate `stale` transition of a closing connection whose mark is memory-only. */
  #settleClosing(attachment: ActiveAttachment): void {
    const store = this.#store;
    if (store === null) return;
    try {
      const row = store.getParticipant(attachment.participantId);
      if (row?.connectionId !== attachment.connectionId || row.status !== "connected") return;
      this.#loseConnection(store, row, "stale");
    } catch (error) {
      // The memory mark and the repair below still settle it while this instance lives.
      this.#report(error, { phase: "disconnect", participantId: attachment.participantId });
    }
  }

  #closeRateLimited(ws: WebSocket): void {
    this.#safeClose(ws, closeCodeFor("RATE_LIMITED"), RATE_LIMITED_CLOSE_REASON);
  }

  /** Whether `participantId` holds a seat (a row, connected or within grace). */
  #isSeated(participantId: string): boolean {
    try {
      return this.#store?.getParticipant(participantId) != null;
    } catch {
      // Unknown: the frame uses the shared pool only (§5.6).
      return false;
    }
  }

  /** The admission accounting, created with the room's capacities on first use (§5.4). */
  #accounting(): AdmissionAccounting {
    if (this.#admission === null) {
      let maxParticipants = this.#def.maxParticipants;
      try {
        maxParticipants = this.#store?.getRoom()?.maxParticipants ?? maxParticipants;
      } catch {
        // The definition's bound is the largest the room can have.
      }
      this.#admission = new AdmissionAccounting(maxParticipants, this.#def.maxMessageBytes);
    }
    return this.#admission;
  }

  /**
   * Appends a task to the connection's FIFO (ADR-0014). Each link waits for its predecessor
   * to *settle*, never for it to succeed, so one failed request cannot cancel the requests
   * queued behind it (B1b). Tasks never reject; the catch is defence in depth.
   */
  async #enqueue(connectionId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.#chains.get(connectionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.#chains.set(connectionId, current);
    try {
      await current;
    } finally {
      if (this.#chains.get(connectionId) === current) {
        this.#chains.delete(connectionId);
        if (this.#closingDrain.delete(connectionId)) this.#closing.delete(connectionId);
      }
    }
  }

  /**
   * Runs one accepted request and guarantees exactly one response attempt, even when an
   * unexpected error (e.g. a storage read failure) escapes the guarded pipeline steps
   * (ADR-0020 as amended by Slice 4.1: delivery is not guaranteed, and frames arriving after
   * a 4429 decision are not processed, answered or recorded). Any transaction already
   * rolled back on its own; this only answers and reports.
   */
  async #runRequest(
    ws: WebSocket,
    attachment: ActiveAttachment,
    request: ClientRequest,
    link: QueueLink,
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
      if (request.type === LEAVE_MESSAGE_TYPE)
        this.#answerLeave(ws, attachment, request, info, respond);
      else await this.#processRequest(attachment, request, link, info, respond);
    } catch (error) {
      this.#report(error, { ...info });
      if (!progress.answered) {
        respond(this.#encodeErrorFrame(request.id, errorBody("INTERNAL_ERROR"), { ...info }));
      }
    }
  }

  async #processRequest(
    attachment: ActiveAttachment,
    request: ClientRequest,
    link: QueueLink,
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
      await this.#execute(store, attachment, request, link, definition, null, info, respond);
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
      // D11: a claim held by a connection that is no longer the participant's current,
      // connected one is taken over instead of waited for; the ledger decides below (a
      // holder that committed before being replaced is replayed, never re-executed).
      const holderCurrent =
        recheck.row.connectionId === holder?.connectionId && recheck.row.status === "connected";
      if (holder === undefined || !holderCurrent) {
        let resolve: () => void = () => undefined;
        const settled = new Promise<void>((done) => {
          resolve = done;
        });
        const token = Symbol("claim");
        this.#inFlight.set(key, {
          fingerprint,
          settled,
          connectionId: attachment.connectionId,
          token,
        });
        release = () => {
          if (this.#inFlight.get(key)?.token === token) this.#inFlight.delete(key);
          resolve();
        };
        continue;
      }
      if (!sameFingerprint(holder.fingerprint, fingerprint)) {
        reply(errorBody("IDEMPOTENCY_CONFLICT"));
        return;
      }
      // The same request is in progress on the current connection: wait for it to settle,
      // then re-run every check (this connection may have been replaced meanwhile).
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
      await this.#execute(store, attachment, request, link, definition, fingerprint, info, respond);
    } finally {
      release();
    }
  }

  /** Payload → validate → critical section (state, ledger, response frame) → send. */
  async #execute(
    store: RoomStore,
    attachment: ActiveAttachment,
    request: ClientRequest,
    link: QueueLink,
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

    // Asynchronous pre-check on a shared, frozen snapshot; other events may run while it
    // awaits. Slice 4.2: bounded by `validateTimeoutMs` and the validate limits (§4.8).
    let validated: unknown = undefined;
    if (definition.validate !== undefined) {
      info.phase = "validate";
      const started = this.#startValidate(store, attachment, precheck.room, request, link.record);
      if (!started.ok) {
        reply(started.error);
        return;
      }
      const { hold, ctx } = started;
      const finish = (): void => {
        this.#accounting().endValidate(hold.hold);
        hold.state.end();
        hold.participants.end();
      };
      const validate = definition.validate;
      // `then` also turns a synchronous throw into a rejection.
      const run = Promise.resolve().then(() => validate(ctx, payload));
      let timer: ReturnType<typeof setTimeout> | null = null;
      const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => {
          resolve(TIMED_OUT);
        }, this.#def.validateTimeoutMs);
      });
      // The only `await` between `validate` and the commit (I4). Its continuation runs once,
      // with whichever side settled first, so a late result can never reach `#mutate`.
      const outcome = await Promise.race([
        run.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        deadline,
      ]);
      clearTimeout(timer);
      if (outcome === TIMED_OUT) {
        // §4.8.12: the owner becomes orphan(p) and p's allowance is returned now; the pool,
        // the hold and the snapshots are returned once, when `validate` settles.
        const record = link.record;
        this.#accounting().orphan(record);
        link.handedOff = true;
        const orphanDone = (): void => {
          this.#accounting().release(record);
          finish();
        };
        run.then(orphanDone, orphanDone);
        this.#report(
          new ValidateTimeoutError(
            `validate did not settle within ${String(this.#def.validateTimeoutMs)} ms.`,
          ),
          { ...info },
        );
        reply({
          ...errorBody("REQUEST_TIMEOUT"),
          details: { reason: "validate-timeout" },
        });
        return;
      }
      finish();
      if (!outcome.ok) {
        reply(this.#toErrorBody(outcome.error, { ...info }));
        return;
      }
      validated = outcome.value;
    }

    // Critical section: synchronous, one transaction, latest state (ADR-0011, ADR-0014).
    // Slice 4.1 I4: no `await` may be added between `validate` resuming and the
    // `#checkActive` inside the transaction below, or a connection closed with 4429 while
    // `validate` was awaiting could commit (T11, mutation check T12).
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
   * Slice 4.2 §4.8.9 / §4.8.12 / §4.8.13: admits one `validate` and builds its context, in
   * one synchronous step (no `await`, so two requests cannot both pass a check only one of
   * them fits). Order: `VP(p)`, then the room limit of the record's pool (`VS` or `VRA`),
   * then the state and participant snapshot budgets. A refusal creates no hold and pins
   * nothing; `validate` is not invoked.
   */
  #startValidate(
    store: RoomStore,
    attachment: ActiveAttachment,
    room: RoomRow,
    request: ClientRequest,
    record: AdmissionRecord,
  ):
    | {
        ok: true;
        hold: {
          hold: ValidateHold;
          state: SnapshotLease<unknown>;
          participants: SnapshotLease<ParticipantSnapshot<Data>>;
        };
        ctx: ValidateContext<State, Data, Env>;
      }
    | { ok: false; error: ErrorBody } {
    const accounting = this.#accounting();
    const participantId = attachment.participantId;
    const refusal = accounting.validateRefusal(participantId, record);
    if (refusal !== null) return { ok: false, error: admissionError(refusal) };

    const stateKey = `${String(store.serial)}:${String(room.stateVersion)}`;
    const stateBytes = utf8ByteLength(room.stateJson);
    const stateBudget = SNAPSHOT_BUDGET_FACTOR * this.#def.maxStateBytes;
    const membersKey = `${String(store.serial)}:${String(store.participantsRevision)}`;
    const membersBudget =
      SNAPSHOT_BUDGET_FACTOR * room.maxParticipants * (MAX_JSON_BYTES + PARTICIPANT_ROW_BYTES);
    // Participant rows are read only when this revision is not pinned yet.
    let rows: ParticipantRow[] | null = null;
    let membersBytes = 0;
    if (!this.#participantSnapshots.has(membersKey)) {
      rows = store.listParticipants();
      membersBytes = participantListBytes(rows);
    }
    if (
      !this.#stateSnapshots.admits(stateKey, stateBytes, stateBudget) ||
      !this.#participantSnapshots.admits(membersKey, membersBytes, membersBudget)
    ) {
      return { ok: false, error: admissionError("room-overloaded") };
    }

    let state: SnapshotLease<unknown> | null = null;
    let participants: SnapshotLease<ParticipantSnapshot<Data>> | null = null;
    try {
      state = this.#stateSnapshots.lease(stateKey, stateBytes, stateBudget, () =>
        deepFreeze(JSON.parse(room.stateJson)),
      );
      participants = this.#participantSnapshots.lease(membersKey, membersBytes, membersBudget, () =>
        this.#participantSnapshot(rows ?? store.listParticipants()),
      );
      if (state === null || participants === null) {
        // Unreachable after `admits` in the same synchronous step; fail closed.
        state?.end();
        participants?.end();
        return { ok: false, error: admissionError("room-overloaded") };
      }
      const sender = participants.value.byId.get(participantId);
      if (sender === undefined) {
        // `#checkActive` read the sender's row in this same step; fail closed.
        throw new Error("validate sender is missing from the participant snapshot.");
      }
      const ctx: ValidateContext<State, Data, Env> = {
        room: this.#info(room),
        env: this.env,
        now: Date.now(),
        participants: participants.value.list,
        stateVersion: room.stateVersion,
        state: state.value as ValidateContext<State, Data, Env>["state"],
        sender,
        type: request.type,
        requestId: request.id,
      };
      const hold = accounting.startValidate(participantId, record);
      return { ok: true, hold: { hold, state, participants }, ctx };
    } catch (error) {
      state?.end();
      participants?.end();
      throw error;
    }
  }

  /** One frozen participant list, shared by validates of the same revision (Q-A11). */
  #participantSnapshot(rows: readonly ParticipantRow[]): ParticipantSnapshot<Data> {
    const list = rows.map((row) => deepFreeze(this.#toParticipant(row)));
    return {
      list: Object.freeze(list),
      byId: new Map(list.map((participant) => [participant.id, participant])),
    };
  }

  /**
   * `dk:sync`: the requester's own current snapshot (§6). Read-only and synchronous: no
   * transaction, no ledger, no in-flight claim, no events.
   */
  #answerSync(
    store: RoomStore,
    sync: ResolvedSyncOptions,
    attachment: ActiveAttachment,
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
    attachment: ActiveAttachment,
  ):
    | { ok: true; room: RoomRow; row: ParticipantRow; sender: Participant<Data> }
    | { ok: false; error: ErrorBody } {
    const room = store.getRoom();
    if (room === null) return { ok: false, error: errorBody("ROOM_NOT_FOUND") };
    if (room.status === "closed") return { ok: false, error: errorBody("ROOM_CLOSED") };
    // I2 (Slice 4.1 §7.4.1): a connection marked for a 4429 close is no longer active.
    if (this.#closing.has(attachment.connectionId)) {
      return {
        ok: false,
        error: errorBody("FORBIDDEN", "This connection is no longer an active participant."),
      };
    }
    const row = store.getParticipant(attachment.participantId);
    if (row?.connectionId !== attachment.connectionId || row.status !== "connected") {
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

  // ------------------------------------------------------------------ dk:leave

  /**
   * `dk:leave` (§7.6): not ledgered. One transaction: `#checkActive` → delete the row (revokes
   * the token) → `onLeave("left")`. Then response `null` → `dk:state` → events → close 1000.
   * A storage failure answers `INTERNAL_ERROR` (via `#runRequest`) and keeps the socket open.
   */
  #answerLeave(
    ws: WebSocket,
    attachment: ActiveAttachment,
    request: ClientRequest,
    info: { -readonly [K in keyof ErrorInfo]: ErrorInfo[K] },
    respond: (frame: string) => void,
  ): void {
    info.phase = "leave";
    const reply = (error: ErrorBody): void => {
      respond(this.#encodeErrorFrame(request.id, error, info));
    };
    const store = this.#store;
    if (store === null) {
      reply(errorBody("STORAGE_UNAVAILABLE"));
      return;
    }
    if (request.payload !== undefined && request.payload !== null) {
      reply(errorBody("INVALID_MESSAGE", "dk:leave takes no payload (absent or null)."));
      return;
    }
    const active = this.#checkActive(store, attachment);
    if (!active.ok) {
      reply(active.error);
      return;
    }
    const ended = this.#endMembership(
      active.row,
      "left",
      () => {
        const recheck = this.#checkActive(store, attachment);
        if (!recheck.ok) return recheck.error;
        return store.deleteParticipant(attachment.participantId, attachment.connectionId)
          ? true
          : errorBody("FORBIDDEN", "This connection is no longer an active participant.");
      },
      (stateVersion) => successFrame(request.id, "null", stateVersion, false),
    );
    if (!ended.ok) {
      reply(ended.error);
      return;
    }
    respond(
      ended.frame ?? successFrame(request.id, "null", store.getRoom()?.stateVersion ?? 0, false),
    );
    if (ended.outbox !== null) this.#flush(ended.outbox);
    this.#safeClose(ws, CLOSE_CODES.NORMAL, "");
    this.#scheduleAlarm();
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
    this.#guardedDisconnect(ws, "closed");
    this.#forgetClosing(ws);
  }

  override webSocketError(ws: WebSocket): void {
    this.#guardedDisconnect(ws, "error");
    this.#forgetClosing(ws);
  }

  /**
   * §7.6: the closing mark of a connection is dropped once its close is processed and its
   * queued links have drained (until then they must keep failing `#checkActive`).
   */
  #forgetClosing(ws: WebSocket): void {
    const connectionId = readAttachment(ws)?.connectionId;
    if (connectionId === undefined || !this.#closing.has(connectionId)) return;
    if (this.#chains.has(connectionId)) this.#closingDrain.add(connectionId);
    else this.#closing.delete(connectionId);
  }

  /** D2: a lifecycle failure is reported and repaired later, never thrown to the runtime. */
  #guardedDisconnect(ws: WebSocket, cause: "closed" | "error"): void {
    try {
      this.#handleDisconnect(ws, cause);
    } catch (error) {
      let participantId: string | undefined;
      try {
        participantId = readAttachment(ws)?.participantId;
      } catch {
        participantId = undefined;
      }
      this.#report(error, {
        phase: "disconnect",
        ...(participantId === undefined ? {} : { participantId }),
      });
      this.#requestRepair();
    }
  }

  #handleDisconnect(ws: WebSocket, cause: "closed" | "error"): void {
    const store = this.#store;
    if (store === null) return;
    const attachment = readAttachment(ws);
    if (attachment === null) return;
    if (attachment.phase === "pending") {
      // A pending socket has no row: no storage access, no hook (§3.5).
      this.#clearHandshakeTimer(attachment.connectionId);
      this.#scheduleAlarm();
      return;
    }
    const row = store.getParticipant(attachment.participantId);
    if (row?.connectionId !== attachment.connectionId || row.status !== "connected") return;
    this.#loseConnection(store, row, cause);
  }

  /** The current connection of a connected participant is gone (D22 fence inside). */
  #loseConnection(
    store: RoomStore,
    row: ParticipantRow,
    cause: "closed" | "error" | "stale" | "idle",
  ): LifecycleResult {
    const grace = this.#def.reconnectGraceMs;
    if (grace === 0) {
      // ADR-0027: idle never ends a membership; defineRoom makes this unreachable.
      if (cause === "idle") throw new Error("Idle timeout requires reconnectGraceMs > 0.");
      const ended = this.#endMembership(row, cause === "stale" ? "stale" : "disconnected", () =>
        store.deleteParticipant(row.participantId, row.connectionId) ? true : FENCED,
      );
      this.#flushLifecycle(ended);
      return ended;
    }
    const now = Date.now();
    const expiresAt = now + grace;
    const participant = this.#toParticipant(row);
    const onDisconnect = this.#def.onDisconnect;
    const result = this.#lifecycle(
      { phase: "disconnect", participantId: row.participantId },
      () =>
        store.markDisconnected(row.participantId, row.connectionId, now, expiresAt) ? true : FENCED,
      (base) => {
        const ctx: DisconnectContext<State, Data, Env> = { ...base, participant, cause, expiresAt };
        return { ctx, value: onDisconnect === undefined ? undefined : onDisconnect(ctx) };
      },
    );
    this.#flushLifecycle(result);
    this.#scheduleAlarm();
    return result;
  }

  #flushLifecycle(result: LifecycleResult): void {
    if (result.ok && result.outbox !== null) this.#flush(result.outbox);
  }

  /** Ends a membership with `onLeave(reason)`; the participant is removed even if it throws. */
  #endMembership(
    row: ParticipantRow,
    reason: LeaveContext<State, Data, Env>["reason"],
    fence: () => true | ErrorBody,
    finish?: (stateVersion: number) => string,
  ): LifecycleResult {
    const participant = this.#toParticipant(row);
    const onLeave = this.#def.onLeave;
    return this.#lifecycle(
      { phase: "leave", participantId: row.participantId },
      fence,
      (base) => {
        const ctx: LeaveContext<State, Data, Env> = { ...base, participant, reason };
        return { ctx, value: onLeave === undefined ? undefined : onLeave(ctx) };
      },
      finish,
    );
  }

  /**
   * A lifecycle transition (disconnect, leave, expiry) with the D10 hook-failure rule:
   * `fence` re-checks the precondition and performs the write inside the transaction; if the
   * hook (or anything after the fence) fails, the transition is retried **without** the hook
   * so the participant still changes state. A fence miss is a no-op. Throws only when the
   * fallback write itself fails (storage), for the caller's guard.
   */
  #lifecycle(
    info: ErrorInfo,
    fence: () => true | ErrorBody,
    run: (base: MutationContext<State, Data, Env>) => {
      ctx: MutationContext<State, Data, Env>;
      value: unknown;
    },
    finish?: (stateVersion: number) => string,
  ): LifecycleResult {
    const store = this.#store;
    if (store === null) return { ok: false, error: errorBody("STORAGE_UNAVAILABLE") };
    const fenceMiss: { error: ErrorBody | null } = { error: null };
    const outcome = this.#mutate(
      info,
      () => {
        const passed = fence();
        if (passed !== true) {
          fenceMiss.error = passed;
          throw new AbortTransition(passed);
        }
      },
      run,
      finish === undefined ? undefined : (_value, { stateVersion }) => finish(stateVersion),
    );
    if (outcome.ok) return { ok: true, outbox: outcome.outbox, frame: outcome.frame };
    if (fenceMiss.error !== null) return { ok: false, error: fenceMiss.error };
    // The hook failed (already reported by #mutate): apply the transition without it.
    const fallback = store.transaction(() => fence());
    if (fallback !== true) return { ok: false, error: fallback };
    return { ok: true, outbox: null, frame: null };
  }

  /** Guarded reconciliation (D2, D3): returns `false` (and schedules a repair) on failure. */
  #tryReconcile(): boolean {
    try {
      return this.#reconcileParticipants();
    } catch (error) {
      this.#report(error, { phase: "disconnect" });
      this.#requestRepair();
      return false;
    }
  }

  /**
   * Derives lost connections from SQLite + live sockets (D3) with the shared classification
   * (`#classifyConnections`): a `connected` row without a live admitted socket lost it
   * without a close event (abrupt drops skip webSocketClose); a row bound to a socket being
   * closed for rate limiting (attachment or memory mark) is settled too, and its 4429 close
   * is retried after the commit (reason kept). Grace 0: `onLeave("stale")`; grace > 0:
   * `onDisconnect({cause: "stale"})`. Each row is its own transaction; a failing row is
   * reported, its socket is left as it is, and the others continue.
   */
  #reconcileParticipants(): boolean {
    const store = this.#store;
    if (store === null) return true;
    let healthy = true;
    for (const verdict of this.#classifyConnections(Date.now())) {
      if (verdict.kind === "active") continue;
      try {
        const result = this.#loseConnection(store, verdict.row, "stale");
        if (result.ok && verdict.kind === "closing") this.#closeRateLimited(verdict.socket);
      } catch (error) {
        healthy = false;
        this.#report(error, { phase: "disconnect", participantId: verdict.row.participantId });
        this.#requestRepair();
      }
    }
    return healthy;
  }

  /**
   * The one lifecycle classification of `connected` rows (ADR-0027 amendment, Q-R1), shared
   * by reconciliation and the idle sweep, in this order:
   * 1. no live admitted socket for the row's connection → `stale`;
   * 2. the socket is closing (v3 attachment **or** the memory mark) → `closing` (settled as
   *    `stale` by reconciliation, 4429 retried; never idle, never 4408);
   * 3. otherwise `active` — with an idle deadline when the idle timeout applies and the
   *    attachment is the row's own (authoritative); the idle sweep acts on due ones only.
   * Empty while the room is not open. Pending sockets never bind a row.
   */
  #classifyConnections(now: number): ConnectionVerdict[] {
    const store = this.#store;
    if (store === null || store.getRoom()?.status !== "open") return [];
    const sockets = new Map<
      string,
      { socket: WebSocket; attachment: ActiveAttachment | ClosingAttachment }
    >();
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      const attachment = readAttachment(socket);
      if (attachment === null || attachment.phase === "pending") continue;
      sockets.set(attachment.connectionId, { socket, attachment });
    }
    const idle = this.#idleOn() && this.#def.reconnectGraceMs > 0;
    const span = this.#def.idleTimeoutMs + this.#idleMargin();
    const verdicts: ConnectionVerdict[] = [];
    for (const row of store.listParticipants()) {
      if (row.status !== "connected") continue;
      const live = sockets.get(row.connectionId);
      if (live === undefined) {
        verdicts.push({ kind: "stale", row });
        continue;
      }
      const { socket, attachment } = live;
      if (attachment.phase === "closing" || this.#closing.has(attachment.connectionId)) {
        verdicts.push({ kind: "closing", row, socket });
        continue;
      }
      let deadline: number | null = null;
      let seenAt: number | null = null;
      if (idle && attachment.participantId === row.participantId) {
        seenAt = this.#usableSeenAt(attachment.seenAt, now);
        const memory = this.#memSeenAt.get(attachment.connectionId) ?? Number.NEGATIVE_INFINITY;
        deadline =
          seenAt === null
            ? this.#instanceStart + this.#idleMargin()
            : Math.max(seenAt, memory) + span;
      }
      verdicts.push({ kind: "active", row, socket, attachment, seenAt, deadline });
    }
    for (const connectionId of [...this.#memSeenAt.keys()]) {
      if (!sockets.has(connectionId)) this.#memSeenAt.delete(connectionId);
    }
    return verdicts;
  }

  /**
   * Lazy expiry (D23): every disconnected row whose grace period ended (`expires_at <= now`)
   * is removed with `onLeave("expired")`, one transaction per row. Returns `false` if any
   * row could not be removed (reported).
   */
  #expireDue(store: RoomStore): boolean {
    let healthy = true;
    const now = Date.now();
    for (const row of store.listExpired(now)) {
      if (
        !this.#alarmHandlerRan &&
        !this.#alarmOverdueReported &&
        row.expiresAt !== null &&
        now - row.expiresAt > ALARM_OVERDUE_REPORT_MS
      ) {
        this.#alarmOverdueReported = true;
        this.#report(
          new Error(
            "A grace period ended over a minute ago and the DurableKit alarm handler has not " +
              "run in this instance; expiring lazily. Check that alarm() is not overridden.",
          ),
          { phase: "alarm" },
        );
      }
      try {
        this.#flushLifecycle(
          this.#endMembership(row, "expired", () =>
            store.expireParticipant(row.participantId, now) ? true : FENCED,
          ),
        );
      } catch (error) {
        healthy = false;
        this.#report(error, { phase: "leave", participantId: row.participantId });
      }
    }
    return healthy;
  }

  // ------------------------------------------------------------------ idle timeout (Slice 4.2b)

  #idleOn(): boolean {
    return this.#def.idleTimeoutMs > 0;
  }

  /** `W` (Q-5): throttle of `seenAt` writes and the slack added to every idle deadline. */
  #idleMargin(): number {
    return Math.floor(this.#def.idleTimeoutMs / 4);
  }

  /** A usable `seenAt`, or `null` (missing, not finite, or too far in the future: stamp it). */
  #usableSeenAt(value: number | null, now: number): number | null {
    return value !== null && value <= now + SEEN_AT_FUTURE_SLACK_MS ? value : null;
  }

  /**
   * Q-8: called only for a frame that passed authentication, validation, the ingress token
   * and admission (or the canonical heartbeat after its token) — never for a rejection.
   */
  #recordActivity(ws: WebSocket, attachment: ActiveAttachment, now: number): void {
    if (!this.#idleOn()) return;
    this.#memSeenAt.set(attachment.connectionId, now);
    const seenAt = this.#usableSeenAt(attachment.seenAt, now);
    if (seenAt !== null && now - seenAt < this.#idleMargin()) return;
    this.#writeSeenAt(ws, attachment, now);
  }

  /** Writes `seenAt` keeping the phase: a closing socket stays closing with its reason (Q-13). */
  #writeSeenAt(
    ws: WebSocket,
    attachment: ActiveAttachment | ClosingAttachment,
    seenAt: number,
  ): boolean {
    const { roomId, participantId, connectionId } = attachment;
    try {
      ws.serializeAttachment(
        attachment.phase === "active"
          ? activeAttachment(roomId, participantId, connectionId, seenAt)
          : closingAttachment(roomId, participantId, connectionId, seenAt),
      );
      this.#idleStats.attachmentWrites += 1;
      return true;
    } catch (error) {
      this.#report(error, { phase: "disconnect", participantId });
      return false;
    }
  }

  /**
   * §7.3: stamps every active socket without a usable `seenAt`; never closes. Closing
   * sockets are not idle-evaluated (Q-R1), so their v3 attachment is left untouched.
   */
  #stampUnseen(now: number): void {
    if (!this.#idleOn()) return;
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      const attachment = readAttachment(socket);
      if (attachment?.phase !== "active" || this.#closing.has(attachment.connectionId)) continue;
      if (this.#usableSeenAt(attachment.seenAt, now) !== null) continue;
      if (this.#writeSeenAt(socket, attachment, now)) this.#idleStats.stamps += 1;
    }
  }

  /**
   * Idle candidates (§4.2, §4.3): the `active` verdicts of the shared classification that
   * carry a deadline. Used by `#wantedAlarm`, the alarm sweep and the lazy sweep. Closing
   * sockets are never candidates (Q-R1): reconciliation owns them.
   */
  #idleCandidates(now: number): IdleCandidate[] {
    if (!this.#idleOn() || this.#def.reconnectGraceMs === 0) return [];
    return this.#classifyConnections(now).flatMap((verdict) =>
      verdict.kind === "active" && verdict.deadline !== null
        ? [
            {
              socket: verdict.socket,
              attachment: verdict.attachment,
              row: verdict.row,
              seenAt: verdict.seenAt,
              deadline: verdict.deadline,
            },
          ]
        : [],
    );
  }

  /**
   * One idle sweep (§4.4, §4.5): due candidates, earliest deadline first (then participant
   * id), at most `#idleBatch`. Synchronous, so no event interleaves. A socket without a
   * usable `seenAt` is stamped, never closed. A transition commits first; then the outbox is
   * flushed (inside #loseConnection); then the socket is closed 4408. Closing sockets are
   * never candidates (Q-R1). A fence miss closes nothing; a failure leaves the socket open
   * for a retry after the back-off. Returns `false` on failure.
   */
  #sweepIdle(now: number): boolean {
    const store = this.#store;
    if (!this.#idleOn() || store === null) return true;
    this.#idleStats.sweeps += 1;
    this.#idleNotBefore = null;
    const candidates = this.#idleCandidates(now);
    const due = candidates
      .filter((candidate) => now >= candidate.deadline)
      .sort(
        (a, b) =>
          a.deadline - b.deadline ||
          (a.row.participantId < b.row.participantId
            ? -1
            : a.row.participantId > b.row.participantId
              ? 1
              : 0),
      );
    const batch = due.slice(0, this.#idleBatch);
    const span = this.#def.idleTimeoutMs + this.#idleMargin();
    const handled = new Set<IdleCandidate>();
    let healthy = true;
    let next = Number.POSITIVE_INFINITY;
    for (const candidate of batch) {
      if (candidate.seenAt === null) {
        if (this.#writeSeenAt(candidate.socket, candidate.attachment, now)) {
          this.#idleStats.stamps += 1;
          handled.add(candidate);
          next = Math.min(next, now + span);
        } else {
          healthy = false;
        }
        continue;
      }
      try {
        const result = this.#loseConnection(store, candidate.row, "idle");
        handled.add(candidate);
        if (!result.ok) continue; // Fence miss: the path that won owns the close.
        this.#idleStats.transitions += 1;
        this.#memSeenAt.delete(candidate.attachment.connectionId);
        this.#safeClose(candidate.socket, CLOSE_CODES.IDLE_TIMEOUT, IDLE_CLOSE_REASON);
      } catch (error) {
        healthy = false;
        this.#report(error, { phase: "disconnect", participantId: candidate.row.participantId });
      }
    }
    if (due.length > batch.length) this.#idleNotBefore = now + IDLE_SWEEP_CONTINUE_MS;
    if (!healthy) {
      this.#idleNotBefore = Math.max(this.#idleNotBefore ?? now, now + REPAIR_DELAY_MS);
    }
    for (const candidate of candidates) {
      if (!handled.has(candidate)) next = Math.min(next, candidate.deadline);
    }
    this.#idleLazyAt = Math.max(next, this.#idleNotBefore ?? Number.NEGATIVE_INFINITY);
    if (due.length > 0) this.#scheduleAlarm();
    return healthy;
  }

  /** Before the continuation or failure back-off time of the last sweep (Q-12). */
  #idleDeferred(now: number): boolean {
    return this.#idleNotBefore !== null && now < this.#idleNotBefore;
  }

  /** Guarded sweep for the alarm and lazy paths: never throws (D2). */
  #tryIdleSweep(now: number): boolean {
    try {
      return this.#sweepIdle(now);
    } catch (error) {
      this.#report(error, { phase: "alarm" });
      this.#idleLazyAt = now + REPAIR_DELAY_MS;
      return false;
    }
  }

  /** Q-10: the idle sweep on events, gated, so a failing alarm cannot strand due sockets. */
  #lazyIdleSweep(): void {
    if (!this.#idleOn()) return;
    const now = Date.now();
    if (now < this.#idleLazyAt) return;
    this.#tryIdleSweep(now);
  }

  #idleView(): IdleView {
    const now = Date.now();
    const eligible = new Map(
      this.#idleCandidates(now).map((candidate) => [candidate.attachment.connectionId, candidate]),
    );
    const sockets = this.ctx.getWebSockets(SOCKET_TAG).flatMap((socket) => {
      const attachment = readAttachment(socket);
      if (attachment === null || attachment.phase === "pending") return [];
      const candidate = eligible.get(attachment.connectionId);
      return [
        {
          participantId: attachment.participantId,
          connectionId: attachment.connectionId,
          phase: attachment.phase,
          seenAt: attachment.seenAt,
          memSeenAt: this.#memSeenAt.get(attachment.connectionId) ?? null,
          eligible: candidate !== undefined,
          deadline: candidate?.deadline ?? null,
        },
      ];
    });
    return {
      sockets,
      notBefore: this.#idleNotBefore,
      lazyAt: Number.isFinite(this.#idleLazyAt) ? this.#idleLazyAt : null,
      ...this.#idleStats,
    };
  }

  // ------------------------------------------------------------------ alarm (D20, D21, D28)

  #requestRepair(): void {
    const at = Date.now() + REPAIR_DELAY_MS;
    this.#repairAt = this.#repairAt === null ? at : Math.min(this.#repairAt, at);
    this.#scheduleAlarm();
  }

  /** The single slot's wanted time, recomputed from SQLite, live sockets and memory hints. */
  #wantedAlarm(): number | null {
    const store = this.#store;
    if (store === null) return null;
    let wanted = store.nextExpiry();
    const consider = (at: number | null): void => {
      if (at !== null && (wanted === null || at < wanted)) wanted = at;
    };
    for (const { attachment } of this.#pendingSockets()) {
      if (!this.#deciding.has(attachment.connectionId)) consider(attachment.helloDeadline);
    }
    consider(this.#repairAt);
    // Slice 4.2b §4.2–§4.4: the same candidates and deadline as the sweep; a continuation or
    // failure back-off defers the idle term.
    let idleAt: number | null = null;
    for (const candidate of this.#idleCandidates(Date.now())) {
      idleAt = idleAt === null ? candidate.deadline : Math.min(idleAt, candidate.deadline);
    }
    if (idleAt !== null) consider(Math.max(idleAt, this.#idleNotBefore ?? idleAt));
    if (wanted !== null && this.#alarmFloor !== null) wanted = Math.max(wanted, this.#alarmFloor);
    return wanted;
  }

  /**
   * Appends a recompute step to `#alarmChain`. Steps never overlap; each reads the wanted
   * time when it runs, so the last one reflects the latest state. Never throws.
   */
  #scheduleAlarm(): void {
    if (this.#store === null) return;
    const step = this.#alarmChain.then(() => this.#recomputeAlarm());
    this.#alarmChain = step.catch(() => undefined);
    try {
      this.ctx.waitUntil(this.#alarmChain);
    } catch {
      // Not available in every context; the chain still runs.
    }
  }

  async #recomputeAlarm(): Promise<void> {
    try {
      const wanted = this.#wantedAlarm();
      const storage = this.ctx.storage;
      if (wanted !== this.#alarmWritten) {
        if (wanted === null) await storage.deleteAlarm();
        else await storage.setAlarm(Math.max(wanted, Date.now()));
        this.#alarmWritten = wanted;
      }
      this.#alarmRetries = 0;
      if (this.#alarmRetryTimer !== null) clearTimeout(this.#alarmRetryTimer);
      this.#alarmRetryTimer = null;
    } catch (error) {
      this.#alarmWritten = undefined;
      this.#report(error, { phase: "alarm" });
      const delay = ALARM_RETRY_DELAYS_MS[this.#alarmRetries];
      if (delay !== undefined && this.#alarmRetryTimer === null) {
        this.#alarmRetries += 1;
        this.#alarmRetryTimer = setTimeout(() => {
          this.#alarmRetryTimer = null;
          this.#scheduleAlarm();
        }, delay);
      }
    }
  }

  /**
   * The SDK alarm handler (D7): reconcile → close timed-out handshakes → expire due rows →
   * recompute. Acts only on due rows and sockets (idempotent predicates), so early, late and
   * duplicate firings are harmless. Never throws.
   */
  async #runAlarm(): Promise<void> {
    this.#alarmHandlerRan = true;
    // The runtime consumed the slot; the next recompute must write it again.
    this.#alarmWritten = undefined;
    try {
      const store = this.#store;
      if (store !== null) {
        const reconciled = this.#tryReconcile();
        this.#closeTimedOutHandshakes(Date.now());
        // Q-12 (repair-alarm audit F1): an alarm that fires for another deadline (handshake,
        // expiry, repair) before the idle continuation / back-off time does not sweep early;
        // the idle term stays at `#idleNotBefore` in `#wantedAlarm`.
        const idle = this.#idleDeferred(Date.now()) ? true : this.#tryIdleSweep(Date.now());
        const expired = this.#expireDue(store);
        if (reconciled) this.#repairAt = null;
        if (reconciled && idle && expired) {
          this.#alarmFailures = 0;
          this.#alarmFloor = null;
        } else {
          this.#alarmFailures += 1;
          this.#alarmFloor =
            Date.now() +
            Math.min(REPAIR_DELAY_MS * 2 ** (this.#alarmFailures - 1), MAX_ALARM_BACKOFF_MS);
        }
      }
    } catch (error) {
      this.#report(error, { phase: "alarm" });
    }
    this.#scheduleAlarm();
    await this.#alarmChain;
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
          // Recipients are connected participants only (D14); pending sockets get nothing.
          outbox.recipients = new Map(
            store
              .listParticipants()
              .filter((row) => row.status === "connected")
              .map((row) => [row.participantId, row]),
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
        const attachment = parseActive(socket);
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
    if (outbox.close !== null) {
      this.#closeAllSockets();
      this.#scheduleAlarm();
    }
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

  // ------------------------------------------------------------------ internal test hooks

  /** Installed only when the test binding is present (internal-test-hooks.ts). */
  #testHooks(): InternalTestHooks {
    return Object.freeze({
      accounting: () => this.#accounting().snapshot(),
      validateSnapshots: () => ({
        state: this.#stateSnapshots.view(),
        participants: this.#participantSnapshots.view(),
      }),
      participantsRevision: () => this.#store?.participantsRevision ?? null,
      limiter: (participantId: string) => this.#limiter.snapshot(participantId, Date.now()),
      closingConnections: () => [...this.#closing],
      idle: () => this.#idleView(),
      setIdleSweepBatch: (batch: number) => {
        this.#idleBatch = batch;
      },
      alarmState: () => ({
        written: this.#alarmWritten ?? null,
        retries: this.#alarmRetries,
        retryPending: this.#alarmRetryTimer !== null,
        failures: this.#alarmFailures,
        floor: this.#alarmFloor,
        repairAt: this.#repairAt,
      }),
      fireAlarmRetry: async () => {
        if (this.#alarmRetryTimer === null) return false;
        clearTimeout(this.#alarmRetryTimer);
        this.#alarmRetryTimer = null;
        this.#scheduleAlarm();
        await this.#alarmChain;
        return true;
      },
      setIdleNotBefore: (at: number | null) => {
        this.#idleNotBefore = at;
      },
      markClosingInMemory: (connectionId: string) => {
        this.#closing.add(connectionId);
      },
      clearIdleMemory: () => {
        this.#memSeenAt.clear();
        this.#idleNotBefore = null;
        this.#idleLazyAt = Number.NEGATIVE_INFINITY;
      },
      setScannerOverride: (scan: ScanExceeds | null) => {
        this.#scanOverride = scan;
      },
    });
  }

  // ------------------------------------------------------------------ helpers

  #closeAllSockets(): void {
    for (const timer of this.#handshakeTimers.values()) clearTimeout(timer);
    this.#handshakeTimers.clear();
    // §7.5: a closed room keeps no limiter state; queue records drain on their own (O8).
    this.#limiter.clear();
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      this.#safeClose(socket, closeCodeFor("ROOM_CLOSED"), "ROOM_CLOSED");
    }
  }

  *#socketsFor(participantId: string, connectionId: string): Generator<WebSocket> {
    for (const socket of this.ctx.getWebSockets(SOCKET_TAG)) {
      const attachment = parseActive(socket);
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
      connectedCount: this.#store?.countConnected() ?? 0,
      pendingCount: this.#def.reconnectGraceMs > 0 ? this.#pendingSockets().length : 0,
      stateVersion: room.stateVersion,
    };
  }

  #toParticipant(row: ParticipantRow): Participant<Data> {
    return {
      id: row.participantId,
      connectionId: row.connectionId,
      joinedAt: row.joinedAt,
      data: JSON.parse(row.dataJson) as Data,
      connected: row.status === "connected",
      disconnectedAt: row.disconnectedAt,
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

/** `RATE_LIMITED` for a frame the admission accounting refused (§5.3, §5.6; not violations). */
/** Deadline marker of the `validate` race (Slice 4.2 §4.1). */
const TIMED_OUT: unique symbol = Symbol("validate-timeout");

/** Charged size of a participant list: data JSON plus a fixed size per row (§4.8.13). */
function participantListBytes(rows: readonly ParticipantRow[]): number {
  let bytes = 0;
  for (const row of rows) bytes += utf8ByteLength(row.dataJson) + PARTICIPANT_ROW_BYTES;
  return bytes;
}

function admissionError(reason: "queue-full" | "room-overloaded"): ErrorBody {
  return reason === "queue-full"
    ? {
        ...errorBody(
          "RATE_LIMITED",
          "Too many outstanding requests for this participant; wait for responses.",
        ),
        details: { reason },
      }
    : { ...errorBody("RATE_LIMITED", "The room is overloaded; retry later."), details: { reason } };
}

/** The `id` of a small frame (§4.2), or `null`. Never throws. */
function peekRequestId(message: string | ArrayBuffer, bytes: number): string | null {
  if (typeof message !== "string" || bytes > REJECTION_PEEK_BYTES) return null;
  try {
    const value: unknown = JSON.parse(message);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const id = (value as Record<string, unknown>).id;
    return typeof id === "string" && REQUEST_ID_PATTERN.test(id) ? id : null;
  } catch {
    return null;
  }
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
