import { env } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { expectOk, join } from "./client.js";
import {
  FakeSocket,
  connectionIdOf,
  deliver,
  ledgerIds,
  newRoomIn,
  requestFrame,
  v2Active,
  v3Closing,
  type AnyNamespace,
} from "./slice-4-1-support.js";

// docs/SLICE_4_1_DESIGN.md §12.3 T9: attachment recovery, fail-open versus fail-closed
// (§7.6 table, designer decision D-2). One test per condition of the table.
//
// Principle under test: a failed recovery is never treated as an active connection.
// Tests marked "(needs Slice 4.1)" fail until the closing state exists. The others hold
// before and after the implementation. Behaviour after real hibernation on Cloudflare is
// not covered here (V4); `evictDurableObject` is the local stand-in.

const MISSING = "missing connection metadata";
const INTERNAL = 1011;
const RATE_LIMITED_CLOSE = 4429;

const echo = (rid: string) => requestFrame("echo", "x", rid);
const flood = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => echo(`${prefix}-${String(i)}`));

async function roomWithAlice(ns: AnyNamespace, prefix: string) {
  const id = await newRoomIn(ns, prefix);
  const alice = await join(ns, id, "alice");
  const connectionId = await connectionIdOf(ns, id, "alice");
  return { id, alice, connectionId };
}

/** The pre-4.1 parser (room-object.ts:166–186 at commit cf148ee), frozen to simulate a rollback. */
function pre41ParseAttachment(value: unknown): { phase: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const a = value as Record<string, unknown>;
  if (
    typeof a.roomId !== "string" ||
    typeof a.participantId !== "string" ||
    typeof a.connectionId !== "string"
  ) {
    return null;
  }
  if (a.v === 1 || (a.v === 2 && a.phase === "active")) return { phase: "active" };
  if (
    a.v === 2 &&
    a.phase === "pending" &&
    typeof a.dataJson === "string" &&
    typeof a.helloDeadline === "number"
  ) {
    return { phase: "pending" };
  }
  return null;
}

describe("T9: attachment conditions (§7.6)", () => {
  it("(needs Slice 4.1) 1. valid v3 closing: the frame is discarded unanswered and close 4429 is attempted again", async () => {
    const { id, alice, connectionId } = await roomWithAlice(env.GAME_ROOM, "t9-v3");
    const socket = new FakeSocket(v3Closing(id, "alice", connectionId));
    await deliver(env.GAME_ROOM, id, socket, [echo("after-close")]);
    expect(socket.sent).toEqual([]);
    expect(socket.closes.at(-1)?.code).toBe(RATE_LIMITED_CLOSE);
    expect(await ledgerIds(env.GAME_ROOM, id)).not.toContain("after-close");
    alice.close();
  });

  it("2. no attachment: close 1011, nothing processed", async () => {
    const { id, alice } = await roomWithAlice(env.GAME_ROOM, "t9-none");
    const socket = new FakeSocket(null);
    await deliver(env.GAME_ROOM, id, socket, [echo("none")]);
    expect(socket.sent).toEqual([]);
    expect(socket.closes).toEqual([{ code: INTERNAL, reason: MISSING }]);
    alice.close();
  });

  it("3a. damaged: not an object → close 1011", async () => {
    const { id, alice } = await roomWithAlice(env.GAME_ROOM, "t9-damaged");
    const socket = new FakeSocket("not-an-attachment");
    await deliver(env.GAME_ROOM, id, socket, [echo("damaged")]);
    expect(socket.sent).toEqual([]);
    expect(socket.closes.at(-1)?.code).toBe(INTERNAL);
    alice.close();
  });

  it("3b. damaged: fields of the wrong type → close 1011", async () => {
    const { id, alice } = await roomWithAlice(env.GAME_ROOM, "t9-types");
    const socket = new FakeSocket({ v: 2, phase: "active", roomId: 1, participantId: "alice" });
    await deliver(env.GAME_ROOM, id, socket, [echo("types")]);
    expect(socket.sent).toEqual([]);
    expect(socket.closes.at(-1)?.code).toBe(INTERNAL);
    alice.close();
  });

  it("(needs Slice 4.1) 3c. damaged: deserializeAttachment throws → treated as null, close 1011, no exception escapes", async () => {
    const { id, alice, connectionId } = await roomWithAlice(env.GAME_ROOM, "t9-throw");
    const socket = new FakeSocket(v2Active(id, "alice", connectionId)).failDeserialize();
    await expect(deliver(env.GAME_ROOM, id, socket, [echo("throw")])).resolves.toBeUndefined();
    expect(socket.sent).toEqual([]);
    expect(socket.closes.at(-1)?.code).toBe(INTERNAL);
    alice.close();
  });

  it("4. unknown version (v: 4) → close 1011", async () => {
    const { id, alice, connectionId } = await roomWithAlice(env.GAME_ROOM, "t9-v4");
    const socket = new FakeSocket({ ...v2Active(id, "alice", connectionId), v: 4 });
    await deliver(env.GAME_ROOM, id, socket, [echo("v4")]);
    expect(socket.sent).toEqual([]);
    expect(socket.closes.at(-1)?.code).toBe(INTERNAL);
    alice.close();
  });

  it("5. earlier versions v1 and v2 active are processed as active", async () => {
    const { id, alice, connectionId } = await roomWithAlice(env.GAME_ROOM, "t9-old");
    const v1 = new FakeSocket({ v: 1, roomId: id, participantId: "alice", connectionId });
    const v2 = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(env.GAME_ROOM, id, v1, [echo("via-v1")]);
    await deliver(env.GAME_ROOM, id, v2, [echo("via-v2")]);
    expect(v1.responses()).toMatchObject([{ id: "via-v1", ok: true }]);
    expect(v2.responses()).toMatchObject([{ id: "via-v2", ok: true }]);
    expect(v1.closes).toEqual([]);
    alice.close();
  });

  it("(needs Slice 4.1) 6. v2 active whose connection is in the in-memory closing set is closing (memory wins)", async () => {
    const ns = env.SMALL_LIMIT_ROOM;
    const { id, alice, connectionId } = await roomWithAlice(ns, "t9-memory");
    const marked = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(ns, id, marked, flood(40, "m"));
    expect(marked.closes.some((c) => c.code === RATE_LIMITED_CLOSE)).toBe(true);
    // Same connection, attachment still v2 (as if the v3 write had failed).
    const stale = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(ns, id, stale, [echo("after-mark")]);
    expect(stale.sent).toEqual([]);
    expect(await ledgerIds(ns, id)).not.toContain("after-mark");
    alice.close();
  });

  it("6b. documented fail-open limit: after eviction a v2 active attachment is processed as active", async () => {
    // §7.6: v3 write failed + memory lost + close not completed. Without the v3 mark the
    // connection is indistinguishable from an active one; this is the accepted limit.
    const { id, alice, connectionId } = await roomWithAlice(env.GAME_ROOM, "t9-open");
    await evictDurableObject(env.GAME_ROOM.getByName(id));
    const socket = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(env.GAME_ROOM, id, socket, [echo("still-active")]);
    expect(socket.responses()).toMatchObject([{ id: "still-active", ok: true }]);
    alice.close();
  });

  it("7. v3 with another reason or phase → close 1011 (fail closed)", async () => {
    const { id, alice, connectionId } = await roomWithAlice(env.GAME_ROOM, "t9-other");
    for (const attachment of [
      { ...v3Closing(id, "alice", connectionId), reason: "something-else" },
      { ...v3Closing(id, "alice", connectionId), phase: "active" },
    ]) {
      const socket = new FakeSocket(attachment);
      await deliver(env.GAME_ROOM, id, socket, [echo("other")]);
      expect(socket.sent).toEqual([]);
      expect(socket.closes.at(-1)?.code).toBe(INTERNAL);
    }
    alice.close();
  });

  it("8. rollback: the pre-4.1 parser rejects a v3 closing attachment (→ close 1011)", () => {
    expect(pre41ParseAttachment(v3Closing("r", "p", "c"))).toBeNull();
    // ... while it still accepts what it wrote itself.
    expect(pre41ParseAttachment(v2Active("r", "p", "c"))).toEqual({ phase: "active" });
  });

  it("(needs Slice 4.1) 9. connection replacement: the old socket stays closing, the new one works", async () => {
    const ns = env.SMALL_LIMIT_ROOM;
    const { id, alice, connectionId } = await roomWithAlice(ns, "t9-replace");
    const old = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(ns, id, old, flood(40, "r"));
    expect(old.closes.some((c) => c.code === RATE_LIMITED_CLOSE)).toBe(true);
    expect((old.attachment as { v?: unknown }).v).toBe(3);
    alice.close();

    const replacement = await join(ns, id, "alice");
    await scheduler.wait(1_100); // one token at 1/s
    expectOk(await replacement.request("echo", "x", "on-new-socket"));

    await deliver(ns, id, old, [echo("on-old-socket")]);
    expect(old.sent.some((text) => text.includes("on-old-socket"))).toBe(false);
    replacement.close();
  });

  it("(needs Slice 4.1) 10. after eviction the v3 attachment restores the closing state", async () => {
    const ns = env.SMALL_LIMIT_ROOM;
    const { id, alice, connectionId } = await roomWithAlice(ns, "t9-evict");
    const socket = new FakeSocket(v2Active(id, "alice", connectionId));
    await deliver(ns, id, socket, flood(40, "e"));
    expect((socket.attachment as { v?: unknown }).v).toBe(3);
    const closesBefore = socket.closes.length;
    const sentBefore = socket.sent.length;

    await evictDurableObject(ns.getByName(id));
    await deliver(ns, id, socket, [echo("after-evict")]);
    expect(socket.sent.length).toBe(sentBefore);
    expect(socket.closes.length).toBe(closesBefore + 1);
    expect(socket.closes.at(-1)?.code).toBe(RATE_LIMITED_CLOSE);
    alice.close();
  });
});
