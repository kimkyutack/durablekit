import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import { ERROR_CODES, createRoom, getRoomInfo } from "../../src/index.js";
import { expectError, expectOk, join, readState } from "./client.js";

// Regression tests for the Phase 2 review defects (docs/PHASE_2_REVIEW.md):
//   B1  — a handler result that cannot be encoded was committed but never answered;
//   B1b — an unexpected error stalled the per-connection queue and dropped queued messages.
// Each scenario was reproduced against the old code before the fix (Slice 3.0 report).

let counter = 0;
async function newRoom(prefix: string): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  expect((await createRoom(env.GAME_ROOM, id)).ok).toBe(true);
  return id;
}

const stub = (id: string) => env.GAME_ROOM.getByName(id);

async function ledgerRows(id: string, requestId: string): Promise<number> {
  return runInDurableObject(stub(id), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM _dk_requests WHERE request_id = ?", requestId)
      .one();
    return row.n;
  });
}

describe("B1: handler results are encoded inside the transaction", () => {
  it.each([
    ["bigint", /BigInt/],
    ["nested-bigint", /BigInt/],
    ["circular", /circular|cyclic/i],
    ["function", /function/],
    ["symbol", /symbol/],
    ["nan", /non-finite/],
    ["infinity", /non-finite/],
    ["oversized", /too large/],
  ])(
    "rolls back state, events and the request record when the result is %s",
    async (kind, reason) => {
      const id = await newRoom(`b1-${kind}`);
      const alice = await join(env.GAME_ROOM, id, "alice");
      const bob = await join(env.GAME_ROOM, id, "bob");
      const before = await readState(stub(id));
      await stub(id).takeErrors();

      const response = await alice.request("result:unencodable", { kind }, `bad-${kind}`);

      // A stable error response is delivered (previously: no response at all).
      expectError(response, "INTERNAL_ERROR");
      expect(response.id).toBe(`bad-${kind}`);
      // Only the generic message reaches the client — no hint of the cause.
      expect(response.error).toEqual({
        code: "INTERNAL_ERROR",
        message: ERROR_CODES.INTERNAL_ERROR.description,
      });

      // Nothing committed: state, version, request record, broadcast.
      const after = await readState(stub(id));
      expect(after.state.counter).toBe(before.state.counter);
      expect(after.version).toBe(before.version);
      expect(await ledgerRows(id, `bad-${kind}`)).toBe(0);
      await expect(bob.event("result:side-effect", 200)).rejects.toThrow(/timed out/);

      // The cause is reported server-side only.
      const errors = await stub(id).takeErrors();
      expect(errors).toHaveLength(1);
      expect(errors[0]?.info).toMatchObject({ phase: "handler", type: "result:unencodable" });
      expect(errors[0]?.message).toMatch(reason);

      // The id was not recorded, so a retry re-executes (and fails again) instead of being
      // treated as already applied.
      expectError(
        await alice.request("result:unencodable", { kind }, `bad-${kind}`),
        "INTERNAL_ERROR",
      );
      alice.close();
      bob.close();
    },
  );

  it("still delivers a large result that fits the 1 MiB frame limit", async () => {
    const id = await newRoom("b1-large-ok");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const response = await alice.request("result:unencodable", { kind: "large-ok" });
    expectOk(response);
    expect((response.result as { blob: string }).blob).toHaveLength(1000 * 1000);
    expect((await readState(stub(id))).state.counter).toBe(1);
    alice.close();
  });

  it("answers INTERNAL_ERROR when a RoomError carries unencodable details", async () => {
    const id = await newRoom("b1-details");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await stub(id).takeErrors();

    const response = await alice.request("fail:bad-details", null, "details-1");
    expectError(response, "INTERNAL_ERROR");
    expect(response.id).toBe("details-1");
    expect((await readState(stub(id))).state.counter).toBe(0);

    const errors = await stub(id).takeErrors();
    expect(errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/BAD_DETAILS could not be encoded/),
    ]);
    alice.close();
  });
});

describe("B1b: one failing request never stalls the connection's queue", () => {
  afterEach(async () => {
    // Remove any SQL fault injection installed by a test (see injectSqlFailure).
    await Promise.all(injected.splice(0).map((restore) => restore()));
  });

  it("answers a failing first message and still processes the queued second one", async () => {
    const id = await newRoom("b1b-handler");
    const alice = await join(env.GAME_ROOM, id, "alice");

    // 1. The first message's handler throws (after a delay, so the second one queues).
    const first = alice.send("fail:after-delay", { delayMs: 80 }, "first");
    // 2. The second message is valid and waits behind it in the same connection's FIFO.
    const second = alice.send("counter:inc", { by: 2 }, "second");

    // 3. The first gets a clear error, 4. the second a normal response, in send order.
    const firstResponse = await alice.response(first);
    const secondResponse = await alice.response(second);
    expectError(firstResponse, "INTERNAL_ERROR");
    expect(secondResponse).toMatchObject({ ok: true, result: { counter: 2 } });
    const order = alice.received.filter((m) => m.kind === "response").map((m) => m.id);
    expect(order).toEqual(["first", "second"]);

    // 5. Only the second message's change is committed.
    expect((await readState(stub(id))).state.counter).toBe(2);
    alice.close();
  });

  it("keeps processing queued messages after an unencodable result (P1b reproduction)", async () => {
    const id = await newRoom("b1b-p1b");
    const alice = await join(env.GAME_ROOM, id, "alice");

    const ids = [
      alice.send("counter:inc", { delayMs: 80 }, "slow"),
      alice.send("result:unencodable", { kind: "bigint" }, "big"),
      alice.send("counter:inc", {}, "queued-1"),
      alice.send("counter:inc", {}, "queued-2"),
    ];
    const responses = await Promise.all(ids.map((rid) => alice.response(rid)));

    expect(responses.map((r) => (r.ok ? "ok" : r.error.code))).toEqual([
      "ok",
      "INTERNAL_ERROR",
      "ok",
      "ok",
    ]);
    expect(responses[3]).toMatchObject({ result: { counter: 3 } });
    expect((await readState(stub(id))).state.counter).toBe(3);
    alice.close();
  });

  it("recovers from an unexpected SQL error outside any transaction", async () => {
    const id = await newRoom("b1b-sql");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await stub(id).takeErrors();
    // Fail the synchronous duplicate pre-check (a plain SQL read, outside every transaction
    // and outside the per-step try blocks) for one specific request id.
    await injectSqlFailure(
      id,
      (query, bindings) =>
        query.includes("FROM _dk_requests WHERE participant_id") && bindings[1] === "sql-boom",
    );

    const ids = [
      alice.send("counter:inc", { delayMs: 80 }, "before"),
      alice.send("counter:inc", {}, "sql-boom"),
      alice.send("counter:inc", {}, "after"),
    ];
    const responses = await Promise.all(ids.map((rid) => alice.response(rid)));

    expect(responses.map((r) => (r.ok ? "ok" : r.error.code))).toEqual([
      "ok",
      "INTERNAL_ERROR",
      "ok",
    ]);
    expect(responses[2]).toMatchObject({ result: { counter: 2 } });
    expect((await readState(stub(id))).state.counter).toBe(2);

    const errors = await stub(id).takeErrors();
    expect(errors).toEqual([
      expect.objectContaining({
        message: "injected SQL failure",
        info: expect.objectContaining({ phase: "payload", requestId: "sql-boom" }) as unknown,
      }),
    ]);
    alice.close();
  });

  it("leaves the connection and the participant consistent after failures", async () => {
    const id = await newRoom("b1b-consistency");
    const alice = await join(env.GAME_ROOM, id, "alice");

    expectError(await alice.request("fail:after-delay", {}), "INTERNAL_ERROR");
    expectError(await alice.request("result:unencodable", { kind: "circular" }), "INTERNAL_ERROR");
    expectError(await alice.request("fail:bad-details"), "INTERNAL_ERROR");

    expect(alice.readyState).toBe(WebSocket.OPEN);
    const info = await getRoomInfo(env.GAME_ROOM, id);
    expect(info.ok && info.value.participantCount).toBe(1);
    expect(await alice.request("counter:inc", {})).toMatchObject({
      ok: true,
      result: { counter: 1 },
    });
    // Every request got exactly one response.
    const responseIds = alice.received.filter((m) => m.kind === "response").map((m) => m.id);
    expect(new Set(responseIds).size).toBe(responseIds.length);
    expect(responseIds).toHaveLength(4);
    alice.close();
  });
});

/** Restore callbacks for SQL fault injections installed in the current test. */
const injected: (() => Promise<void>)[] = [];

/**
 * Makes `sql.exec` inside the room object throw for statements matching `shouldFail`.
 * Test-only fault injection; the original `exec` is restored after the test.
 */
async function injectSqlFailure(
  id: string,
  shouldFail: (query: string, bindings: unknown[]) => boolean,
): Promise<void> {
  await runInDurableObject(stub(id), (_instance, state) => {
    const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
    const original = sql.exec.bind(sql);
    sql.exec = ((query: string, ...bindings: unknown[]) => {
      if (shouldFail(query, bindings)) throw new Error("injected SQL failure");
      return original(query, ...bindings);
    }) as SqlStorage["exec"];
  });
  injected.push(async () => {
    await runInDurableObject(stub(id), (_instance, state) => {
      const sql = state.storage.sql as SqlStorage & { exec: SqlStorage["exec"] };
      delete (sql as Partial<{ exec: unknown }>).exec;
    });
  });
}
