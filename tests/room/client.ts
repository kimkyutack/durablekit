import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import {
  connectToRoom,
  encodeHello,
  readResumeInfo,
  type ErrorResponse,
  type EventMessage,
  type RoomNamespace,
  type ServerMessage,
  type SuccessResponse,
  type WelcomePayload,
} from "../../src/index.js";
import type { PlayerData, TestState } from "./fixture/worker.js";

export interface CloseInfo {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}

interface Waiter {
  readonly match: (message: ServerMessage) => boolean;
  readonly resolve: (message: ServerMessage) => void;
}

/**
 * Protocol-aware test client. Records every server message; `waitFor` consumes the first
 * unconsumed message matching a predicate, so out-of-band events never block responses.
 */
export class RoomTestClient {
  readonly received: ServerMessage[] = [];
  /** UTF-8 size of each received frame, as sent on the wire (Slice 3.2 budget tests). */
  readonly frameBytes = new Map<ServerMessage, number>();
  /** Raw text of each received frame (byte-identity checks). */
  readonly rawFrames = new Map<ServerMessage, string>();
  readonly closed: Promise<CloseInfo>;
  readonly #socket: WebSocket;
  readonly #consumed = new Set<ServerMessage>();
  #waiters: Waiter[] = [];

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.accept();
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data) as ServerMessage;
      this.received.push(message);
      this.frameBytes.set(message, new TextEncoder().encode(event.data).byteLength);
      this.rawFrames.set(message, event.data);
      const waiter = this.#waiters.find((w) => w.match(message));
      if (waiter !== undefined) {
        this.#consumed.add(message);
        this.#waiters = this.#waiters.filter((w) => w !== waiter);
        waiter.resolve(message);
      }
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve({ code: event.code, reason: event.reason, wasClean: event.wasClean });
      });
    });
  }

  get readyState(): number {
    return this.#socket.readyState;
  }

  sendRaw(data: string | ArrayBuffer): void {
    this.#socket.send(data);
  }

  /** Sends a v1 request and returns its id. */
  send(type: string, payload?: unknown, id: string = crypto.randomUUID()): string {
    this.#socket.send(JSON.stringify({ v: 1, type, id, payload }));
    return id;
  }

  async request(
    type: string,
    payload?: unknown,
    id?: string,
  ): Promise<SuccessResponse | ErrorResponse> {
    const requestId = this.send(type, payload, id);
    return this.response(requestId);
  }

  response(id: string | null, timeoutMs = 3000): Promise<SuccessResponse | ErrorResponse> {
    return this.waitFor(
      (m): m is SuccessResponse | ErrorResponse => m.kind === "response" && m.id === id,
      timeoutMs,
    );
  }

  event(type: string, timeoutMs = 3000): Promise<EventMessage> {
    return this.waitFor((m): m is EventMessage => m.kind === "event" && m.type === type, timeoutMs);
  }

  waitFor<T extends ServerMessage>(
    match: (m: ServerMessage) => m is T,
    timeoutMs = 3000,
  ): Promise<T> {
    const existing = this.received.find((m) => !this.#consumed.has(m) && match(m));
    if (existing !== undefined) {
      this.#consumed.add(existing);
      return Promise.resolve(existing as T);
    }
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter = {
        match,
        resolve: (m) => {
          resolve(m as T);
        },
      };
      this.#waiters.push(waiter);
      setTimeout(() => {
        if (this.#waiters.includes(waiter)) {
          this.#waiters = this.#waiters.filter((w) => w !== waiter);
          reject(new Error(`timed out after ${String(timeoutMs)}ms waiting for a message`));
        }
      }, timeoutMs);
    });
  }

  close(code = 1000, reason = "done"): void {
    this.#socket.close(code, reason);
  }

  waitClosed(timeoutMs = 3000): Promise<CloseInfo> {
    return Promise.race([
      this.closed,
      new Promise<never>((_, reject) =>
        setTimeout(() => {
          reject(new Error(`timed out after ${String(timeoutMs)}ms waiting for close`));
        }, timeoutMs),
      ),
    ]);
  }
}

/** Connects through the public `connectToRoom` helper. Always resolves (101 + socket). */
export async function connectAs(
  namespace: RoomNamespace,
  roomId: string,
  participantId: string,
  data: PlayerData = { name: participantId, role: "player" },
): Promise<RoomTestClient> {
  const response = await connectToRoom(
    namespace,
    roomId,
    new Request("https://room.test/connect", { headers: { Upgrade: "websocket" } }),
    { id: participantId, data },
  );
  expect(response.status).toBe(101);
  if (response.webSocket === null) throw new Error("no WebSocket on upgrade response");
  return new RoomTestClient(response.webSocket);
}

/** Connects and waits for the `dk:welcome` event (i.e. the join was admitted). */
export async function join(
  namespace: RoomNamespace,
  roomId: string,
  participantId: string,
  data?: PlayerData,
): Promise<RoomTestClient> {
  const client = await connectAs(namespace, roomId, participantId, data);
  await client.event("dk:welcome");
  return client;
}

/** Reads committed room state directly from SQLite (test-only introspection). */
export async function readState(
  stub: DurableObjectStub<Rpc.DurableObjectBranded>,
): Promise<{ state: TestState; version: number }> {
  return runInDurableObject(stub, (_instance, state) => {
    const row = state.storage.sql
      .exec<{ state: string; state_version: number }>(
        "SELECT state, state_version FROM _dk_room WHERE singleton = 1",
      )
      .one();
    return { state: JSON.parse(row.state) as TestState, version: row.state_version };
  });
}

export function expectError(
  message: SuccessResponse | ErrorResponse,
  code: string,
): asserts message is ErrorResponse {
  expect(message.ok, JSON.stringify(message)).toBe(false);
  if (!message.ok) expect(message.error.code).toBe(code);
}

export function expectOk(
  message: SuccessResponse | ErrorResponse,
): asserts message is SuccessResponse {
  expect(message.ok, JSON.stringify(message)).toBe(true);
}

// ------------------------------------------------------------------ Slice 3.3 helpers

/** Sends `dk:hello` (first frame of a grace-enabled connection). */
export function hello(client: RoomTestClient, token?: string | null): void {
  client.sendRaw(encodeHello(token));
}

export interface Admitted {
  readonly client: RoomTestClient;
  readonly welcome: WelcomePayload;
  /** The next resume token (`dk:welcome.resume.token`). */
  readonly token: string;
}

/** Connects to a grace-enabled room, sends `dk:hello`, and waits for `dk:welcome`. */
export async function admit(
  namespace: RoomNamespace,
  roomId: string,
  participantId: string,
  token?: string | null,
  data?: PlayerData,
): Promise<Admitted> {
  const client = await connectAs(namespace, roomId, participantId, data);
  hello(client, token);
  const welcome = (await client.event("dk:welcome")).payload as WelcomePayload;
  const resume = readResumeInfo(welcome);
  if (resume === null) throw new Error("dk:welcome without resume info");
  return { client, welcome, token: resume.token };
}

export interface SessionRow {
  readonly participant_id: string;
  readonly connection_id: string;
  readonly joined_at: number;
  readonly data: string;
  readonly status: string;
  readonly disconnected_at: number | null;
  readonly expires_at: number | null;
  readonly hash_bytes: number | null;
}

/** Participant rows straight from SQLite (test-only introspection). */
export async function sessionRows(
  stub: DurableObjectStub<Rpc.DurableObjectBranded>,
): Promise<SessionRow[]> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<SessionRow & Record<string, SqlStorageValue>>(
        `SELECT participant_id, connection_id, joined_at, data, status, disconnected_at,
                expires_at, length(resume_token_hash) AS hash_bytes
         FROM _dk_participants ORDER BY participant_id`,
      )
      .toArray(),
  );
}

/** Polls `check` until it returns true (state changes made by close events are async). */
export async function eventually(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await scheduler.wait(10);
  }
}
