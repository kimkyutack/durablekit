import type { FlatJsonObject } from "../protocol/envelope.js";
import {
  APPLICATION_ERROR_CODE_PATTERN,
  ERROR_CODES,
  isErrorCode,
  type ErrorCode,
} from "../protocol/error-codes.js";

export interface RoomErrorOptions {
  /** JSON-serializable details sent to the client. Never put secrets here. */
  readonly details?: FlatJsonObject;
  /** Server-side cause; never sent to clients. */
  readonly cause?: unknown;
}

/**
 * Throw from `payload`, `validate`, `handler`, `onJoin` or `onLeave` to reject an
 * operation with a stable error code. The code and message are sent to the client;
 * the `cause` is not. Any other thrown value becomes `INTERNAL_ERROR`.
 *
 * @example
 * ```ts
 * if (ctx.state.turn !== ctx.sender.id) throw new RoomError("FORBIDDEN", "Not your turn.");
 * throw new RoomError("CELL_TAKEN", "That cell is already taken.", { details: { cell } });
 * ```
 */
export class RoomError extends Error {
  override readonly name = "RoomError";
  readonly code: string;
  readonly details: FlatJsonObject | undefined;

  constructor(code: ErrorCode | (string & {}), message?: string, options: RoomErrorOptions = {}) {
    if (!APPLICATION_ERROR_CODE_PATTERN.test(code)) {
      throw new TypeError(
        `RoomError code must match ${APPLICATION_ERROR_CODE_PATTERN.source}; got ${JSON.stringify(code)}.`,
      );
    }
    super(message ?? (isErrorCode(code) ? ERROR_CODES[code].description : code), {
      cause: options.cause,
    });
    this.code = code;
    this.details = options.details;
  }
}
