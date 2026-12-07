// Test Worker exercising the public DurableKit API exactly as an application would
// (imports only from the package entry point). Test-only "authentication": the
// `x-test-user` / `x-test-role` headers stand in for a real auth check.
import {
  RoomError,
  connectToRoom,
  createRoom,
  defineRoom,
  type ErrorInfo,
  type RoomDefinition,
  type SyncMetrics,
} from "../../../src/index.js";
import { gatePromise, recordContext, recordEvent } from "./gates.js";

export interface PlayerData {
  readonly name: string;
  /** `strict` (session fixture): refuses token-less takeovers in onJoin (Slice 3.3 T4). */
  readonly role: "host" | "player" | "banned" | "strict";
}

export interface TestState {
  counter: number;
  /** Request ids in the order their handlers committed. */
  log: string[];
  items: Record<string, string>;
  players: Record<string, { name: string }>;
  joins: number;
  leaves: string[];
  /** Slice 4.2 snapshot-budget tests: padding that sets the state JSON size. */
  pad?: string;
}

export interface FixtureEnv {
  readonly GAME_ROOM: DurableObjectNamespace<GameRoom>;
  readonly SHORT_RETENTION_ROOM: DurableObjectNamespace<ShortRetentionRoom>;
  readonly KV_ROOM: DurableObjectNamespace<KvRoom>;
  readonly SYNC_ROOM: DurableObjectNamespace<SyncRoom>;
  readonly SESSION_ROOM: DurableObjectNamespace<SessionRoom>;
  readonly ALARM_OVERRIDE_ROOM: DurableObjectNamespace<AlarmOverrideRoom>;
  readonly BULK_GAME_ROOM: DurableObjectNamespace<BulkGameRoom>;
  readonly SMALL_LIMIT_ROOM: DurableObjectNamespace<SmallLimitRoom>;
  readonly LARGE_FRAME_ROOM: DurableObjectNamespace<LargeFrameRoom>;
  readonly VALIDATE_TIMEOUT_ROOM: DurableObjectNamespace<ValidateTimeoutRoom>;
  readonly SNAPSHOT_BUDGET_ROOM: DurableObjectNamespace<SnapshotBudgetRoom>;
  readonly SYNC_TIMEOUT_ROOM: DurableObjectNamespace<SyncTimeoutRoom>;
  readonly IDLE_ROOM: DurableObjectNamespace<IdleRoom>;
}

/** `gate:first`: request keys whose first `validate` already ran (per isolate). */
const firstRuns = new Set<string>();

/** Errors passed to onError, per isolate (read through the `takeErrors` RPC method). */
const recordedErrors: { message: string; info: ErrorInfo }[] = [];

/** Test-only switch: makes onError throw after recording (Slice 3.2 test 40). */
const flags = { onErrorThrows: false, metricsThrow: false };

function record(error: unknown, info: ErrorInfo): void {
  recordedErrors.push({ message: error instanceof Error ? error.message : String(error), info });
  if (flags.onErrorThrows) throw new Error("onError exploded");
}

function object(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RoomError("INVALID_MESSAGE", "Payload must be an object.");
  }
  return input as Record<string, unknown>;
}

function optionalDelay(input: Record<string, unknown>): number {
  const delay = input.delayMs ?? 0;
  if (typeof delay !== "number" || !Number.isInteger(delay) || delay < 0 || delay > 1000) {
    throw new RoomError("INVALID_MESSAGE", "delayMs must be an integer 0-1000.");
  }
  return delay;
}

/** Values that JSON cannot encode faithfully, typed as a plain result on purpose. */
function unencodableResult(kind: string): { value: string } {
  const values: Record<string, unknown> = {
    bigint: 10n,
    "nested-bigint": { deep: [{ big: 1n }] },
    circular: (() => {
      const node: Record<string, unknown> = {};
      node.self = node;
      return node;
    })(),
    function: { callback: () => 1 },
    symbol: { tag: Symbol("x") },
    nan: { score: Number.NaN },
    infinity: { score: Number.POSITIVE_INFINITY },
    oversized: { blob: "x".repeat(1024 * 1024 + 1) },
    "large-ok": { blob: "x".repeat(1000 * 1000) },
  };
  if (!(kind in values)) throw new RoomError("INVALID_MESSAGE", `Unknown kind ${kind}.`);
  return values[kind] as { value: string };
}

function buildGame(
  options: {
    requestIdRetentionMs?: number;
    maxMessageBytes?: number;
    rateLimit?: { readonly messagesPerSecond: number; readonly burst: number };
    validateTimeoutMs?: number;
    maxStateBytes?: number;
  } = {},
): RoomDefinition<TestState, PlayerData, FixtureEnv> {
  const game = defineRoom<TestState, PlayerData, FixtureEnv>({
    initialState: () => ({ counter: 0, log: [], items: {}, players: {}, joins: 0, leaves: [] }),
    maxParticipants: 8,
    ...(options.requestIdRetentionMs === undefined
      ? {}
      : { requestIdRetentionMs: options.requestIdRetentionMs }),
    ...(options.maxMessageBytes === undefined ? {} : { maxMessageBytes: options.maxMessageBytes }),
    ...(options.rateLimit === undefined ? {} : { rateLimit: options.rateLimit }),
    ...(options.validateTimeoutMs === undefined
      ? {}
      : { validateTimeoutMs: options.validateTimeoutMs }),
    ...(options.maxStateBytes === undefined ? {} : { maxStateBytes: options.maxStateBytes }),
    onJoin: (ctx) => {
      if (ctx.participant.data.role === "banned") {
        throw new RoomError("FORBIDDEN", "This participant is banned.");
      }
      ctx.state.players[ctx.participant.id] = { name: ctx.participant.data.name };
      ctx.state.joins += 1;
      ctx.broadcast(
        "player:joined",
        { id: ctx.participant.id, rejoin: ctx.rejoin },
        { exclude: [ctx.participant.id] },
      );
    },
    onLeave: (ctx) => {
      ctx.state.players = Object.fromEntries(
        Object.entries(ctx.state.players).filter(([id]) => id !== ctx.participant.id),
      );
      ctx.state.leaves.push(`${ctx.participant.id}:${ctx.reason}`);
      ctx.broadcast("player:left", { id: ctx.participant.id, reason: ctx.reason });
    },
    onError: record,
  });

  // Test-only, deterministic: `validate` waits on a gate the test opens and releases
  // (fixture/gates.ts). Events are `<gate>/<requestId>:validate-start|validate-end|handler`.
  // Extra payload fields (e.g. `pad`) are ignored.
  game.onMessage("gate:inc", {
    payload: (input) => {
      const body = object(input);
      if (typeof body.gate !== "string" || gatePromise(body.gate) === undefined) {
        throw new RoomError("INVALID_MESSAGE", "`gate` must name an open gate.");
      }
      // Optional `by` (default 1) lets the D11 different-payload test change the fingerprint
      // and the applied amount. Frames without `by` (T11–T13) are unchanged.
      const by = body.by ?? 1;
      if (typeof by !== "number" || !Number.isInteger(by) || by < 1) {
        throw new RoomError("INVALID_MESSAGE", "`by` must be a positive integer.");
      }
      return { gate: body.gate, by };
    },
    validate: async (ctx, payload) => {
      recordEvent(`${payload.gate}/${ctx.requestId}:validate-start`);
      await gatePromise(payload.gate);
      recordEvent(`${payload.gate}/${ctx.requestId}:validate-end`);
    },
    handler: (ctx, payload) => {
      recordEvent(`${payload.gate}/${ctx.requestId}:handler`);
      ctx.state.counter += payload.by;
      ctx.state.log.push(ctx.requestId);
      return { counter: ctx.state.counter };
    },
  });

  // Slice 4.2: the same frame shape as `gate:inc` (so the same admission cost) but without
  // `validate`. Used to hold admission records in a queue without holding a validate.
  game.onMessage("gate:plain", {
    payload: (input) => {
      const body = object(input);
      if (typeof body.gate !== "string") throw new RoomError("INVALID_MESSAGE", "`gate` needed.");
      return body.gate;
    },
    handler: () => ({ plain: true }),
  });

  // Slice 4.2: records the validate context (identity and freezing checks), optionally
  // tries one mutation, waits on the gate, then records the state it still sees.
  game.onMessage("ctx:probe", {
    payload: (input) => {
      const body = object(input);
      if (typeof body.gate !== "string" || gatePromise(body.gate) === undefined) {
        throw new RoomError("INVALID_MESSAGE", "`gate` must name an open gate.");
      }
      const mutate = body.mutate ?? null;
      if (
        mutate !== null &&
        mutate !== "state" &&
        mutate !== "state-nested" &&
        mutate !== "data" &&
        mutate !== "participants" &&
        mutate !== "sender"
      ) {
        throw new RoomError("INVALID_MESSAGE", "unknown mutation");
      }
      return { gate: body.gate, mutate };
    },
    validate: async (ctx, payload) => {
      const key = `${payload.gate}/${ctx.requestId}`;
      recordContext(key, ctx);
      recordEvent(`${key}:validate-start`);
      // Deliberate violations of the read-only contract (casts bypass the types).
      const loose = ctx as unknown as {
        state: { counter: number; log: string[] };
        participants: { data: { name: string } }[];
        sender: { data: { name: string } };
      };
      if (payload.mutate === "state") loose.state.counter = -1;
      if (payload.mutate === "state-nested") loose.state.log.push("mutated");
      if (payload.mutate === "participants") loose.participants.push(loose.sender);
      if (payload.mutate === "data") {
        const first = loose.participants[0];
        if (first !== undefined) first.data.name = "mutated";
      }
      if (payload.mutate === "sender") loose.sender.data.name = "mutated";
      await gatePromise(payload.gate);
      recordContext(`${key}:after`, ctx.state);
      recordEvent(`${key}:validate-end`);
    },
    handler: (ctx, payload) => {
      recordEvent(`${payload.gate}/${ctx.requestId}:handler`);
      ctx.state.counter += 1;
      return { counter: ctx.state.counter };
    },
  });

  // Slice 4.2: sets the size of the state JSON (snapshot budget tests).
  game.onMessage("state:pad", {
    payload: (input) => {
      const bytes = object(input).bytes;
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) {
        throw new RoomError("INVALID_MESSAGE", "`bytes` must be a non-negative integer.");
      }
      return bytes;
    },
    handler: (ctx, bytes) => {
      ctx.state.pad = "x".repeat(bytes);
      return { padded: bytes };
    },
  });

  // Slice 4.2: `validate` settles `afterMs` after it starts (a timer it owns), resolving
  // or, with `reject: true`, rejecting.
  game.onMessage("validate:after", {
    payload: (input) => {
      const body = object(input);
      const afterMs = body.afterMs;
      if (typeof afterMs !== "number" || !Number.isInteger(afterMs) || afterMs < 0) {
        throw new RoomError("INVALID_MESSAGE", "`afterMs` must be a non-negative integer.");
      }
      return { afterMs, reject: body.reject === true };
    },
    validate: async (ctx, payload) => {
      recordEvent(`after/${ctx.requestId}:validate-start`);
      await new Promise<void>((resolve) => setTimeout(resolve, payload.afterMs));
      recordEvent(`after/${ctx.requestId}:validate-end`);
      if (payload.reject) throw new RoomError("FORBIDDEN", "late rejection");
    },
    handler: (ctx) => {
      recordEvent(`after/${ctx.requestId}:handler`);
      ctx.state.counter += 1;
      return { counter: ctx.state.counter };
    },
  });

  // Slice 4.2: the first `validate` of a request id waits on the gate; every later run of
  // the same id (a retry) returns at once. Same payload, so retries keep the fingerprint.
  game.onMessage("gate:first", {
    payload: (input) => {
      const body = object(input);
      if (typeof body.gate !== "string" || gatePromise(body.gate) === undefined) {
        throw new RoomError("INVALID_MESSAGE", "`gate` must name an open gate.");
      }
      return body.gate;
    },
    validate: async (ctx, gate) => {
      const key = `${gate}/${ctx.requestId}`;
      const first = !firstRuns.has(key);
      firstRuns.add(key);
      recordEvent(`${key}:validate-start`);
      if (first) await gatePromise(gate);
      recordEvent(`${key}:validate-end`);
    },
    handler: (ctx, gate) => {
      recordEvent(`${gate}/${ctx.requestId}:handler`);
      ctx.state.counter += 1;
      ctx.state.log.push(ctx.requestId);
      return { counter: ctx.state.counter };
    },
  });

  game.onMessage("counter:inc", {
    payload: (input) => {
      const body = object(input);
      const by = body.by ?? 1;
      if (typeof by !== "number" || !Number.isInteger(by)) {
        throw new RoomError("INVALID_MESSAGE", "`by` must be an integer.");
      }
      return { by, delayMs: optionalDelay(body) };
    },
    validate: async (_ctx, payload) => {
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
    },
    handler: (ctx, payload) => {
      ctx.state.counter += payload.by;
      ctx.state.log.push(ctx.requestId);
      return { counter: ctx.state.counter };
    },
  });

  // The canonical "async pre-check, then re-check on latest state" example.
  game.onMessage("item:claim", {
    payload: (input) => {
      const body = object(input);
      if (typeof body.item !== "string" || body.item.length === 0) {
        throw new RoomError("INVALID_MESSAGE", "`item` is required.");
      }
      return { item: body.item, delayMs: optionalDelay(body) };
    },
    validate: async (ctx, payload) => {
      // Cheap early rejection on the snapshot…
      if (ctx.state.items[payload.item] !== undefined) {
        throw new RoomError("ITEM_TAKEN", "Item already claimed.");
      }
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
      return { checkedAtVersion: ctx.stateVersion };
    },
    // …and the authoritative check on the latest state.
    handler: (ctx, payload, validated) => {
      if (ctx.state.items[payload.item] !== undefined) {
        throw new RoomError("ITEM_TAKEN", "Item already claimed.");
      }
      ctx.state.items[payload.item] = ctx.sender.id;
      ctx.broadcast("item:claimed", { item: payload.item, by: ctx.sender.id });
      return {
        item: payload.item,
        stateChangedSinceValidation: ctx.stateVersion !== validated.checkedAtVersion,
      };
    },
  });

  game.onMessage("admin:reset", {
    payload: () => null,
    validate: (ctx) => {
      if (ctx.sender.data.role !== "host") throw new RoomError("FORBIDDEN", "Host only.");
    },
    handler: (ctx) => {
      ctx.state.counter = 0;
    },
  });

  game.onMessage("room:close", {
    payload: (input) => {
      const body = object(input);
      return { delayMs: optionalDelay(body) };
    },
    validate: async (ctx, payload) => {
      if (ctx.sender.data.role !== "host") throw new RoomError("FORBIDDEN", "Host only.");
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
    },
    handler: (ctx) => {
      ctx.broadcast("room:closing", { by: ctx.sender.id });
      ctx.closeRoom("closed by host");
      return { closing: true };
    },
  });

  game.onMessage("fail:internal", {
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter = 9999;
      ctx.broadcast("should:not-arrive", null);
      throw new Error("secret internal detail 1234");
    },
  });

  game.onMessage("fail:room-error", {
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter = 7777;
      throw new RoomError("CUSTOM_FAILURE", "Custom failure.", { details: { reason: "test" } });
    },
  });

  game.onMessage("fail:async-handler", {
    payload: () => null,
    // Bypasses the compile-time guard on purpose to exercise the runtime guard.
    handler: ((ctx: { state: TestState }) => {
      ctx.state.counter = 5555;
      return Promise.resolve("late");
    }) as unknown as () => undefined,
  });

  game.onMessage("fail:validate", {
    payload: () => null,
    validate: () => {
      throw new Error("validate exploded with internal detail");
    },
    handler: () => undefined,
  });

  game.onMessage("fail:bad-event", {
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter = 4444;
      ctx.broadcast("dk:spoofed", null);
    },
  });

  // Regression fixtures for B1 (PHASE_2_REVIEW.md): handler results that cannot be sent.
  game.onMessage("result:unencodable", {
    payload: (input) => {
      const kind = object(input).kind;
      if (typeof kind !== "string") throw new RoomError("INVALID_MESSAGE", "`kind` is required.");
      return kind;
    },
    handler: (ctx, kind) => {
      ctx.state.counter += 1;
      ctx.broadcast("result:side-effect", null);
      return unencodableResult(kind);
    },
  });

  game.onMessage("fail:bad-details", {
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter = 3333;
      throw new RoomError("BAD_DETAILS", "Details cannot be encoded.", {
        details: { big: 1n } as unknown as { big: number },
      });
    },
  });

  // Regression fixture for B1b: a handler failure while later messages are queued.
  game.onMessage("fail:after-delay", {
    payload: (input) => ({ delayMs: optionalDelay(object(input)) }),
    validate: async (_ctx, payload) => {
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
    },
    handler: (ctx) => {
      ctx.state.counter = 9999;
      throw new Error("handler failed after delay");
    },
  });

  // Slice 3.1: a high-frequency, naturally idempotent type opted out of the ledger.
  game.onMessage("cursor:move", {
    idempotent: false,
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter += 1;
      return { counter: ctx.state.counter };
    },
  });

  // Slice 3.1: a result of a chosen size, to probe the 16 KiB stored-result limit.
  // Result JSON is `{"blob":"…"}` = bytes + 11.
  game.onMessage("result:sized", {
    payload: (input) => {
      const bytes = object(input).bytes;
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) {
        throw new RoomError("INVALID_MESSAGE", "`bytes` must be a non-negative integer.");
      }
      return bytes;
    },
    handler: (ctx, bytes) => {
      ctx.state.counter += 1;
      return { blob: "x".repeat(bytes) };
    },
  });

  game.onMessage("echo", {
    payload: (input) => {
      if (typeof input !== "string") throw new Error("not a string");
      return input;
    },
    handler: (_ctx, text) => ({ echo: text }),
  });

  // Slice 4.1 value-count tests: accepts any payload. The one-character name lets tests
  // build the densest envelope-valid frame of docs/SLICE_4_1_DESIGN.md §5.9.2.
  game.onMessage("t", {
    payload: (input) => input,
    handler: () => ({ accepted: true }),
  });

  return game;
}

const gameDefinition = buildGame();
const shortRetentionDefinition = buildGame({ requestIdRetentionMs: 200 });
const kvDefinition = buildGame();

export class GameRoom extends gameDefinition.DurableObject {
  /** Test-only: drains errors recorded by onError in this isolate. */
  takeErrors(): { message: string; info: ErrorInfo }[] {
    return recordedErrors.splice(0, recordedErrors.length);
  }
}
export class ShortRetentionRoom extends shortRetentionDefinition.DurableObject {}
export class KvRoom extends kvDefinition.DurableObject {}

// ------------------------------------------------------------------ Slice 4.1 fixtures

// docs/SLICE_4_1_DESIGN.md §12.2 and §19.2. Test-only limits, passed through the public
// `rateLimit` option; the production defaults (20/s, burst 40) are not changed by them.

/** `rateLimit` of BULK_GAME_ROOM (bulk ledger tests through a ≤ 32 window). */
export const BULK_RATE_LIMIT = { messagesPerSecond: 1_000, burst: 1_000 } as const;
/** `rateLimit` of SMALL_LIMIT_ROOM: escalation threshold T = max(16, 2 × 4) = 16. */
export const SMALL_RATE_LIMIT = { messagesPerSecond: 1, burst: 4 } as const;
/** `maxMessageBytes` of LARGE_FRAME_ROOM: ≥ 32 801, so the pre-parse scan can run. */
export const LARGE_FRAME_BYTES = 1024 * 1024;

const bulkDefinition = buildGame({ rateLimit: BULK_RATE_LIMIT });
const smallLimitDefinition = buildGame({ rateLimit: SMALL_RATE_LIMIT });
const largeFrameDefinition = buildGame({ maxMessageBytes: LARGE_FRAME_BYTES });

export class BulkGameRoom extends bulkDefinition.DurableObject {}
export class SmallLimitRoom extends smallLimitDefinition.DurableObject {}
export class LargeFrameRoom extends largeFrameDefinition.DurableObject {}

// ------------------------------------------------------------------ Slice 4.2 fixtures

/** `validateTimeoutMs` of the Slice 4.2 fixtures: the smallest allowed value. */
export const FIXTURE_VALIDATE_TIMEOUT_MS = 100;
/** `maxStateBytes` of SNAPSHOT_BUDGET_ROOM: the pinned-state budget is 2 × 1 024 bytes. */
export const SNAPSHOT_ROOM_STATE_BYTES = 1024;

const validateTimeoutDefinition = buildGame({ validateTimeoutMs: FIXTURE_VALIDATE_TIMEOUT_MS });
const snapshotBudgetDefinition = buildGame({
  validateTimeoutMs: FIXTURE_VALIDATE_TIMEOUT_MS,
  maxStateBytes: SNAPSHOT_ROOM_STATE_BYTES,
});

export class ValidateTimeoutRoom extends validateTimeoutDefinition.DurableObject {
  /** Test-only: drains errors recorded by onError in this isolate. */
  takeErrors(): { message: string; info: ErrorInfo }[] {
    return recordedErrors.splice(0, recordedErrors.length);
  }
}
export class SnapshotBudgetRoom extends snapshotBudgetDefinition.DurableObject {}

// ------------------------------------------------------------------ Slice 3.2 sync fixture

export interface SyncData {
  readonly name: string;
  readonly profile?: { readonly name: string };
  /** onJoin pads the state JSON to this many bytes (maxStateBytes tests). */
  readonly padStateTo?: number;
  /** The view throws for this participant (joiner view failure, test 21). */
  readonly failView?: boolean;
}

type ViewFailure = "throw" | "bigint" | "cycle" | "thenable" | "odd";
type ViewMutation = "state" | "state-push" | "state-delete" | "data" | "data-nested";

export interface SyncState {
  /** Lets the isolate-wide recorders below attribute view calls to a room. */
  roomId: string;
  counter: number;
  /** Secret per-participant hands: only the owner's view shows them. */
  hands: Record<string, string[]>;
  /** Server-only: never in any view. */
  deck: string[];
  players: string[];
  nested: { list: string[]; obj: { key?: string } };
  /** participantId → exact UTF-8 size of that participant's view JSON. */
  viewBytes: Record<string, number>;
  fail: Record<string, ViewFailure>;
  mutate: Record<string, ViewMutation>;
  /** Deliberate determinism violation (test 37). */
  counterView: boolean;
  echoParticipant: boolean;
  padOnLeave: number;
  pad: string;
}

/** View calls per isolate, in call order: `[roomId, participantId]`. */
const viewCalls: [string, string][] = [];
const recordedMetrics: SyncMetrics[] = [];
let impureCounter = 0;

function padState(state: SyncState, totalBytes: number): void {
  state.pad = "";
  const base = new TextEncoder().encode(JSON.stringify(state)).byteLength;
  state.pad = "p".repeat(Math.max(0, totalBytes - base));
}

function integer(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RoomError("INVALID_MESSAGE", `\`${name}\` must be a non-negative integer.`);
  }
  return value;
}

function syncView(state: SyncState, p: { id: string; data: SyncData }): unknown {
  viewCalls.push([state.roomId, p.id]);
  const failure = state.fail[p.id];
  if (failure === "throw" || p.data.failView === true) throw new Error(`view failed for ${p.id}`);
  if (failure === "odd" && state.counter % 2 === 1) throw new Error("odd counter");
  if (failure === "bigint") return { big: 1n };
  if (failure === "cycle") {
    const node: Record<string, unknown> = {};
    node.self = node;
    return node;
  }
  if (failure === "thenable") return Promise.resolve({ late: true });
  // Deliberate contract violations: mutate the (frozen) inputs.
  const mutation = state.mutate[p.id];
  const loose = state as unknown as { counter: number };
  if (mutation === "state") loose.counter = 999_999;
  if (mutation === "state-push") state.nested.list.push("EVIL");
  if (mutation === "state-delete") delete state.nested.obj.key;
  if (mutation === "data") (p.data as { name: string }).name = "EVIL";
  if (mutation === "data-nested" && p.data.profile !== undefined) {
    (p.data.profile as { name: string }).name = "EVIL";
  }
  const size = state.viewBytes[p.id];
  if (size !== undefined) return "x".repeat(size - 2);
  if (state.counterView) return { calls: ++impureCounter };
  if (state.echoParticipant) {
    return {
      keys: Object.keys(p).sort(),
      frozen: Object.isFrozen(p) && Object.isFrozen(p.data),
      data: p.data,
    };
  }
  return {
    counter: state.counter,
    myHand: state.hands[p.id] ?? [],
    handSizes: Object.fromEntries(Object.entries(state.hands).map(([id, h]) => [id, h.length])),
    players: state.players,
    nested: state.nested,
    name: p.data.name,
    profile: p.data.profile?.name ?? null,
  };
}

function buildSync(options: { validateTimeoutMs?: number } = {}) {
  const room = defineRoom<SyncState, SyncData, FixtureEnv>({
    maxParticipants: 100,
    ...(options.validateTimeoutMs === undefined
      ? {}
      : { validateTimeoutMs: options.validateTimeoutMs }),
    initialState: ({ roomId, metadata }) => {
      const state: SyncState = {
        roomId,
        counter: 0,
        hands: {},
        deck: ["SECRET-DECK-1", "SECRET-DECK-2"],
        players: [],
        nested: { list: ["a"], obj: { key: "k" } },
        viewBytes: {},
        fail: {},
        mutate: {},
        counterView: false,
        echoParticipant: false,
        padOnLeave: 0,
        pad: "",
      };
      if (typeof metadata?.padInitial === "number") padState(state, metadata.padInitial);
      return state;
    },
    onJoin: (ctx) => {
      const id = ctx.participant.id;
      if (!ctx.state.players.includes(id)) ctx.state.players = [...ctx.state.players, id].sort();
      ctx.state.hands[id] ??= [`SECRET-${id}`];
      if (ctx.participant.data.padStateTo !== undefined) {
        padState(ctx.state, ctx.participant.data.padStateTo);
      }
      ctx.broadcast("joined", { id }, { exclude: [id] });
    },
    onLeave: (ctx) => {
      ctx.state.players = ctx.state.players.filter((p) => p !== ctx.participant.id);
      if (ctx.state.padOnLeave > 0) padState(ctx.state, ctx.state.padOnLeave);
      ctx.broadcast("left", { id: ctx.participant.id });
    },
    onError: record,
    sync: {
      view: (state, participant) => syncView(state as SyncState, participant),
      onMetrics: (metrics) => {
        recordedMetrics.push(metrics);
        if (flags.metricsThrow) throw new Error("onMetrics exploded");
      },
    },
  });

  room.onMessage("inc", {
    payload: (input) => {
      const body = object(input ?? {});
      return { by: typeof body.by === "number" ? body.by : 1, delayMs: optionalDelay(body) };
    },
    validate: async (_ctx, payload) => {
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
    },
    handler: (ctx, payload) => {
      ctx.state.counter += payload.by;
      ctx.broadcast("counter:changed", { counter: ctx.state.counter });
      return { counter: ctx.state.counter };
    },
  });
  // Slice 4.2 (OR8): `validate` waits on a gate (fixture/gates.ts), then the handler commits.
  room.onMessage("gate:wait", {
    payload: (input) => {
      const gate = object(input).gate;
      if (typeof gate !== "string" || gatePromise(gate) === undefined) {
        throw new RoomError("INVALID_MESSAGE", "`gate` must name an open gate.");
      }
      return gate;
    },
    validate: async (ctx, gate) => {
      recordEvent(`${gate}/${ctx.requestId}:validate-start`);
      await gatePromise(gate);
      recordEvent(`${gate}/${ctx.requestId}:validate-end`);
    },
    handler: (ctx) => {
      ctx.state.counter += 1;
      return { counter: ctx.state.counter };
    },
  });
  room.onMessage("noop", {
    payload: (input) => ({ delayMs: optionalDelay(object(input ?? {})) }),
    validate: async (_ctx, payload) => {
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
    },
    handler: (ctx) => {
      ctx.broadcast("noop:done", null);
      return { noop: true };
    },
  });
  room.onMessage("deal", {
    payload: (input) => {
      const body = object(input);
      if (typeof body.to !== "string" || typeof body.card !== "string") {
        throw new RoomError("INVALID_MESSAGE", "`to` and `card` are required.");
      }
      return { to: body.to, card: body.card };
    },
    handler: (ctx, { to, card }) => {
      (ctx.state.hands[to] ??= []).push(card);
      ctx.broadcast("dealt", { to });
    },
  });
  room.onMessage("configure", {
    payload: (input) => object(input ?? {}),
    handler: (ctx, body) => {
      const s = ctx.state;
      if (typeof body.viewBytes === "object") s.viewBytes = body.viewBytes as typeof s.viewBytes;
      if (typeof body.fail === "object") s.fail = body.fail as typeof s.fail;
      if (typeof body.mutate === "object") s.mutate = body.mutate as typeof s.mutate;
      if (typeof body.counterView === "boolean") s.counterView = body.counterView;
      if (typeof body.echoParticipant === "boolean") s.echoParticipant = body.echoParticipant;
      if (typeof body.padOnLeave === "number") s.padOnLeave = body.padOnLeave;
      s.counter += 1;
      ctx.broadcast("configured", { counter: s.counter });
      return { counter: s.counter };
    },
  });
  // Test 1b: an application event that carries a secret is NOT filtered by `view`.
  room.onMessage("leak", {
    payload: (input) => {
      const target = object(input).target;
      if (typeof target !== "string") throw new RoomError("INVALID_MESSAGE");
      return target;
    },
    handler: (ctx, target) => {
      ctx.broadcast("leaked", { hand: ctx.state.hands[target] ?? [] });
    },
  });
  room.onMessage("fail", {
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter = 424_242;
      ctx.broadcast("should:not-arrive", null);
      throw new Error("handler failed");
    },
  });
  room.onMessage("close", {
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter += 1;
      ctx.broadcast("closing", { counter: ctx.state.counter });
      ctx.closeRoom("done");
      return { closing: true };
    },
  });
  room.onMessage("pad", {
    payload: (input) => integer(object(input).totalBytes, "totalBytes"),
    handler: (ctx, totalBytes) => {
      padState(ctx.state, totalBytes);
      return { padded: true };
    },
  });
  room.onMessage("cursor", {
    idempotent: false,
    payload: () => null,
    handler: (ctx) => {
      ctx.state.counter += 1;
      return { counter: ctx.state.counter };
    },
  });
  room.onMessage("sized-result", {
    payload: (input) => integer(object(input).bytes, "bytes"),
    handler: (ctx, bytes) => {
      ctx.state.counter += 1;
      return { blob: "x".repeat(bytes) };
    },
  });
  return room;
}

const syncDefinition = buildSync();
const syncTimeoutDefinition = buildSync({ validateTimeoutMs: 100 });

export class SyncRoom extends syncDefinition.DurableObject {
  takeErrors(): { message: string; info: ErrorInfo }[] {
    return recordedErrors.splice(0, recordedErrors.length);
  }
  /** View calls made for this room (removed from the recorder); other rooms' are kept. */
  takeViewCalls(): string[] {
    const room = this.ctx.id.name;
    const mine = viewCalls.filter(([id]) => id === room).map(([, pid]) => pid);
    const others = viewCalls.filter(([id]) => id !== room);
    viewCalls.splice(0, viewCalls.length, ...others);
    return mine;
  }
  takeMetrics(): SyncMetrics[] {
    return recordedMetrics.splice(0, recordedMetrics.length);
  }
  setFlags(next: { onErrorThrows?: boolean; metricsThrow?: boolean }): void {
    if (next.onErrorThrows !== undefined) flags.onErrorThrows = next.onErrorThrows;
    if (next.metricsThrow !== undefined) flags.metricsThrow = next.metricsThrow;
  }
}

/** Slice 4.2 (OR8): the sync fixture with `validateTimeoutMs` = 100 ms. */
export class SyncTimeoutRoom extends syncTimeoutDefinition.DurableObject {}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/rooms\/([^/]+)(\/connect)?$/.exec(url.pathname);
    if (match === null) return new Response("Not found", { status: 404 });
    const roomId = decodeURIComponent(match[1] ?? "");

    if (match[2] === undefined && request.method === "POST") {
      const result = await createRoom(env.GAME_ROOM, roomId, { maxParticipants: 4 });
      return Response.json(result, { status: result.ok ? 201 : 409 });
    }

    // Test-only stand-in for real authentication.
    const user = request.headers.get("x-test-user");
    if (user === null) return new Response("Unauthorized", { status: 401 });
    const role = request.headers.get("x-test-role") === "host" ? "host" : "player";
    return connectToRoom(env.GAME_ROOM, roomId, request, {
      id: user,
      data: { name: user, role } satisfies PlayerData,
    });
  },
} satisfies ExportedHandler<FixtureEnv>;

// ------------------------------------------------------------------ Slice 3.3 session fixture

export interface SessionState {
  counter: number;
  /** Hook calls in commit order, e.g. `join:alice:rejoin=false:resumed=false`. */
  events: string[];
  online: Record<string, boolean>;
}

/** Grace period of the session fixture; deadlines are moved in SQL instead of waiting. */
export const SESSION_GRACE_MS = 60_000;

function buildSessionRoom(
  options: { idleTimeoutMs?: number } = {},
): RoomDefinition<SessionState, PlayerData, FixtureEnv> {
  const room = defineRoom<SessionState, PlayerData, FixtureEnv>({
    ...options,
    initialState: () => ({ counter: 0, events: [], online: {} }),
    maxParticipants: 3,
    reconnectGraceMs: SESSION_GRACE_MS,
    sync: {
      view: (state, participant) => ({
        counter: state.counter,
        online: state.online,
        me: participant.id,
      }),
    },
    onJoin: (ctx) => {
      const { data } = ctx.participant;
      if (data.role === "banned") throw new RoomError("FORBIDDEN", "banned");
      if (data.role === "strict" && ctx.rejoin && !ctx.resumed) {
        throw new RoomError("FORBIDDEN", "Token-less takeover refused.");
      }
      ctx.state.events.push(
        `join:${ctx.participant.id}:rejoin=${String(ctx.rejoin)}:resumed=${String(ctx.resumed)}`,
      );
      ctx.state.online[ctx.participant.id] = true;
      ctx.broadcast("player:joined", { id: ctx.participant.id }, { exclude: [ctx.participant.id] });
    },
    onDisconnect: (ctx) => {
      ctx.state.events.push(`disconnect:${ctx.participant.id}:${ctx.cause}`);
      ctx.state.online[ctx.participant.id] = false;
      ctx.broadcast("player:offline", { id: ctx.participant.id, cause: ctx.cause });
      if (ctx.participant.data.name.includes("throw-disconnect")) {
        throw new Error("onDisconnect exploded");
      }
    },
    onLeave: (ctx) => {
      ctx.state.events.push(`leave:${ctx.participant.id}:${ctx.reason}`);
      ctx.state.online = Object.fromEntries(
        Object.entries(ctx.state.online).filter(([id]) => id !== ctx.participant.id),
      );
      ctx.broadcast("player:left", { id: ctx.participant.id, reason: ctx.reason });
      if (ctx.participant.data.name.includes("throw-leave")) throw new Error("onLeave exploded");
    },
    onError: record,
  });
  room.onMessage("counter:inc", {
    payload: (input) => {
      const body = object(input ?? {});
      const by = body.by ?? 1;
      if (typeof by !== "number" || !Number.isInteger(by)) {
        throw new RoomError("INVALID_MESSAGE", "`by` must be an integer.");
      }
      return { by, delayMs: optionalDelay(body) };
    },
    validate: async (_ctx, payload) => {
      if (payload.delayMs > 0) await scheduler.wait(payload.delayMs);
    },
    handler: (ctx, payload) => {
      ctx.state.counter += payload.by;
      return { counter: ctx.state.counter };
    },
  });
  return room;
}

const sessionDefinition = buildSessionRoom();

/** Overrides seen by the AL12 test (per isolate). */
export const alarmOverrideCalls: string[] = [];

export class SessionRoom extends sessionDefinition.DurableObject {
  /** Test-only: drains errors recorded by onError in this isolate. */
  takeErrors(): { message: string; info: ErrorInfo }[] {
    return recordedErrors.splice(0, recordedErrors.length);
  }
  setFlags(next: { onErrorThrows?: boolean }): void {
    if (next.onErrorThrows !== undefined) flags.onErrorThrows = next.onErrorThrows;
  }
}

/** Slice 4.2b: the session room with the minimum idle timeout (ADR-0027). */
export const IDLE_TIMEOUT_MS = 30_000;

export class IdleRoom extends buildSessionRoom({ idleTimeoutMs: IDLE_TIMEOUT_MS }).DurableObject {
  takeErrors(): { message: string; info: ErrorInfo }[] {
    return recordedErrors.splice(0, recordedErrors.length);
  }
}

export class AlarmOverrideRoom extends buildSessionRoom().DurableObject {
  // Deliberately overrides the SDK-owned alarm (D21): must never be called.
  override alarm(): Promise<void> {
    alarmOverrideCalls.push("override");
    return Promise.resolve();
  }

  takeErrors(): { message: string; info: ErrorInfo }[] {
    return recordedErrors.splice(0, recordedErrors.length);
  }

  overrideCalls(): string[] {
    return [...alarmOverrideCalls];
  }
}
