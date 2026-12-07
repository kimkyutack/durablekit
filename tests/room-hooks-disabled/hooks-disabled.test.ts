import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import {
  INTERNAL_TEST_HOOKS,
  INTERNAL_TEST_HOOKS_BINDING,
  INTERNAL_TEST_HOOKS_VALUE,
  internalTestHooksEnabled,
} from "../../src/durable-object/internal-test-hooks.js";
import * as root from "../../src/index.js";
import * as protocol from "../../src/protocol/index.js";
import { expectError, join } from "../room/client.js";
import {
  LIMIT,
  NotImplementedYet,
  countFrame,
  doStub,
  ledgerIds,
  newRoomIn,
  watchJsonParse,
  withHooks,
  type AnyNamespace,
} from "../room/slice-4-1-support.js";

// Slice 4.1 §3.6: the internal test hooks must not exist without the test binding.
// This project runs the same fixture Worker as the `room` project, but without the
// DURABLEKIT_INTERNAL_TEST_HOOKS binding (vitest.config.ts), i.e. like a production
// configuration. It is not a security boundary against code in the same isolate.

const namespaces: [string, AnyNamespace][] = [
  ["GAME_ROOM", env.GAME_ROOM],
  ["SMALL_LIMIT_ROOM", env.SMALL_LIMIT_ROOM],
  ["LARGE_FRAME_ROOM", env.LARGE_FRAME_ROOM],
  ["SESSION_ROOM", env.SESSION_ROOM],
  ["SYNC_ROOM", env.SYNC_ROOM],
];

describe("internal test hooks without the test binding", () => {
  it("the environment has no test binding", () => {
    expect((env as unknown as Record<string, unknown>)[INTERNAL_TEST_HOOKS_BINDING]).toBe(
      undefined,
    );
  });

  it("the enabling check accepts only the exact binding value", () => {
    expect(internalTestHooksEnabled(undefined)).toBe(false);
    expect(internalTestHooksEnabled(null)).toBe(false);
    expect(internalTestHooksEnabled({})).toBe(false);
    expect(internalTestHooksEnabled({ [INTERNAL_TEST_HOOKS_BINDING]: "1" })).toBe(false);
    expect(internalTestHooksEnabled({ [INTERNAL_TEST_HOOKS_BINDING]: true })).toBe(false);
    expect(
      internalTestHooksEnabled({ [INTERNAL_TEST_HOOKS_BINDING]: INTERNAL_TEST_HOOKS_VALUE }),
    ).toBe(true);
    const throwing = new Proxy(
      {},
      {
        get() {
          throw new Error("hostile env");
        },
      },
    );
    expect(internalTestHooksEnabled(throwing)).toBe(false);
  });

  for (const [name, ns] of namespaces) {
    it(`${name}: the room object has no hook property`, async () => {
      const id = await newRoomIn(ns, `nohooks-${name.toLowerCase()}`);
      const view = await runInDurableObject(doStub(ns, id), (instance) => ({
        has: INTERNAL_TEST_HOOKS in instance,
        own: Object.getOwnPropertySymbols(instance).includes(INTERNAL_TEST_HOOKS),
        value: Reflect.get(instance, INTERNAL_TEST_HOOKS) as unknown,
      }));
      expect(view).toEqual({ has: false, own: false, value: undefined });
      await expect(withHooks(ns, id, (hooks) => hooks.accounting())).rejects.toThrow(
        NotImplementedYet,
      );
    });
  }

  it("the pre-parse scanner stays active: no override can be reached", async () => {
    const ns = env.LARGE_FRAME_ROOM;
    const id = await newRoomIn(ns, "nohooks-scanner");
    await expect(
      withHooks(ns, id, (hooks) => {
        hooks.setScannerOverride(() => false);
      }),
    ).rejects.toThrow(NotImplementedYet);
    const alice = await join(ns, id, "alice");
    const frame = countFrame(LIMIT + 1, "over");
    const parse = watchJsonParse();
    try {
      alice.sendRaw(frame);
      const response = await alice.response(null, 5_000);
      expectError(response, "INVALID_MESSAGE");
      // Rejected by the scanner (id null, never parsed), not by the post-parse check.
      expect(response.id).toBeNull();
      expect(parse.parsed(frame)).toBe(false);
    } finally {
      parse.restore();
    }
    expect(await ledgerIds(ns, id)).not.toContain("over");
    alice.close();
  });

  it("the production entry points expose nothing of the hooks", () => {
    for (const entry of [root, protocol]) {
      const keys = Object.keys(entry);
      expect(keys.filter((k) => /hook|internal/i.test(k))).toEqual([]);
      expect(Object.values(entry)).not.toContain(INTERNAL_TEST_HOOKS);
      expect(Object.values(entry)).not.toContain(internalTestHooksEnabled);
    }
  });
});
