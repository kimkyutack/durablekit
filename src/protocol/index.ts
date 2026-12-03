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
  HELLO_MESSAGE_TYPE,
  LEAVE_MESSAGE_TYPE,
  RESUME_TOKEN_PATTERN,
  MAX_HELLO_BYTES,
  HELLO_TIMEOUT_MS,
  HANDSHAKE_CLOSE_REASONS,
  encodeHello,
  encodeLeave,
  readResumeInfo,
  type ClientRequest,
  type HelloPayload,
  type ResumeInfo,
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
