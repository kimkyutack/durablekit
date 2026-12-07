import {
  RoomDurableObject,
  type InternalMessageHandler,
  type ResolvedRoomDefinition,
  type ResolvedSyncOptions,
} from "../durable-object/room-object.js";
import { MESSAGE_TYPE_PATTERN, RESERVED_TYPE_PREFIX } from "../protocol/envelope.js";
import type {
  ErrorInfo,
  MessageDefinition,
  RoomOptions,
  SyncOptions,
  SyncResult,
} from "./types.js";

export const DEFAULT_MAX_PARTICIPANTS = 16;
export const MAX_PARTICIPANTS_LIMIT = 1000;
export const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024;
export const MAX_MESSAGE_BYTES_LIMIT = 1024 * 1024;
export const DEFAULT_REQUEST_ID_RETENTION_MS = 10 * 60 * 1000;
export const MAX_REQUEST_ID_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_STATE_BYTES = 1024 * 1024;
export const MIN_STATE_BYTES = 1024;
export const MAX_STATE_BYTES_LIMIT = 4 * 1024 * 1024;
/** Participant cap for sync-enabled rooms until platform verification (D9). */
export const MAX_SYNC_PARTICIPANTS = 100;
/** Default deadline for one `validate` run (Slice 4.2 §4.7, Q-A1). */
export const DEFAULT_VALIDATE_TIMEOUT_MS = 10_000;
/** Bounds of `validateTimeoutMs` (Slice 4.2 §4.7); there is no switch to disable it. */
export const MIN_VALIDATE_TIMEOUT_MS = 100;
export const MAX_VALIDATE_TIMEOUT_MS = 60_000;
/** Bounds of a positive `idleTimeoutMs` (Slice 4.2b, ADR-0027); `0` turns it off. */
export const MIN_IDLE_TIMEOUT_MS = 30_000;
export const MAX_IDLE_TIMEOUT_MS = 60 * 60 * 1000;
/** Upper bound for `reconnectGraceMs` (1 hour, SLICE_3_3_DESIGN D12). */
export const MAX_RECONNECT_GRACE_MS = 60 * 60 * 1000;
/** Default sustained ingress rate per participant (frames per second, Slice 4.1 §9). */
export const DEFAULT_MESSAGES_PER_SECOND = 20;
/** Default ingress burst per participant (frames, Slice 4.1 §9). */
export const DEFAULT_MESSAGE_BURST = 40;
/** Upper bound of `rateLimit.messagesPerSecond` and `rateLimit.burst` (an SDK bound, §10.6). */
const MAX_RATE_LIMIT = 1000;
/** `burst / messagesPerSecond` must not exceed this many seconds (§9). */
const MAX_BURST_SECONDS = 10;

/** Class generated for a room definition; export a subclass of it from your Worker. */
export type RoomDurableObjectClass<State, Data, Env> = new (
  ctx: DurableObjectState,
  env: Env,
) => RoomDurableObject<State, Data, Env>;

export interface RoomDefinition<State, Data, Env> {
  /**
   * Registers the handler for one client message type. Call at module load, before the
   * Durable Object class is first used.
   *
   * @throws TypeError if the type is invalid, reserved (`dk:`), already registered, or the
   * definition is already in use.
   */
  onMessage<Payload, Validated = undefined, Result extends SyncResult = undefined>(
    type: string,
    definition: MessageDefinition<State, Data, Env, Payload, Validated, Result>,
  ): this;

  /**
   * The Durable Object class for this room. Export a named subclass from your Worker and
   * bind it in wrangler.jsonc:
   *
   * ```ts
   * export class GameRoom extends game.DurableObject {}
   * ```
   */
  readonly DurableObject: RoomDurableObjectClass<State, Data, Env>;
}

function integerOption(
  name: string,
  value: number | undefined,
  fallback: number,
  max: number,
  min = 1,
) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new TypeError(`${name} must be an integer from ${String(min)} to ${String(max)}.`);
  }
  return resolved;
}

function resolveRateLimit(value: RoomOptions<unknown, unknown, unknown>["rateLimit"]): {
  readonly messagesPerSecond: number;
  readonly burst: number;
} {
  if (value === undefined) {
    return { messagesPerSecond: DEFAULT_MESSAGES_PER_SECOND, burst: DEFAULT_MESSAGE_BURST };
  }
  if (typeof value !== "object" || (value as unknown) === null || Array.isArray(value)) {
    throw new TypeError("rateLimit must be an object.");
  }
  for (const key of Object.keys(value)) {
    if (key !== "messagesPerSecond" && key !== "burst") {
      throw new TypeError(`rateLimit.${key} is not a known option.`);
    }
  }
  const messagesPerSecond = value.messagesPerSecond ?? DEFAULT_MESSAGES_PER_SECOND;
  if (
    typeof messagesPerSecond !== "number" ||
    !Number.isFinite(messagesPerSecond) ||
    messagesPerSecond < 1 ||
    messagesPerSecond > MAX_RATE_LIMIT
  ) {
    throw new TypeError(
      `rateLimit.messagesPerSecond must be a finite number from 1 to ${String(MAX_RATE_LIMIT)}.`,
    );
  }
  const burst = integerOption(
    "rateLimit.burst",
    value.burst,
    DEFAULT_MESSAGE_BURST,
    MAX_RATE_LIMIT,
  );
  if (burst / messagesPerSecond > MAX_BURST_SECONDS) {
    throw new TypeError(
      `rateLimit.burst (${String(burst)}) must not exceed ${String(MAX_BURST_SECONDS)} seconds of rateLimit.messagesPerSecond (${String(messagesPerSecond)}).`,
    );
  }
  return { messagesPerSecond, burst };
}

function resolveSync<State, Data, View>(
  sync: SyncOptions<State, Data, View> | undefined,
): ResolvedSyncOptions | undefined {
  if (sync === undefined) return undefined;
  if (typeof sync !== "object" || (sync as unknown) === null) {
    throw new TypeError("sync must be an object with a view function.");
  }
  if (typeof sync.view !== "function") throw new TypeError("sync.view must be a function.");
  if (sync.onMetrics !== undefined && typeof sync.onMetrics !== "function") {
    throw new TypeError("sync.onMetrics must be a function.");
  }
  // Type erasure boundary: the room passes `view` a frozen state and `{ id, data }`.
  return {
    view: sync.view as unknown as ResolvedSyncOptions["view"],
    onMetrics: sync.onMetrics,
  };
}

function defaultOnError(error: unknown, info: ErrorInfo): void {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : "non-Error value";
  const where = info.type === undefined ? info.phase : `${info.phase} (type=${info.type})`;
  // Library default for operator visibility; payloads and identities are never logged.
  // eslint-disable-next-line no-console
  console.error(`[durablekit] ${where} failed: ${detail}`);
}

/**
 * Defines a room type: its initial state, limits, lifecycle hooks and message handlers.
 *
 * @example
 * ```ts
 * const game = defineRoom<GameState, { name: string }, Env>({
 *   initialState: () => ({ scores: {} }),
 *   maxParticipants: 4,
 *   onJoin: (ctx) => { ctx.state.scores[ctx.participant.id] ??= 0; },
 * });
 * game.onMessage("score:add", {
 *   payload: (input) => parseAmount(input),
 *   handler: (ctx, amount) => {
 *     ctx.state.scores[ctx.sender.id] = (ctx.state.scores[ctx.sender.id] ?? 0) + amount;
 *     ctx.broadcast("score:changed", ctx.state.scores);
 *   },
 * });
 * export class GameRoom extends game.DurableObject {}
 * ```
 */
export function defineRoom<State, Data = unknown, Env = Cloudflare.Env, View = unknown>(
  options: RoomOptions<State, Data, Env, View>,
): RoomDefinition<State, Data, Env> {
  if (typeof options.initialState !== "function") {
    throw new TypeError("initialState must be a function.");
  }
  const sync = resolveSync(options.sync);
  if (options.onDisconnect !== undefined && typeof options.onDisconnect !== "function") {
    throw new TypeError("onDisconnect must be a function.");
  }
  const requestIdRetentionMs = integerOption(
    "requestIdRetentionMs",
    options.requestIdRetentionMs,
    DEFAULT_REQUEST_ID_RETENTION_MS,
    MAX_REQUEST_ID_RETENTION_MS,
  );
  const reconnectGraceMs = integerOption(
    "reconnectGraceMs",
    options.reconnectGraceMs,
    0,
    MAX_RECONNECT_GRACE_MS,
    0,
  );
  // D12: a resumed session must still be able to retry its last requests idempotently.
  if (reconnectGraceMs > requestIdRetentionMs) {
    throw new TypeError(
      `reconnectGraceMs (${String(reconnectGraceMs)}) must not exceed requestIdRetentionMs (${String(requestIdRetentionMs)}).`,
    );
  }
  const idleTimeoutMs = options.idleTimeoutMs ?? 0;
  if (
    !Number.isInteger(idleTimeoutMs) ||
    (idleTimeoutMs !== 0 &&
      (idleTimeoutMs < MIN_IDLE_TIMEOUT_MS || idleTimeoutMs > MAX_IDLE_TIMEOUT_MS))
  ) {
    throw new TypeError(
      `idleTimeoutMs must be 0 or an integer from ${String(MIN_IDLE_TIMEOUT_MS)} to ${String(MAX_IDLE_TIMEOUT_MS)}.`,
    );
  }
  // ADR-0027 (Q-7): idle only ever disconnects; the seat must survive for a resume.
  if (idleTimeoutMs > 0 && reconnectGraceMs === 0) {
    throw new TypeError("idleTimeoutMs requires reconnectGraceMs > 0.");
  }
  const handlers = new Map<string, InternalMessageHandler<State, Data, Env>>();
  const resolved: ResolvedRoomDefinition<State, Data, Env> = {
    initialState: options.initialState,
    maxParticipants: integerOption(
      "maxParticipants",
      options.maxParticipants,
      DEFAULT_MAX_PARTICIPANTS,
      sync === undefined ? MAX_PARTICIPANTS_LIMIT : MAX_SYNC_PARTICIPANTS,
    ),
    maxMessageBytes: integerOption(
      "maxMessageBytes",
      options.maxMessageBytes,
      DEFAULT_MAX_MESSAGE_BYTES,
      MAX_MESSAGE_BYTES_LIMIT,
    ),
    requestIdRetentionMs,
    reconnectGraceMs,
    maxStateBytes: integerOption(
      "maxStateBytes",
      options.maxStateBytes,
      DEFAULT_MAX_STATE_BYTES,
      MAX_STATE_BYTES_LIMIT,
      MIN_STATE_BYTES,
    ),
    validateTimeoutMs: integerOption(
      "validateTimeoutMs",
      options.validateTimeoutMs,
      DEFAULT_VALIDATE_TIMEOUT_MS,
      MAX_VALIDATE_TIMEOUT_MS,
      MIN_VALIDATE_TIMEOUT_MS,
    ),
    idleTimeoutMs,
    sync,
    rateLimit: resolveRateLimit(options.rateLimit),
    onJoin: options.onJoin,
    onLeave: options.onLeave,
    onDisconnect: options.onDisconnect,
    onError: options.onError ?? defaultOnError,
    handlers,
  };

  let roomClass: RoomDurableObjectClass<State, Data, Env> | undefined;

  const definition: RoomDefinition<State, Data, Env> = {
    onMessage(type, messageDefinition) {
      if (roomClass !== undefined) {
        throw new TypeError(
          `Cannot register "${type}": handlers must be registered before the room class is used.`,
        );
      }
      if (!MESSAGE_TYPE_PATTERN.test(type) || type.startsWith(RESERVED_TYPE_PREFIX)) {
        throw new TypeError(
          `Invalid message type ${JSON.stringify(type)}: must match ${MESSAGE_TYPE_PATTERN.source} and not start with "${RESERVED_TYPE_PREFIX}".`,
        );
      }
      if (handlers.has(type)) throw new TypeError(`Message type "${type}" is already registered.`);
      if (typeof messageDefinition.payload !== "function") {
        throw new TypeError(`Message type "${type}" needs a payload parser function.`);
      }
      if (typeof messageDefinition.handler !== "function") {
        throw new TypeError(`Message type "${type}" needs a handler function.`);
      }
      if (
        messageDefinition.idempotent !== undefined &&
        typeof messageDefinition.idempotent !== "boolean"
      ) {
        throw new TypeError(`Message type "${type}": idempotent must be a boolean.`);
      }
      // Type erasure boundary: the pipeline passes each handler exactly the payload its own
      // parser produced and the value its own validate returned.
      handlers.set(type, messageDefinition as unknown as InternalMessageHandler<State, Data, Env>);
      return this;
    },

    get DurableObject() {
      roomClass ??= class extends RoomDurableObject<State, Data, Env> {
        constructor(ctx: DurableObjectState, env: Env) {
          super(ctx, env, resolved);
        }
      };
      return roomClass;
    },
  };
  return definition;
}
