/**
 * Controls for the Slice 4.1 scanner tests (T1–T3). Test code only.
 *
 * - `designScanner` is a line-by-line transcription of the pseudocode in
 *   docs/SLICE_4_1_DESIGN.md §5.9.3. It is the POSITIVE control: the T1–T3 checks must
 *   accept it. It is not the production scanner and is never imported by `src/`.
 * - The mutants are NEGATIVE controls: each reproduces one way an implementation can be
 *   wrong, and the T1–T3 checks must reject each of them.
 */
import type { ScanExceeds } from "../../../src/durable-object/internal-test-hooks.js";
import { parsedCount } from "./json-reference.js";

const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

interface Variant {
  /** Ignore backslashes inside strings (escape-handling bug). */
  readonly ignoreEscapes?: boolean;
  /** Count every string, keys included (key/value confusion). */
  readonly countKeys?: boolean;
}

function transcription(variant: Variant): ScanExceeds {
  return (text, limit) => {
    let count = 0;
    let inString = false;
    let escaped = false;
    let inScalar = false;
    let pending = false;
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 0x5c && variant.ignoreEscapes !== true) escaped = true;
        else if (c === 0x22) {
          inString = false;
          pending = true;
        }
        continue;
      }
      if (isWs(c)) {
        inScalar = false;
        continue;
      }
      if (pending) {
        pending = false;
        if (c !== 0x3a || variant.countKeys === true) count += 1;
      }
      if (c === 0x22) {
        inString = true;
        inScalar = false;
      } else if (c === 0x7b || c === 0x5b) {
        count += 1;
        inScalar = false;
      } else if (c === 0x7d || c === 0x5d || c === 0x2c || c === 0x3a) {
        inScalar = false;
      } else if (!inScalar) {
        count += 1;
        inScalar = true;
      }
      if (count > limit) return true;
    }
    if (pending) count += 1;
    return count > limit;
  };
}

/** Positive control: the §5.9.3 pseudocode, transcribed. */
export const designScanner: ScanExceeds = transcription({});

/** Negative control: counts only what survives `JSON.parse` (loses duplicate keys). */
export const postParseOnly: ScanExceeds = (text, limit) => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return parsedCount(value) > limit;
};

/** Negative control: treats `\` as an ordinary character inside strings. */
export const ignoresEscapes: ScanExceeds = transcription({ ignoreEscapes: true });

/** Negative control: counts object keys as values. */
export const countsKeys: ScanExceeds = transcription({ countKeys: true });
