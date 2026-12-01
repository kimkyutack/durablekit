import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Phase 1 spike — SQLite-backed Durable Object storage, verified in workerd.
// Each test uses its own room name; storage is isolated per test file by the plugin.

const room = (name: string) => env.SPIKE_ROOM.getByName(`sqlite-${name}`);

describe("SQLite-backed Durable Object", () => {
  it("stores data in one request and reads it back in a new request through a new stub", async () => {
    await room("persist").putValue("greeting", "hello");

    // A fresh stub forces a separate request to the same object.
    expect(await room("persist").getValue("greeting")).toBe("hello");
    expect(await room("persist").getValue("missing")).toBeNull();
  });

  it("runs on the SQLite backend with the migrated schema", async () => {
    const stub = room("backend");
    const info = await stub.getRuntimeInfo();
    expect(info.schemaVersion).toBe(2);

    await runInDurableObject(stub, (_instance, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        )
        .toArray()
        .map((row) => row.name);
      expect(tables).toEqual(["_schema", "counters", "kv", "socket_events"]);
      expect(state.storage.sql.databaseSize).toBeGreaterThan(0);
    });
  });

  it("restricts SQLite features: PRAGMA user_version and sqlite_version() are not authorized", async () => {
    const stub = room("restrictions");
    await stub.getRuntimeInfo();

    await runInDurableObject(stub, (_instance, state) => {
      expect(() => state.storage.sql.exec("PRAGMA user_version")).toThrow(/SQLITE_AUTH/);
      expect(() => state.storage.sql.exec("SELECT sqlite_version()")).toThrow(/not authorized/);
      // STRICT tables and PRAGMA table_list are available.
      const strict = state.storage.sql
        .exec<{ name: string; strict: number }>("PRAGMA table_list")
        .toArray()
        .find((row) => row.name === "kv");
      expect(strict?.strict).toBe(1);
    });
  });

  it("isolates storage between rooms", async () => {
    await room("isolation-a").putValue("secret", "a-only");

    expect(await room("isolation-b").getValue("secret")).toBeNull();
    expect(await room("isolation-a").getValue("secret")).toBe("a-only");
  });

  it("treats SQL-looking input as data when bound as parameters", async () => {
    const stub = room("injection");
    const hostile = "x'); DROP TABLE kv; --";
    await stub.putValue(hostile, hostile);

    expect(await stub.getValue(hostile)).toBe(hostile);
    await stub.putValue("still-works", "yes");
    expect(await stub.getValue("still-works")).toBe("yes");
  });

  it("rolls back every write in transactionSync when the closure throws", async () => {
    const stub = room("transaction");
    expect(await stub.transfer("alice", "bob", 10, false)).toEqual({ ok: true });
    expect(await stub.transfer("alice", "bob", 10, false)).toEqual({ ok: true });
    expect(await stub.getCounter("alice")).toBe(-20);
    expect(await stub.getCounter("bob")).toBe(20);

    expect(await stub.transfer("alice", "bob", 10, true)).toEqual({
      ok: false,
      error: "spike: simulated failure inside transaction",
    });

    // The debit before the throw was rolled back together with the missing credit.
    expect(await stub.getCounter("alice")).toBe(-20);
    expect(await stub.getCounter("bob")).toBe(20);
  });
});

describe("Durable Object concurrency", () => {
  it("does not lose updates when read-modify-write is fully synchronous", async () => {
    const stub = room("sync-increments");
    const results = await Promise.all(
      Array.from({ length: 50 }, () => stub.incrementCounter("hits")),
    );

    expect(await stub.getCounter("hits")).toBe(50);
    expect([...results].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it("loses updates when a non-storage await separates the read from the write", async () => {
    const stub = room("timer-gap-increments");
    await Promise.all(Array.from({ length: 20 }, () => stub.incrementCounterWithTimerGap("hits")));

    // Other calls interleave during the timer await, so most increments overwrite each other.
    // This is the hazard the SDK must design around (ADR-0011).
    expect(await stub.getCounter("hits")).toBeLessThan(20);
  });
});

describe("Durable Object lifecycle", () => {
  it("keeps durable data but drops in-memory state when the instance is evicted", async () => {
    const stub = room("eviction");
    await stub.putValue("durable", "survives");
    await stub.bumpMemoryCounter();
    const before = await stub.getRuntimeInfo();
    expect(before.memoryCounter).toBe(1);

    await evictDurableObject(stub);

    const after = await stub.getRuntimeInfo();
    expect(after.instanceId).not.toBe(before.instanceId);
    expect(after.constructions).toBe(before.constructions + 1);
    expect(after.memoryCounter).toBe(0);
    expect(after.schemaVersion).toBe(2);
    expect(await stub.getValue("durable")).toBe("survives");
  });

  it("re-runs the constructor and idempotent schema migration on every new instance", async () => {
    const stub = room("repeated-eviction");
    const first = await stub.getRuntimeInfo();

    for (let i = 0; i < 3; i += 1) {
      await evictDurableObject(stub);
      await stub.getRuntimeInfo();
    }

    const last = await stub.getRuntimeInfo();
    expect(last.constructions).toBe(first.constructions + 3);
    expect(last.schemaVersion).toBe(2);
  });
});
