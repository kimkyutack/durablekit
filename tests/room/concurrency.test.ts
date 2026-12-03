import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { closeRoom, createRoom, getRoomInfo } from "../../src/index.js";
import {
  connectAs,
  expectError,
  expectOk,
  join,
  readState,
  type RoomTestClient,
} from "./client.js";

// Concurrency scenarios required by Phase 2, run against the real workerd runtime and
// SQLite storage (no mocks). Interleavings are forced with `validate` delays.

let counter = 0;
async function newRoom(prefix: string, maxParticipants?: number): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  const result = await createRoom(
    env.GAME_ROOM,
    id,
    maxParticipants === undefined ? {} : { maxParticipants },
  );
  expect(result.ok).toBe(true);
  return id;
}

const stub = (id: string) => env.GAME_ROOM.getByName(id);

describe("1. many participants join the same room concurrently", () => {
  it("admits all of them exactly once and runs onJoin for each", async () => {
    const id = await newRoom("join-burst");
    const clients = await Promise.all(
      Array.from({ length: 8 }, (_, i) => join(env.GAME_ROOM, id, `p${String(i)}`)),
    );
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(8);
    const { state } = await readState(stub(id));
    expect(state.joins).toBe(8);
    expect(Object.keys(state.players)).toHaveLength(8);
    for (const c of clients) c.close();
  });
});

describe("2. concurrent joins at the capacity limit", () => {
  it("admits exactly maxParticipants and rejects the rest with 4409 ROOM_FULL", async () => {
    const id = await newRoom("capacity", 3);
    const clients = await Promise.all(
      Array.from({ length: 7 }, (_, i) => connectAs(env.GAME_ROOM, id, `p${String(i)}`)),
    );
    const outcomes = await Promise.all(
      clients.map((c) =>
        Promise.race([
          c.event("dk:welcome").then(() => "admitted"),
          c.waitClosed().then((close) => `${String(close.code)}:${close.reason}`),
        ]),
      ),
    );
    expect(outcomes.filter((o) => o === "admitted")).toHaveLength(3);
    expect(outcomes.filter((o) => o === "4409:ROOM_FULL")).toHaveLength(4);
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(3);
    expect((await readState(stub(id))).state.joins).toBe(3);
    for (const c of clients) c.close();
  });
});

// Phase 2 expected DUPLICATE_REQUEST here; Slice 3.1 (approved Q2/D1) replaces it with
// replaying the stored result. The scenarios are unchanged, only the expected outcome.
describe("3. duplicate request ids", () => {
  it("applies a request id once; a sequential repeat replays the stored result", async () => {
    const id = await newRoom("dup-seq");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const first = await alice.request("counter:inc", {}, "same-id");
    expectOk(first);
    const second = await alice.request("counter:inc", {}, "same-id");
    expect(second).toEqual({ ...first, replayed: true });
    expect((await readState(stub(id))).state.counter).toBe(1);
    alice.close();
  });

  it("answers a duplicate sent while the original is still validating with a replay", async () => {
    const id = await newRoom("dup-inflight");
    const alice = await join(env.GAME_ROOM, id, "alice");
    // The same request retried (identical payload); a different payload would be a
    // conflict (tests/room/idempotency.test.ts).
    alice.send("counter:inc", { delayMs: 100 }, "retry-me");
    alice.send("counter:inc", { delayMs: 100 }, "retry-me");
    const [first, second] = [await alice.response("retry-me"), await alice.response("retry-me")];
    expect(first).toMatchObject({ ok: true, result: { counter: 1 } });
    expect(first).not.toHaveProperty("replayed");
    expect(second).toEqual({ ...first, replayed: true });
    expect((await readState(stub(id))).state.counter).toBe(1);
    alice.close();
  });

  it("scopes ids per participant and keeps them across reconnects", async () => {
    const id = await newRoom("dup-scope");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    expectOk(await alice.request("counter:inc", {}, "shared"));
    expectOk(await bob.request("counter:inc", {}, "shared"));

    const aliceAgain = await join(env.GAME_ROOM, id, "alice");
    expect(await aliceAgain.request("counter:inc", {}, "shared")).toMatchObject({
      ok: true,
      replayed: true,
      result: { counter: 1 },
    });
    expect((await readState(stub(id))).state.counter).toBe(2);
    aliceAgain.close();
    bob.close();
  });

  it("does not record rejected requests, so their id can be retried", async () => {
    const id = await newRoom("dup-rejected");
    const alice = await join(env.GAME_ROOM, id, "alice");
    expectError(await alice.request("fail:room-error", null, "retry"), "CUSTOM_FAILURE");
    expectOk(await alice.request("counter:inc", {}, "retry"));
    alice.close();
  });

  it("forgets ids after the retention window", async () => {
    const id = "retention-room";
    expect((await createRoom(env.SHORT_RETENTION_ROOM, id)).ok).toBe(true);
    const alice = await join(env.SHORT_RETENTION_ROOM, id, "alice");
    expectOk(await alice.request("counter:inc", {}, "expiring"));
    expect(await alice.request("counter:inc", {}, "expiring")).toMatchObject({
      replayed: true,
      result: { counter: 1 },
    });
    await scheduler.wait(300);
    expect(await alice.request("counter:inc", {}, "expiring")).toMatchObject({
      ok: true,
      result: { counter: 2 },
    });
    alice.close();
  });
});

describe("4. room state changes while validate is awaiting", () => {
  it("re-checks preconditions on the latest state: exactly one claimant wins", async () => {
    const id = await newRoom("claim-race");
    const slow = await join(env.GAME_ROOM, id, "slow");
    const fast = await join(env.GAME_ROOM, id, "fast");

    // `slow` passes validate on an empty snapshot, then `fast` commits first.
    const slowId = slow.send("item:claim", { item: "sword", delayMs: 100 });
    await scheduler.wait(10);
    const fastResponse = await fast.request("item:claim", { item: "sword" });
    expectOk(fastResponse);
    expectError(await slow.response(slowId), "ITEM_TAKEN");

    expect((await readState(stub(id))).state.items).toEqual({ sword: "fast" });
    slow.close();
    fast.close();
  });

  it("gives exactly one winner among many concurrent claimants with random delays", async () => {
    const id = await newRoom("claim-many");
    const clients = await Promise.all(
      Array.from({ length: 8 }, (_, i) => join(env.GAME_ROOM, id, `c${String(i)}`)),
    );
    const responses = await Promise.all(
      clients.map((c, i) => c.request("item:claim", { item: "crown", delayMs: (i * 37) % 60 })),
    );
    expect(responses.filter((r) => r.ok)).toHaveLength(1);
    for (const r of responses.filter((r) => !r.ok)) expectError(r, "ITEM_TAKEN");
    const winner = (await readState(stub(id))).state.items.crown;
    expect(clients.map((_, i) => `c${String(i)}`)).toContain(winner);
    for (const c of clients) c.close();
  });

  it("lets a handler detect that state changed since validation via stateVersion", async () => {
    const id = await newRoom("version-check");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    const claimId = alice.send("item:claim", { item: "shield", delayMs: 100 });
    await scheduler.wait(10);
    expectOk(await bob.request("counter:inc", {}));
    expect(await alice.response(claimId)).toMatchObject({
      ok: true,
      result: { item: "shield", stateChangedSinceValidation: true },
    });
    alice.close();
    bob.close();
  });
});

describe("5. unauthorized senders", () => {
  it("rejects a non-host admin message with FORBIDDEN and leaves state unchanged", async () => {
    const id = await newRoom("forbidden");
    const host = await join(env.GAME_ROOM, id, "host", { name: "h", role: "host" });
    const player = await join(env.GAME_ROOM, id, "player");
    expectOk(await player.request("counter:inc", { by: 3 }));

    expectError(await player.request("admin:reset"), "FORBIDDEN");
    expect((await readState(stub(id))).state.counter).toBe(3);
    expectOk(await host.request("admin:reset"));
    expect((await readState(stub(id))).state.counter).toBe(0);
    host.close();
    player.close();
  });
});

describe("6. room close racing with in-flight messages", () => {
  it("drops a message whose validate was in progress when the room closed", async () => {
    const id = await newRoom("close-race");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const before = await readState(stub(id));

    alice.send("counter:inc", { delayMs: 100 });
    await scheduler.wait(10);
    expect((await closeRoom(env.GAME_ROOM, id)).ok).toBe(true);
    expect(await alice.waitClosed()).toMatchObject({ code: 4410 });
    await scheduler.wait(150);

    const after = await readState(stub(id));
    expect(after.state.counter).toBe(0);
    expect(after.version).toBe(before.version);
  });

  it("does not apply a message that loses the race to a handler-initiated close", async () => {
    const id = await newRoom("close-handler-race");
    const host = await join(env.GAME_ROOM, id, "host", { name: "h", role: "host" });
    const player = await join(env.GAME_ROOM, id, "player");

    player.send("counter:inc", { delayMs: 120 });
    const closing = host.request("room:close", { delayMs: 20 });
    expectOk(await closing);
    expect(await player.waitClosed()).toMatchObject({ code: 4410 });
    await scheduler.wait(150);
    expect((await readState(stub(id))).state.counter).toBe(0);
  });
});

describe("7. consecutive messages on the same state", () => {
  it("applies one connection's messages in send order even when earlier ones validate slower", async () => {
    const id = await newRoom("fifo");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const ids = Array.from({ length: 15 }, (_, i) =>
      alice.send("counter:inc", { delayMs: (15 - i) * 4 }, `seq-${String(i)}`),
    );
    const responses = await Promise.all(ids.map((rid) => alice.response(rid)));
    expect(responses.map((r) => (r.ok ? (r.result as { counter: number }).counter : -1))).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
    expect((await readState(stub(id))).state.log).toEqual(ids);
    alice.close();
  });

  it("loses no updates when several connections mutate the same counter concurrently", async () => {
    const id = await newRoom("no-lost-updates");
    const clients: RoomTestClient[] = await Promise.all(
      ["a", "b", "c", "d"].map((p) => join(env.GAME_ROOM, id, p)),
    );
    const all = clients.flatMap((c, ci) =>
      Array.from({ length: 10 }, (_, i) =>
        c.request("counter:inc", { delayMs: (i * 7 + ci) % 15 }),
      ),
    );
    const responses = await Promise.all(all);
    expect(responses.every((r) => r.ok)).toBe(true);
    const { state, version } = await readState(stub(id));
    expect(state.counter).toBe(40);
    expect(version).toBe(4 + 40); // four joins + forty increments
    for (const c of clients) c.close();
  });
});

describe("8. wrong protocol version", () => {
  it("returns UNSUPPORTED_PROTOCOL_VERSION and does not run the handler", async () => {
    const id = await newRoom("wrong-version");
    const alice = await join(env.GAME_ROOM, id, "alice");
    alice.sendRaw(JSON.stringify({ v: 99, type: "counter:inc", id: "future", payload: {} }));
    expectError(await alice.response("future"), "UNSUPPORTED_PROTOCOL_VERSION");
    expect((await readState(stub(id))).state.counter).toBe(0);
    alice.close();
  });
});

describe("room isolation", () => {
  it("never lets one room observe or mutate another room's state, events or request ids", async () => {
    const roomA = await newRoom("iso-a");
    const roomB = await newRoom("iso-b");
    const alice = await join(env.GAME_ROOM, roomA, "alice");
    const bob = await join(env.GAME_ROOM, roomB, "bob");
    // Same participant id in both rooms is a different participant per room.
    const aliceInB = await join(env.GAME_ROOM, roomB, "alice");

    expectOk(await alice.request("counter:inc", { by: 5 }, "shared-id"));
    expectOk(await alice.request("item:claim", { item: "sword" }));
    await expect(bob.event("item:claimed", 200)).rejects.toThrow(/timed out/);

    // The request-id ledger is per room: the same id is fresh in room B.
    expectOk(await aliceInB.request("counter:inc", { by: 1 }, "shared-id"));

    const a = await readState(stub(roomA));
    const b = await readState(stub(roomB));
    expect(a.state).toMatchObject({ counter: 5, items: { sword: "alice" } });
    expect(b.state).toMatchObject({ counter: 1, items: {} });
    expect(Object.keys(b.state.players).sort()).toEqual(["alice", "bob"]);
    for (const c of [alice, bob, aliceInB]) c.close();
  });
});
