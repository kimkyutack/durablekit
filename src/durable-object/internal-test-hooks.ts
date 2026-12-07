/**
 * Internal, test-only hooks of a room object (Slice 4.1, docs/SLICE_4_1_DESIGN.md §19.2).
 *
 * NOT part of the public API: this module is not re-exported from `src/index.ts` or
 * `src/protocol/index.ts`, and the package `exports` map does not reach it. Tests read the
 * hooks through `runInDurableObject` as `instance[INTERNAL_TEST_HOOKS]`.
 *
 * Isolation (Slice 4.1 §3.6). The hooks are installed only when the room's `env` carries
 * {@link INTERNAL_TEST_HOOKS_BINDING} with exactly {@link INTERNAL_TEST_HOOKS_VALUE}; the
 * room test project sets it through its Vitest/Miniflare bindings, and neither the fixture
 * `wrangler.jsonc` nor any production configuration has it. Without it the property does
 * not exist, so `setScannerOverride` cannot disable the pre-parse scanner in production.
 *
 * This is not a security boundary against code running in the same isolate: `Symbol.for`
 * keys are global, and code that can configure the binding or reach the instance can use the
 * hooks. Remote clients can reach neither. When installed, the property is non-enumerable,
 * non-writable and non-configurable.
 */

/** Well-known key, so tests and the room object agree without sharing module instances. */
export const INTERNAL_TEST_HOOKS: unique symbol = Symbol.for("durablekit.internal.test-hooks.v1");

/** Name of the `env` binding that enables the hooks (test configuration only). */
export const INTERNAL_TEST_HOOKS_BINDING = "DURABLEKIT_INTERNAL_TEST_HOOKS";
/** The only value of {@link INTERNAL_TEST_HOOKS_BINDING} that enables the hooks. */
export const INTERNAL_TEST_HOOKS_VALUE = "enabled-for-tests-only";

/** Whether `env` enables the hooks. Never throws. */
export function internalTestHooksEnabled(env: unknown): boolean {
  try {
    return (
      typeof env === "object" &&
      env !== null &&
      (env as Record<string, unknown>)[INTERNAL_TEST_HOOKS_BINDING] === INTERNAL_TEST_HOOKS_VALUE
    );
  } catch {
    return false;
  }
}

/** Admission accounting of one counter (docs/SLICE_4_1_DESIGN.md §5.0–§5.7). */
export interface UsageSnapshot {
  /** Charged accounting units. Never negative. */
  readonly au: number;
  /** Charged queued links. Never negative. */
  readonly links: number;
}

/** A consistent snapshot of every admission counter of the room. */
export interface AccountingSnapshot {
  readonly pools: {
    readonly allowance: UsageSnapshot;
    readonly shared: UsageSnapshot;
    readonly leave: UsageSnapshot;
    readonly hello: UsageSnapshot;
  };
  /** Participant queue quota in use, by participant id (owner `participant(p)`). */
  readonly participants: Readonly<Record<string, UsageSnapshot>>;
  /** Charges owned by sockets, by connection id (owner `socket(c)`). */
  readonly sockets: Readonly<Record<string, UsageSnapshot>>;
  /** Records whose `validate` passed its deadline, by participant id (owner `orphan(p)`, Slice 4.2). */
  readonly orphans: Readonly<Record<string, UsageSnapshot>>;
  /** Own allowance use, by participant id (Slice 4.1 O1). */
  readonly allowances: Readonly<Record<string, UsageSnapshot>>;
  /** Outstanding validates (running + orphaned, Slice 4.2 §4.8.9 / §4.8.12). */
  readonly validates: {
    /** `VS`: records in the shared pool. */
    readonly shared: UsageSnapshot;
    /** `VRA`: records in the allowance pool. */
    readonly allowance: UsageSnapshot;
    /** `VP(p)` by participant id. */
    readonly participants: Readonly<Record<string, number>>;
  };
  /** Records created since the object started. */
  readonly admittedRecords: number;
  /** Records returned since the object started; each record is returned at most once. */
  readonly returnedRecords: number;
}

/** In-memory limiter state of one participant (§7.5, §7.6). */
export interface LimiterSnapshot {
  /** Violation counter v. */
  readonly violations: number;
  /** Ingress tokens currently available. */
  readonly tokens: number;
  /** Bucket capacity (`burst`). */
  readonly burst: number;
}

/**
 * Production scanner contract (§5.9.3, D-3): `true` exactly when the text is valid JSON
 * with more than `limit` value occurrences. For invalid JSON any result is allowed, but it
 * must not throw.
 */
export type ScanExceeds = (text: string, limit: number) => boolean;

/** Snapshots pinned by outstanding validates (Slice 4.2 §4.8.13). */
export interface ValidateSnapshotsView {
  /** Lease count by key (`<store serial>:<state version>`) and total charged bytes. */
  readonly state: { readonly entries: Readonly<Record<string, number>>; readonly bytes: number };
  /** Lease count by key (`<store serial>:<participant revision>`) and total charged bytes. */
  readonly participants: {
    readonly entries: Readonly<Record<string, number>>;
    readonly bytes: number;
  };
}

/** Idle-timeout state (Slice 4.2b): per socket, plus the gates and counters. */
export interface IdleView {
  readonly sockets: readonly {
    readonly participantId: string;
    readonly connectionId: string;
    readonly phase: "active" | "closing";
    /** Raw attachment value (`null` when absent). */
    readonly seenAt: number | null;
    readonly memSeenAt: number | null;
    /** Accepted by the shared predicate (`eligible()`). */
    readonly eligible: boolean;
    /** Idle deadline when eligible. */
    readonly deadline: number | null;
  }[];
  readonly notBefore: number | null;
  /** Lazy-sweep gate; `null` when nothing is pending (+∞). */
  readonly lazyAt: number | null;
  readonly attachmentWrites: number;
  readonly stamps: number;
  readonly sweeps: number;
  readonly transitions: number;
}

/** Alarm scheduler state for the repair-alarm tests (A1–A6). */
export interface AlarmStateView {
  /** Last written slot (`null` = deleted or unknown). */
  readonly written: number | null;
  readonly retries: number;
  readonly retryPending: boolean;
  readonly failures: number;
  readonly floor: number | null;
  readonly repairAt: number | null;
}

export interface InternalTestHooks {
  accounting(): AccountingSnapshot;
  /** Pinned validate snapshots (Slice 4.2). */
  validateSnapshots(): ValidateSnapshotsView;
  /**
   * The store's participant revision (Slice 4.2 §4.8.13): changes with every write to the
   * participant table. `null` while no store is open.
   */
  participantsRevision(): number | null;
  /** `null` when the participant has no limiter record (never seen, or pruned). */
  limiter(participantId: string): LimiterSnapshot | null;
  /** Connection ids in the in-memory "closing by limit" set. */
  closingConnections(): readonly string[];
  /** Slice 4.2b idle state. */
  idle(): IdleView;
  /** Lowers the per-sweep cap (Q-12) for tests. */
  setIdleSweepBatch(batch: number): void;
  /** Drops the in-memory activity times and gates, as an eviction would. */
  clearIdleMemory(): void;
  /** Alarm scheduler state (D20, D28): last written slot, retry and back-off state. */
  alarmState(): AlarmStateView;
  /** Runs a pending `setAlarm` retry now instead of after its delay; `false` if none. */
  fireAlarmRetry(): Promise<boolean>;
  /** Moves the idle continuation / back-off time (stands in for the clock reaching it). */
  setIdleNotBefore(at: number | null): void;
  /** Sets the in-memory closing mark only (as after a failed v3 attachment write, Q-R4). */
  markClosingInMemory(connectionId: string): void;
  /** Replaces the pre-parse scanner (`null` restores it). Used by T8. */
  setScannerOverride(scan: ScanExceeds | null): void;
}
