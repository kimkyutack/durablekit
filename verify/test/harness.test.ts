// Local stand-ins for the Cloudflare-only checks of docs/CLOUDFLARE_VERIFICATION_PLAN.md.
// workerd simulates eviction (`evictDurableObject`) and abnormal termination
// (`abortAllDurableObjects`); passing here does NOT show the same behaviour on Cloudflare.
import { env, exports } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  CLOSE_CODES,
  encodeHello,
  readResumeInfo,
  type ErrorResponse,
  type EventMessage,
  type ServerMessage,
  type SuccessResponse,
  type WelcomePayload,
} from "../../src/index.js";
import { TICKET_PROTOCOL_PREFIX } from "../src/index.js";
import { AlarmProbe, type ProbeStatus } from "../src/probe.js";
import {
  IDLE30_TIMEOUT_MS,
  VerifyIdle30Room,
  VerifyIdle90Room,
  VerifySessionRoom,
  bindingOf,
} from "../src/room.js";

// Must match the binding in verify/scripts/vitest.config.ts (public placeholder, not a secret).
const TOKEN = "test-only-placeholder-not-a-secret-000000";
const BASE = "https://verify.test";

const secrets = new Set<string>([TOKEN]);
const logLines: string[] = [];

beforeAll(() => {
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logLines.push(args.map(String).join(" "));
  });
});
afterAll(() => {
  vi.restoreAllMocks();
});

let counter = 0;
const newName = (prefix = "vrf-h") => `${prefix}${String(++counter)}`;

function post(path: string, body: unknown, token: string | null = TOKEN): Promise<Response> {
  return exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

async function openSocket(room: string, participant: string): Promise<WebSocket> {
  const response = await post("/v/ticket", { room, participant });
  expect(response.status).toBe(200);
  const ticket = await response.json<{ path: string; protocols: [string, string] }>();
  secrets.add(ticket.protocols[1].slice(TICKET_PROTOCOL_PREFIX.length));
  const upgraded = await exports.default.fetch(`${BASE}${ticket.path}`, {
    headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": ticket.protocols.join(", ") },
  });
  expect(upgraded.status).toBe(101);
  const socket = upgraded.webSocket;
  if (socket === null) throw new Error("no socket");
  socket.accept();
  return socket;
}

class Client {
  readonly messages: ServerMessage[] = [];
  readonly closed: Promise<number>;
  readonly #socket: WebSocket;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        this.messages.push(JSON.parse(event.data) as ServerMessage);
      }
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve(event.code);
      });
    });
  }

  get open(): boolean {
    return this.#socket.readyState === WebSocket.OPEN;
  }

  sendRaw(text: string): void {
    this.#socket.send(text);
  }

  send(type: string, payload?: unknown): string {
    const id = crypto.randomUUID();
    this.#socket.send(JSON.stringify({ v: 1, type, id, payload }));
    return id;
  }

  close(): void {
    this.#socket.close(1000, "bye");
  }

  /** Waits (bounded by message arrival, not by elapsed time) for a matching message. */
  async waitFor<T extends ServerMessage>(match: (m: ServerMessage) => m is T): Promise<T> {
    for (let i = 0; i < 200; i++) {
      const found = this.messages.find(match);
      if (found !== undefined) {
        this.messages.splice(this.messages.indexOf(found), 1);
        return found;
      }
      await scheduler.wait(10);
    }
    throw new Error("no matching message");
  }

  event(type: string): Promise<EventMessage> {
    return this.waitFor((m): m is EventMessage => m.kind === "event" && m.type === type);
  }

  async result<T>(type: string, payload?: unknown): Promise<T> {
    const id = this.send(type, payload);
    const response = await this.waitFor(
      (m): m is SuccessResponse => m.kind === "response" && m.id === id && m.ok,
    );
    return response.result as T;
  }

  helloError(): Promise<ErrorResponse> {
    return this.waitFor((m): m is ErrorResponse => m.kind === "response" && m.id === null && !m.ok);
  }
}

async function join(room: string, participant: string, token?: string) {
  const client = new Client(await openSocket(room, participant));
  client.sendRaw(encodeHello(token));
  const welcome = (await client.event("dk:welcome")).payload as WelcomePayload;
  const resume = readResumeInfo(welcome);
  if (resume !== null) secrets.add(resume.token);
  return { client, welcome, token: resume?.token };
}

interface WhoAmI {
  readonly pid: string;
  readonly instance: string;
}

function roomStub(room: string) {
  const binding = bindingOf(room);
  if (binding === "VERIFY_PROBE") throw new Error("not a room");
  return env[binding].getByName(room);
}

/** Makes every connected participant of `room` look silent for `ageMs`. */
async function ageAttachments(room: string, ageMs: number): Promise<void> {
  await runInDurableObject(roomStub(room), (_instance, state) => {
    for (const ws of state.getWebSockets("dk")) {
      const a = ws.deserializeAttachment() as Record<string, unknown> | null;
      if (a !== null && a.phase !== "pending") {
        ws.serializeAttachment({ ...a, seenAt: Date.now() - ageMs });
      }
    }
  });
}

/** Runs the room's alarm now, as a fired platform alarm would. */
async function fireAlarm(room: string): Promise<void> {
  await runInDurableObject(roomStub(room), async (_instance, state) => {
    await state.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(roomStub(room));
}

async function participantStatus(room: string, pid: string): Promise<string | undefined> {
  return runInDurableObject(
    roomStub(room),
    (_instance, state) =>
      state.storage.sql
        .exec<{ status: string }>(
          "SELECT status FROM _dk_participants WHERE participant_id = ?",
          pid,
        )
        .toArray()[0]?.status,
  );
}

async function waitStatus(room: string, pid: string, status: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if ((await participantStatus(room, pid)) === status) return;
    await scheduler.wait(10);
  }
  throw new Error(`participant never became ${status}`);
}

describe("room classes (PLAN 2.2)", () => {
  it("routes by room-name prefix to the configured class", async () => {
    const cases = [
      [newName("vrf-s"), VerifySessionRoom],
      [newName("vrf-i30-"), VerifyIdle30Room],
      [newName("vrf-i90-"), VerifyIdle90Room],
    ] as const;
    for (const [room, cls] of cases) {
      const { client, welcome } = await join(room, "p001");
      expect(welcome.participantId).toBe("p001");
      await runInDurableObject(roomStub(room), (instance) => {
        expect(instance).toBeInstanceOf(cls);
      });
      client.close();
    }
  });

  it("I1-2 stand-in: an idle-30 room closes a silent socket 4408; an idle-90 room does not", async () => {
    const r30 = newName("vrf-i30-");
    const r90 = newName("vrf-i90-");
    const a = await join(r30, "p001");
    const b = await join(r90, "p001");
    // Silent past the idle-30 deadline (idle + idle/4 slack) but far inside idle 90.
    const silent = IDLE30_TIMEOUT_MS + IDLE30_TIMEOUT_MS / 4 + 5_000;
    for (const room of [r30, r90]) {
      await ageAttachments(room, silent);
      await evictDurableObject(roomStub(room)); // drop the in-memory seenAt cache
      await fireAlarm(room);
    }
    expect(await a.client.closed).toBe(CLOSE_CODES.IDLE_TIMEOUT);
    expect(await participantStatus(r30, "p001")).toBe("disconnected");
    expect(b.client.open).toBe(true);
    expect((await b.client.result<WhoAmI>("probe:whoami")).pid).toBe("p001");
    b.client.close();
  });

  it("I1-2 stand-in: an idle-closed participant resumes with its token", async () => {
    const room = newName("vrf-i30-");
    const first = await join(room, "p001");
    await ageAttachments(room, IDLE30_TIMEOUT_MS * 2);
    await evictDurableObject(roomStub(room));
    await fireAlarm(room);
    expect(await first.client.closed).toBe(CLOSE_CODES.IDLE_TIMEOUT);
    const back = await join(room, "p001", first.token);
    expect(back.welcome).toMatchObject({ rejoin: true, resumed: true });
    back.client.close();
  });
});

describe("eviction, abort and recovery through the verify routes", () => {
  it("I2-3/I2-4 stand-in: after eviction the same socket answers from a new instance", async () => {
    const room = newName();
    const { client } = await join(room, "p001");
    const before = await client.result<WhoAmI>("probe:whoami");
    await evictDurableObject(roomStub(room));
    const after = await client.result<WhoAmI>("probe:whoami");
    expect(after.pid).toBe("p001");
    expect(after.instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(after.instance).not.toBe(before.instance);
    client.close();
  });

  it("I2-4 stand-in: resume after eviction during grace; the used token is single-use", async () => {
    const room = newName();
    const first = await join(room, "p001");
    first.client.close();
    await waitStatus(room, "p001", "disconnected");
    await evictDurableObject(roomStub(room));

    const second = await join(room, "p001", first.token);
    expect(second.welcome).toMatchObject({ rejoin: true, resumed: true });
    expect(second.token).not.toBe(first.token);

    const replay = new Client(await openSocket(room, "p001"));
    replay.sendRaw(encodeHello(first.token));
    expect((await replay.helloError()).error.code).toBe("RESUME_REJECTED");
    second.client.close();
  });

  it("abnormal termination stand-in: after abortAllDurableObjects the seat resumes", async () => {
    const room = newName();
    const first = await join(room, "p001");
    await first.client.result("probe:broadcast", { round: 1, seq: 1 });
    await abortAllDurableObjects();
    await first.client.closed;

    const back = await join(room, "p001", first.token);
    expect(back.welcome).toMatchObject({ rejoin: true, resumed: true });
    // Durable state survived the abort: the broadcast's commit is still there.
    expect(back.welcome.stateVersion).toBe(first.welcome.stateVersion + 1);
    back.client.close();
  });

  it("I1-1 stand-in: grace expiry by alarm logs leave(expired) once; the token is then refused", async () => {
    const room = newName();
    const first = await join(room, "p001");
    first.client.close();
    await waitStatus(room, "p001", "disconnected");
    await runInDurableObject(roomStub(room), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE _dk_participants SET expires_at = ? WHERE participant_id = ?",
        Date.now() - 1,
        "p001",
      );
    });
    await fireAlarm(room);
    await fireAlarm(room); // a second run changes nothing
    expect(await participantStatus(room, "p001")).toBeUndefined();
    const leaves = logLines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e.ev === "leave" && e.room === room);
    expect(leaves).toEqual([expect.objectContaining({ pid: "p001", reason: "expired" })]);

    const late = new Client(await openSocket(room, "p001"));
    late.sendRaw(encodeHello(first.token));
    expect((await late.helloError()).error.code).toBe("RESUME_REJECTED");
  });

  it("I2-6 stand-in: concurrent broadcasts reach every participant in one order", async () => {
    const room = newName();
    const clients = [
      (await join(room, "p001")).client,
      (await join(room, "p002")).client,
      (await join(room, "p003")).client,
    ];
    const ids = clients.flatMap((c) =>
      [1, 2, 3, 4].map((seq) => c.send("probe:broadcast", { round: 1, seq })),
    );
    expect(ids).toHaveLength(12);
    const orders: string[][] = [];
    for (const c of clients) {
      const seen: string[] = [];
      for (let i = 0; i < 12; i++) {
        const { payload } = await c.event("probe:broadcast");
        const p = payload as { from: string; seq: number };
        seen.push(`${p.from}:${String(p.seq)}`);
      }
      orders.push(seen);
    }
    expect(new Set(orders[0])).toHaveProperty("size", 12);
    expect(orders[1]).toEqual(orders[0]);
    expect(orders[2]).toEqual(orders[0]);
    // Per sender, the send order is kept.
    for (const pid of ["p001", "p002", "p003"]) {
      expect(orders[0]?.filter((e) => e.startsWith(pid))).toEqual(
        [1, 2, 3, 4].map((seq) => `${pid}:${String(seq)}`),
      );
    }
    for (const c of clients) c.close();
  });

  it("the cleanup route closes an idle-30 room with 4410", async () => {
    const room = newName("vrf-i30-");
    const { client } = await join(room, "p001");
    expect((await post(`/v/rooms/${room}/close`, {})).status).toBe(200);
    expect(await client.closed).toBe(4410); // ROOM_CLOSED
  });
});

describe("AlarmProbe (I1-6, I2-2 a1–a3)", () => {
  const probeStub = (name: string) => env.VERIFY_PROBE.getByName(name);
  const status = async (name: string) => {
    const response = await post(`/v/probes/${name}/status`, {});
    expect(response.status).toBe(200);
    return response.json<ProbeStatus>();
  };

  it("is a plain Durable Object, not a DurableKit room", async () => {
    const name = newName("vrf-probe-");
    await runInDurableObject(probeStub(name), (instance) => {
      expect(instance).toBeInstanceOf(AlarmProbe);
      expect(instance).not.toBeInstanceOf(VerifySessionRoom);
    });
  });

  it("records each run; the first failTimes runs throw, then it succeeds", async () => {
    const name = newName("vrf-probe-");
    const armed = await post(`/v/probes/${name}/arm`, { delayMs: 60_000, failTimes: 2 });
    expect(armed.status).toBe(200);
    const { scheduledAt } = await armed.json<{ scheduledAt: number }>();
    expect((await status(name)).alarm).toBe(scheduledAt);

    const outcomes: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      await runInDurableObject(probeStub(name), async (_instance, state) => {
        await state.storage.setAlarm(Date.now());
      });
      outcomes.push(
        await runDurableObjectAlarm(probeStub(name)).then(
          () => true,
          () => false,
        ),
      );
    }
    const after = await status(name);
    expect(after.failRemaining).toBe(0);
    expect(after.runs.map((r) => r.outcome)).toEqual(["threw", "threw", "ok"]);
    for (const run of after.runs) {
      expect(typeof run.retryCount).toBe("number");
      expect(typeof run.isRetry).toBe("boolean");
    }
    // The induced failures really escape alarm() (locally runDurableObjectAlarm rejects).
    expect(outcomes).toEqual([false, false, true]);
    const alarmLogs = logLines.filter((l) => l.includes('"ev":"probe-alarm"'));
    expect(alarmLogs.length).toBeGreaterThanOrEqual(3);
  });

  it("reset cancels the alarm and forgets the runs", async () => {
    const name = newName("vrf-probe-");
    expect((await post(`/v/probes/${name}/arm`, { delayMs: 60_000, failTimes: 0 })).status).toBe(
      200,
    );
    expect((await post(`/v/probes/${name}/reset`, {})).status).toBe(200);
    expect(await status(name)).toMatchObject({ alarm: null, failRemaining: 0, runs: [] });
  });

  it("refuses unauthenticated, malformed and out-of-range requests", async () => {
    const name = newName("vrf-probe-");
    expect((await post(`/v/probes/${name}/status`, {}, null)).status).toBe(401);
    expect(
      (await post(`/v/probes/${name}/arm`, { delayMs: 0, failTimes: 0 }, "wrong")).status,
    ).toBe(401);
    expect((await post(`/v/probes/${name}/arm`, { delayMs: -1, failTimes: 0 })).status).toBe(400);
    expect((await post(`/v/probes/${name}/arm`, { delayMs: 0, failTimes: 11 })).status).toBe(400);
    expect((await post(`/v/probes/${name}/arm`, { delayMs: 0.5, failTimes: 0 })).status).toBe(400);
    expect((await post(`/v/probes/${name}/arm`, { delayMs: "0", failTimes: 0 })).status).toBe(400);
    expect((await post("/v/probes/vrf-room-1/status", {})).status).toBe(400);
    expect((await exports.default.fetch(`${BASE}/v/probes/${name}/status`)).status).toBe(405);
  });

  it("accepts a ticketed hibernatable WebSocket that reports the pending alarm", async () => {
    const name = newName("vrf-probe-");
    const armed = await post(`/v/probes/${name}/arm`, { delayMs: 60_000, failTimes: 0 });
    const { scheduledAt } = await armed.json<{ scheduledAt: number }>();
    const socket = await openSocket(name, "p001");
    const replies: string[] = [];
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") replies.push(event.data);
    });
    socket.send("whoami");
    for (let i = 0; i < 200 && replies.length === 0; i++) await scheduler.wait(10);
    const reply = JSON.parse(replies[0] ?? "null") as { instance: string; alarm: number };
    expect(reply.alarm).toBe(scheduledAt);
    expect(reply.instance).toBe((await status(name)).instance);
    await runInDurableObject(probeStub(name), (_instance, state) => {
      expect(state.getWebSockets("probe")).toHaveLength(1);
    });
    socket.close(1000, "bye");
    expect((await post(`/v/rooms/${name}/close`, {})).status).toBe(200);
  });
});

describe("logs of the harness", () => {
  it("carry no token, ticket or resume token", () => {
    expect(secrets.size).toBeGreaterThan(3);
    for (const line of logLines) {
      for (const secret of secrets) expect(line).not.toContain(secret);
      expect(line).not.toMatch(/Bearer|dk-ticket|resumeToken/);
    }
  });
});
