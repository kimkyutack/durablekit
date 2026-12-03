import {
  MAX_JSON_BYTES,
  PARTICIPANT_HEADER,
  PARTICIPANT_ID_PATTERN,
  ROOM_HEADER,
  ROOM_ID_PATTERN,
} from "../durable-object/room-object.js";
import { ERROR_CODES, type ErrorCode } from "../protocol/error-codes.js";
import type {
  CreateRoomOptions,
  ParticipantIdentity,
  RoomInfo,
  RoomResult,
} from "../room/types.js";

/** The subset of a room Durable Object stub the Worker helpers use. */
export interface RoomStub {
  fetch(request: Request): Promise<Response>;
  createRoom(roomId: string, options?: CreateRoomOptions): Promise<RoomResult<RoomInfo>>;
  getRoomInfo(): Promise<RoomResult<RoomInfo>>;
  closeRoom(reason?: string): Promise<RoomResult<RoomInfo>>;
}

/** A Durable Object namespace binding whose class comes from `defineRoom(...).DurableObject`. */
export interface RoomNamespace {
  getByName(name: string): RoomStub;
}

function failure<T>(code: ErrorCode, message?: string): RoomResult<T> {
  return { ok: false, error: { code, message: message ?? ERROR_CODES[code].description } };
}

function jsonError(code: ErrorCode, message?: string): Response {
  return Response.json(
    { error: { code, message: message ?? ERROR_CODES[code].description } },
    { status: ERROR_CODES[code].httpStatus },
  );
}

async function call<T>(roomId: string, fn: () => Promise<RoomResult<T>>): Promise<RoomResult<T>> {
  if (!ROOM_ID_PATTERN.test(roomId)) return failure("INVALID_REQUEST", "Invalid room id.");
  try {
    return await fn();
  } catch {
    // Infrastructure failure reaching the object (e.g. overload); details stay server-side.
    return failure("INTERNAL_ERROR", "The room could not be reached.");
  }
}

/**
 * Creates a room. Returns `ROOM_ALREADY_EXISTS` / `ROOM_CLOSED` if it was created before,
 * so "create if missing" is `createRoom(...)` followed by ignoring `ROOM_ALREADY_EXISTS`.
 */
export function createRoom(
  namespace: RoomNamespace,
  roomId: string,
  options: CreateRoomOptions = {},
): Promise<RoomResult<RoomInfo>> {
  return call(roomId, () => namespace.getByName(roomId).createRoom(roomId, options));
}

/** Returns the room's status and limits, or `ROOM_NOT_FOUND`. */
export function getRoomInfo(
  namespace: RoomNamespace,
  roomId: string,
): Promise<RoomResult<RoomInfo>> {
  return call(roomId, () => namespace.getByName(roomId).getRoomInfo());
}

/** Closes the room for good: connected sockets close with 4410 `ROOM_CLOSED`. */
export function closeRoom(
  namespace: RoomNamespace,
  roomId: string,
  reason?: string,
): Promise<RoomResult<RoomInfo>> {
  return call(roomId, () => namespace.getByName(roomId).closeRoom(reason));
}

function encodeIdentity(identity: ParticipantIdentity): string | null {
  if (typeof identity.id !== "string" || !PARTICIPANT_ID_PATTERN.test(identity.id)) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify({ id: identity.id, data: identity.data ?? null });
  } catch {
    return null;
  }
  const bytes = new TextEncoder().encode(json);
  if (bytes.byteLength > MAX_JSON_BYTES + 256) return null;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * Forwards a client's WebSocket upgrade to the room, as the given participant.
 *
 * Authenticate the client **before** calling this; DurableKit trusts the identity you
 * pass. Always use this helper instead of forwarding the raw request to the stub: it
 * overwrites the internal identity header, so clients cannot inject their own (ADR-0017).
 *
 * Admission errors (room missing, full, closed…) arrive as a WebSocket close with code
 * `4000 + HTTP status` and the error code as reason. Non-upgrade requests get HTTP 426.
 */
export async function connectToRoom<Data>(
  namespace: RoomNamespace,
  roomId: string,
  request: Request,
  participant: ParticipantIdentity<Data>,
): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return jsonError("UPGRADE_REQUIRED");
  }
  if (!ROOM_ID_PATTERN.test(roomId)) return jsonError("INVALID_REQUEST", "Invalid room id.");
  const identity = encodeIdentity(participant);
  if (identity === null) {
    return jsonError("INVALID_REQUEST", "Invalid participant id or data.");
  }
  const headers = new Headers(request.headers);
  headers.set(PARTICIPANT_HEADER, identity);
  headers.set(ROOM_HEADER, roomId);
  return namespace.getByName(roomId).fetch(new Request(request.url, { method: "GET", headers }));
}
