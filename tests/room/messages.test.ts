import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { createRoom } from "../../src/index.js";
import { expectError, expectOk, join, readState } from "./client.js";

let counter = 0;
async function newRoom(prefix: string): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  const result = await createRoom(env.GAME_ROOM, id);
  expect(result.ok).toBe(true);
  return id;
}

describe("protocol v1 envelope", () => {
  it("answers a valid request with a correlated success response", async () => {
    const alice = await join(env.GAME_ROOM, await newRoom("ok"), "alice");
    const id = alice.send("counter:inc", { by: 2 }, "req-1");
    expect(await alice.response(id)).toEqual({
      v: 1,
      kind: "response",
      id: "req-1",
      ok: true,
      result: { counter: 2 },
      stateVersion: 2, // join (1) + this increment (2)
    });
    expect(await alice.request("echo", "hi")).toMatchObject({ ok: true, result: { echo: "hi" } });
    alice.close();
  });

  it("rejects unsupported or missing protocol versions with distinct codes", async () => {
    const id = await newRoom("version");
    const alice = await join(env.GAME_ROOM, id, "alice");

    alice.sendRaw(JSON.stringify({ v: 2, type: "counter:inc", id: "v2", payload: {} }));
    const v2 = await alice.response("v2");
    expectError(v2, "UNSUPPORTED_PROTOCOL_VERSION");
    expect(v2.error.details).toEqual({ supportedVersions: [1] });

    alice.sendRaw(JSON.stringify({ v: 0, type: "counter:inc", id: "v0" }));
    expectError(await alice.response("v0"), "UNSUPPORTED_PROTOCOL_VERSION");

    alice.sendRaw(JSON.stringify({ v: "1", type: "counter:inc", id: "vs" }));
    expectError(await alice.response("vs"), "INVALID_MESSAGE");

    alice.sendRaw(JSON.stringify({ type: "counter:inc", id: "nov" }));
    expectError(await alice.response("nov"), "INVALID_MESSAGE");

    // The connection keeps working after protocol errors.
    expectOk(await alice.request("counter:inc", {}));
    expect((await readState(env.GAME_ROOM.getByName(id))).state.counter).toBe(1);
    alice.close();
  });

  it("rejects malformed frames with INVALID_MESSAGE and a null id when unreadable", async () => {
    const alice = await join(env.GAME_ROOM, await newRoom("malformed"), "alice");

    alice.sendRaw("{not json");
    expectError(await alice.response(null), "INVALID_MESSAGE");
    alice.sendRaw(JSON.stringify([1, 2]));
    expectError(await alice.response(null), "INVALID_MESSAGE");
    alice.sendRaw(JSON.stringify({ v: 1, type: "counter:inc" }));
    expectError(await alice.response(null), "INVALID_MESSAGE");
    alice.sendRaw(JSON.stringify({ v: 1, type: "bad type!", id: "t1" }));
    expectError(await alice.response("t1"), "INVALID_MESSAGE");
    alice.sendRaw(new ArrayBuffer(4));
    const binary = await alice.response(null);
    expectError(binary, "INVALID_MESSAGE");
    expect(binary.error.message).toMatch(/Binary/);
    alice.close();
  });

  it("distinguishes unknown types and payload validation failures", async () => {
    const alice = await join(env.GAME_ROOM, await newRoom("types"), "alice");

    expectError(await alice.request("does:not-exist", {}), "UNKNOWN_MESSAGE_TYPE");
    expectError(await alice.request("dk:welcome", {}), "UNKNOWN_MESSAGE_TYPE");

    const roomErrorParse = await alice.request("counter:inc", { by: "two" });
    expectError(roomErrorParse, "INVALID_MESSAGE");
    expect(roomErrorParse.error.message).toBe("`by` must be an integer.");

    const plainParse = await alice.request("echo", 42);
    expectError(plainParse, "INVALID_MESSAGE");
    expect(plainParse.error.message).toBe("Payload failed validation.");
    alice.close();
  });

  it("closes the connection with 1009 for frames above maxMessageBytes", async () => {
    const alice = await join(env.GAME_ROOM, await newRoom("oversize"), "alice");
    alice.send("echo", "x".repeat(17 * 1024));
    expect(await alice.waitClosed()).toMatchObject({ code: 1009, reason: "message too large" });
  });
});

describe("handler error handling", () => {
  it("turns unexpected exceptions into INTERNAL_ERROR without leaking details", async () => {
    const id = await newRoom("internal");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    await env.GAME_ROOM.getByName(id).takeErrors();

    const response = await alice.request("fail:internal");
    expectError(response, "INTERNAL_ERROR");
    expect(JSON.stringify(response)).not.toMatch(/secret|1234|stack/);

    // The draft mutation and the queued broadcast were discarded with the rollback.
    await expect(bob.event("should:not-arrive", 200)).rejects.toThrow(/timed out/);
    const { state, version } = await readState(env.GAME_ROOM.getByName(id));
    expect(state.counter).toBe(0);
    expect(version).toBe(2); // two joins

    const errors = await env.GAME_ROOM.getByName(id).takeErrors();
    expect(errors).toEqual([
      expect.objectContaining({
        message: "secret internal detail 1234",
        info: expect.objectContaining({ phase: "handler", type: "fail:internal" }) as unknown,
      }),
    ]);

    // The connection still works.
    expectOk(await alice.request("counter:inc", {}));
    alice.close();
    bob.close();
  });

  it("returns application RoomError codes and details and rolls back", async () => {
    const id = await newRoom("room-error");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const response = await alice.request("fail:room-error");
    expectError(response, "CUSTOM_FAILURE");
    expect(response.error).toEqual({
      code: "CUSTOM_FAILURE",
      message: "Custom failure.",
      details: { reason: "test" },
    });
    expect((await readState(env.GAME_ROOM.getByName(id))).state.counter).toBe(0);
    alice.close();
  });

  it("rejects handlers that return a Promise and rolls back their writes", async () => {
    const id = await newRoom("async-handler");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await env.GAME_ROOM.getByName(id).takeErrors();

    expectError(await alice.request("fail:async-handler"), "INTERNAL_ERROR");
    expect((await readState(env.GAME_ROOM.getByName(id))).state.counter).toBe(0);
    const errors = await env.GAME_ROOM.getByName(id).takeErrors();
    expect(errors[0]?.message).toMatch(/must be synchronous/);
    alice.close();
  });

  it("reports validate exceptions as INTERNAL_ERROR and invalid events as rollbacks", async () => {
    const id = await newRoom("validate-throws");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await env.GAME_ROOM.getByName(id).takeErrors();

    expectError(await alice.request("fail:validate"), "INTERNAL_ERROR");
    expectError(await alice.request("fail:bad-event"), "INTERNAL_ERROR");
    expect((await readState(env.GAME_ROOM.getByName(id))).state.counter).toBe(0);

    const phases = (await env.GAME_ROOM.getByName(id).takeErrors()).map((e) => e.info.phase);
    expect(phases).toEqual(["validate", "handler"]);
    alice.close();
  });
});
