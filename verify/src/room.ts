import { RoomError, defineRoom } from "../../src/index.js";
import type { VerifyEnv } from "./env.js";
import { log } from "./log.js";

/** Reconnect grace of the verification room (PLAN 2.2: idle off, grace 60 s). */
export const VERIFY_GRACE_MS = 60_000;
/** `VerifyIdle30Room` (PLAN 2.2: idle 30 s, grace 60 s, up to 1000 participants, no sync). */
export const IDLE30_TIMEOUT_MS = 30_000;
/** `VerifyIdle90Room` (PLAN 2.2: idle 90 s, grace 120 s). */
export const IDLE90_TIMEOUT_MS = 90_000;
export const IDLE90_GRACE_MS = 120_000;

/** Room bindings of verify/wrangler.jsonc that hold DurableKit rooms. */
export type RoomBinding = "VERIFY_ROOM" | "VERIFY_IDLE30" | "VERIFY_IDLE90";

/**
 * The room-name prefix selects the class: `vrf-i30-…` → `VerifyIdle30Room`,
 * `vrf-i90-…` → `VerifyIdle90Room`, `vrf-probe-…` → `AlarmProbe` (not a DurableKit room),
 * anything else → `VerifySessionRoom`.
 */
export function bindingOf(room: string): RoomBinding | "VERIFY_PROBE" {
  if (room.startsWith("vrf-i30-")) return "VERIFY_IDLE30";
  if (room.startsWith("vrf-i90-")) return "VERIFY_IDLE90";
  if (room.startsWith("vrf-probe-")) return "VERIFY_PROBE";
  return "VERIFY_ROOM";
}

interface VerifyState {
  broadcasts: number;
}

/** Participants carry no data: ids are pseudonyms such as `p001`. */
type VerifyData = null;

/**
 * Instance UUID per Durable Object id, for this isolate. A new UUID after a wake-up shows that
 * the constructor ran again (hibernation or replacement; PLAN 6.1 decides which).
 */
const instances = new Map<string, string>();

function instanceOf(env: VerifyEnv, roomId: string): string {
  const binding = bindingOf(roomId);
  return instances.get(env[binding].idFromName(roomId).toString()) ?? "unknown";
}

function integer(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new RoomError("INVALID_MESSAGE", `\`${name}\` must be an integer 0-1000000.`);
  }
  return value;
}

interface RoomShape {
  readonly maxParticipants: number;
  readonly reconnectGraceMs: number;
  readonly idleTimeoutMs: number;
}

/** One verification room definition; the three classes differ only in `shape`. */
function buildRoom(shape: RoomShape) {
  const room = defineRoom<VerifyState, VerifyData, VerifyEnv>({
    initialState: () => ({ broadcasts: 0 }),
    ...shape,
    onJoin: (ctx) => {
      log(ctx.env.VERIFY_VERSION, {
        ev: "join",
        room: ctx.room.id,
        pid: ctx.participant.id,
        instance: instanceOf(ctx.env, ctx.room.id),
        rejoin: ctx.rejoin,
        resumed: ctx.resumed,
      });
    },
    onDisconnect: (ctx) => {
      log(ctx.env.VERIFY_VERSION, {
        ev: "disconnect",
        room: ctx.room.id,
        pid: ctx.participant.id,
        instance: instanceOf(ctx.env, ctx.room.id),
        cause: ctx.cause,
        expiresAt: ctx.expiresAt,
      });
    },
    onLeave: (ctx) => {
      log(ctx.env.VERIFY_VERSION, {
        ev: "leave",
        room: ctx.room.id,
        pid: ctx.participant.id,
        instance: instanceOf(ctx.env, ctx.room.id),
        reason: ctx.reason,
      });
    },
    // Only the phase and the error class are logged: messages may echo client input.
    onError: (error, info) => {
      log("unknown", {
        ev: "error",
        phase: info.phase,
        error: error instanceof Error ? error.name : typeof error,
      });
    },
  });

  room.onMessage("probe:whoami", {
    payload: (input) => {
      if (input !== undefined && input !== null) {
        throw new RoomError("INVALID_MESSAGE", "probe:whoami takes no payload.");
      }
      return null;
    },
    handler: (ctx) => {
      const instance = instanceOf(ctx.env, ctx.room.id);
      log(ctx.env.VERIFY_VERSION, {
        ev: "probe",
        type: "whoami",
        room: ctx.room.id,
        pid: ctx.sender.id,
        instance,
      });
      return {
        pid: ctx.sender.id,
        instance,
        version: ctx.env.VERIFY_VERSION,
        serverT: ctx.now,
      };
    },
  });

  room.onMessage("probe:broadcast", {
    payload: (input) => {
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new RoomError("INVALID_MESSAGE", "probe:broadcast needs { round, seq }.");
      }
      const body = input as Record<string, unknown>;
      return { round: integer(body.round, "round"), seq: integer(body.seq, "seq") };
    },
    handler: (ctx, payload) => {
      ctx.state.broadcasts += 1;
      const event = {
        round: payload.round,
        seq: payload.seq,
        from: ctx.sender.id,
        instance: instanceOf(ctx.env, ctx.room.id),
        serverT: ctx.now,
      };
      ctx.broadcast("probe:broadcast", event);
      log(ctx.env.VERIFY_VERSION, { ev: "probe", type: "broadcast", room: ctx.room.id, ...event });
      return event;
    },
  });

  return room;
}

const sessionRoom = buildRoom({
  maxParticipants: 32,
  reconnectGraceMs: VERIFY_GRACE_MS,
  idleTimeoutMs: 0,
});
const idle30Room = buildRoom({
  maxParticipants: 1000,
  reconnectGraceMs: VERIFY_GRACE_MS,
  idleTimeoutMs: IDLE30_TIMEOUT_MS,
});
const idle90Room = buildRoom({
  maxParticipants: 32,
  reconnectGraceMs: IDLE90_GRACE_MS,
  idleTimeoutMs: IDLE90_TIMEOUT_MS,
});

/** Records a fresh instance UUID and logs `ctor`. */
function stamp(ctx: DurableObjectState, env: VerifyEnv, kind: string): void {
  const instance = crypto.randomUUID();
  instances.set(ctx.id.toString(), instance);
  log(env.VERIFY_VERSION, { ev: "ctor", kind, room: ctx.id.name ?? null, instance });
}

// Only the constructors are extended (instance UUID + `ctor` log); `alarm()` belongs to
// DurableKit and is never overridden here.

/** Idle off, grace 60 s (I1-1, I1-4, I1-8, I2-1, I2-4, I2-5, I2-6, V-D1). */
export class VerifySessionRoom extends sessionRoom.DurableObject {
  constructor(ctx: DurableObjectState, env: VerifyEnv) {
    super(ctx, env);
    stamp(ctx, env, "session");
  }
}

/** Idle 30 s, grace 60 s, up to 1000 participants (I1-2, I1-5, V-M1). */
export class VerifyIdle30Room extends idle30Room.DurableObject {
  constructor(ctx: DurableObjectState, env: VerifyEnv) {
    super(ctx, env);
    stamp(ctx, env, "idle30");
  }
}

/** Idle 90 s, grace 120 s (I2-2 b, I2-3, V-M1). */
export class VerifyIdle90Room extends idle90Room.DurableObject {
  constructor(ctx: DurableObjectState, env: VerifyEnv) {
    super(ctx, env);
    stamp(ctx, env, "idle90");
  }
}
