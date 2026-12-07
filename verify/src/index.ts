// DurableKit Cloudflare verification Worker (staging only; docs/CLOUDFLARE_VERIFICATION_PLAN.md).
//
// Routes:
//   POST /v/ticket              Bearer VERIFY_TOKEN, body { room, participant } → one-time ticket
//   GET  /v/rooms/<room>/ws     WebSocket upgrade; the ticket travels in Sec-WebSocket-Protocol
//   POST /v/rooms/<room>/close  Bearer VERIFY_TOKEN → closeRoom (cleanup, RUNBOOK R7)
//   POST /v/probes/<name>/arm     Bearer VERIFY_TOKEN, body { delayMs, failTimes } (I1-6)
//   POST /v/probes/<name>/status  Bearer VERIFY_TOKEN → runs of the AlarmProbe alarm
//   POST /v/probes/<name>/reset   Bearer VERIFY_TOKEN → cancel the alarm, forget runs
//
// The room-name prefix selects the class (room.ts `bindingOf`): `vrf-i30-`, `vrf-i90-`,
// `vrf-probe-` (AlarmProbe; its WebSocket uses the same ticket route), else VerifySessionRoom.
//
// The ticket is not sent in the URL: Cloudflare's own invocation logs record request URLs.

import { closeRoom, connectToRoom, createRoom } from "../../src/index.js";
import type { VerifyEnv } from "./env.js";
import { log } from "./log.js";
import { bindingOf } from "./room.js";

export { VerifyControl } from "./control.js";
export { AlarmProbe } from "./probe.js";
export { VerifyIdle30Room, VerifyIdle90Room, VerifySessionRoom } from "./room.js";

export const ROOM_NAME_PATTERN = /^vrf-[a-z0-9-]{1,40}$/;
export const PROBE_NAME_PATTERN = /^vrf-probe-[a-z0-9-]{1,30}$/;
export const PARTICIPANT_PATTERN = /^p[a-z0-9-]{1,31}$/;
/** Subprotocol the client must offer and the server selects. */
export const VERIFY_PROTOCOL = "dk-verify.v1";
/** Prefix of the subprotocol entry that carries the ticket (`dk-ticket.<ticket>`). */
export const TICKET_PROTOCOL_PREFIX = "dk-ticket.";
const TICKET_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const MAX_BODY_BYTES = 1024;
const MIN_TOKEN_LENGTH = 32;
/** Prefix of the public placeholder token used by the local tests. */
export const TEST_TOKEN_PREFIX = "test-only-";

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

function refuse(status: number, code: string): Response {
  return json(status, { error: code });
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

async function ticketHash(ticket: string): Promise<string> {
  return base64url(new Uint8Array(await sha256(ticket)));
}

/** Constant-time comparison of the bearer token (both sides hashed to equal length). */
async function authorized(request: Request, token: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const [given, expected] = await Promise.all([sha256(header.slice(7)), sha256(token)]);
  return crypto.subtle.timingSafeEqual(given, expected);
}

/** Reads at most MAX_BODY_BYTES of the body; `null` when larger. */
async function readSmallBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) return null;
  if (request.body === null) return "";
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function issueTicket(request: Request, env: VerifyEnv, token: string): Promise<Response> {
  if (!(await authorized(request, token))) return refuse(401, "UNAUTHORIZED");
  const text = await readSmallBody(request);
  if (text === null) return refuse(413, "BODY_TOO_LARGE");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, "INVALID_JSON");
  }
  const { room, participant } = (body ?? {}) as { room?: unknown; participant?: unknown };
  if (typeof room !== "string" || !ROOM_NAME_PATTERN.test(room)) {
    return refuse(400, "INVALID_ROOM");
  }
  if (typeof participant !== "string" || !PARTICIPANT_PATTERN.test(participant)) {
    return refuse(400, "INVALID_PARTICIPANT");
  }

  const ticket = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const control = env.VERIFY_CONTROL.getByName("control");
  const issued = await control.issue(await ticketHash(ticket), room, participant);
  if (!issued.ok) return refuse(429, issued.reason === "rate-limited" ? "RATE_LIMITED" : "QUOTA");

  const binding = bindingOf(room);
  if (binding !== "VERIFY_PROBE") {
    const created = await createRoom(env[binding], room);
    if (!created.ok && created.error.code !== "ROOM_ALREADY_EXISTS") {
      return refuse(409, created.error.code);
    }
  }
  return json(200, {
    expiresAt: issued.expiresAt,
    path: `/v/rooms/${room}/ws`,
    protocols: [VERIFY_PROTOCOL, `${TICKET_PROTOCOL_PREFIX}${ticket}`],
  });
}

/** Extracts the ticket from `Sec-WebSocket-Protocol`; `null` unless well formed. */
function offeredTicket(request: Request): string | null {
  const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
    .split(",")
    .map((entry) => entry.trim());
  if (!offered.includes(VERIFY_PROTOCOL)) return null;
  const tickets = offered.filter((entry) => entry.startsWith(TICKET_PROTOCOL_PREFIX));
  if (tickets.length !== 1) return null;
  const ticket = (tickets[0] ?? "").slice(TICKET_PROTOCOL_PREFIX.length);
  return TICKET_PATTERN.test(ticket) ? ticket : null;
}

async function connect(request: Request, env: VerifyEnv, room: string): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return refuse(426, "UPGRADE_REQUIRED");
  }
  const ticket = offeredTicket(request);
  if (ticket === null) return refuse(401, "TICKET_REQUIRED");
  const redeemed = await env.VERIFY_CONTROL.getByName("control").redeem(
    await ticketHash(ticket),
    room,
  );
  if (!redeemed.ok) return refuse(401, "TICKET_REJECTED");

  // Forward without the ticket, credentials or query string.
  const headers = new Headers(request.headers);
  headers.delete("Sec-WebSocket-Protocol");
  headers.delete("Authorization");
  const url = new URL(request.url);
  const forwarded = new Request(`${url.origin}${url.pathname}`, { method: "GET", headers });
  const binding = bindingOf(room);
  const response =
    binding === "VERIFY_PROBE"
      ? await env.VERIFY_PROBE.getByName(room).fetch(forwarded)
      : await connectToRoom(env[binding], room, forwarded, {
          id: redeemed.participantId,
          data: null,
        });
  if (response.status !== 101 || response.webSocket === null) return response;
  return new Response(null, {
    status: 101,
    webSocket: response.webSocket,
    headers: { "Sec-WebSocket-Protocol": VERIFY_PROTOCOL },
  });
}

async function cleanup(
  request: Request,
  env: VerifyEnv,
  token: string,
  room: string,
): Promise<Response> {
  if (!(await authorized(request, token))) return refuse(401, "UNAUTHORIZED");
  const binding = bindingOf(room);
  if (binding === "VERIFY_PROBE") {
    await env.VERIFY_PROBE.getByName(room).reset();
    return json(200, { ok: true });
  }
  const result = await closeRoom(env[binding], room, "verify-cleanup");
  return json(result.ok ? 200 : 404, result);
}

async function probe(
  request: Request,
  env: VerifyEnv,
  token: string,
  name: string,
  action: string,
): Promise<Response> {
  if (!(await authorized(request, token))) return refuse(401, "UNAUTHORIZED");
  const stub = env.VERIFY_PROBE.getByName(name);
  if (action === "status") return json(200, await stub.status());
  if (action === "reset") {
    await stub.reset();
    return json(200, { ok: true });
  }
  const text = await readSmallBody(request);
  if (text === null) return refuse(413, "BODY_TOO_LARGE");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refuse(400, "INVALID_JSON");
  }
  const { delayMs, failTimes } = (body ?? {}) as { delayMs?: unknown; failTimes?: unknown };
  if (typeof delayMs !== "number" || typeof failTimes !== "number") {
    return refuse(400, "INVALID_PROBE");
  }
  const armed = await stub.arm(delayMs, failTimes);
  return armed.ok ? json(200, armed) : refuse(400, "INVALID_PROBE");
}

async function route(request: Request, env: VerifyEnv): Promise<Response> {
  const token = env.VERIFY_TOKEN ?? "";
  // Fail closed: disabled, deployed before the secret was set, or configured with the
  // public placeholder token outside the local tests.
  const placeholder = token.startsWith(TEST_TOKEN_PREFIX) && env.VERIFY_ALLOW_TEST_TOKEN !== "1";
  if (env.VERIFY_ENABLED !== "1" || token.length < MIN_TOKEN_LENGTH || placeholder) {
    return refuse(503, "DISABLED");
  }
  const { pathname } = new URL(request.url);
  if (pathname === "/v/ticket") {
    return request.method === "POST" ? issueTicket(request, env, token) : refuse(405, "METHOD");
  }
  const probeMatch = /^\/v\/probes\/([^/]+)\/(arm|status|reset)$/.exec(pathname);
  if (probeMatch !== null) {
    const name = probeMatch[1] ?? "";
    if (!PROBE_NAME_PATTERN.test(name)) return refuse(400, "INVALID_PROBE");
    if (request.method !== "POST") return refuse(405, "METHOD");
    return probe(request, env, token, name, probeMatch[2] ?? "");
  }
  const match = /^\/v\/rooms\/([^/]+)\/(ws|close)$/.exec(pathname);
  if (match === null) return refuse(404, "NOT_FOUND");
  const room = match[1] ?? "";
  if (!ROOM_NAME_PATTERN.test(room)) return refuse(400, "INVALID_ROOM");
  if (match[2] === "ws") {
    return request.method === "GET" ? connect(request, env, room) : refuse(405, "METHOD");
  }
  return request.method === "POST" ? cleanup(request, env, token, room) : refuse(405, "METHOD");
}

export default {
  async fetch(request, env): Promise<Response> {
    const response = await route(request, env);
    // Path and status only: never the query string or headers.
    log(env.VERIFY_VERSION, {
      ev: "http",
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
    });
    return response;
  },
} satisfies ExportedHandler<VerifyEnv>;
