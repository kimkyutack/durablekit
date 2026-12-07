/**
 * Per-participant ingress token bucket and violation counter (docs/SLICE_4_1_DESIGN.md
 * §4.1 step 3, §7.3, §7.5). Memory only (Q-14 option A): hibernation, eviction or a reset
 * gives a full bucket and a counter of 0. Keyed by participant id, so connection replacement
 * and leave/rejoin keep the state until it is pruned.
 */

/** Violation counter half-life (§7.3): `v ← v · 2^(−Δt / 5 s) + 1`. */
export const VIOLATION_HALF_LIFE_MS = 5_000;
/** Escalation threshold for a burst (§7.3): `T = max(16, 2 × burst)`. */
export const escalationThreshold = (burst: number): number => Math.max(16, 2 * burst);
/** Above this many entries, idle entries are swept (§7.5 pruning rule). */
const PRUNE_THRESHOLD = 256;

interface Entry {
  tokens: number;
  tokensAt: number;
  violations: number;
  violationsAt: number;
}

export type IngressTake =
  { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number };

export interface IngressLimiterSnapshot {
  readonly violations: number;
  readonly tokens: number;
  readonly burst: number;
}

export class IngressLimiter {
  readonly #entries = new Map<string, Entry>();
  readonly #perMs: number;
  readonly threshold: number;

  constructor(
    readonly messagesPerSecond: number,
    readonly burst: number,
  ) {
    this.#perMs = messagesPerSecond / 1000;
    this.threshold = escalationThreshold(burst);
  }

  /** Takes one token for `participantId` (§4.1 step 3). Never touches storage. */
  take(participantId: string, now: number): IngressTake {
    const entry = this.#entry(participantId, now);
    const tokens = this.#tokens(entry, now);
    entry.tokensAt = Math.max(entry.tokensAt, now);
    if (tokens < 1) {
      entry.tokens = tokens;
      return { ok: false, retryAfterMs: Math.max(1, Math.ceil((1 - tokens) / this.#perMs)) };
    }
    entry.tokens = tokens - 1;
    return { ok: true };
  }

  /** Returns the token taken by an eligible `dk:leave` (§4.4). */
  refund(participantId: string): void {
    const entry = this.#entries.get(participantId);
    if (entry !== undefined) entry.tokens = Math.min(this.burst, entry.tokens + 1);
  }

  /**
   * Records one violation (`message-rate-limited` only, §7.3) and returns the decayed
   * counter after the increment.
   */
  violate(participantId: string, now: number): number {
    const entry = this.#entry(participantId, now);
    entry.violations = this.#violations(entry, now) + 1;
    entry.violationsAt = Math.max(entry.violationsAt, now);
    return entry.violations;
  }

  snapshot(participantId: string, now: number): IngressLimiterSnapshot | null {
    const entry = this.#entries.get(participantId);
    if (entry === undefined) return null;
    return {
      violations: this.#violations(entry, now),
      tokens: this.#tokens(entry, now),
      burst: this.burst,
    };
  }

  /**
   * Drops entries that are indistinguishable from a fresh one: full bucket, `v < 0.5` and
   * no outstanding admission records (§7.5). Dropping them can never grant extra tokens.
   */
  prune(now: number, hasRecords: (participantId: string) => boolean): void {
    for (const [id, entry] of this.#entries) {
      if (
        this.#tokens(entry, now) >= this.burst &&
        this.#violations(entry, now) < 0.5 &&
        !hasRecords(id)
      ) {
        this.#entries.delete(id);
      }
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  clear(): void {
    this.#entries.clear();
  }

  #entry(participantId: string, now: number): Entry {
    let entry = this.#entries.get(participantId);
    if (entry === undefined) {
      entry = { tokens: this.burst, tokensAt: now, violations: 0, violationsAt: now };
      this.#entries.set(participantId, entry);
    }
    return entry;
  }

  #tokens(entry: Entry, now: number): number {
    // A clock that moves backwards never removes tokens.
    const elapsed = Math.max(0, now - entry.tokensAt);
    return Math.min(this.burst, entry.tokens + elapsed * this.#perMs);
  }

  #violations(entry: Entry, now: number): number {
    const elapsed = Math.max(0, now - entry.violationsAt);
    return entry.violations * Math.pow(2, -elapsed / VIOLATION_HALF_LIFE_MS);
  }

  /** True when the map is large enough that a sweep is worth its cost. */
  get wantsPrune(): boolean {
    return this.#entries.size > PRUNE_THRESHOLD;
  }
}
