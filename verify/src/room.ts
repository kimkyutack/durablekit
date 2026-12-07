import { RoomError, defineRoom } from "../../src/index.js";
import type { VerifyEnv } from "./env.js";
import { log } from "./log.js";

/** Reconnect grace of the verification room (PLAN 2.2: idle off, grace 60 s). */
export const VERIFY_GRACE_MS = 60_000;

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
  return instances.get(env.VERIFY_ROOM.idFromName(roomId).toString()) ?? "unknown";
}

function integer(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new RoomError("INVALID_MESSAGE", `\`${name}\` must be an integer 0-1000000.`);
  }
  return value;
}

const room = defineRoom<VerifyState, VerifyData, VerifyEnv>({
  initialState: () => ({ broadcasts: 0 }),
  maxParticipants: 32,
  reconnectGraceMs: VERIFY_GRACE_MS,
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

/**
 * Verification room. Only the constructor is extended (instance UUID + `ctor` log);
 * `alarm()` belongs to DurableKit and is never overridden here.
 */
export class VerifySessionRoom extends room.DurableObject {
  constructor(ctx: DurableObjectState, env: VerifyEnv) {
    super(ctx, env);
    const instance = crypto.randomUUID();
    instances.set(ctx.id.toString(), instance);
    log(env.VERIFY_VERSION, { ev: "ctor", room: ctx.id.name ?? null, instance });
  }
}
