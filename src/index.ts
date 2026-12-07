/**
 * DurableKit — TypeScript toolkit for real-time multiplayer applications on
 * Cloudflare Workers and SQLite-backed Durable Objects.
 *
 * Status: pre-alpha, experimental API (ADR-0013). Anything not exported here is internal.
 *
 * @packageDocumentation
 */

export { RoomError, type RoomErrorOptions } from "./core/room-error.js";
export type { RoomDurableObject } from "./durable-object/room-object.js";
export {
  defineRoom,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_PARTICIPANTS,
  DEFAULT_MESSAGE_BURST,
  DEFAULT_MESSAGES_PER_SECOND,
  DEFAULT_REQUEST_ID_RETENTION_MS,
  type RoomDefinition,
  type RoomDurableObjectClass,
} from "./room/define-room.js";
export type {
  BroadcastOptions,
  CreateRoomOptions,
  DeepReadonly,
  ErrorInfo,
  HandlerContext,
  DisconnectContext,
  JoinContext,
  LeaveContext,
  MessageDefinition,
  MutationContext,
  Participant,
  ParticipantIdentity,
  RoomInfo,
  RoomOptions,
  RoomResult,
  RoomStatus,
  SyncMetrics,
  SyncOptions,
  SyncParticipant,
  SyncResult,
  ValidateContext,
} from "./room/types.js";
export {
  closeRoom,
  connectToRoom,
  createRoom,
  getRoomInfo,
  type RoomNamespace,
  type RoomStub,
} from "./worker/room-client.js";
export * from "./protocol/index.js";
