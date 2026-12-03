/**
 * Interim per-participant token bucket for `dk:sync` (docs/SLICE_3_2_DESIGN.md §6.5, D10).
 *
 * In memory only: eviction, hibernation or a reset clears every bucket (documented). Keyed by
 * participant id, so connection replacement and leave/rejoin do not reset it. Phase 4's
 * general, configurable rate limiter replaces this; the constants are deliberately internal.
 */

export const SYNC_RATE_CAPACITY = 3;
export const SYNC_RATE_REFILL_MS = 1000;
/** Above this many entries, full (= equivalent to absent) buckets are swept. */
const PRUNE_THRESHOLD = 256;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export type TakeResult =
  { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number };

export class SyncRateLimiter {
  readonly #buckets = new Map<string, Bucket>();

  /** Takes one token for `participantId` at time `now`. Pure memory; never touches storage. */
  take(participantId: string, now: number): TakeResult {
    const bucket = this.#buckets.get(participantId);
    const tokens = bucket === undefined ? SYNC_RATE_CAPACITY : refilled(bucket, now);
    if (tokens < 1) {
      if (bucket !== undefined) {
        bucket.tokens = tokens;
        bucket.updatedAt = Math.max(bucket.updatedAt, now);
      }
      return {
        ok: false,
        retryAfterMs: Math.max(1, Math.ceil((1 - tokens) * SYNC_RATE_REFILL_MS)),
      };
    }
    if (bucket === undefined) {
      this.#buckets.set(participantId, { tokens: tokens - 1, updatedAt: now });
      if (this.#buckets.size > PRUNE_THRESHOLD) this.#prune(now);
    } else {
      bucket.tokens = tokens - 1;
      bucket.updatedAt = Math.max(bucket.updatedAt, now);
    }
    return { ok: true };
  }

  /** Test/diagnostic only: number of live bucket entries. */
  get size(): number {
    return this.#buckets.size;
  }

  /** Drops buckets that have refilled to capacity; dropping them can never grant tokens. */
  #prune(now: number): void {
    for (const [id, bucket] of this.#buckets) {
      if (refilled(bucket, now) >= SYNC_RATE_CAPACITY) this.#buckets.delete(id);
    }
  }
}

function refilled(bucket: Bucket, now: number): number {
  // A clock that moves backwards never removes tokens.
  const elapsed = Math.max(0, now - bucket.updatedAt);
  return Math.min(SYNC_RATE_CAPACITY, bucket.tokens + elapsed / SYNC_RATE_REFILL_MS);
}
