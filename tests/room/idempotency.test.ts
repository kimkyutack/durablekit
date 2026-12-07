import { env } from "cloudflare:workers";
import { abortAllDurableObjects, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_LIVE_REQUESTS_PER_PARTICIPANT,
  MAX_STORED_RESULTS_PER_PARTICIPANT,
  MAX_STORED_RESULT_BYTES,
} from "../../src/durable-object/room-object.js";
import { createRoom } from "../../src/index.js";
import { expectError, expectOk, join, readState, type RoomTestClient } from "./client.js";
import { sendWindowed } from "./slice-4-1-support.js";
import { eventsWithPrefix, openGate, releaseGate, waitForEvent } from "./fixture/gates.js";

// Slice 3.1 — idempotency v2 (docs/SLICE_3_1_DESIGN.md). Real workerd + SQLite; races are
// forced with `validate` delays and connection replacement.

let counter = 0;
async function newRoom(prefix: string, ns: "game" | "short" = "game"): Promise<string> {
  const id = `${prefix}-${String(++counter)}`;
  const namespace = ns === "game" ? env.GAME_ROOM : env.SHORT_RETENTION_ROOM;
  expect((await createRoom(namespace, id)).ok).toBe(true);
  return id;
}
const stub = (id: string) => env.GAME_ROOM.getByName(id);

interface LedgerRow {
  request_id: string;
  has_fingerprint: number;
  result_status: string | null;
  has_result: number;
}

async function ledger(
  id: string,
  ns: DurableObjectNamespace<Rpc.DurableObjectBranded> = env.GAME_ROOM,
): Promise<LedgerRow[]> {
  return runInDurableObject(
    ns.getByName(id),
    (_instance, state) =>
      state.storage.sql
        .exec(
          `SELECT request_id, fingerprint IS NOT NULL AS has_fingerprint, result_status,
                result IS NOT NULL AS has_result
         FROM _dk_requests ORDER BY seq`,
        )
        .toArray() as unknown as LedgerRow[],
  );
}

/** Seeds `count` live tombstone rows for a participant directly in SQLite. */
async function seedLedger(
  id: string,
  participantId: string,
  count: number,
  ns: DurableObjectNamespace<Rpc.DurableObjectBranded> = env.GAME_ROOM,
): Promise<void> {
  await runInDurableObject(ns.getByName(id), (_instance, state) => {
    const now = Date.now();
    state.storage.transactionSync(() => {
      for (let i = 1; i <= count; i += 1) {
        state.storage.sql.exec(
          `INSERT INTO _dk_requests
             (participant_id, request_id, created_at, fingerprint, result, result_status, state_version, seq)
           VALUES (?, ?, ?, zeroblob(32), NULL, 'evicted', 0, ?)`,
          participantId,
          `seed-${String(i)}`,
          now,
          i,
        );
      }
    });
  });
}

describe("replay and conflict (I1–I4)", () => {
  it("replays the stored result for the same id and payload, without re-running or events", async () => {
    const id = await newRoom("i1");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    const first = await alice.request("item:claim", { item: "sword" }, "claim-1");
    expectOk(first);
    await bob.event("item:claimed");
    const before = await readState(stub(id));

    const retry = await alice.request("item:claim", { item: "sword" }, "claim-1");
    expect(retry).toEqual({ ...first, replayed: true });
    expect(retry.ok && retry.stateVersion).toBe(first.stateVersion);

    // Not re-run (a re-run would answer ITEM_TAKEN) and no event re-sent.
    await expect(bob.event("item:claimed", 200)).rejects.toThrow(/timed out/);
    const after = await readState(stub(id));
    expect(after).toEqual(before);
    alice.close();
    bob.close();
  });

  it("answers IDEMPOTENCY_CONFLICT for the same id with a different payload", async () => {
    const id = await newRoom("i2");
    const alice = await join(env.GAME_ROOM, id, "alice");
    expectOk(await alice.request("counter:inc", { by: 1 }, "x"));
    const conflict = await alice.request("counter:inc", { by: 5 }, "x");
    expectError(conflict, "IDEMPOTENCY_CONFLICT");
    expect(conflict.error.details).toBeUndefined();
    expect((await readState(stub(id))).state.counter).toBe(1);
    alice.close();
  });

  it("answers IDEMPOTENCY_CONFLICT for the same id with a different message type", async () => {
    const id = await newRoom("i3");
    const alice = await join(env.GAME_ROOM, id, "alice");
    expectOk(await alice.request("counter:inc", {}, "x"));
    expectError(await alice.request("echo", "hi", "x"), "IDEMPOTENCY_CONFLICT");
    alice.close();
  });

  it("treats reordered object keys as the same payload", async () => {
    const id = await newRoom("i4");
    const alice = await join(env.GAME_ROOM, id, "alice");
    alice.sendRaw('{"v":1,"type":"counter:inc","id":"k","payload":{"by":2,"delayMs":0}}');
    expectOk(await alice.response("k"));
    alice.sendRaw('{"v":1,"type":"counter:inc","id":"k","payload":{"delayMs":0,"by":2.0}}');
    expect(await alice.response("k")).toMatchObject({ replayed: true, result: { counter: 2 } });
    alice.close();
  });
});

describe("lost responses, rejections and durability (I5, I11, I12)", () => {
  it("replays after the response was lost to a disconnect (B3)", async () => {
    const id = await newRoom("i5");
    const first = await join(env.GAME_ROOM, id, "alice");
    first.send("counter:inc", { by: 7 }, "pay-1");
    first.close(4000, "network drop"); // the response is lost
    await first.waitClosed();
    const again = await join(env.GAME_ROOM, id, "alice");
    expect(await again.request("counter:inc", { by: 7 }, "pay-1")).toMatchObject({
      ok: true,
      replayed: true,
      result: { counter: 7 },
    });
    expect((await readState(stub(id))).state.counter).toBe(7);
    again.close();
  });

  it("does not record rejected requests: a retry re-executes (and fails again)", async () => {
    const id = await newRoom("i11");
    const alice = await join(env.GAME_ROOM, id, "alice");
    expectError(await alice.request("fail:room-error", null, "r"), "CUSTOM_FAILURE");
    expectError(await alice.request("fail:room-error", null, "r"), "CUSTOM_FAILURE");
    expectError(await alice.request("admin:reset", null, "f"), "FORBIDDEN");
    expect(await ledger(id)).toEqual([]);
    alice.close();
  });

  it("keeps replayable results across eviction and abort (SQLite, not memory)", async () => {
    const id = await newRoom("i12");
    let alice: RoomTestClient = await join(env.GAME_ROOM, id, "alice");
    const original = await alice.request("counter:inc", { by: 3 }, "durable");
    expectOk(original);

    await evictDurableObject(stub(id));
    expect(await alice.request("counter:inc", { by: 3 }, "durable")).toEqual({
      ...original,
      replayed: true,
    });

    await abortAllDurableObjects();
    alice = await join(env.GAME_ROOM, id, "alice");
    expect(await alice.request("counter:inc", { by: 3 }, "durable")).toEqual({
      ...original,
      replayed: true,
    });
    expect((await readState(stub(id))).state.counter).toBe(3);
    alice.close();
  });
});

describe("concurrent duplicates", () => {
  it("same id, same payload, five copies in flight on one connection: one runs, four replay", async () => {
    const id = await newRoom("race-same");
    const alice = await join(env.GAME_ROOM, id, "alice");
    for (let i = 0; i < 5; i += 1) alice.send("counter:inc", { delayMs: 30 }, "dup");
    const responses = await Promise.all(Array.from({ length: 5 }, () => alice.response("dup")));
    expect(responses.filter((r) => r.ok && r.replayed === true)).toHaveLength(4);
    expect(responses.filter((r) => r.ok && r.replayed === undefined)).toHaveLength(1);
    expect((await readState(stub(id))).state.counter).toBe(1);
    alice.close();
  });

  it("same id, different payloads in flight: the first runs, the second conflicts", async () => {
    const id = await newRoom("race-diff");
    const alice = await join(env.GAME_ROOM, id, "alice");
    alice.send("counter:inc", { by: 1, delayMs: 30 }, "dup");
    alice.send("counter:inc", { by: 9, delayMs: 30 }, "dup");
    const [a, b] = [await alice.response("dup"), await alice.response("dup")];
    expect(a).toMatchObject({ ok: true, result: { counter: 1 } });
    expectError(b, "IDEMPOTENCY_CONFLICT");
    expect((await readState(stub(id))).state.counter).toBe(1);
    alice.close();
  });

  it("the same id from different participants is independent (both run)", async () => {
    const id = await newRoom("race-participants");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const bob = await join(env.GAME_ROOM, id, "bob");
    const [a, b] = await Promise.all([
      alice.request("counter:inc", { delayMs: 30 }, "same"),
      bob.request("counter:inc", { delayMs: 30 }, "same"),
    ]);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect([a, b].some((r) => r.ok && r.replayed === true)).toBe(false);
    expect((await readState(stub(id))).state.counter).toBe(2);
    alice.close();
    bob.close();
  });
});

describe("connection replacement around a retry (B2, Q8)", () => {
  it("before: a retry queued on the old connection is refused, the retry on the new one runs once", async () => {
    const id = await newRoom("repl-before");
    const old = await join(env.GAME_ROOM, id, "alice");
    old.send("counter:inc", { delayMs: 100 }, "X");
    old.send("counter:inc", { delayMs: 100 }, "X"); // retried just before the replacement
    await scheduler.wait(20);
    const fresh = await join(env.GAME_ROOM, id, "alice");
    await old.waitClosed();

    expect(await fresh.request("counter:inc", { delayMs: 100 }, "X")).toMatchObject({
      ok: true,
      result: { counter: 1 },
    });
    expect((await readState(stub(id))).state.counter).toBe(1);
    expect((await ledger(id)).map((r) => r.request_id)).toEqual(["X"]);
    fresh.close();
  });

  it("during: the retry takes over the replaced original's claim (D11), which aborts uncommitted; it runs once", async () => {
    // Deterministic since Slice 4.1 (the former `elapsed < 250 ms` check flaked at 259 ms):
    // both copies wait in validate on one gate (fixture/gates.ts), so "not waited for" is
    // shown by order, not by time. Gates live in the room's I/O context (workerd).
    const id = await newRoom("repl-during");
    const inRoom = <T>(fn: () => T | Promise<T>) => runInDurableObject(stub(id), () => fn());
    const gate = await inRoom(() => openGate(`d11-during-${id}`));
    const old = await join(env.GAME_ROOM, id, "alice");
    old.send("gate:inc", { gate }, "X"); // claims X, then waits in validate
    await inRoom(() => waitForEvent(`${gate}/X:validate-start`));
    const fresh = await join(env.GAME_ROOM, id, "alice"); // replacement between claim and commit

    const pending = fresh.request("gate:inc", { gate }, "X");
    // D11 (Slice 3.3): a claim of a connection that is no longer current is not waited for.
    // The retry reaches its own validate while the original is still inside its validate.
    await inRoom(() => waitForEvent(`${gate}/X:validate-start`, 2));
    expect(await inRoom(() => eventsWithPrefix(`${gate}/`))).toEqual([
      `${gate}/X:validate-start`,
      `${gate}/X:validate-start`,
    ]);
    await inRoom(() => {
      releaseGate(gate);
    });
    const response = await pending;
    expect(response).toMatchObject({ ok: true, result: { counter: 1 } });
    expect(response).not.toHaveProperty("replayed");
    // The original also finished validating and hit its re-check: it never committed.
    await inRoom(() => waitForEvent(`${gate}/X:validate-end`, 2));
    expect(await inRoom(() => eventsWithPrefix(`${gate}/X:handler`))).toHaveLength(1);
    expect((await readState(stub(id))).state.counter).toBe(1);
    expect((await ledger(id)).map((r) => r.request_id)).toEqual(["X"]);
    fresh.close();
  });

  it("between claim and commit: the replaced original never commits (no state, no ledger row)", async () => {
    const id = await newRoom("repl-claim-commit");
    const old = await join(env.GAME_ROOM, id, "alice");
    const before = await readState(stub(id));
    old.send("counter:inc", { delayMs: 100 }, "X");
    await scheduler.wait(20);
    const fresh = await join(env.GAME_ROOM, id, "alice");
    await scheduler.wait(150); // the original finished validating and hit the re-check

    expect((await readState(stub(id))).state.counter).toBe(before.state.counter);
    expect(await ledger(id)).toEqual([]);
    expect(await fresh.request("counter:inc", { delayMs: 100 }, "X")).toMatchObject({
      ok: true,
      result: { counter: 1 },
    });
    fresh.close();
  });

  it("after: an original committed before the replacement is replayed, never re-run", async () => {
    const id = await newRoom("repl-after");
    const old = await join(env.GAME_ROOM, id, "alice");
    const original = await old.request("counter:inc", { by: 4 }, "X");
    expectOk(original);
    const fresh = await join(env.GAME_ROOM, id, "alice");
    expect(await fresh.request("counter:inc", { by: 4 }, "X")).toEqual({
      ...original,
      replayed: true,
    });
    expect((await readState(stub(id))).state.counter).toBe(4);
    fresh.close();
  });

  it("a different payload on the new connection takes over the uncommitted original (D11); only it applies", async () => {
    // Deterministic since Slice 4.1 (formerly `elapsed < 150 ms` plus fixed sleeps): the
    // original waits in validate on a closed gate, the retry's gate is already open, so "did
    // not wait for the original" is shown by event order, not by time (fixture/gates.ts).
    const id = await newRoom("repl-conflict");
    const inRoom = <T>(fn: () => T | Promise<T>) => runInDurableObject(stub(id), () => fn());
    const held = await inRoom(() => openGate(`d11-conflict-held-${id}`));
    const open = await inRoom(() => {
      const name = openGate(`d11-conflict-open-${id}`);
      releaseGate(name);
      return name;
    });
    const old = await join(env.GAME_ROOM, id, "alice");
    old.send("gate:inc", { gate: held, by: 1 }, "X"); // claims X, then waits in validate
    await inRoom(() => waitForEvent(`${held}/X:validate-start`));
    const fresh = await join(env.GAME_ROOM, id, "alice"); // replacement between claim and commit

    // D11: the replaced original's claim is taken over, not waited for. The retry (a
    // different payload) validates and commits while the original is still in its validate.
    const response = await fresh.request("gate:inc", { gate: open, by: 2 }, "X");
    expect(response).toMatchObject({ ok: true, result: { counter: 2 } });
    expect(response).not.toHaveProperty("replayed");
    expect(await inRoom(() => eventsWithPrefix(`${held}/`))).toEqual([`${held}/X:validate-start`]);
    expect(await inRoom(() => eventsWithPrefix(`${open}/`))).toEqual([
      `${open}/X:validate-start`,
      `${open}/X:validate-end`,
      `${open}/X:handler`,
    ]);

    // Release the original: it finishes validating and aborts at its re-check (Q8).
    await inRoom(() => {
      releaseGate(held);
    });
    await inRoom(() => waitForEvent(`${held}/X:validate-end`));
    expect(await inRoom(() => eventsWithPrefix(`${held}/X:handler`))).toEqual([]);
    expect((await readState(stub(id))).state.counter).toBe(2);
    expect((await ledger(id)).map((r) => r.request_id)).toEqual(["X"]);
    // The id is now bound to the new payload: the original payload conflicts.
    expectError(
      await fresh.request("gate:inc", { gate: held, by: 1 }, "X"),
      "IDEMPOTENCY_CONFLICT",
    );
    // Exactly one handler run across both copies and the conflicting retry.
    const handlers = await inRoom(() => [
      ...eventsWithPrefix(`${held}/X:handler`),
      ...eventsWithPrefix(`${open}/X:handler`),
    ]);
    expect(handlers).toEqual([`${open}/X:handler`]);
    expect((await readState(stub(id))).state.counter).toBe(2);
    fresh.close();
  });

  it("a waiting retry whose own connection is replaced stops; the newest connection runs it once", async () => {
    const id = await newRoom("repl-twice");
    const first = await join(env.GAME_ROOM, id, "alice");
    first.send("counter:inc", { delayMs: 150 }, "X");
    await scheduler.wait(20);
    const second = await join(env.GAME_ROOM, id, "alice");
    second.send("counter:inc", { delayMs: 150 }, "X"); // waits for first's claim
    await scheduler.wait(20);
    const third = await join(env.GAME_ROOM, id, "alice"); // replaces the waiting connection
    await second.waitClosed();

    expect(await third.request("counter:inc", { delayMs: 150 }, "X")).toMatchObject({
      ok: true,
      result: { counter: 1 },
    });
    await scheduler.wait(100);
    expect((await readState(stub(id))).state.counter).toBe(1);
    third.close();
  });
});

describe("retention and limits (I13–I17)", () => {
  it("replays before the TTL and treats the id as new after it", async () => {
    const id = await newRoom("ttl", "short");
    const alice = await join(env.SHORT_RETENTION_ROOM, id, "alice");
    expectOk(await alice.request("counter:inc", { by: 1 }, "t"));
    expect(await alice.request("counter:inc", { by: 1 }, "t")).toMatchObject({ replayed: true });
    expectError(await alice.request("counter:inc", { by: 2 }, "t"), "IDEMPOTENCY_CONFLICT");
    await scheduler.wait(300);
    // Expired: a different payload is no longer a conflict, and the id runs again.
    expect(await alice.request("counter:inc", { by: 2 }, "t")).toMatchObject({
      ok: true,
      result: { counter: 3 },
    });
    expect(await alice.request("counter:inc", { by: 2 }, "t")).toMatchObject({ replayed: true });
    alice.close();
  });

  it(`keeps exactly ${String(MAX_STORED_RESULTS_PER_PARTICIPANT)} replayable results`, async () => {
    // Slice 4.1 (Q-1, docs/SLICE_4_1_DESIGN.md §12.2): BULK_GAME_ROOM and a window of at
    // most 32 outstanding requests instead of fire-all; every response must be ok. The
    // ledger insertion order, and so every cap assertion below, is unchanged.
    const ns = env.BULK_GAME_ROOM;
    const id = `cap-boundary-${String(++counter)}`;
    expect((await createRoom(ns, id)).ok).toBe(true);
    const alice = await join(ns, id, "alice");
    const n = MAX_STORED_RESULTS_PER_PARTICIPANT;
    const ids = Array.from({ length: n }, (_, i) => `c${String(i)}`);
    const sent = await sendWindowed(alice, "counter:inc", {}, ids);
    for (const response of sent) expectOk(response);
    // At the boundary nothing is evicted: the oldest still replays.
    expect(await alice.request("counter:inc", {}, "c0")).toMatchObject({ replayed: true });
    expect((await ledger(id, ns)).every((r) => r.result_status === "stored")).toBe(true);

    // One more pushes the oldest out: it becomes a tombstone that is never re-executed.
    expectOk(await alice.request("counter:inc", {}, "c-extra"));
    const evicted = await alice.request("counter:inc", {}, "c0");
    expectError(evicted, "REQUEST_RESULT_UNAVAILABLE");
    expect(evicted.error.details).toEqual({ reason: "evicted" });
    expectError(await alice.request("counter:inc", { by: 9 }, "c0"), "IDEMPOTENCY_CONFLICT");
    expect(await alice.request("counter:inc", {}, "c1")).toMatchObject({ replayed: true });
    expect(await alice.request("counter:inc", {}, "c-extra")).toMatchObject({ replayed: true });

    const rows = await ledger(id, ns);
    expect(rows.filter((r) => r.result_status === "stored")).toHaveLength(n);
    expect(rows.filter((r) => r.result_status === "evicted").map((r) => r.request_id)).toEqual([
      "c0",
    ]);
    expect((await readState(ns.getByName(id))).state.counter).toBe(n + 1);
    alice.close();
  });

  it(`refuses new ids at ${String(MAX_LIVE_REQUESTS_PER_PARTICIPANT)} live rows with RATE_LIMITED, before executing`, async () => {
    const id = await newRoom("live-limit");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await seedLedger(id, "alice", MAX_LIVE_REQUESTS_PER_PARTICIPANT - 1);

    expectOk(await alice.request("counter:inc", {}, "last-slot")); // row #4096
    const refused = await alice.request("counter:inc", {}, "one-too-many");
    expectError(refused, "RATE_LIMITED");
    expect(refused.error.details).toEqual({ reason: "idempotency-ledger-full" });
    expect((await readState(stub(id))).state.counter).toBe(1);

    // Known ids are still answered; opted-out types are unaffected; seeded tombstones stay closed.
    expect(await alice.request("counter:inc", {}, "last-slot")).toMatchObject({ replayed: true });
    expectError(await alice.request("counter:inc", {}, "seed-1"), "IDEMPOTENCY_CONFLICT");
    expectOk(await alice.request("cursor:move", null));
    alice.close();
  });

  it("recovers from the live-row limit once rows expire", async () => {
    const id = await newRoom("live-limit-ttl", "short");
    const alice = await join(env.SHORT_RETENTION_ROOM, id, "alice");
    await seedLedger(id, "alice", MAX_LIVE_REQUESTS_PER_PARTICIPANT, env.SHORT_RETENTION_ROOM);
    expectError(await alice.request("counter:inc", {}, "n1"), "RATE_LIMITED");
    await scheduler.wait(300);
    expectOk(await alice.request("counter:inc", {}, "n1"));
    alice.close();
  });

  it("lets idempotent:false types re-execute duplicates and records nothing", async () => {
    const id = await newRoom("opt-out");
    const alice = await join(env.GAME_ROOM, id, "alice");
    expect(await alice.request("cursor:move", null, "m")).toMatchObject({ result: { counter: 1 } });
    const again = await alice.request("cursor:move", null, "m");
    expect(again).toMatchObject({ ok: true, result: { counter: 2 } });
    expect(again).not.toHaveProperty("replayed");
    expect(await ledger(id)).toEqual([]);
    alice.close();
  });

  it(`stores results up to ${String(MAX_STORED_RESULT_BYTES)} bytes; larger ones commit but are not replayable`, async () => {
    const id = await newRoom("result-size");
    const alice = await join(env.GAME_ROOM, id, "alice");
    const fits = MAX_STORED_RESULT_BYTES - 11; // `{"blob":"…"}`
    expectOk(await alice.request("result:sized", { bytes: fits }, "fits"));
    expect(await alice.request("result:sized", { bytes: fits }, "fits")).toMatchObject({
      replayed: true,
    });

    const big = await alice.request("result:sized", { bytes: fits + 1 }, "big");
    expectOk(big);
    expect((big.result as { blob: string }).blob).toHaveLength(fits + 1);
    const retry = await alice.request("result:sized", { bytes: fits + 1 }, "big");
    expectError(retry, "REQUEST_RESULT_UNAVAILABLE");
    expect(retry.error.details).toEqual({ reason: "result-too-large" });
    expect((await readState(stub(id))).state.counter).toBe(2); // the big one ran exactly once
    alice.close();
  });
});

describe("fault isolation (R2)", () => {
  afterEach(async () => {
    await Promise.all(restores.splice(0).map((restore) => restore()));
  });

  it("releases the id claim after an SQL failure in the ledger lookup", async () => {
    const id = await newRoom("fault-ledger");
    const alice = await join(env.GAME_ROOM, id, "alice");
    await injectSqlFailure(
      id,
      (query, bindings) =>
        query.includes("FROM _dk_requests WHERE participant_id") && bindings[1] === "fault",
    );
    alice.send("counter:inc", {}, "fault");
    alice.send("counter:inc", {}, "after-fault");
    expectError(await alice.response("fault"), "INTERNAL_ERROR");
    expectOk(await alice.response("after-fault"));

    await Promise.all(restores.splice(0).map((restore) => restore()));
    // Not stuck behind a leaked claim, and not recorded: the retry executes.
    expect(await alice.request("counter:inc", {}, "fault")).toMatchObject({
      ok: true,
      result: { counter: 2 },
    });
    alice.close();
  });
});

const restores: (() => Promise<void>)[] = [];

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
  restores.push(async () => {
    await runInDurableObject(stub(id), (_instance, state) => {
      delete (state.storage.sql as Partial<{ exec: unknown }>).exec;
    });
  });
}
