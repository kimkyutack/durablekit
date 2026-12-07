// Shared helpers for the Slice 4.1 room tests (docs/SLICE_4_1_DESIGN.md §12.3, T3–T13).
// Test code only. Nothing here implements Slice 4.1 behaviour.
import { runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";

import {
  INTERNAL_TEST_HOOKS,
  type AccountingSnapshot,
  type InternalTestHooks,
  type UsageSnapshot,
} from "../../src/durable-object/internal-test-hooks.js";
import { createRoom, type RoomNamespace } from "../../src/index.js";
import type { RoomTestClient } from "./client.js";

/** A fixture room namespace: usable with the public room API and with `runInDurableObject`. */
export type AnyNamespace = RoomNamespace & DurableObjectNamespace<Rpc.DurableObjectBranded>;

/** Approved value-count limit (Q-13): LIMIT = K + 16, K = 16 384; 16 is a design margin. */
export const K = 16_384;
export const LIMIT = K + 16;

/** The namespace's stub as `runInDurableObject` expects it. */
export const doStub = (ns: AnyNamespace, id: string) =>
  (ns as DurableObjectNamespace<Rpc.DurableObjectBranded>).getByName(id);

let roomCounter = 0;
export async function newRoomIn(ns: AnyNamespace, prefix: string): Promise<string> {
  const id = `${prefix}-${String(++roomCounter)}`;
  const created = await createRoom(ns, id);
  expect(created.ok, JSON.stringify(created)).toBe(true);
  return id;
}

// ------------------------------------------------------------------ internal test hooks

/** Thrown when the room object does not provide the Slice 4.1 test hooks yet. */
export class NotImplementedYet extends Error {
  constructor(what: string) {
    super(`Slice 4.1 not implemented yet: ${what}`);
  }
}

function hooksOf(instance: unknown): InternalTestHooks {
  const hooks = (instance as Partial<Record<typeof INTERNAL_TEST_HOOKS, InternalTestHooks>>)[
    INTERNAL_TEST_HOOKS
  ];
  if (hooks === undefined) {
    throw new NotImplementedYet("the room object has no INTERNAL_TEST_HOOKS");
  }
  return hooks;
}

/** Runs `fn` with the room object's internal test hooks. */
export async function withHooks<T>(
  ns: AnyNamespace,
  id: string,
  fn: (hooks: InternalTestHooks) => T,
): Promise<T> {
  return runInDurableObject(doStub(ns, id), (instance) => fn(hooksOf(instance)));
}

const isUsage = (u: UsageSnapshot) => u.au >= 0 && u.links >= 0;
const isZero = (u: UsageSnapshot) => u.au === 0 && u.links === 0;

/** Asserts that no counter is negative and that records were returned at most once. */
export function expectConsistent(snapshot: AccountingSnapshot): void {
  const all = [
    ...Object.values(snapshot.pools),
    ...Object.values(snapshot.participants),
    ...Object.values(snapshot.sockets),
    // Slice 4.2: orphans, own allowances and outstanding validates drain too.
    ...Object.values(snapshot.orphans),
    ...Object.values(snapshot.allowances),
    snapshot.validates.shared,
    snapshot.validates.allowance,
  ];
  expect(all.every(isUsage), JSON.stringify(snapshot)).toBe(true);
  expect(snapshot.returnedRecords).toBeLessThanOrEqual(snapshot.admittedRecords);
}

/** Asserts that every pool and every owner is back to zero, and nothing was returned twice. */
export function expectDrained(snapshot: AccountingSnapshot): void {
  expectConsistent(snapshot);
  const all = [
    ...Object.values(snapshot.pools),
    ...Object.values(snapshot.participants),
    ...Object.values(snapshot.sockets),
    // Slice 4.2: orphans, own allowances and outstanding validates drain too.
    ...Object.values(snapshot.orphans),
    ...Object.values(snapshot.allowances),
    snapshot.validates.shared,
    snapshot.validates.allowance,
  ];
  expect(all.every(isZero), JSON.stringify(snapshot)).toBe(true);
  expect(snapshot.returnedRecords).toBe(snapshot.admittedRecords);
  expect(snapshot.validates.participants).toEqual({});
}

// ------------------------------------------------------------------ frames

const zeros = (m: number) => "[" + new Array<string>(m).fill("0").join(",") + "]";

/**
 * An envelope-valid request frame of type `t` with exactly `values` value occurrences:
 * root, `v`, `type`, `id`, the payload array and `values − 5` zeros.
 */
export function countFrame(values: number, id: string): string {
  if (values < 5) throw new RangeError("a counted frame has at least 5 values");
  return `{"v":1,"type":"t","id":${JSON.stringify(id)},"payload":${zeros(values - 5)}}`;
}

/**
 * A frame with a duplicate key: `textValues` occurrences in the text, but only 6 values
 * after `JSON.parse` (root, v, type, id, payload object, the last `"a"`).
 */
export function duplicateKeyFrame(textValues: number, id: string): string {
  const m = textValues - 7;
  if (m < 0) throw new RangeError("too few values");
  return `{"v":1,"type":"t","id":${JSON.stringify(id)},"payload":{"a":${zeros(m)},"a":0}}`;
}

/** A frame with one large string payload: 5 values regardless of its size. */
export function largeStringFrame(chars: number, id: string): string {
  return `{"v":1,"type":"t","id":${JSON.stringify(id)},"payload":${JSON.stringify("x".repeat(chars))}}`;
}

// ------------------------------------------------------------------ JSON.parse observation

/**
 * Records the arguments of every `JSON.parse` call in this isolate (room objects run in
 * the test isolate). Use `parsed(text)` to ask whether a specific text was ever parsed;
 * counting calls would mix in the test client's own parsing.
 */
export function watchJsonParse(): { parsed(text: string): boolean; restore(): void } {
  const spy = vi.spyOn(JSON, "parse");
  return {
    parsed: (text) => spy.mock.calls.some(([arg]) => arg === text),
    restore: () => {
      spy.mockRestore();
    },
  };
}

// ------------------------------------------------------------------ fake socket (T9, T10)

export interface FakeClose {
  readonly code: number | undefined;
  readonly reason: string | undefined;
}

/**
 * A stand-in WebSocket for delivering frames straight to `webSocketMessage`. Unlike the
 * helper in sync.test.ts it keeps a real attachment: `serializeAttachment` stores a copy
 * and `deserializeAttachment` returns it, so state written by the room object survives
 * across deliveries and across `evictDurableObject`. `close()` is recorded but leaves the
 * socket open, which models a close that did not take effect (§7.4).
 */
export class FakeSocket {
  readonly sent: string[] = [];
  readonly closes: FakeClose[] = [];
  readyState: number = WebSocket.OPEN;
  #attachment: unknown;
  #throwOnDeserialize = false;

  constructor(attachment: unknown) {
    this.#attachment = structuredClone(attachment);
  }

  /** Makes `deserializeAttachment` throw (damaged attachment row of §7.6). */
  failDeserialize(): this {
    this.#throwOnDeserialize = true;
    return this;
  }

  get attachment(): unknown {
    return structuredClone(this.#attachment);
  }

  send(text: string): void {
    this.sent.push(text);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
  }

  serializeAttachment(value: unknown): void {
    this.#attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    if (this.#throwOnDeserialize) throw new Error("attachment cannot be deserialised");
    return structuredClone(this.#attachment);
  }

  responses(): { id: string | null; ok: boolean; error?: { code: string; details?: unknown } }[] {
    return this.sent.map((text) => JSON.parse(text) as never);
  }
}

/** Delivers `frames` in order through `socket`, awaiting each `webSocketMessage`. */
export async function deliver(
  ns: AnyNamespace,
  id: string,
  socket: FakeSocket,
  frames: readonly string[],
): Promise<void> {
  await runInDurableObject(doStub(ns, id), async (instance) => {
    const room = instance as unknown as {
      webSocketMessage(ws: WebSocket, message: string): Promise<void>;
    };
    for (const frame of frames) await room.webSocketMessage(socket as unknown as WebSocket, frame);
  });
}

export const v2Active = (roomId: string, participantId: string, connectionId: string) => ({
  v: 2,
  phase: "active",
  roomId,
  participantId,
  connectionId,
});

export const v3Closing = (roomId: string, participantId: string, connectionId: string) => ({
  v: 3,
  phase: "closing",
  roomId,
  participantId,
  connectionId,
  reason: "rate-limit",
});

export function requestFrame(type: string, payload: unknown, id: string): string {
  return JSON.stringify({ v: 1, type, id, payload });
}

// ------------------------------------------------------------------ storage and sockets

export async function connectionIdOf(
  ns: AnyNamespace,
  id: string,
  participantId: string,
): Promise<string> {
  return runInDurableObject(
    doStub(ns, id),
    (_i, state) =>
      state.storage.sql
        .exec<{ c: string }>(
          "SELECT connection_id AS c FROM _dk_participants WHERE participant_id = ?",
          participantId,
        )
        .one().c,
  );
}

export async function ledgerIds(ns: AnyNamespace, id: string): Promise<string[]> {
  return runInDurableObject(doStub(ns, id), (_i, state) =>
    state.storage.sql
      .exec<{ request_id: string }>("SELECT request_id FROM _dk_requests ORDER BY seq")
      .toArray()
      .map((r) => r.request_id),
  );
}

/**
 * Sends one request per id, in id order, keeping at most `window` outstanding at a time
 * (docs/SLICE_4_1_DESIGN.md §12.2: ≤ 32, the participant queue quota). Responses are
 * returned in id order. Processing order on the connection equals send order (FIFO), so
 * the ledger insertion order is the same as with fire-all sending.
 */
export async function sendWindowed(
  client: RoomTestClient,
  type: string,
  payload: unknown,
  ids: readonly string[],
  window = 32,
): Promise<Awaited<ReturnType<RoomTestClient["response"]>>[]> {
  if (window > 32) throw new RangeError("window must not exceed the participant quota of 32");
  const responses = new Array<Awaited<ReturnType<RoomTestClient["response"]>>>(ids.length);
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const index = next;
      next += 1;
      const rid = ids[index];
      if (rid === undefined) return;
      responses[index] = await client.request(type, payload, rid);
    }
  };
  await Promise.all(Array.from({ length: Math.min(window, ids.length) }, worker));
  return responses;
}

/** Sends `count` cheap `echo` requests as fast as possible (violation source in T9–T11). */
export function flood(client: RoomTestClient, count: number, prefix = "flood"): string[] {
  return Array.from({ length: count }, (_, i) =>
    client.send("echo", "x", `${prefix}-${String(i)}`),
  );
}
