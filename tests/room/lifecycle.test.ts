import { env, exports } from "cloudflare:workers";
import { abortAllDurableObjects, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, expectTypeOf, it } from "vitest";

import {
  closeRoom,
  connectToRoom,
  createRoom,
  getRoomInfo,
  type RoomInfo,
} from "../../src/index.js";
import { RoomTestClient, connectAs, expectOk, join, readState } from "./client.js";

let counter = 0;
const roomId = (prefix: string) => `${prefix}-${String(++counter)}`;

async function created(id: string, options?: Parameters<typeof createRoom>[2]) {
  const result = await createRoom(env.GAME_ROOM, id, options);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result;
}

describe("room creation", () => {
  it("creates a room with defaults and reports it through getRoomInfo", async () => {
    const id = roomId("create");
    const result = await created(id);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      id,
      status: "open",
      maxParticipants: 8,
      participantCount: 0,
      stateVersion: 0,
      metadata: null,
      closedAt: null,
    });
    expect(await getRoomInfo(env.GAME_ROOM, id)).toEqual(result);
  });

  it("applies per-room settings within the definition's limits", async () => {
    const id = roomId("settings");
    const result = await created(id, { maxParticipants: 3, metadata: { mode: "duel" } });
    if (result.ok)
      expect(result.value).toMatchObject({ maxParticipants: 3, metadata: { mode: "duel" } });

    for (const options of [
      { maxParticipants: 0 },
      { maxParticipants: 9 },
      { maxParticipants: 1.5 },
      { metadata: { blob: "x".repeat(5000) } },
      { metadata: { nested: { deep: true } } as unknown as { nested: string } },
    ]) {
      const bad = await createRoom(env.GAME_ROOM, roomId("bad-settings"), options);
      expect(bad.ok ? "ok" : bad.error.code).toBe("INVALID_REQUEST");
    }
    const badId = await createRoom(env.GAME_ROOM, "not a valid id!");
    expect(badId.ok ? "ok" : badId.error.code).toBe("INVALID_REQUEST");
  });

  it("reports ROOM_NOT_FOUND for a room that was never created", async () => {
    const result = await getRoomInfo(env.GAME_ROOM, roomId("missing"));
    expect(result).toMatchObject({ ok: false, error: { code: "ROOM_NOT_FOUND" } });
  });

  it("creates a room exactly once, even under concurrent create calls", async () => {
    const id = roomId("create-race");
    const results = await Promise.all(
      Array.from({ length: 5 }, () => createRoom(env.GAME_ROOM, id)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.flatMap((r) => (r.ok ? [] : [r.error.code]))).toEqual(
      Array.from({ length: 4 }, () => "ROOM_ALREADY_EXISTS"),
    );
  });

  it("rejects a room id that does not match the Durable Object name", async () => {
    const result = await env.GAME_ROOM.getByName("name-a").createRoom("name-b");
    expect(result).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  });
});

describe("joining and leaving", () => {
  it("admits a participant, sends dk:welcome and runs onJoin", async () => {
    const id = roomId("join");
    await created(id);
    const alice = await connectAs(env.GAME_ROOM, id, "alice");
    const welcome = await alice.event("dk:welcome");
    expect(welcome).toMatchObject({
      v: 1,
      kind: "event",
      // Slice 3.2 (D7): stateVersion after the join committed (onJoin changed state: 0 → 1).
      payload: {
        protocolVersion: 1,
        roomId: id,
        participantId: "alice",
        rejoin: false,
        stateVersion: 1,
      },
    });
    // Without `sync`, the welcome never carries state.
    expect(welcome.payload).not.toHaveProperty("state");

    const bob = await join(env.GAME_ROOM, id, "bob");
    expect(await alice.event("player:joined")).toMatchObject({ payload: { id: "bob" } });
    await expect(bob.event("player:joined", 200)).rejects.toThrow(/timed out/);

    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(2);
    const { state } = await readState(env.GAME_ROOM.getByName(id));
    expect(Object.keys(state.players).sort()).toEqual(["alice", "bob"]);
    alice.close();
    bob.close();
  });

  it("rejects joins to a missing room with close code 4404", async () => {
    const client = await connectAs(env.GAME_ROOM, roomId("nope"), "alice");
    const error = await client.response(null);
    expect(error).toMatchObject({ ok: false, error: { code: "ROOM_NOT_FOUND" } });
    expect(await client.waitClosed()).toMatchObject({ code: 4404, reason: "ROOM_NOT_FOUND" });
  });

  it("rolls back a join rejected by onJoin (RoomError) and closes with its code", async () => {
    const id = roomId("banned");
    await created(id);
    const client = await connectAs(env.GAME_ROOM, id, "mallory", { name: "m", role: "banned" });
    expect(await client.waitClosed()).toMatchObject({ code: 4403, reason: "FORBIDDEN" });

    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(0);
    expect((await readState(env.GAME_ROOM.getByName(id))).state.joins).toBe(0);
  });

  it("runs onLeave when a participant closes the connection", async () => {
    const id = roomId("leave");
    await created(id);
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");

    bob.close(1000, "bye");
    expect(await bob.waitClosed()).toMatchObject({ code: 1000, wasClean: true });
    expect(await alice.event("player:left")).toMatchObject({
      payload: { id: "bob", reason: "disconnected" },
    });
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(1);
    expect((await readState(env.GAME_ROOM.getByName(id))).state.leaves).toEqual([
      "bob:disconnected",
    ]);
    alice.close();
  });

  it("replaces an older connection of the same participant (4001) without a leave", async () => {
    const id = roomId("replace");
    await created(id);
    const first = await join(env.GAME_ROOM, id, "alice");
    const second = await connectAs(env.GAME_ROOM, id, "alice");

    // The rejoin's onJoin changes state again (joins: 1 → 2), so the version is 2.
    expect(await second.event("dk:welcome")).toMatchObject({
      payload: { rejoin: true, stateVersion: 2 },
    });
    expect(await first.waitClosed()).toMatchObject({ code: 4001, reason: "SESSION_REPLACED" });

    const response = await second.request("counter:inc", {});
    expectOk(response);
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(1);
    const { state } = await readState(env.GAME_ROOM.getByName(id));
    expect(state.leaves).toEqual([]);
    expect(state.joins).toBe(2);
    second.close();
  });

  it("requires the identity set by connectToRoom and ignores a client-supplied one", async () => {
    const id = roomId("identity");
    await created(id);
    const stub = env.GAME_ROOM.getByName(id);

    const anonymous = await stub.fetch("https://room.test/", { headers: { Upgrade: "websocket" } });
    const anon = new RoomTestClient(anonymous.webSocket ?? fail());
    expect(await anon.waitClosed()).toMatchObject({ code: 4401, reason: "UNAUTHORIZED" });

    const forged = await stub.fetch("https://room.test/", {
      headers: { Upgrade: "websocket", "x-durablekit-participant": "not-base64-json" },
    });
    const forgedClient = new RoomTestClient(forged.webSocket ?? fail());
    expect(await forgedClient.waitClosed()).toMatchObject({
      code: 4400,
      reason: "INVALID_REQUEST",
    });

    // A client header with the internal name is overwritten by the helper.
    const spoofed = btoa(JSON.stringify({ id: "admin", data: { role: "host" } }));
    const response = await connectToRoom(
      env.GAME_ROOM,
      id,
      new Request("https://room.test/", {
        headers: { Upgrade: "websocket", "x-durablekit-participant": spoofed },
      }),
      { id: "alice", data: { name: "alice", role: "player" } },
    );
    const alice = new RoomTestClient(response.webSocket ?? fail());
    expect(await alice.event("dk:welcome")).toMatchObject({ payload: { participantId: "alice" } });
    alice.close();
  });

  it("answers non-upgrade requests with HTTP 426", async () => {
    const id = roomId("http");
    const viaHelper = await connectToRoom(env.GAME_ROOM, id, new Request("https://room.test/"), {
      id: "alice",
    });
    expect(viaHelper.status).toBe(426);
    expect(await viaHelper.json()).toMatchObject({ error: { code: "UPGRADE_REQUIRED" } });
    const direct = await env.GAME_ROOM.getByName(id).fetch("https://room.test/");
    expect(direct.status).toBe(426);
    await direct.body?.cancel();
  });

  it("works end-to-end through the application's Worker fetch handler", async () => {
    const id = roomId("worker");
    const create = await exports.default.fetch(`https://app.test/rooms/${id}`, { method: "POST" });
    expect(create.status).toBe(201);
    await create.body?.cancel();

    const unauthenticated = await exports.default.fetch(`https://app.test/rooms/${id}/connect`, {
      headers: { Upgrade: "websocket" },
    });
    expect(unauthenticated.status).toBe(401);
    await unauthenticated.body?.cancel();

    const upgrade = await exports.default.fetch(`https://app.test/rooms/${id}/connect`, {
      headers: { Upgrade: "websocket", "x-test-user": "carol" },
    });
    const carol = new RoomTestClient(upgrade.webSocket ?? fail());
    expect(await carol.event("dk:welcome")).toMatchObject({ payload: { participantId: "carol" } });
    carol.close();
  });
});

describe("closing a room", () => {
  it("closes every socket with 4410 and refuses new joins, creates and closes", async () => {
    const id = roomId("close");
    await created(id);
    const alice = await join(env.GAME_ROOM, id, "alice");

    const result = await closeRoom(env.GAME_ROOM, id, "maintenance");
    expect(result).toMatchObject({
      ok: true,
      value: { status: "closed", closeReason: "maintenance", participantCount: 0 },
    });
    expect(await alice.waitClosed()).toMatchObject({ code: 4410, reason: "ROOM_CLOSED" });

    const late = await connectAs(env.GAME_ROOM, id, "bob");
    expect(await late.waitClosed()).toMatchObject({ code: 4410, reason: "ROOM_CLOSED" });
    expect(await closeRoom(env.GAME_ROOM, id)).toMatchObject({ error: { code: "ROOM_CLOSED" } });
    expect(await createRoom(env.GAME_ROOM, id)).toMatchObject({ error: { code: "ROOM_CLOSED" } });
    expect(await closeRoom(env.GAME_ROOM, roomId("never"))).toMatchObject({
      error: { code: "ROOM_NOT_FOUND" },
    });
  });

  it("lets a handler close the room after its transition commits", async () => {
    const id = roomId("handler-close");
    await created(id);
    const host = await join(env.GAME_ROOM, id, "host", { name: "host", role: "host" });
    const guest = await join(env.GAME_ROOM, id, "guest");

    const response = await host.request("room:close", {});
    expect(response).toMatchObject({ ok: true, result: { closing: true } });
    expect(await guest.event("room:closing")).toMatchObject({ payload: { by: "host" } });
    expect(await guest.waitClosed()).toMatchObject({ code: 4410 });
    expect(await host.waitClosed()).toMatchObject({ code: 4410 });
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.status).toBe("closed");
  });
});

describe("hibernation and recovery", () => {
  it("keeps participants, state and connections across hibernation (eviction)", async () => {
    const id = roomId("hibernate");
    await created(id);
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    expectOk(await alice.request("counter:inc", { by: 5 }));

    await evictDurableObject(env.GAME_ROOM.getByName(id));

    const after = await bob.request("counter:inc", { by: 1 });
    expect(after).toMatchObject({ ok: true, result: { counter: 6 } });
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(2);
    expect((await readState(env.GAME_ROOM.getByName(id))).state.leaves).toEqual([]);
    alice.close();
    bob.close();
  });

  it("removes participants whose sockets vanished without webSocketClose (reason stale)", async () => {
    const id = roomId("abort");
    await created(id);
    const alice = await join(env.GAME_ROOM, id, "alice");
    expectOk(await alice.request("counter:inc", {}));

    await abortAllDurableObjects();
    expect(await alice.waitClosed()).toMatchObject({ code: 1006 });

    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(0);
    const { state } = await readState(env.GAME_ROOM.getByName(id));
    expect(state.leaves).toEqual(["alice:stale"]);
    expect(state.counter).toBe(1);
  });
});

describe("startup storage check", () => {
  it("reports STORAGE_UNAVAILABLE for a KV-backed class instead of crashing", async () => {
    const result = await createRoom(env.KV_ROOM, "kv-room");
    expect(result).toMatchObject({ ok: false, error: { code: "STORAGE_UNAVAILABLE" } });
    expect(await getRoomInfo(env.KV_ROOM, "kv-room")).toMatchObject({
      error: { code: "STORAGE_UNAVAILABLE" },
    });
    const client = await connectAs(env.KV_ROOM, "kv-room", "alice");
    expect(await client.waitClosed()).toMatchObject({ code: 4503, reason: "STORAGE_UNAVAILABLE" });
  });

  it("refuses to touch data written by a newer schema version", async () => {
    const id = roomId("future-schema");
    await created(id);
    const stub = env.GAME_ROOM.getByName(id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE _dk_schema SET version = 99");
    });

    await evictDurableObject(stub);

    expect(await getRoomInfo(env.GAME_ROOM, id)).toMatchObject({
      error: { code: "STORAGE_UNAVAILABLE" },
    });
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT version FROM _dk_schema").one()).toEqual({
        version: 99,
      });
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM _dk_room").one()).toEqual({ n: 1 });
    });
  });

  it("refuses a malformed schema table", async () => {
    const id = roomId("malformed-schema");
    await created(id);
    const stub = env.GAME_ROOM.getByName(id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("INSERT INTO _dk_schema (version) VALUES (1)");
    });
    await evictDurableObject(stub);
    expect(await getRoomInfo(env.GAME_ROOM, id)).toMatchObject({
      error: { code: "STORAGE_UNAVAILABLE" },
    });
  });

  it("migrates once and is idempotent across re-instantiation", async () => {
    const id = roomId("idempotent");
    await created(id);
    const stub = env.GAME_ROOM.getByName(id);
    for (let i = 0; i < 3; i += 1) {
      await evictDurableObject(stub);
      expect((await getRoomInfo(env.GAME_ROOM, id)).ok).toBe(true);
    }
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT version FROM _dk_schema").toArray()).toEqual([
        { version: 2 },
      ]);
    });
  });
});

function fail(): never {
  throw new Error("expected a WebSocket on the response");
}

describe("RPC typing of the generated class", () => {
  it("keeps both RoomResult branches on stub methods (RPC mapping drops non-serializable ones)", () => {
    type Stub = ReturnType<typeof env.GAME_ROOM.getByName>;
    type Create = Awaited<ReturnType<Stub["createRoom"]>>;
    type Info = Awaited<ReturnType<Stub["getRoomInfo"]>>;
    type Close = Awaited<ReturnType<Stub["closeRoom"]>>;
    expectTypeOf<Extract<Create, { ok: true }>>().not.toBeNever();
    expectTypeOf<Extract<Create, { ok: false }>>().not.toBeNever();
    expectTypeOf<Extract<Info, { ok: true }>>().not.toBeNever();
    expectTypeOf<Extract<Close, { ok: true }>>().not.toBeNever();
    expectTypeOf<Extract<Create, { ok: true }>["value"]>().toExtend<RoomInfo>();
  });
});
