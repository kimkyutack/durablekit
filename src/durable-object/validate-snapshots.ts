/**
 * Shared, immutable inputs of `validate` (docs/SLICE_4_2_DESIGN.md §4.8.13, Q-A10, Q-A11).
 *
 * Every outstanding `validate` (running or orphaned) holds one lease on a state snapshot and
 * one on a participant-list snapshot. Validates that start on the same state version, or the
 * same participant revision, share one deep-frozen object. An entry lives exactly as long as
 * at least one lease refers to it: it is never removed while referenced, and it is deleted
 * when its last lease ends (so no stale cache entry remains).
 *
 * Budgets bound the JSON-text size of what outstanding validates pin, not heap bytes:
 *
 * - state: the sum of the pinned versions' stored JSON (UTF-8) stays ≤ 2 · `maxStateBytes`;
 * - participants: the sum of the pinned lists' sizes stays ≤ 2 · the largest possible list,
 *   `maxParticipants · (MAX_JSON_BYTES + PARTICIPANT_ROW_BYTES)`.
 *
 * A new entry is always allowed while nothing of its kind is pinned, so one `validate` can
 * always run. Otherwise a new entry that does not fit is refused, and the caller answers
 * `RATE_LIMITED` / `room-overloaded` without invoking `validate`.
 *
 * Memory only: an instance reset discards the table together with the validates using it.
 */

/**
 * Size charged per participant row besides its data JSON: ids (≤ 128 + 36 characters) and
 * the scalar fields, as JSON. An accounting figure, not a measured heap size.
 */
export const PARTICIPANT_ROW_BYTES = 256;

/** How many maximal snapshots of each kind outstanding validates may pin together. */
export const SNAPSHOT_BUDGET_FACTOR = 2;

/** A lease on one snapshot entry; ended exactly once. */
export interface SnapshotLease<T> {
  readonly value: T;
  end(): void;
}

interface Entry<T> {
  readonly value: T;
  readonly bytes: number;
  refs: number;
}

/** Counters of one table, for the internal test hooks. */
export interface SnapshotTableView {
  /** Pinned entries by key, with their lease count. */
  readonly entries: Readonly<Record<string, number>>;
  /** Sum of the pinned entries' charged sizes. */
  readonly bytes: number;
}

/** One reference-counted table of frozen snapshots under a size budget. */
export class SnapshotTable<T> {
  readonly #entries = new Map<string, Entry<T>>();
  #bytes = 0;

  /**
   * Leases the snapshot for `key`. A pinned entry is shared without any check. Otherwise
   * `build` is called (it may throw; nothing is pinned then) and the entry is pinned if
   * nothing is pinned yet or `bytes` fits the budget; `null` means refused.
   */
  lease(key: string, bytes: number, budget: number, build: () => T): SnapshotLease<T> | null {
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      if (this.#entries.size > 0 && this.#bytes + bytes > budget) return null;
      entry = { value: build(), bytes, refs: 0 };
      this.#entries.set(key, entry);
      this.#bytes += bytes;
    }
    entry.refs += 1;
    const pinned = entry;
    let ended = false;
    return {
      value: pinned.value,
      end: () => {
        if (ended) return;
        ended = true;
        pinned.refs -= 1;
        if (pinned.refs === 0 && this.#entries.get(key) === pinned) {
          this.#entries.delete(key);
          this.#bytes -= pinned.bytes;
        }
      },
    };
  }

  /** Whether `key` is pinned. */
  has(key: string): boolean {
    return this.#entries.has(key);
  }

  /** Whether a lease on `key` would be granted now (no side effects). */
  admits(key: string, bytes: number, budget: number): boolean {
    return this.#entries.has(key) || this.#entries.size === 0 || this.#bytes + bytes <= budget;
  }

  view(): SnapshotTableView {
    const entries: Record<string, number> = {};
    for (const [key, entry] of this.#entries) entries[key] = entry.refs;
    return { entries, bytes: this.#bytes };
  }
}

/** UTF-8 length of a string without allocating an encoded copy. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
