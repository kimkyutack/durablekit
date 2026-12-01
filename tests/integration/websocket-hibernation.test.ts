import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { connect, roomUrl, withTimeout } from "./ws-client.js";

// Phase 1 spike — Hibernatable WebSocket API, exercised through the real Worker `fetch`
// entry point and the Durable Object, all inside workerd.

interface WhoAmI {
  type: "whoami";
  attachment: { v: number; connectionId: string; label: string; connectedAt: number };
  tags: string[];
  instanceId: string;
  constructions: number;
  hibernatableSockets: number;
}

const stubFor = (room: string) => env.SPIKE_ROOM.getByName(room);

async function waitForEvent(room: string, kind: "close" | "error") {
  return withTimeout(
    (async () => {
      for (;;) {
        const event = (await stubFor(room).getSocketEvents()).find((e) => e.kind === kind);
        if (event) return event;
        await scheduler.wait(10);
      }
    })(),
    2000,
    `${kind} event`,
  );
}

describe("WebSocket upgrade routing", () => {
  it("rejects a non-upgrade request with 426 and a stable error code", async () => {
    const response = await exports.default.fetch(roomUrl("ws-http", "ws"));
    expect(response.status).toBe(426);
    expect(await response.json()).toEqual({ error: { code: "UPGRADE_REQUIRED" } });
  });

  it("rejects invalid routes, methods and labels without leaking internals", async () => {
    const notFound = await exports.default.fetch("https://spike.test/rooms/BAD!/ws");
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ error: { code: "NOT_FOUND" } });

    const post = await exports.default.fetch(roomUrl("ws-method", "ws"), { method: "POST" });
    expect(post.status).toBe(405);
    await post.body?.cancel();

    const badLabel = await exports.default.fetch(roomUrl("ws-label", "ws", "Not Valid"), {
      headers: { Upgrade: "websocket" },
    });
    expect(badLabel.status).toBe(400);
    expect(await badLabel.json()).toEqual({ error: { code: "INVALID_LABEL" } });
  });
});

describe("Hibernatable WebSocket messaging", () => {
  it("accepts a connection, receives a client message and replies", async () => {
    const ws = await connect("ws-echo");
    ws.sendJson({ type: "echo", data: "hello" });

    const reply = await ws.nextJson<{ type: string; data: string }>();
    expect(reply).toMatchObject({ type: "echo", data: "hello" });
    ws.close(1000, "done");
  });

  it("stores versioned metadata in the attachment and exposes accept-time tags", async () => {
    const ws = await connect("ws-attachment", { label: "player-1" });
    ws.sendJson({ type: "whoami" });

    const who = await ws.nextJson<WhoAmI>();
    expect(who.attachment).toMatchObject({ v: 1, label: "player-1" });
    expect(who.attachment.connectionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(who.tags).toEqual(["hibernatable", "label:player-1"]);
    expect(who.hibernatableSockets).toBe(1);
    ws.close(1000, "done");
  });

  it("answers malformed and binary input with error messages and keeps the socket open", async () => {
    const ws = await connect("ws-invalid");

    ws.send("{not json");
    expect(await ws.nextJson()).toEqual({ type: "error", code: "INVALID_MESSAGE" });

    ws.sendJson({ type: "echo", data: 42 });
    expect(await ws.nextJson()).toEqual({ type: "error", code: "INVALID_MESSAGE" });

    ws.send(new ArrayBuffer(8));
    expect(await ws.nextJson()).toEqual({ type: "error", code: "BINARY_NOT_SUPPORTED" });

    ws.sendJson({ type: "echo", data: "still alive" });
    expect(await ws.nextJson()).toMatchObject({ type: "echo", data: "still alive" });
    ws.close(1000, "done");
  });

  it("closes the connection with 1009 when a frame exceeds the configured limit", async () => {
    const ws = await connect("ws-oversize");
    ws.sendJson({ type: "echo", data: "x".repeat(5000) });

    const closed = await ws.waitClosed();
    expect(closed.code).toBe(1009);
    expect(closed.reason).toBe("message too large");
  });

  it("broadcasts to every socket in the room and never to another room", async () => {
    const a = await connect("ws-broadcast", { label: "a" });
    const b = await connect("ws-broadcast", { label: "b" });
    const outsider = await connect("ws-broadcast-other", { label: "c" });

    a.sendJson({ type: "broadcast", data: "hi all" });

    expect(await a.nextJson()).toMatchObject({ type: "broadcast", data: "hi all" });
    expect(await b.nextJson()).toMatchObject({ type: "broadcast", data: "hi all" });
    await expect(outsider.next(300)).rejects.toThrow(/timed out/);

    for (const ws of [a, b, outsider]) ws.close(1000, "done");
  });

  it("keeps the socket and the instance alive when a message handler throws", async () => {
    const stub = stubFor("ws-throw");
    const ws = await connect("ws-throw");
    const before = await stub.getRuntimeInfo();

    ws.sendJson({ type: "throw" });
    await expect(ws.waitClosed(500)).rejects.toThrow(/timed out/);

    ws.sendJson({ type: "echo", data: "after throw" });
    expect(await ws.nextJson()).toMatchObject({ type: "echo", data: "after throw" });
    expect((await stub.getRuntimeInfo()).instanceId).toBe(before.instanceId);
    ws.close(1000, "done");
  });

  it("answers the auto-response pair without invoking webSocketMessage", async () => {
    const ws = await connect("ws-autoresponse");
    ws.send("ping");
    expect(await ws.next()).toBe("pong");

    const events = await stubFor("ws-autoresponse").getSocketEvents();
    expect(events.filter((e) => e.kind === "message")).toEqual([]);

    await runInDurableObject(stubFor("ws-autoresponse"), (_instance, state) => {
      const [socket] = state.getWebSockets("hibernatable");
      expect(socket).toBeDefined();
      if (socket) expect(state.getWebSocketAutoResponseTimestamp(socket)).toBeInstanceOf(Date);
    });
    ws.close(1000, "done");
  });
});

describe("WebSocket close handling", () => {
  it("delivers a client-initiated close to webSocketClose and completes the handshake", async () => {
    const ws = await connect("ws-client-close");
    ws.close(4000, "client leaving");

    // Completes only because webSocketClose reciprocates with ws.close() (finding F3).
    expect(await ws.waitClosed()).toEqual({ code: 4000, reason: "client leaving", wasClean: true });
    const event = await waitForEvent("ws-client-close", "close");
    expect(event).toMatchObject({ code: 4000, detail: "clean:client leaving" });
  });

  it("delivers a server-initiated close code and reason to the client", async () => {
    const ws = await connect("ws-server-close");
    ws.sendJson({ type: "close", code: 4001, reason: "kicked" });

    expect(await ws.waitClosed()).toEqual({ code: 4001, reason: "kicked", wasClean: true });
  });

  it("removes closed sockets from getWebSockets()", async () => {
    const stub = stubFor("ws-close-count");
    const a = await connect("ws-close-count");
    const b = await connect("ws-close-count");
    expect((await stub.getRuntimeInfo()).hibernatableSockets).toBe(2);

    a.close(1000, "bye");
    await a.waitClosed();
    expect((await stub.getRuntimeInfo()).hibernatableSockets).toBe(1);
    b.close(1000, "bye");
  });
});
