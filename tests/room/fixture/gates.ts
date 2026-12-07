// Test-only synchronisation for room handlers (Slice 4.1 T11–T13 and the D11 test).
//
// A gate is a deferred promise that a fixture `validate` awaits until the test releases it,
// so tests control the order of "validate started", "connection closed" and "validate
// finished" without sleeping. The registry lives on `globalThis` under a `Symbol.for` key:
// room objects and tests run in the same isolate, and this keeps one registry even if the
// module is instantiated twice. Nothing here is part of the library.

interface Waiter {
  readonly event: string;
  readonly occurrences: number;
  readonly resolve: () => void;
}

interface GateRegistry {
  readonly gates: Map<string, { readonly promise: Promise<void>; readonly release: () => void }>;
  /** Ordered log of everything recorded by fixtures and tests. */
  readonly events: string[];
  readonly waiters: Set<Waiter>;
}

const KEY = Symbol.for("durablekit.tests.gates.v1");

function registry(): GateRegistry {
  const holder = globalThis as unknown as Record<symbol, GateRegistry | undefined>;
  holder[KEY] ??= { gates: new Map(), events: [], waiters: new Set() };
  return holder[KEY];
}

/** Creates a closed gate. Names must be unique per test. */
export function openGate(name: string): string {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  registry().gates.set(name, { promise, release });
  return name;
}

/** Lets every `validate` waiting on (or later reaching) the gate continue. */
export function releaseGate(name: string): void {
  const gate = registry().gates.get(name);
  if (gate === undefined) throw new Error(`unknown gate ${name}`);
  gate.release();
}

/** The gate's promise, or `undefined` if the test never opened it. */
export function gatePromise(name: string): Promise<void> | undefined {
  return registry().gates.get(name)?.promise;
}

/** Appends an event to the ordered log and wakes tests waiting for it. */
export function recordEvent(event: string): void {
  const r = registry();
  r.events.push(event);
  for (const waiter of r.waiters) {
    if (count(r, waiter.event) >= waiter.occurrences) {
      r.waiters.delete(waiter);
      waiter.resolve();
    }
  }
}

/** Resolves once `event` has been recorded `occurrences` times (immediately if it already was). */
export function waitForEvent(event: string, occurrences = 1): Promise<void> {
  const r = registry();
  if (count(r, event) >= occurrences) return Promise.resolve();
  return new Promise((resolve) => {
    r.waiters.add({ event, occurrences, resolve });
  });
}

function count(r: GateRegistry, event: string): number {
  return r.events.filter((e) => e === event).length;
}

/** Events recorded so far whose text starts with `prefix`, in order. */
export function eventsWithPrefix(prefix: string): string[] {
  return registry().events.filter((event) => event.startsWith(prefix));
}

// ------------------------------------------------------------------ Slice 4.2 context probes

const CONTEXTS_KEY = Symbol.for("durablekit.tests.contexts.v1");

function contexts(): Map<string, unknown> {
  const holder = globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>;
  holder[CONTEXTS_KEY] ??= new Map();
  return holder[CONTEXTS_KEY];
}

/** Keeps a value a fixture `validate` saw (e.g. its `ctx`), for identity checks. */
export function recordContext(key: string, value: unknown): void {
  contexts().set(key, value);
}

/** The value recorded under `key`, or `undefined`. */
export function contextOf(key: string): unknown {
  return contexts().get(key);
}
