import { exports } from "cloudflare:workers";
import { expect } from "vitest";

export interface CloseInfo {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
}

/**
 * Minimal test client around the client end of a `WebSocketPair` returned by the spike
 * Worker. Buffers inbound messages so tests can await them in order.
 */
export class TestSocket {
  readonly #socket: WebSocket;
  readonly #inbox: string[] = [];
  readonly #waiters: ((message: string) => void)[] = [];
  readonly closed: Promise<CloseInfo>;

  constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.accept();
    socket.addEventListener("message", (event) => {
      const data = typeof event.data === "string" ? event.data : "<binary>";
      const waiter = this.#waiters.shift();
      if (waiter) waiter(data);
      else this.#inbox.push(data);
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

  send(data: string | ArrayBuffer): void {
    this.#socket.send(data);
  }

  sendJson(value: unknown): void {
    this.#socket.send(JSON.stringify(value));
  }

  close(code?: number, reason?: string): void {
    this.#socket.close(code, reason);
  }

  next(timeoutMs = 2000): Promise<string> {
    const buffered = this.#inbox.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    let waiter: ((message: string) => void) | undefined;
    const pending = new Promise<string>((resolve) => {
      waiter = resolve;
      this.#waiters.push(resolve);
    });
    return withTimeout(pending, timeoutMs, "message").catch((error: unknown) => {
      // Drop the timed-out waiter so a late message is not silently swallowed by it.
      const index = waiter === undefined ? -1 : this.#waiters.indexOf(waiter);
      if (index !== -1) this.#waiters.splice(index, 1);
      throw error;
    });
  }

  async nextJson<T = Record<string, unknown>>(timeoutMs?: number): Promise<T> {
    return JSON.parse(await this.next(timeoutMs)) as T;
  }

  waitClosed(timeoutMs = 2000): Promise<CloseInfo> {
    return withTimeout(this.closed, timeoutMs, "close");
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(timeoutMs)}ms waiting for ${what}`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function roomUrl(room: string, path: "ws" | "ws-standard", label?: string): string {
  const url = new URL(`https://spike.test/rooms/${room}/${path}`);
  if (label !== undefined) url.searchParams.set("label", label);
  return url.toString();
}

/** Opens a WebSocket to the spike Worker through its real `fetch` entry point. */
export async function connect(
  room: string,
  options: { readonly mode?: "ws" | "ws-standard"; readonly label?: string } = {},
): Promise<TestSocket> {
  const response = await exports.default.fetch(roomUrl(room, options.mode ?? "ws", options.label), {
    headers: { Upgrade: "websocket" },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (socket === null) throw new Error("upgrade response carried no WebSocket");
  return new TestSocket(socket);
}
