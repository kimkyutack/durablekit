/**
 * Stable error codes (docs/ERROR_CODES.md, ADR-0015).
 *
 * Every code maps to a fixed HTTP status (used for RPC results and HTTP responses) and,
 * where a socket can be closed because of it, a WebSocket close code (`4000 + status`).
 * From the first published release the set only grows: codes are never removed, renamed
 * or reused with a different meaning (ADR-0015, amended). `DUPLICATE_REQUEST` was removed
 * before any release (Slice 3.1).
 */
export const ERROR_CODES = {
  INVALID_MESSAGE: {
    httpStatus: 400,
    closeCode: null,
    description: "The frame is not a valid protocol v1 message, or its payload failed validation.",
  },
  UNSUPPORTED_PROTOCOL_VERSION: {
    httpStatus: 400,
    closeCode: null,
    description: "The message declares a protocol version this server does not support.",
  },
  UNKNOWN_MESSAGE_TYPE: {
    httpStatus: 400,
    closeCode: null,
    description: "No handler is registered for the message type.",
  },
  INVALID_REQUEST: {
    httpStatus: 400,
    closeCode: 4400,
    description: "The connection or administrative request is malformed.",
  },
  UNAUTHORIZED: {
    httpStatus: 401,
    closeCode: 4401,
    description: "The request carries no participant identity.",
  },
  RESUME_REJECTED: {
    httpStatus: 401,
    closeCode: 4401,
    description:
      "The resume token is not valid for this participant's session (unknown, already used, expired or revoked). Delete it and reconnect without a token.",
  },
  FORBIDDEN: {
    httpStatus: 403,
    closeCode: 4403,
    description: "The participant is not allowed to perform this action.",
  },
  ROOM_NOT_FOUND: {
    httpStatus: 404,
    closeCode: 4404,
    description: "The room has not been created.",
  },
  ROOM_ALREADY_EXISTS: {
    httpStatus: 409,
    closeCode: null,
    description: "The room was already created.",
  },
  ROOM_FULL: {
    httpStatus: 409,
    closeCode: 4409,
    description: "The room has reached its participant limit.",
  },
  IDEMPOTENCY_CONFLICT: {
    httpStatus: 409,
    closeCode: null,
    description:
      "The request id was already used with a different message type or payload (applied within the retention window, or in progress).",
  },
  REQUEST_RESULT_UNAVAILABLE: {
    httpStatus: 409,
    closeCode: null,
    description:
      "The request id was already applied, but its result cannot be replayed (details.reason: legacy, evicted or result-too-large). Treat as applied with an unknown result.",
  },
  ROOM_CLOSED: {
    httpStatus: 410,
    closeCode: 4410,
    description: "The room is closed and accepts no connections or messages.",
  },
  UPGRADE_REQUIRED: {
    httpStatus: 426,
    closeCode: null,
    description: "The request must be a WebSocket upgrade.",
  },
  RATE_LIMITED: {
    httpStatus: 429,
    closeCode: 4429,
    description:
      "Too many requests (details.reason: idempotency-ledger-full, sync-rate-limited or handshake-pending-limit); general rate limiting arrives in Phase 4.",
  },
  INTERNAL_ERROR: {
    httpStatus: 500,
    closeCode: 4500,
    description: "An unexpected server error occurred. Details are never sent to clients.",
  },
  STORAGE_UNAVAILABLE: {
    httpStatus: 503,
    closeCode: 4503,
    description: "The room's SQLite storage is unavailable or in an unexpected state.",
  },
  REQUEST_TIMEOUT: {
    httpStatus: 504,
    closeCode: null,
    description:
      "The request's validate step did not settle within validateTimeoutMs (details.reason: validate-timeout). Nothing was applied or recorded; resend with the same id.",
  },
} as const satisfies Record<
  string,
  { httpStatus: number; closeCode: number | null; description: string }
>;

/** A stable DurableKit error code. Applications may also use their own codes. */
export type ErrorCode = keyof typeof ERROR_CODES;

/** WebSocket close codes used by DurableKit besides the per-error codes above. */
export const CLOSE_CODES = {
  /** RFC 6455 normal closure (also after `dk:leave`). */
  NORMAL: 1000,
  /** RFC 6455 policy violation: a handshake error (reason: `HANDSHAKE_REQUIRED` / `HANDSHAKE_TIMEOUT`). */
  POLICY_VIOLATION: 1008,
  /** A frame exceeded `maxMessageBytes`. */
  MESSAGE_TOO_LARGE: 1009,
  /** The connection's metadata was missing or invalid; the server cannot continue. */
  INTERNAL: 1011,
  /** The same participant connected again; this older connection was replaced. */
  SESSION_REPLACED: 4001,
  /** Close code used when an application-defined error code rejects a join. */
  APPLICATION_REJECTED: 4400,
  /**
   * The connection sent no counted frame within the room's `idleTimeoutMs` (Slice 4.2b,
   * ADR-0027; reason `IDLE_TIMEOUT`). The participant stays seated for the reconnect grace
   * period: reconnect with the resume token.
   */
  IDLE_TIMEOUT: 4408,
} as const;

/** Application error codes: upper snake case, 2–64 characters. */
export const APPLICATION_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_CODES, code);
}

/** HTTP status for a stable code; application-defined codes map to 400. */
export function httpStatusFor(code: string): number {
  return isErrorCode(code) ? ERROR_CODES[code].httpStatus : 400;
}

/** WebSocket close code used when `code` ends a connection. */
export function closeCodeFor(code: string): number {
  if (!isErrorCode(code)) return CLOSE_CODES.APPLICATION_REJECTED;
  return ERROR_CODES[code].closeCode ?? CLOSE_CODES.APPLICATION_REJECTED;
}
