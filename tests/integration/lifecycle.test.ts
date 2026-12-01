import { env } from "cloudflare:workers";
import { abortAllDurableObjects, evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { connect } from "./ws-client.js";

// Phase 1 spike — Durable Object re-instantiation with open WebSockets.
//
// `evictDurableObject(stub)` (default `webSockets: "hibernate"`) tears down the instance while
// keeping hibernatable sockets connected, which is the local stand-in for hibernation. It does
// NOT reproduce the production idle timer, billing, or deployment-triggered disconnects; see
// docs/PLATFORM_SPIKE.md ("What local tests cannot prove").

interface WhoAmI {
  attachment: { v: number; connectionId: string; label: string; connectedAt: number };
  tags: string[];
  instanceId: string;
  constructions: number;
  hibernatableSockets: number;
}

const stubFor = (room: string) => env.SPIKE_ROOM.getByName(room);

describe("hibernatable sockets across re-instantiation", () => {
  it("keeps the connection and restores attachment metadata in a new instance", async () => {
    const ws = await connect("life-hibernate", { label: "host" });
    ws.sendJson({ type: "whoami" });
    const before = await ws.nextJson<WhoAmI>();

    await evictDurableObject(stubFor("life-hibernate"));

    ws.sendJson({ type: "whoami" });
    const after = await ws.nextJson<WhoAmI>();
    expect(after.instanceId).not.toBe(before.instanceId);
    expect(after.constructions).toBe(before.constructions + 1);
    expect(after.attachment).toEqual(before.attachment);
    expect(after.tags).toEqual(before.tags);
    expect(after.hibernatableSockets).toBe(1);
    ws.close(1000, "done");
  });

  it("restores an attachment updated after accept (serializeAttachment is durable per socket)", async () => {
    const ws = await connect("life-relabel", { label: "before" });
    ws.sendJson({ type: "relabel", label: "after" });
    expect(await ws.nextJson()).toEqual({ type: "relabeled", label: "after" });

    await evictDurableObject(stubFor("life-relabel"));

    ws.sendJson({ type: "whoami" });
    const who = await ws.nextJson<WhoAmI>();
    expect(who.attachment.label).toBe("after");
    // Tags are fixed at accept time and do not follow attachment updates.
    expect(who.tags).toContain("label:before");
    ws.close(1000, "done");
  });

  it("rebuilds room membership from getWebSockets() so broadcasts still reach old sockets", async () => {
    const a = await connect("life-broadcast", { label: "a" });
    const b = await connect("life-broadcast", { label: "b" });

    await evictDurableObject(stubFor("life-broadcast"));
    a.sendJson({ type: "broadcast", data: "after eviction" });

    expect(await a.nextJson()).toMatchObject({ type: "broadcast", data: "after eviction" });
    expect(await b.nextJson()).toMatchObject({ type: "broadcast", data: "after eviction" });
    a.close(1000, "done");
    b.close(1000, "done");
  });

  it("answers the auto-response while the instance is evicted", async () => {
    const ws = await connect("life-autoresponse");
    ws.sendJson({ type: "whoami" });
    await ws.next();

    await evictDurableObject(stubFor("life-autoresponse"));
    ws.send("ping");
    expect(await ws.next()).toBe("pong");
    ws.close(1000, "done");
  });

  it("disconnects hibernatable sockets with 1006 and no webSocketClose when eviction closes them", async () => {
    const stub = stubFor("life-evict-close");
    const ws = await connect("life-evict-close");
    ws.sendJson({ type: "whoami" });
    await ws.next();

    await evictDurableObject(stub, { webSockets: "close" });

    const closed = await ws.waitClosed();
    expect(closed).toMatchObject({ code: 1006, wasClean: false });
    const events = await stub.getSocketEvents();
    expect(events.map((e) => e.kind)).toEqual(["open", "message"]);
    expect((await stub.getRuntimeInfo()).hibernatableSockets).toBe(0);
  });
});

describe("standard (non-hibernatable) sockets, for comparison", () => {
  it(
    "cannot survive re-instantiation: they pin the instance and graceful eviction times out",
    { timeout: 45_000 },
    async () => {
      const stub = stubFor("life-standard");
      const ws = await connect("life-standard", { mode: "ws-standard" });
      ws.send("hi");
      const first = await ws.nextJson<{ instanceId: string }>();
      expect((await stub.getRuntimeInfo()).standardSockets).toBe(1);

      await expect(evictDurableObject(stub)).rejects.toThrow(/active references/);

      // The instance was never torn down, so the in-memory socket set is intact.
      ws.send("still here");
      expect(await ws.nextJson<{ instanceId: string }>()).toMatchObject({
        instanceId: first.instanceId,
      });
      ws.close(1000, "done");
    },
  );

  it("are dropped with 1006 when the instance is aborted, like hibernatable sockets", async () => {
    const standard = await connect("life-abort", { mode: "ws-standard" });
    const hibernatable = await connect("life-abort");
    standard.send("x");
    await standard.next();
    hibernatable.sendJson({ type: "whoami" });
    await hibernatable.next();

    await abortAllDurableObjects();

    expect(await standard.waitClosed()).toMatchObject({ code: 1006, wasClean: false });
    expect(await hibernatable.waitClosed()).toMatchObject({ code: 1006, wasClean: false });
    // Durable state written before the abort is still there.
    expect((await stubFor("life-abort").getSocketEvents()).length).toBeGreaterThan(0);
  });
});
