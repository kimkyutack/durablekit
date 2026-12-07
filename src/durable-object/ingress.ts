/**
 * Slice 4.1 ingress primitives (docs/SLICE_4_1_DESIGN.md §5.2, §5.9). Pure functions and
 * constants with no runtime imports, so the unit tests can load them directly.
 *
 * Internal: nothing here is exported from the package entry points. The post-parse value
 * count is done while parsing (`parseClientFrame` in protocol/envelope.ts).
 */

import type { FrameCounts } from "../protocol/envelope.js";

/** K of the value-count limit (ADR-0025; design decision Q-13, 2026-12-04). Not validated by measurement (V5). */
export const VALUE_LIMIT_BASE = 16_384;
/** JSON value occurrences allowed per frame: K + 16 (the 16 is a design margin, §5.9.7). */
export const VALUE_LIMIT = VALUE_LIMIT_BASE + 16;
/**
 * The pre-parse scan runs only for frames of at least this many UTF-8 bytes. A text with
 * n values has at least 2n − 1 code units (§5.9.2), so a smaller frame cannot exceed LIMIT.
 */
export const SCAN_TRIGGER_BYTES = 2 * VALUE_LIMIT + 1;

/**
 * Stack-free pre-parse scanner (§5.9.3). Counts JSON value occurrences in `text` (duplicate
 * keys and all, D-1) and returns `true` as soon as the count exceeds `limit`.
 *
 * Exact for every valid JSON text (proof in §5.9.3); for invalid text it may return either
 * answer, and `JSON.parse` rejects the text afterwards. O(n) time, O(1) extra memory, early
 * exit. Called only when the frame has at least {@link SCAN_TRIGGER_BYTES} bytes.
 */
export function scanExceeds(text: string, limit: number): boolean {
  let count = 0;
  let inString = false;
  let escaped = false;
  let inScalar = false;
  let pending = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c /* \ */) escaped = true;
      else if (c === 0x22 /* " */) {
        inString = false;
        pending = true;
      }
      continue;
    }
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      inScalar = false;
      continue;
    }
    if (pending) {
      pending = false;
      // A string followed by `:` is a member name, not a value (§5.9.3 (B)).
      if (c !== 0x3a /* : */) count += 1;
    }
    if (c === 0x22 /* " */) {
      inString = true;
      inScalar = false;
    } else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      count += 1;
      inScalar = false;
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */ || c === 0x2c /* , */ || c === 0x3a) {
      inScalar = false;
    } else if (!inScalar) {
      count += 1;
      inScalar = true;
    }
    if (count > limit) return true;
  }
  if (pending) count += 1;
  return count > limit;
}

// ------------------------------------------------------------------ admission cost (§5.2)

/** Per-link overhead in admission units (closure, promise, async frame). */
const LINK_OVERHEAD_AU = 512;

/**
 * Admission cost of a parsed frame in admission units (au), §5.2:
 * `2·U + 2·U + 24·L + 64·B + 512`. au is accounting, not a measured heap size (§5.12).
 */
export function admissionCost(bytes: number, counts: FrameCounts): number {
  const nonRoot = counts.values - 1;
  return 4 * bytes + 24 * nonRoot + 64 * counts.containers + LINK_OVERHEAD_AU;
}

/**
 * Parse-free upper bound of {@link admissionCost} with the value limit (§5.9.5):
 * `F_K(U) = 4·U + min(44·U, 88·LIMIT) + 512`.
 */
export function costBound(bytes: number): number {
  return 4 * bytes + Math.min(44 * bytes, 88 * VALUE_LIMIT) + LINK_OVERHEAD_AU;
}
