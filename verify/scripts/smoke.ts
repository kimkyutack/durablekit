// Post-deploy smoke test for the verification Worker (RUNBOOK R2). Node >= 22.6:
//
//   VERIFY_URL=https://durablekit-verify-staging.<subdomain>.workers.dev \
//   VERIFY_TOKEN=<operator secret> \
//   node --experimental-strip-types verify/scripts/smoke.ts
//
// Prints step names and PASS/FAIL only: never the token, tickets or resume tokens.
// Creates one room `vrf-smoke-<time>` and closes it at the end.

const base = process.env.VERIFY_URL ?? "";
const token = process.env.VERIFY_TOKEN ?? "";
if (
  !/^https:\/\/[^/]+\.workers\.dev$/.test(base) ||
  token.length < 32 ||
  token.startsWith("test-only-")
) {
  process.stderr.write(
    "Set VERIFY_URL (https://….workers.dev, no trailing slash) and VERIFY_TOKEN (a real\n" +
      "random secret, never the test-only placeholder).\n",
  );
  process.exit(2);
}

interface Ticket {
  readonly path: string;
  readonly protocols: string[];
}
interface Frame {
  readonly kind?: string;
  readonly type?: string;
  readonly id?: string | null;
  readonly ok?: boolean;
  readonly payload?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
}

let failures = 0;
function report(step: string, ok: boolean): void {
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${step}\n`);
}

function post(path: string, body: unknown, auth = true): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: auth ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
  });
}

async function issue(room: string, participant: string): Promise<Ticket> {
  const response = await post("/v/ticket", { room, participant });
  if (response.status !== 200) throw new Error(`ticket: HTTP ${String(response.status)}`);
  return (await response.json()) as Ticket;
}

/** Opens a socket; resolves with it once open, or with the close code if refused. */
function open(ticket: Ticket): Promise<WebSocket | number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(
      `${base.replace(/^https/, "wss")}${ticket.path}`,
      ticket.protocols,
    );
    socket.addEventListener("open", () => {
      resolve(socket);
    });
    socket.addEventListener("close", (event) => {
      resolve(event.code);
    });
  });
}

function next(socket: WebSocket, match: (frame: Frame) => boolean): Promise<Frame> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("timed out"));
    }, 5000);
    const onMessage = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (!match(frame)) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      resolve(frame);
    };
    socket.addEventListener("message", onMessage);
  });
}

async function join(room: string, participant: string, resumeToken?: string) {
  const socket = await open(await issue(room, participant));
  if (typeof socket === "number") throw new Error(`upgrade refused (${String(socket)})`);
  const welcome = next(socket, (f) => f.type === "dk:welcome");
  socket.send(
    JSON.stringify({ v: 1, type: "dk:hello", payload: resumeToken ? { resumeToken } : {} }),
  );
  const payload = (await welcome).payload ?? {};
  const resume = payload.resume as { token?: string } | undefined;
  return { socket, payload, resumeToken: resume?.token };
}

function request(socket: WebSocket, type: string, payload?: unknown): Promise<Frame> {
  const id = crypto.randomUUID();
  const response = next(socket, (f) => f.kind === "response" && f.id === id);
  socket.send(JSON.stringify({ v: 1, type, id, payload }));
  return response;
}

const room = `vrf-smoke-${Date.now().toString(36)}`;
try {
  report(
    "no token → 401",
    (await post("/v/ticket", { room, participant: "p001" }, false)).status === 401,
  );
  report(
    "bad room name → 400",
    (await post("/v/ticket", { room: "Bad", participant: "p001" })).status === 400,
  );

  const reused = await issue(room, "p009");
  const firstUse = await open(reused);
  report("ticket → WebSocket 101", typeof firstUse !== "number");
  if (typeof firstUse !== "number") firstUse.close(1000);
  report("reused ticket refused", typeof (await open(reused)) === "number");

  const a = await join(room, "p001");
  const b = await join(room, "p002");
  report("dk:welcome received", a.payload.participantId === "p001");

  const who = await request(a.socket, "probe:whoami");
  report("probe:whoami answered", who.ok === true && who.result?.pid === "p001");

  const seen = next(a.socket, (f) => f.kind === "event" && f.type === "probe:broadcast");
  const sent = await request(b.socket, "probe:broadcast", { round: 1, seq: 1 });
  report("probe:broadcast delivered", sent.ok === true && (await seen).payload?.from === "p002");

  a.socket.close(1000);
  b.socket.close(1000);
  const resumed = await join(room, "p001", a.resumeToken);
  report("reconnect resumed", resumed.payload.resumed === true);
  resumed.socket.close(1000);
} catch (error) {
  report(`unexpected error: ${error instanceof Error ? error.message : "unknown"}`, false);
} finally {
  report("cleanup closeRoom", (await post(`/v/rooms/${room}/close`, {})).status === 200);
}
process.exit(failures === 0 ? 0 : 1);
