// Slice 4.2a follow-up: participant revision on every participant-table write path, the
// participant-list budget as a SUM over pinned lists, and `dk:sync` next to orphaned
// validates (OR8). docs/SLICE_4_2_DESIGN.md §4.8.13, ADR-0026. No elapsed-time
// assertions: ordering comes from gates, recorded events and awaited responses.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { MAX_JSON_BYTES } from "../../src/durable-object/room-object.js";
import { PARTICIPANT_ROW_BYTES } from "../../src/durable-object/validate-snapshots.js";
import {
  closeRoom,
  connectToRoom,
  encodeLeave,
  type SuccessResponse,
  type ValidateContext,
} from "../../src/index.js";
import type { PlayerData, TestState } from "./fixture/worker.js";
import { contextOf, eventsWithPrefix, openGate, releaseGate } from "./fixture/gates.js";
import { RoomTestClient, admit, eventually, expectError, expectOk, join } from "./client.js";
import {
  doStub,
  expectDrained,
  newRoomIn,
  requestFrame,
  withHooks,
  type AnyNamespace,
} from "./slice-4-1-support.js";

type Ctx = ValidateContext<TestState, PlayerData, unknown>;

const GAME = env.GAME_ROOM as unknown as AnyNamespace;
const SESSION = env.SESSION_ROOM as unknown as AnyNamespace;
const SYNC_TIMEOUT = env.SYNC_TIMEOUT_ROOM as unknown as AnyNamespace;

function inRoom<T>(ns: AnyNamespace, id: string, fn: () => T): Promise<T> {
  return runInDurableObject(doStub(ns, id), () => fn());
}

/** Polls the event log from the test's own I/O context (see validate-timeout.test.ts). */
async function eventRecorded(event: string, limit = 5_000): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    if (eventsWithPrefix(event).length > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`event not recorded: ${event}`);
}

async function revision(ns: AnyNamespace, id: string): Promise<number> {
  const value = await withHooks(ns, id, (h) => h.participantsRevision());
  if (value === null) throw new Error("no store");
  return value;
}

function reasonOf(response: unknown): unknown {
  return (response as { error?: { details?: { reason?: unknown } } }).error?.details?.reason;
}

describe("participant revision changes on every participant write path", () => {
  it("new join, replacement with new data, leave, grace-0 disconnect, room close", async () => {
    const id = await newRoomIn(GAME, "rev");
    const r0 = await revision(GAME, id);

    // New participants (INSERT).
    await join(GAME, id, "alice");
    const r1 = await revision(GAME, id);
    expect(r1).toBeGreaterThan(r0);
    const bob = await join(GAME, id, "bob");
    const carol = await join(GAME, id, "carol");
    const r2 = await revision(GAME, id);
    expect(r2).toBeGreaterThan(r1);

    // A pinned validate keeps the list it started with; the replacement with new data
    // (UPSERT: connection id and data) gives the next validate a new list.
    const gate = await inRoom(GAME, id, () => openGate(`rev-${id}`));
    bob.sendRaw(requestFrame("ctx:probe", { gate }, "before"));
    await eventRecorded(`${gate}/before:validate-start`);
    await join(GAME, id, "alice", { name: "alice-renamed", role: "player" });
    const r3 = await revision(GAME, id);
    expect(r3).toBeGreaterThan(r2);
    carol.sendRaw(requestFrame("ctx:probe", { gate }, "after"));
    await eventRecorded(`${gate}/after:validate-start`);
    await inRoom(GAME, id, () => {
      const before = contextOf(`${gate}/before`) as Ctx;
      const after = contextOf(`${gate}/after`) as Ctx;
      expect(after.participants).not.toBe(before.participants);
      expect(before.participants.find((p) => p.id === "alice")?.data.name).toBe("alice");
      expect(after.participants.find((p) => p.id === "alice")?.data.name).toBe("alice-renamed");
      expect(after.participants.find((p) => p.id === "alice")?.connectionId).not.toBe(
        before.participants.find((p) => p.id === "alice")?.connectionId,
      );
      releaseGate(gate);
    });
    expectOk(await bob.response("before", 5_000));
    expectOk(await carol.response("after", 5_000));

    // dk:leave (DELETE, fenced on the connection).
    carol.sendRaw(encodeLeave("bye"));
    expectOk(await carol.response("bye", 5_000));
    const r4 = await revision(GAME, id);
    expect(r4).toBeGreaterThan(r3);

    // Grace 0: a lost connection deletes the row.
    bob.close();
    await eventually(async () => (await revision(GAME, id)) > r4);
    const r5 = await revision(GAME, id);

    // Room close deletes every row.
    expect((await closeRoom(env.GAME_ROOM, id)).ok).toBe(true);
    expect(await revision(GAME, id)).toBeGreaterThan(r5);
  });

  it("grace > 0: disconnect (UPDATE) and expiry (DELETE by the alarm)", async () => {
    const id = await newRoomIn(SESSION, "rev-grace");
    const { client } = await admit(env.SESSION_ROOM, id, "alice");
    const r0 = await revision(SESSION, id);
    client.close();
    await eventually(async () => (await revision(SESSION, id)) > r0);
    const r1 = await revision(SESSION, id);
    const status = await runInDurableObject(
      doStub(SESSION, id),
      (_i, state) =>
        state.storage.sql.exec<{ status: string }>(`SELECT status FROM _dk_participants`).one()
          .status,
    );
    expect(status).toBe("disconnected");

    // Make the grace period due (a test-only write; it does not count), then run the alarm.
    await runInDurableObject(doStub(SESSION, id), (_i, state) => {
      state.storage.sql.exec(`UPDATE _dk_participants SET expires_at = ?`, Date.now() - 1);
    });
    await runDurableObjectAlarm(env.SESSION_ROOM.getByName(id));
    const remaining = await runInDurableObject(doStub(SESSION, id), (_i, state) =>
      state.storage.sql.exec(`SELECT 1 FROM _dk_participants`).toArray(),
    );
    expect(remaining).toEqual([]);
    expect(await revision(SESSION, id)).toBeGreaterThan(r1);
  });
});

describe("participant-list budget is a sum over pinned lists", () => {
  it("each list fits alone, but a third pinned list beyond 2 × maxParticipants × (4 096 + 256) is refused", async () => {
    // GAME_ROOM: maxParticipants = 8, budget = 2 · 8 · (4 096 + 256) = 69 632 bytes.
    const budget = 2 * 8 * (MAX_JSON_BYTES + PARTICIPANT_ROW_BYTES);
    expect(budget).toBe(69_632);
    const id = await newRoomIn(GAME, "pbudget");
    const gate = await inRoom(GAME, id, () => openGate(`pbudget-${id}`));
    const dataOf = (pid: string): PlayerData => ({
      name: `${"n".repeat(3_990)}${pid}`,
      role: "player",
    });
    const rowBytes = (pid: string) => JSON.stringify(dataOf(pid)).length + PARTICIPANT_ROW_BYTES;
    const ids = ["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7"];
    const listBytes = (n: number) => ids.slice(0, n).reduce((sum, pid) => sum + rowBytes(pid), 0);
    expect(listBytes(8)).toBeLessThan(budget); // every list fits on its own
    expect(listBytes(6) + listBytes(7)).toBeLessThanOrEqual(budget);
    expect(listBytes(6) + listBytes(7) + listBytes(8)).toBeGreaterThan(budget);

    const clients: RoomTestClient[] = [];
    for (const pid of ids.slice(0, 6)) clients.push(await join(GAME, id, pid, dataOf(pid)));
    const [c0, c1, c2] = clients;
    if (c0 === undefined || c1 === undefined || c2 === undefined) throw new Error("clients");

    c0.sendRaw(requestFrame("ctx:probe", { gate }, "a")); // pins the 6-row list
    await eventRecorded(`${gate}/a:validate-start`);
    clients.push(await join(GAME, id, "p6", dataOf("p6")));
    c1.sendRaw(requestFrame("ctx:probe", { gate }, "b")); // pins the 7-row list
    await eventRecorded(`${gate}/b:validate-start`);
    const two = await withHooks(GAME, id, (h) => h.validateSnapshots());
    expect(Object.keys(two.participants.entries)).toHaveLength(2);
    expect(two.participants.bytes).toBe(listBytes(6) + listBytes(7));

    clients.push(await join(GAME, id, "p7", dataOf("p7")));
    c2.sendRaw(requestFrame("ctx:probe", { gate }, "c")); // an 8-row list would exceed the sum
    const refused = await c2.response("c", 5_000);
    expectError(refused, "RATE_LIMITED");
    expect(reasonOf(refused)).toBe("room-overloaded");
    expect(eventsWithPrefix(`${gate}/c:`)).toEqual([]);
    expect((await withHooks(GAME, id, (h) => h.validateSnapshots())).participants).toEqual(
      two.participants,
    );

    await inRoom(GAME, id, () => {
      releaseGate(gate);
    });
    expectOk(await c0.response("a", 5_000));
    expectOk(await c1.response("b", 5_000));
    expectOk(await c2.request("ctx:probe", { gate }, "d")); // admitted once the pins ended
    const after = await withHooks(GAME, id, (h) => h.validateSnapshots());
    expect(after.participants).toEqual({ entries: {}, bytes: 0 });
  });
});

describe("OR8: dk:sync next to orphaned validates", () => {
  async function syncJoin(id: string, pid: string): Promise<RoomTestClient> {
    const response = await connectToRoom(
      env.SYNC_TIMEOUT_ROOM,
      id,
      new Request("https://room.test/connect", { headers: { Upgrade: "websocket" } }),
      { id: pid, data: { name: pid } },
    );
    if (response.webSocket === null) throw new Error("no WebSocket");
    const client = new RoomTestClient(response.webSocket);
    await client.event("dk:welcome");
    return client;
  }

  function syncVersion(response: SuccessResponse): number {
    return (response.result as { stateVersion: number }).stateVersion;
  }

  it("dk:sync is answered, holds no validate slot and pins no snapshot, before and after the timeout", async () => {
    const id = await newRoomIn(SYNC_TIMEOUT, "or8");
    const hung = await inRoom(SYNC_TIMEOUT, id, () => openGate(`or8-hung-${id}`));
    const open = await inRoom(SYNC_TIMEOUT, id, () => openGate(`or8-open-${id}`));
    await inRoom(SYNC_TIMEOUT, id, () => {
      releaseGate(open);
    });
    const alice = await syncJoin(id, "alice");
    const bob = await syncJoin(id, "bob");

    // A running validate: dk:sync of another participant is answered meanwhile.
    alice.sendRaw(requestFrame("gate:wait", { gate: hung }, "x"));
    await eventRecorded(`${hung}/x:validate-start`);
    const running = await withHooks(SYNC_TIMEOUT, id, (h) => h.validateSnapshots());
    const duringRun = await bob.request("dk:sync", null, "sync-during");
    expectOk(duringRun);

    // The timeout, then dk:sync on the same connection (its queue advanced).
    const timedOut = await alice.response("x", 5_000);
    expectError(timedOut, "REQUEST_TIMEOUT");
    const orphaned = await withHooks(SYNC_TIMEOUT, id, (h) => ({
      accounting: h.accounting(),
      snapshots: h.validateSnapshots(),
    }));
    expect(orphaned.accounting.validates.participants).toEqual({ alice: 1 });
    expect(orphaned.accounting.orphans.alice?.links).toBe(1);
    expect(orphaned.snapshots).toEqual(running);

    const afterTimeout = await alice.request("dk:sync", null, "sync-after");
    expectOk(afterTimeout);
    expect(syncVersion(afterTimeout)).toBe(syncVersion(duringRun));
    // A commit, then dk:sync again: the new version is served; nothing about validates moved.
    expectOk(await bob.request("inc", { by: 2 }, "commit"));
    const afterCommit = await alice.request("dk:sync", null, "sync-commit");
    expectOk(afterCommit);
    expect(syncVersion(afterCommit)).toBe(syncVersion(afterTimeout) + 1);
    expect((afterCommit.result as { state: { counter: number } }).state.counter).toBe(2);

    const withSyncs = await withHooks(SYNC_TIMEOUT, id, (h) => ({
      accounting: h.accounting(),
      snapshots: h.validateSnapshots(),
    }));
    expect(withSyncs.accounting.validates).toEqual(orphaned.accounting.validates);
    expect(withSyncs.accounting.orphans).toEqual(orphaned.accounting.orphans);
    expect(withSyncs.snapshots).toEqual(running); // sync neither pins nor releases snapshots
    // Every sync record was returned; only the orphan's record is outstanding.
    expect(withSyncs.accounting.admittedRecords - withSyncs.accounting.returnedRecords).toBe(1);

    // The syncs did not use alice's validate slots: a new validate still starts.
    expectOk(await alice.request("gate:wait", { gate: open }, "y"));
    expect(eventsWithPrefix(`${open}/y:validate-start`)).toHaveLength(1);

    await inRoom(SYNC_TIMEOUT, id, () => {
      releaseGate(hung);
    });
    await eventRecorded(`${hung}/x:validate-end`);
    // The orphan's release runs right after its validate settles; poll for it.
    await eventually(async () =>
      withHooks(
        SYNC_TIMEOUT,
        id,
        (h) => Object.keys(h.accounting().validates.participants).length === 0,
      ),
    );
    const drained = await withHooks(SYNC_TIMEOUT, id, (h) => ({
      accounting: h.accounting(),
      snapshots: h.validateSnapshots(),
    }));
    expectDrained(drained.accounting);
    expect(drained.snapshots.state).toEqual({ entries: {}, bytes: 0 });
    expect(drained.snapshots.participants).toEqual({ entries: {}, bytes: 0 });
  });
});
