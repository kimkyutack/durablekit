import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  encodeHello,
  readResumeInfo,
  type EventMessage,
  type ServerMessage,
  type SuccessResponse,
  type WelcomePayload,
} from "../../src/index.js";
import worker, { TICKET_PROTOCOL_PREFIX, VERIFY_PROTOCOL } from "../src/index.js";

// Must match the binding in verify/scripts/vitest.config.ts (public placeholder, not a secret).
const TOKEN = "test-only-placeholder-not-a-secret-000000";
const BASE = "https://verify.test";

/** Every secret-like value seen in this file; none may appear in a log line. */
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
const newRoom = () => `vrf-t${String(++counter)}`;

interface Ticket {
  readonly expiresAt: number;
  readonly path: string;
  readonly protocols: [string, string];
}

function post(path: string, body: unknown, token: string | null = TOKEN): Promise<Response> {
  return exports.default.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function issue(room: string, participant: string): Promise<Ticket> {
  const response = await post("/v/ticket", { room, participant });
  expect(response.status).toBe(200);
  const ticket = await response.json<Ticket>();
  secrets.add(ticket.protocols[1]);
  secrets.add(ticket.protocols[1].slice(TICKET_PROTOCOL_PREFIX.length));
  return ticket;
}

function upgrade(path: string, protocols: readonly string[] | null): Promise<Response> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (protocols !== null) headers["Sec-WebSocket-Protocol"] = protocols.join(", ");
  return exports.default.fetch(`${BASE}${path}`, { headers });
}

class Client {
  readonly messages: ServerMessage[] = [];
  readonly closed: Promise<number>;
  readonly #socket: WebSocket;
  #notify: (() => void) | null = null;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.accept();
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string")
        this.messages.push(JSON.parse(event.data) as ServerMessage);
      this.#notify?.();
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener("close", (event) => {
        resolve(event.code);
      });
    });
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

  async waitFor<T extends ServerMessage>(match: (m: ServerMessage) => m is T): Promise<T> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const found = this.messages.find(match);
      if (found !== undefined) {
        this.messages.splice(this.messages.indexOf(found), 1);
        return found;
      }
      if (Date.now() > deadline) throw new Error("timed out waiting for a message");
      await new Promise<void>((resolve) => {
        this.#notify = resolve;
        setTimeout(resolve, 50);
      });
    }
  }

  event(type: string): Promise<EventMessage> {
    return this.waitFor((m): m is EventMessage => m.kind === "event" && m.type === type);
  }

  response(id: string): Promise<SuccessResponse> {
    return this.waitFor((m): m is SuccessResponse => m.kind === "response" && m.id === id && m.ok);
  }
}

/** Opens a socket with a fresh ticket, sends dk:hello and waits for dk:welcome. */
async function join(room: string, participant: string, token?: string) {
  const ticket = await issue(room, participant);
  const response = await upgrade(ticket.path, ticket.protocols);
  expect(response.status).toBe(101);
  expect(response.headers.get("Sec-WebSocket-Protocol")).toBe(VERIFY_PROTOCOL);
  const socket = response.webSocket;
  if (socket === null) throw new Error("no socket");
  const client = new Client(socket);
  client.sendRaw(encodeHello(token));
  const welcome = (await client.event("dk:welcome")).payload as WelcomePayload;
  const resume = readResumeInfo(welcome);
  if (resume !== null) secrets.add(resume.token);
  return { client, welcome, resume };
}

describe("ticket issuance", () => {
  it("issues a one-time ticket bound to room and participant, valid for 60 s", async () => {
    const before = Date.now();
    const ticket = await issue(newRoom(), "p001");
    expect(ticket.protocols[0]).toBe(VERIFY_PROTOCOL);
    expect(ticket.protocols[1]).toMatch(/^dk-ticket\.[A-Za-z0-9_-]{22}$/);
    expect(ticket.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(ticket.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it("refuses requests without the operator token", async () => {
    const room = newRoom();
    expect((await post("/v/ticket", { room, participant: "p001" }, null)).status).toBe(401);
    expect((await post("/v/ticket", { room, participant: "p001" }, "wrong")).status).toBe(401);
    expect((await post(`/v/rooms/${room}/close`, {}, null)).status).toBe(401);
  });

  it("refuses malformed requests", async () => {
    const room = newRoom();
    expect((await post("/v/ticket", { room: "Bad Room", participant: "p001" })).status).toBe(400);
    expect((await post("/v/ticket", { room: "lobby", participant: "p001" })).status).toBe(400);
    expect((await post("/v/ticket", { room, participant: "alice@x" })).status).toBe(400);
    expect((await post("/v/ticket", "{not json")).status).toBe(400);
    expect(
      (await post("/v/ticket", { room, participant: "p001", pad: "x".repeat(2000) })).status,
    ).toBe(413);
    expect((await exports.default.fetch(`${BASE}/v/ticket`)).status).toBe(405);
    expect((await exports.default.fetch(`${BASE}/elsewhere`)).status).toBe(404);
    expect((await upgrade("/v/rooms/BAD!/ws", null)).status).toBe(400);
  });
});

describe("WebSocket connection", () => {
  it("requires an upgrade and a ticket", async () => {
    const room = newRoom();
    expect((await exports.default.fetch(`${BASE}/v/rooms/${room}/ws`)).status).toBe(426);
    expect((await upgrade(`/v/rooms/${room}/ws`, null)).status).toBe(401);
    expect((await upgrade(`/v/rooms/${room}/ws`, [VERIFY_PROTOCOL])).status).toBe(401);
    const forged = `${TICKET_PROTOCOL_PREFIX}${"A".repeat(22)}`;
    expect((await upgrade(`/v/rooms/${room}/ws`, [VERIFY_PROTOCOL, forged])).status).toBe(401);
  });

  it("connects, answers whoami and broadcasts to every participant", async () => {
    const room = newRoom();
    const a = await join(room, "p001");
    const b = await join(room, "p002");
    expect(a.welcome.participantId).toBe("p001");

    const who = await a.client.response(a.client.send("probe:whoami"));
    const whoami = who.result as {
      pid: string;
      instance: string;
      version: string;
      serverT: number;
    };
    expect(whoami.pid).toBe("p001");
    expect(whoami.instance).toMatch(/^[0-9a-f-]{36}$/);
    expect(whoami.version).toBe("v1");
    expect(typeof whoami.serverT).toBe("number");

    const id = b.client.send("probe:broadcast", { round: 1, seq: 7 });
    await b.client.response(id);
    for (const client of [a.client, b.client]) {
      const event = await client.event("probe:broadcast");
      expect(event.payload).toMatchObject({
        round: 1,
        seq: 7,
        from: "p002",
        instance: whoami.instance,
      });
    }
    a.client.close();
    b.client.close();
  });

  it("disconnects and resumes the same seat with a new ticket and the resume token", async () => {
    const room = newRoom();
    const first = await join(room, "p001");
    if (first.resume === null) throw new Error("grace room must issue a resume token");
    first.client.close();
    expect(await first.client.closed).toBe(1000);

    const second = await join(room, "p001", first.resume.token);
    expect(second.welcome.rejoin).toBe(true);
    expect(second.welcome.resumed).toBe(true);
    second.client.close();
  });

  it("refuses a reused ticket", async () => {
    const ticket = await issue(newRoom(), "p001");
    const first = await upgrade(ticket.path, ticket.protocols);
    expect(first.status).toBe(101);
    first.webSocket?.accept();
    first.webSocket?.close(1000);
    expect((await upgrade(ticket.path, ticket.protocols)).status).toBe(401);
  });

  it("lets only one of two concurrent redemptions through", async () => {
    const ticket = await issue(newRoom(), "p001");
    const results = await Promise.all([
      upgrade(ticket.path, ticket.protocols),
      upgrade(ticket.path, ticket.protocols),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([101, 401]);
    for (const r of results) {
      r.webSocket?.accept();
      r.webSocket?.close(1000);
    }
  });

  it("refuses an expired ticket", async () => {
    const room = newRoom();
    const ticket = await issue(room, "p001");
    await runInDurableObject(env.VERIFY_CONTROL.getByName("control"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tickets SET expires_at = ? WHERE room = ?",
        Date.now() - 1,
        room,
      );
    });
    expect((await upgrade(ticket.path, ticket.protocols)).status).toBe(401);
  });

  it("refuses a ticket presented for another room", async () => {
    const ticket = await issue(newRoom(), "p001");
    expect((await upgrade(`/v/rooms/${newRoom()}/ws`, ticket.protocols)).status).toBe(401);
  });

  it("closes the room through the authenticated cleanup route", async () => {
    const room = newRoom();
    const { client } = await join(room, "p001");
    expect((await post(`/v/rooms/${room}/close`, {})).status).toBe(200);
    expect(await client.closed).toBe(4410);
  });
});

describe("kill switch", () => {
  async function call(
    overrides: Partial<
      Record<"VERIFY_ENABLED" | "VERIFY_TOKEN" | "VERIFY_ALLOW_TEST_TOKEN", string>
    >,
  ) {
    const request = new Request<unknown, IncomingRequestCfProperties>(`${BASE}/v/ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ room: newRoom(), participant: "p001" }),
    });
    return worker.fetch(request, { ...env, ...overrides });
  }

  it("answers 503 when disabled or when the secret is missing", async () => {
    expect((await call({ VERIFY_ENABLED: "0" })).status).toBe(503);
    expect((await call({ VERIFY_TOKEN: "" })).status).toBe(503);
    expect((await call({ VERIFY_TOKEN: "too-short" })).status).toBe(503);
  });

  it("refuses the public placeholder token unless the test-only binding is set", async () => {
    expect((await call({})).status).toBe(200);
    expect((await call({ VERIFY_ALLOW_TEST_TOKEN: "" })).status).toBe(503);
    expect((await call({ VERIFY_ALLOW_TEST_TOKEN: "0" })).status).toBe(503);
  });
});

describe("logs", () => {
  it("are JSON lines without tokens, tickets, resume tokens or query strings", () => {
    const events = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const ev of ["http", "ctor", "join", "disconnect", "probe"]) {
      expect(events.some((e) => e.ev === ev)).toBe(true);
    }
    expect(secrets.size).toBeGreaterThan(3);
    for (const line of logLines) {
      for (const secret of secrets) expect(line).not.toContain(secret);
      expect(line).not.toMatch(/Bearer|dk-ticket|\?t=|resumeToken/);
    }
  });
});
