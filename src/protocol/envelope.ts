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
  /**
   * The next resume token. Present only in rooms with a reconnect grace period. Store it
   * immediately (overwriting the previous one): the previous token is already invalid.
   */
  readonly resume?: ResumeInfo;
  /** `true` only when this admission verified a resume token. Grace-enabled rooms only. */
  readonly resumed?: boolean;
}

// ------------------------------------------------------------------ handshake (Slice 3.3)

/**
 * First frame a client must send in a room with a reconnect grace period
 * (docs/PROTOCOL.md › Handshake). Not a request: it has no `id` and gets no response;
 * success is `dk:welcome`, failure an error frame followed by a close.
 */
export const HELLO_MESSAGE_TYPE = "dk:hello";
/** Ends the participant's membership (`onLeave` reason `"left"`), then the socket closes 1000. */
export const LEAVE_MESSAGE_TYPE = "dk:leave";
/** Heartbeat request type (Slice 4.2b, ADR-0027). Internal: not exported from the package. */
export const PING_MESSAGE_TYPE = "dk:ping";
/** Heartbeat answer type (server → client only). Internal: not exported from the package. */
export const PONG_MESSAGE_TYPE = "dk:pong";
/**
 * The only accepted heartbeat: this exact text (no `id`, no payload, no whitespace). The
 * SDK answers {@link PONG_FRAME}. Any other frame of type `dk:ping` is `INVALID_MESSAGE`.
 * Internal (documented in PROTOCOL.md); not exported from the package.
 */
export const PING_FRAME = '{"v":1,"type":"dk:ping"}';
/** The SDK's answer to {@link PING_FRAME}. Internal; not exported from the package. */
export const PONG_FRAME = '{"v":1,"type":"dk:pong"}';
/** Resume tokens: 32 random bytes, base64url without padding. */
export const RESUME_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** Largest accepted `dk:hello` frame (UTF-8 bytes). */
export const MAX_HELLO_BYTES = 1024;
/** Time from the upgrade until `dk:hello` must have arrived. */
export const HELLO_TIMEOUT_MS = 10_000;
/** Close reasons (with close code 1008) for handshake violations. Not error codes. */
export const HANDSHAKE_CLOSE_REASONS = {
  /** The first frame was not a valid `dk:hello`. */
  required: "HANDSHAKE_REQUIRED",
  /** No `dk:hello` arrived within `HELLO_TIMEOUT_MS`. */
  timeout: "HANDSHAKE_TIMEOUT",
} as const;

/** Payload of `dk:hello`. Omit `resumeToken` for a first connection or after losing it. */
export interface HelloPayload {
  readonly resumeToken?: string;
}

/** `dk:welcome.resume`: the token to present in the next `dk:hello`. */
export interface ResumeInfo {
  readonly token: string;
  /** The room's reconnect grace period in milliseconds. */
  readonly graceMs: number;
}

/**
 * Builds the `dk:hello` frame. Send it as the first frame after the socket opens.
 *
 * @throws TypeError if `resumeToken` is given but does not match `RESUME_TOKEN_PATTERN`.
 */
export function encodeHello(resumeToken?: string | null): string {
  if (resumeToken === undefined || resumeToken === null) {
    return JSON.stringify({ v: PROTOCOL_VERSION, type: HELLO_MESSAGE_TYPE, payload: {} });
  }
  if (typeof resumeToken !== "string" || !RESUME_TOKEN_PATTERN.test(resumeToken)) {
    throw new TypeError("resumeToken must be a token received in dk:welcome.resume.");
  }
  const payload: HelloPayload = { resumeToken };
  return JSON.stringify({ v: PROTOCOL_VERSION, type: HELLO_MESSAGE_TYPE, payload });
}

/** Builds a `dk:leave` request frame. */
export function encodeLeave(requestId: string): string {
  if (typeof requestId !== "string" || !REQUEST_ID_PATTERN.test(requestId)) {
    throw new TypeError("requestId must be 1-128 printable ASCII characters.");
  }
  return JSON.stringify({ v: PROTOCOL_VERSION, type: LEAVE_MESSAGE_TYPE, id: requestId });
}

/** Returns `welcome.resume` when it is present and well-formed, otherwise `null`. */
export function readResumeInfo(welcome: WelcomePayload): ResumeInfo | null {
  const resume: unknown = (welcome as { resume?: unknown } | null)?.resume;
  if (typeof resume !== "object" || resume === null) return null;
  const { token, graceMs } = resume as Record<string, unknown>;
  if (typeof token !== "string" || !RESUME_TOKEN_PATTERN.test(token)) return null;
  if (typeof graceMs !== "number" || !Number.isInteger(graceMs) || graceMs < 0) return null;
  return { token, graceMs };
}

/** Result of reading a pending connection's first frame. Internal. */
export type HelloParseResult =
  { readonly ok: true; readonly resumeToken: string | null } | { readonly ok: false };

/**
 * Parses the first frame of a pending connection. A present but malformed `resumeToken`
 * string is returned as-is (the room rejects it like any wrong token). Never throws.
 */
export function parseHello(text: string): HelloParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false };
  const frame = value as Record<string, unknown>;
  if (frame.v !== PROTOCOL_VERSION || frame.type !== HELLO_MESSAGE_TYPE) return { ok: false };
  const payload = frame.payload;
  if (payload === undefined || payload === null) return { ok: true, resumeToken: null };
  if (typeof payload !== "object" || Array.isArray(payload)) return { ok: false };
  const token = (payload as Record<string, unknown>).resumeToken;
  if (token === undefined || token === null) return { ok: true, resumeToken: null };
  if (typeof token !== "string") return { ok: false };
  return { ok: true, resumeToken: token };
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

type EnvelopeParseFailure = Extract<EnvelopeParseResult, { readonly ok: false }>;

function invalid(
  requestId: string | null,
  message: string,
  details?: FlatJsonObject,
): EnvelopeParseFailure {
  return {
    ok: false,
    requestId,
    code: "INVALID_MESSAGE",
    message,
    ...(details === undefined ? {} : { details }),
  };
}

/** Parses and validates one text frame. Never throws. */
export function parseClientRequest(text: string): EnvelopeParseResult {
  const parsed = parseClientFrame(text, Number.POSITIVE_INFINITY);
  return parsed.ok ? { ok: true, request: parsed.request } : parsed;
}

/** Value and container counts of a parsed frame (Slice 4.1 §5.2). */
export interface FrameCounts {
  readonly values: number;
  readonly containers: number;
}

/** @internal Result of {@link parseClientFrame}. */
export type FrameParseResult =
  | { readonly ok: true; readonly request: ClientRequest; readonly counts: FrameCounts }
  | EnvelopeParseFailure;

/**
 * @internal Parses one text frame, checks that the **whole** parsed frame has at most
 * `valueLimit` values (Slice 4.1 post-parse check, §5.9.4), and validates the envelope.
 * Returns the value and container counts used for admission. Never throws.
 */
export function parseClientFrame(text: string, valueLimit: number): FrameParseResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid(null, "Frame is not valid JSON.");
  }
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  const frame = (isObject ? value : {}) as Record<string, unknown>;
  const requestId =
    typeof frame.id === "string" && REQUEST_ID_PATTERN.test(frame.id) ? frame.id : null;
  const counts = countValues(value, valueLimit);
  if (counts === null) {
    return invalid(requestId, `Frame has more than ${String(valueLimit)} JSON values.`);
  }
  if (!isObject) return invalid(null, "Frame must be a JSON object.");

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
  if (frame.type === HELLO_MESSAGE_TYPE) {
    // Never a request. The room replaces the reason with `handshake-complete` or
    // `handshake-not-enabled`; a pending connection never reaches this parser.
    return invalid(requestId, "dk:hello is only valid as the first frame of a connection.", {
      reason: "handshake-unexpected",
    });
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
    counts,
  };
}

/**
 * Counts every value of a parsed JSON value (the root included) and its containers, with
 * an explicit stack; `null` as soon as the count exceeds `limit`.
 */
function countValues(root: unknown, limit: number): FrameCounts | null {
  let values = 1;
  let containers = 0;
  if (values > limit) return null;
  const stack: object[] = typeof root === "object" && root !== null ? [root] : [];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    containers += 1;
    const children: unknown[] = Array.isArray(current) ? current : Object.values(current);
    values += children.length;
    if (values > limit) return null;
    for (const child of children) {
      if (typeof child === "object" && child !== null) stack.push(child);
    }
  }
  return { values, containers };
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
