import type { ErrorBody, FlatJsonObject } from "../protocol/envelope.js";

/** Recursively read-only view, used for state snapshots that must not be mutated. */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/**
 * Anything a synchronous hook may return: a JSON-compatible value or nothing. Promises
 * (any object with `then`) are excluded, so an `async` handler is a compile error.
 */
// `void` must be accepted so that block-bodied hooks without a `return` compile.
export type SyncResult =
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- see comment above
  | void
  | undefined
  | null
  | string
  | number
  | boolean
  | readonly unknown[]
  | (object & { readonly then?: never });

export type RoomStatus = "open" | "closed";

/** Public description of a room. */
export interface RoomInfo {
  readonly id: string;
  readonly status: RoomStatus;
  readonly createdAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  /** Effective participant limit for this room. */
  readonly maxParticipants: number;
  /** Application metadata supplied to `createRoom`, or `null`. */
  readonly metadata: FlatJsonObject | null;
  /** Seats: connected participants plus disconnected ones still within their grace period. */
  readonly participantCount: number;
  /** Participants whose current connection is open. Equals `participantCount` when grace is 0. */
  readonly connectedCount: number;
  /** Sockets that are open but have not completed the `dk:hello` handshake (grace > 0 only). */
  readonly pendingCount: number;
  /** Increments on every committed state change. */
  readonly stateVersion: number;
}

/** Result type of room RPC methods and Worker helpers. They never throw for expected errors. */
export type RoomResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ErrorBody };

export interface CreateRoomOptions {
  /** Lower than or equal to the room definition's `maxParticipants`. */
  readonly maxParticipants?: number;
  /** Flat application metadata (≤ 4 KiB as JSON), e.g. `{ mode: "duel" }`; passed to `initialState`. */
  readonly metadata?: FlatJsonObject;
}

/** Identity the application's Worker passes to `connectToRoom` after authenticating. */
export interface ParticipantIdentity<Data = unknown> {
  /** Stable participant id (1–128 printable ASCII characters), e.g. your user id. */
  readonly id: string;
  /** JSON-serializable data visible to handlers (≤ 4 KiB). */
  readonly data?: Data;
}

export interface Participant<Data = unknown> {
  readonly id: string;
  /** Id of the participant's current connection; changes when it reconnects. */
  readonly connectionId: string;
  readonly joinedAt: number;
  readonly data: Data;
  /** `false` while the participant is disconnected within its grace period (grace > 0 only). */
  readonly connected: boolean;
  /** When the connection was lost, while `connected` is `false`; otherwise `null`. */
  readonly disconnectedAt: number | null;
}

interface BaseContext<Data, Env> {
  readonly room: RoomInfo;
  readonly env: Env;
  /** `Date.now()` captured when the step started. */
  readonly now: number;
  readonly participants: readonly Participant<Data>[];
  /** State version this context observed. */
  readonly stateVersion: number;
}

/**
 * Context for `validate`. Runs before the state transition and may `await`.
 * `state` is a read-only snapshot that can be stale by the time `handler` runs.
 */
/**
 * Context for the asynchronous `validate` step. Everything in it is a read-only snapshot:
 * since Slice 4.2, `state`, `participants` (including each `data`) and `sender` are deeply
 * frozen at runtime and may be shared with other `validate` runs that saw the same state
 * version or participant list. Writing to them throws, and the request fails with
 * `INTERNAL_ERROR`. Do not keep `ctx` after `validate` returns.
 */
export interface ValidateContext<State, Data, Env> extends BaseContext<Data, Env> {
  readonly state: DeepReadonly<State>;
  readonly sender: Participant<Data>;
  readonly type: string;
  readonly requestId: string;
}

export interface BroadcastOptions {
  /** Participant ids that should not receive the event. */
  readonly exclude?: readonly string[];
}

/**
 * Context for synchronous state transitions (`handler`, `onJoin`, `onLeave`).
 * `state` is a private draft of the **latest** committed state: mutate it, or assign a new
 * value. Changes and queued messages are committed atomically when the hook returns, or
 * discarded if it throws.
 */
export interface MutationContext<State, Data, Env> extends BaseContext<Data, Env> {
  state: State;
  /** Queue an event to every connected participant; sent only after commit. */
  broadcast(type: string, payload?: unknown, options?: BroadcastOptions): void;
  /** Queue an event to one participant; sent only after commit. Unknown ids are ignored. */
  sendTo(participantId: string, type: string, payload?: unknown): void;
  /** Close the room after this transition commits. All sockets close with 4410. */
  closeRoom(reason?: string): void;
}

export interface HandlerContext<State, Data, Env> extends MutationContext<State, Data, Env> {
  readonly sender: Participant<Data>;
  readonly type: string;
  readonly requestId: string;
}

export interface JoinContext<State, Data, Env> extends MutationContext<State, Data, Env> {
  readonly participant: Participant<Data>;
  /**
   * `true` when this participant already held a seat before this admission: a replaced
   * connection, a resumed session, or (grace > 0) a token-less takeover of the seat.
   */
  readonly rejoin: boolean;
  /**
   * `true` only when the client proved continuity with a valid resume token (grace > 0).
   * Implies `rejoin`. Throw in `onJoin` when `rejoin && !resumed` to refuse token-less takeovers.
   */
  readonly resumed: boolean;
}

/** Context for `onDisconnect` (rooms with `reconnectGraceMs > 0`). */
export interface DisconnectContext<State, Data, Env> extends MutationContext<State, Data, Env> {
  /** The participant as it was before the disconnect (`connected: true`). */
  readonly participant: Participant<Data>;
  /**
   * `closed`: close frame; `error`: socket error; `stale`: found without a live socket, or
   * still bound to a socket the server is closing for rate limiting (4429) whose close event
   * has not arrived; `idle`: no counted frame within `idleTimeoutMs` (closed 4408).
   */
  readonly cause: "closed" | "error" | "stale" | "idle";
  /** When the seat is released unless the participant reconnects (`now + reconnectGraceMs`). */
  readonly expiresAt: number;
}

export interface LeaveContext<State, Data, Env> extends MutationContext<State, Data, Env> {
  readonly participant: Participant<Data>;
  /**
   * - `left`: the client sent `dk:leave`.
   * - `expired`: the reconnect grace period ended (grace > 0).
   * - `disconnected`: the socket closed or errored (grace 0).
   * - `stale`: found without a live socket, or bound to a socket being closed with 4429
   *   whose close event has not arrived (grace 0).
   */
  readonly reason: "left" | "expired" | "disconnected" | "stale";
}

export interface MessageDefinition<State, Data, Env, Payload, Validated, Result> {
  /**
   * Idempotency (default `true`): within `requestIdRetentionMs` a request id is applied at
   * most once per participant; a retry with the same type and payload replays the stored
   * result (`replayed: true`), a different one gets `IDEMPOTENCY_CONFLICT`.
   *
   * Set `false` for high-frequency, naturally idempotent messages (e.g. "set my cursor
   * position"): they are not recorded, never replayed, never conflict, do not count toward
   * the per-participant ledger limits — and a retried id **runs the handler again**.
   */
  readonly idempotent?: boolean;
  /**
   * Runtime payload parser. Return the typed payload or throw (a `RoomError`, or anything
   * else, which becomes `INVALID_MESSAGE`). Must be synchronous.
   */
  readonly payload: (input: unknown) => Payload;
  /**
   * Optional asynchronous pre-check (authorization, lookups). Throw `RoomError` to reject.
   * The returned value is passed to `handler`. Do not rely on the snapshot still being
   * current: re-check preconditions in `handler`.
   */
  readonly validate?: (
    ctx: ValidateContext<State, Data, Env>,
    payload: Payload,
  ) => Validated | Promise<Validated>;
  /**
   * Synchronous state transition on the latest state. Never `await` here. Return a
   * JSON-compatible result for the sender, or nothing.
   */
  readonly handler: (
    ctx: HandlerContext<State, Data, Env>,
    payload: Payload,
    validated: Validated,
  ) => Result;
}

/**
 * Where an unexpected error happened. For messages: `payload` covers the synchronous
 * pre-checks and payload parsing, `validate` the async pre-check, and `handler` the
 * transition (including encoding its result).
 */
export interface ErrorInfo {
  readonly phase:
    | "startup"
    | "create"
    | "payload"
    | "validate"
    | "handler"
    | "join"
    | "leave"
    | "sync"
    | "handshake"
    | "disconnect"
    | "alarm";
  readonly type?: string;
  readonly requestId?: string;
  readonly participantId?: string;
  /** For `phase: "sync"`: the state version whose snapshot could not be built or sent. */
  readonly stateVersion?: number;
}

/** Identity passed to `sync.view`: only what is stable for a participant. Deep-frozen. */
export interface SyncParticipant<Data = unknown> {
  readonly id: string;
  readonly data: DeepReadonly<Data>;
}

/**
 * Cost counters reported after each snapshot fan-out (experimental). Contains no state, no
 * views and no participant ids.
 */
export interface SyncMetrics {
  readonly trigger: "commit" | "welcome" | "sync-request";
  readonly stateVersion: number;
  /** UTF-8 bytes of the committed state JSON. */
  readonly stateBytes: number;
  /** Recipients considered (1 for `welcome` and `sync-request`). */
  readonly recipients: number;
  /** `view` calls made (including ones that failed or whose frame was discarded). */
  readonly viewsComputed: number;
  readonly viewFailures: number;
  /** Recipients that got `dk:sync-error` (`fanout-budget`) instead of a snapshot. */
  readonly skippedByBudget: number;
  /** UTF-8 bytes of the snapshot frames queued for sending. */
  readonly frameBytesTotal: number;
  readonly frameBytesMax: number;
  /**
   * Wall-clock milliseconds of the fan-out. Workers do not advance the clock during
   * synchronous execution, so this is usually 0 in production. Not a CPU measurement.
   */
  readonly elapsedMs: number;
}

/**
 * Opt-in authoritative state synchronization (docs/PROTOCOL.md › State sync).
 *
 * The SDK never sends raw state: each participant receives only what `view` returns for it.
 */
export interface SyncOptions<State, Data = unknown, View = unknown> {
  /**
   * Builds what one participant may see of the authoritative state. Called after each
   * state-changing commit (once per connected participant), on join (for `dk:welcome`) and
   * on `dk:sync`.
   *
   * **Contract (normative):** `view` must be synchronous, pure and deterministic — for the
   * same `(state, participant.id, participant.data)` it must always return the same JSON.
   * It must not read time (`Date.now()`), use randomness (`Math.random()`,
   * `crypto.randomUUID()`), access the network or storage, change anything outside its
   * return value, do asynchronous work, depend on anything but its two arguments, or do
   * excessive CPU work (it blocks the whole room). A view that breaks this can send
   * different snapshots for the same `stateVersion`. Both arguments are deep-frozen at
   * runtime. A view is also your access control: return only what this participant may see.
   */
  readonly view: (state: DeepReadonly<State>, participant: SyncParticipant<Data>) => View;
  /**
   * Optional, experimental: called once after each fan-out with cost counters. Exceptions
   * are reported to `onError` and never affect delivery.
   */
  readonly onMetrics?: (metrics: SyncMetrics) => void;
}

export interface RoomOptions<State, Data, Env, View = unknown> {
  /** Builds the initial authoritative state when the room is created. Synchronous. */
  readonly initialState: (init: {
    readonly roomId: string;
    readonly metadata: FlatJsonObject | null;
  }) => State;
  /**
   * Default and upper bound for per-room limits. Default 16, max 1000 (max 100 when `sync`
   * is configured).
   */
  readonly maxParticipants?: number;
  /** Largest accepted text frame in UTF-8 bytes; larger frames close with 1009. Default 16 KiB. */
  readonly maxMessageBytes?: number;
  /**
   * How long applied request ids are remembered (replay / conflict detection). Default 10 min.
   * Per participant at most 256 results are replayable (older ones answer
   * `REQUEST_RESULT_UNAVAILABLE`) and at most 4 096 ids are remembered (beyond: `RATE_LIMITED`).
   */
  readonly requestIdRetentionMs?: number;
  /** Synchronous; runs when a participant is admitted. Throw `RoomError` to reject the join. */
  readonly onJoin?: (ctx: JoinContext<State, Data, Env>) => SyncResult;
  /** Synchronous; runs when a participant's membership ends (see `LeaveContext.reason`). */
  readonly onLeave?: (ctx: LeaveContext<State, Data, Env>) => SyncResult;
  /**
   * Synchronous, grace > 0 only: runs when a connected participant's socket is lost. The
   * seat and state are kept until the participant reconnects or the grace period ends
   * (`onLeave` reason `expired`). If it throws, the participant is still marked disconnected.
   */
  readonly onDisconnect?: (ctx: DisconnectContext<State, Data, Env>) => SyncResult;
  /**
   * Experimental. How long a lost participant keeps its seat (milliseconds, 0 – 3 600 000,
   * at most `requestIdRetentionMs`). Default `0`: a disconnect ends the membership at once,
   * exactly as before. With a positive value clients must send `dk:hello` as their first
   * frame and can resume with the token from `dk:welcome.resume` (docs/PROTOCOL.md › Handshake).
   */
  readonly reconnectGraceMs?: number;
  /** Receives unexpected errors (never sent to clients). Defaults to a one-line console.error. */
  readonly onError?: (error: unknown, info: ErrorInfo) => void;
  /**
   * Largest stored state JSON in UTF-8 bytes (default 1 MiB, 1 KiB – 4 MiB). A transition
   * that would leave a larger state rolls back with `INTERNAL_ERROR`.
   */
  readonly maxStateBytes?: number;
  /**
   * Deadline for one `validate` run, in milliseconds (integer, 100 – 60 000, default 10 000;
   * it cannot be disabled). When it passes, the request is answered `REQUEST_TIMEOUT`
   * (`details.reason: "validate-timeout"`), nothing is applied or recorded, and the
   * connection's next request starts. The `validate` promise is not cancelled: its late
   * result is ignored. Until it settles it still counts against the participant's and the
   * room's validate limits (docs/PROTOCOL.md › Validate deadline).
   */
  readonly validateTimeoutMs?: number;
  /**
   * Connection liveness timeout in milliseconds (Slice 4.2b, ADR-0027): `0` (default, off)
   * or an integer 30 000 – 3 600 000. Requires `reconnectGraceMs > 0`. A connection that
   * sends no counted frame (an admitted request, an admitted `dk:sync`, or the exact
   * heartbeat `{"v":1,"type":"dk:ping"}`) for this long is disconnected
   * (`onDisconnect({ cause: "idle" })`) and closed with 4408 `IDLE_TIMEOUT`, within
   * 1.25 × the timeout plus alarm latency; the participant keeps the seat for the grace
   * period and can resume. It measures connection liveness, not player activity.
   */
  readonly idleTimeoutMs?: number;
  /** Opt-in per-participant state snapshots (`dk:state`, `dk:welcome.state`, `dk:sync`). */
  readonly sync?: SyncOptions<State, Data, View>;
  /**
   * Per-participant ingress token bucket (Slice 4.1). Every frame of an admitted connection
   * takes one token; without one it is answered `RATE_LIMITED` (`message-rate-limited`), and
   * sustained violation closes the connection with 4429. There is no switch to disable it.
   *
   * - `messagesPerSecond`: refill rate, finite, 1 – 1 000. Default 20.
   * - `burst`: bucket size, integer, 1 – 1 000, at most 10 seconds of the rate. Default 40.
   *
   * 1 000/s is an SDK bound, not a throughput Cloudflare guarantees.
   */
  readonly rateLimit?: {
    readonly messagesPerSecond?: number;
    readonly burst?: number;
  };
}
