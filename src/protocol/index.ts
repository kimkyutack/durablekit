/**
 * `durablekit/protocol` — wire protocol types and constants with no Cloudflare runtime
 * imports, safe to use from browser or other client code.
 *
 * @packageDocumentation
 */

export {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  MESSAGE_TYPE_PATTERN,
  REQUEST_ID_PATTERN,
  RESERVED_TYPE_PREFIX,
  MAX_PAYLOAD_DEPTH,
  MAX_SYNC_FRAME_BYTES,
  type ClientRequest,
  type ErrorBody,
  type ErrorResponse,
  type FlatJsonObject,
  type JsonScalar,
  type EventMessage,
  type ResponseMessage,
  type ServerMessage,
  type SuccessResponse,
  type StatePayload,
  type SyncErrorPayload,
  type SyncSnapshot,
  type WelcomePayload,
} from "./envelope.js";
export {
  APPLICATION_ERROR_CODE_PATTERN,
  CLOSE_CODES,
  ERROR_CODES,
  type ErrorCode,
} from "./error-codes.js";
