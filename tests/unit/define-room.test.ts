import { describe, expect, expectTypeOf, it } from "vitest";

import { RoomError, defineRoom, type HandlerContext } from "../../src/index.js";

interface State {
  count: number;
}
type Env = Record<string, never>;

const base = () => defineRoom<State, { name: string }, Env>({ initialState: () => ({ count: 0 }) });

describe("defineRoom", () => {
  it("validates numeric options", () => {
    for (const bad of [0, -1, 1.5, 1001]) {
      expect(() =>
        defineRoom<State>({ initialState: () => ({ count: 0 }), maxParticipants: bad }),
      ).toThrow(/maxParticipants/);
    }
    expect(() =>
      defineRoom<State>({ initialState: () => ({ count: 0 }), maxMessageBytes: 2 * 1024 * 1024 }),
    ).toThrow(/maxMessageBytes/);
    expect(() =>
      defineRoom<State>({ initialState: () => ({ count: 0 }), requestIdRetentionMs: 0 }),
    ).toThrow(/requestIdRetentionMs/);
  });

  it("rejects invalid, reserved and duplicate message types", () => {
    const room = base();
    const def = { payload: () => null, handler: () => undefined };
    expect(() => room.onMessage("has space", def)).toThrow(TypeError);
    expect(() => room.onMessage("dk:custom", def)).toThrow(/dk:/);
    room.onMessage("ok", def);
    expect(() => room.onMessage("ok", def)).toThrow(/already registered/);
  });

  it("freezes registration once the Durable Object class is used", () => {
    const room = base();
    room.onMessage("before", { payload: () => null, handler: () => undefined });
    const cls = room.DurableObject;
    expect(room.DurableObject).toBe(cls);
    expect(() =>
      room.onMessage("after", { payload: () => null, handler: () => undefined }),
    ).toThrow(/before the room class is used/);
  });

  it("infers payload, validate result and handler context types", () => {
    const room = base();
    room.onMessage("typed", {
      payload: (input) => {
        if (typeof input !== "number") throw new RoomError("INVALID_MESSAGE");
        return { amount: input };
      },
      validate: async (ctx, payload) => {
        expectTypeOf(payload).toEqualTypeOf<{ amount: number }>();
        expectTypeOf(ctx.state.count).toEqualTypeOf<number>();
        expectTypeOf(ctx.sender.data).toEqualTypeOf<{ name: string }>();
        await Promise.resolve();
        return { seenVersion: ctx.stateVersion };
      },
      handler: (ctx, payload, validated) => {
        expectTypeOf(ctx).toEqualTypeOf<HandlerContext<State, { name: string }, Env>>();
        expectTypeOf(validated).toEqualTypeOf<{ seenVersion: number }>();
        ctx.state.count += payload.amount;
        return { count: ctx.state.count };
      },
    });
  });

  it("makes the validate snapshot read-only and async handlers a compile error", () => {
    const room = base();
    room.onMessage("readonly", {
      payload: () => null,
      validate: (ctx) => {
        // @ts-expect-error — the validate snapshot is read-only
        ctx.state.count = 1;
      },
      handler: () => undefined,
    });
    room.onMessage("async-handler", {
      payload: () => null,
      // @ts-expect-error — handlers must be synchronous (ADR-0013)
      handler: async () => {
        await Promise.resolve();
      },
    });
    defineRoom<State>({
      initialState: () => ({ count: 0 }),
      // @ts-expect-error — lifecycle hooks must be synchronous too
      onJoin: async () => {
        await Promise.resolve();
      },
    });
  });

  it("33: validates sync.view, sync.onMetrics and maxStateBytes", () => {
    const initialState = () => ({ count: 0 });
    expect(() =>
      defineRoom<State>({ initialState, sync: { view: "nope" as unknown as () => null } }),
    ).toThrow(/sync\.view/);
    expect(() =>
      defineRoom<State>({
        initialState,
        sync: { view: () => null, onMetrics: 1 as unknown as () => void },
      }),
    ).toThrow(/sync\.onMetrics/);
    expect(() =>
      defineRoom<State>({ initialState, sync: null as unknown as { view: () => null } }),
    ).toThrow(/sync/);
    for (const bad of [0, 1023, 4 * 1024 * 1024 + 1, 1.5]) {
      expect(() => defineRoom<State>({ initialState, maxStateBytes: bad })).toThrow(
        /maxStateBytes/,
      );
    }
    for (const ok of [1024, 4 * 1024 * 1024]) {
      expect(() => defineRoom<State>({ initialState, maxStateBytes: ok })).not.toThrow();
    }
  });

  it("44: sync rooms allow at most 100 participants; other rooms keep 1000", () => {
    const initialState = () => ({ count: 0 });
    const sync = { view: (state: { readonly count: number }) => state.count };
    expect(() => defineRoom<State>({ initialState, sync, maxParticipants: 101 })).toThrow(
      /maxParticipants must be an integer from 1 to 100/,
    );
    expect(() => defineRoom<State>({ initialState, sync, maxParticipants: 100 })).not.toThrow();
    expect(() => defineRoom<State>({ initialState, maxParticipants: 1000 })).not.toThrow();
  });

  it("types the view: frozen inputs, inferred View, and a 4th type parameter", () => {
    defineRoom<State, { name: string }, Env, { n: number }>({
      initialState: () => ({ count: 0 }),
      sync: {
        view: (state, participant) => {
          expectTypeOf(participant.id).toEqualTypeOf<string>();
          expectTypeOf(participant.data.name).toEqualTypeOf<string>();
          // @ts-expect-error — the view's state is read-only
          state.count = 1;
          return { n: state.count };
        },
      },
    });
    // Existing 1–3 explicit type arguments still compile.
    defineRoom<State, { name: string }, Env>({
      initialState: () => ({ count: 0 }),
      sync: { view: (state) => ({ count: state.count }) },
    });
  });
});
