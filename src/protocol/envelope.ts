/**
 * Wire protocol v1 (docs/PROTOCOL.md, ADR-0015). Versioned independently of the package.
 *
 * This module has no Cloudflare imports so browser clients can use it via
 * `durablekit/protocol`.
 */

export const PROTOCOL_VERSION = 1;
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [PROTOCOL_VERSION];

/** Message types: 1–64 chars, start alphanumeric, then letters, digits, `:` `.` `_` `-`. */
export const MESSAGE_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;

/** Request ids: 1–128 printable ASCII characters without spaces (e.g. a UUID). */
export const REQUEST_ID_PATTERN = /^[\x21-\x7E]{1,128}$/;

/** Prefix reserved for DurableKit system messages; applications cannot register it. */
export const RESERVED_TYPE_PREFIX = "dk:";

/** Maximum nesting depth of a request payload (objects/arrays); deeper → INVALID_MESSAGE. */
export const MAX_PAYLOAD_DEPTH = 64;

/** A JSON scalar. */
export type JsonScalar = string | number | boolean | null;

/**
 * Flat JSON object of scalars or scalar arrays. Used for values that cross the Durable
 * Object RPC boundary (room metadata, error details): workers-types' RPC mapping cannot
 * expand recursive JSON types (TS2589), and flat values keep these small and predictable.
 */
export type FlatJsonObject = Readonly<Record<string, JsonScalar | readonly JsonScalar[]>>;

/** Client → server request. Unknown extra fields are ignored for forward compatibility. */
export interface ClientRequest<Payload = unknown> {
  readonly v: typeof PROTOCOL_VERSION;
  readonly type: string;
  /**
   * Client-chosen request id; echoed in the response. Reuse it only to retry the *same*
   * request: within the retention window the room applies it at most once and replays
   * the stored result (docs/PROTOCOL.md › Idempotency).
   */
  readonly id: string;
  readonly payload?: Payload;
}

export interface ErrorBody {
  /** A stable code from ERROR_CODES, or an application-defined code. */
  readonly code: string;
  /** Human-readable, safe to show to developers; never contains internals. */
  readonly message: string;
  readonly details?: FlatJsonObject;
}

export interface SuccessResponse<Result = unknown> {
  readonly v: typeof PROTOCOL_VERSION;
  readonly kind: "response";
  readonly id: string;
  readonly ok: true;
  /** Value returned by the handler, or `null`. */
  readonly result: Result | null;
  /** Room state version right after this request committed (for a replay: the original's). */
  readonly stateVersion: number;
  /** Present (and `true`) only when this is a stored result replayed for a retried id. */
  readonly replayed?: true;
}

export interface ErrorResponse {
  readonly v: typeof PROTOCOL_VERSION;
  readonly kind: "response";
  /** The request id, or `null` when the frame was too malformed to read one. */
  readonly id: string | null;
  readonly ok: false;
  readonly error: ErrorBody;
}

/** Server → client push, not tied to a request. Types prefixed `dk:` are system events. */
export interface EventMessage<Payload = unknown> {
  readonly v: typeof PROTOCOL_VERSION;
  readonly kind: "event";
  readonly type: string;
  readonly payload: Payload | null;
}

export type ResponseMessage<Result = unknown> = SuccessResponse<Result> | ErrorResponse;
export type ServerMessage = ResponseMessage | EventMessage;

/** Payload of the `dk:welcome` event sent right after a connection is admitted. */
export interface WelcomePayload<View = unknown> {
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly roomId: string;
  readonly participantId: string;
  readonly connectionId: string;
  readonly rejoin: boolean;
  /** Room state version after the join committed (including any `onJoin` change). */
  readonly stateVersion: number;
  /** The joiner's view of that version. Present only when the room configures `sync`. */
  readonly state?: View;
}

/**
 * The only client-sendable `dk:` request type: returns the requester's current snapshot.
 * Its payload must be absent or `null`.
 */
export const SYNC_REQUEST_TYPE = "dk:sync";

/** Largest encoded `dk:state`, `dk:welcome` or `dk:sync` response frame (UTF-8 bytes). */
export const MAX_SYNC_FRAME_BYTES = 1024 * 1024;

/** Payload of the `dk:state` event: the recipient's full view at `stateVersion`. */
export interface StatePayload<View = unknown> {
  readonly stateVersion: number;
  readonly state: View;
}

/** `result` of a successful `dk:sync` response. */
export interface SyncSnapshot<View = unknown> {
  readonly stateVersion: number;
  readonly state: View;
}

/**
 * Payload of the `dk:sync-error` event, sent in place of `dk:state` when this recipient's
 * snapshot for `stateVersion` could not be built (`view-failed`) or was skipped by the
 * per-commit fan-out budget (`fanout-budget`). Clients must tolerate unknown `reason`s.
 */
export interface SyncErrorPayload {
  readonly stateVersion: number;
  readonly code: "INTERNAL_ERROR";
  readonly reason: "view-failed" | "fanout-budget";
}

export type EnvelopeParseResult =
  | { readonly ok: true; readonly request: ClientRequest }
  | {
      readonly ok: false;
      readonly requestId: string | null;
      readonly code: "INVALID_MESSAGE" | "UNSUPPORTED_PROTOCOL_VERSION";
      readonly message: string;
      readonly details?: FlatJsonObject;
    };

function invalid(requestId: string | null, message: string): EnvelopeParseResult {
  return { ok: false, requestId, code: "INVALID_MESSAGE", message };
}

/** Parses and validates one text frame. Never throws. */
export function parseClientRequest(text: string): EnvelopeParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid(null, "Frame is not valid JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(null, "Frame must be a JSON object.");
  }
  const frame = value as Record<string, unknown>;
  const requestId =
    typeof frame.id === "string" && REQUEST_ID_PATTERN.test(frame.id) ? frame.id : null;

  if (!("v" in frame)) return invalid(requestId, "Missing protocol version field `v`.");
  if (typeof frame.v !== "number" || !Number.isInteger(frame.v)) {
    return invalid(requestId, "Protocol version `v` must be an integer.");
  }
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(frame.v)) {
    return {
      ok: false,
      requestId,
      code: "UNSUPPORTED_PROTOCOL_VERSION",
      message: `Protocol version ${String(frame.v)} is not supported.`,
      details: { supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS] },
    };
  }
  if (typeof frame.type !== "string" || !MESSAGE_TYPE_PATTERN.test(frame.type)) {
    return invalid(requestId, "Field `type` must match " + MESSAGE_TYPE_PATTERN.source + ".");
  }
  if (requestId === null) {
    return invalid(null, "Field `id` must be 1-128 printable ASCII characters.");
  }
  if (exceedsDepth(frame.payload, MAX_PAYLOAD_DEPTH)) {
    return invalid(
      requestId,
      `Field \`payload\` is nested deeper than ${String(MAX_PAYLOAD_DEPTH)} levels.`,
    );
  }
  return {
    ok: true,
    request: { v: PROTOCOL_VERSION, type: frame.type, id: requestId, payload: frame.payload },
  };
}

/** True if `value` nests objects/arrays more than `limit` levels deep. Iterative. */
export function exceedsDepth(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [current, depth] = entry;
    if (typeof current !== "object" || current === null) continue;
    const level = depth + 1;
    if (level > limit) return true;
    for (const child of Array.isArray(current) ? current : Object.values(current)) {
      if (typeof child === "object" && child !== null) stack.push([child, level]);
    }
  }
  return false;
}

export function errorResponse(id: string | null, error: ErrorBody): ErrorResponse {
  return { v: PROTOCOL_VERSION, kind: "response", id, ok: false, error };
}

export function eventMessage(type: string, payload: unknown): EventMessage {
  return { v: PROTOCOL_VERSION, kind: "event", type, payload: payload ?? null };
}
