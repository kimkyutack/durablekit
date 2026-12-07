/**
 * The T1–T3 checks of docs/SLICE_4_1_DESIGN.md §12.3, written as plain functions that
 * return a list of failures, so the same checks run against the production scanner and
 * against the positive and negative controls. Test code only.
 *
 * Exactness is checked through the boolean contract (`ScanExceeds`): for a valid text with
 * n occurrences, `scan(text, n)` must be `false` and `scan(text, n − 1)` must be `true`.
 * The expected n always comes from R-A or R-B, never from a parsed result.
 */
import type { ScanExceeds } from "../../../src/durable-object/internal-test-hooks.js";
import { generateText, mutate, Rng } from "./json-generator.js";
import { referenceCount } from "./json-reference.js";

export interface Failure {
  readonly text: string;
  readonly problem: string;
}

/** A valid JSON text and its occurrence count. */
export interface Counted {
  readonly text: string;
  readonly count: number;
}

const clip = (text: string) => (text.length > 120 ? text.slice(0, 120) + "…" : text);

function exactness(scan: ScanExceeds, items: readonly Counted[]): Failure[] {
  const failures: Failure[] = [];
  for (const { text, count } of items) {
    let atCount: boolean;
    let below: boolean;
    try {
      atCount = scan(text, count);
      below = scan(text, count - 1);
    } catch (error) {
      failures.push({ text: clip(text), problem: `threw ${String(error)}` });
      continue;
    }
    if (atCount)
      failures.push({ text: clip(text), problem: `exceeds ${String(count)} (over-counts)` });
    if (!below) {
      failures.push({
        text: clip(text),
        problem: `does not exceed ${String(count - 1)} (under-counts)`,
      });
    }
  }
  return failures;
}

function referenced(texts: readonly string[]): Counted[] {
  return texts.map((text) => {
    const result = referenceCount(text);
    if (!result.valid) throw new Error(`fixture is not valid JSON: ${text}`);
    return { text, count: result.count };
  });
}

// ------------------------------------------------------------------ T1

/** T1: generated valid JSON (R-B model count, cross-checked by R-A), plus invalid inputs. */
export function t1Failures(scan: ScanExceeds, seed = 0x7101, texts = 1_500): Failure[] {
  const rng = new Rng(seed);
  const items: Counted[] = [];
  const failures: Failure[] = [];
  for (let i = 0; i < texts; i += 1) {
    const generated = generateText(rng, { maxDepth: 6, maxWidth: 5 });
    const ra = referenceCount(generated.text);
    if (!ra.valid || ra.count !== generated.count) {
      failures.push({ text: clip(generated.text), problem: "R-A and R-B disagree (test defect)" });
      continue;
    }
    items.push(generated);
    // Invalid JSON: no count is required, but the scanner must not throw.
    const broken = mutate(generated.text, rng);
    try {
      scan(broken, 1);
    } catch (error) {
      failures.push({ text: clip(broken), problem: `threw on invalid input: ${String(error)}` });
    }
  }
  return [...failures, ...exactness(scan, items)];
}

/** T1: every valid string of length ≤ 4 over a structural alphabet (exhaustive). */
export function t1ExhaustiveFailures(scan: ScanExceeds): Failure[] {
  const alphabet = ["[", "]", "{", "}", ",", ":", '"', "\\", "0", "1", " ", "a", "u"];
  const valid: string[] = [];
  let level = [""];
  for (let length = 1; length <= 4; length += 1) {
    const next: string[] = [];
    for (const prefix of level) {
      for (const ch of alphabet) {
        const text = prefix + ch;
        next.push(text);
        if (referenceCount(text).valid) valid.push(text);
      }
    }
    level = next;
  }
  return exactness(scan, referenced(valid));
}

// ------------------------------------------------------------------ T2

const BS = "\\";

/** T2: escapes, backslash runs, unicode escapes, surrogates and U+2028. */
export function t2Texts(): string[] {
  const texts: string[] = [
    String.raw`["a\"b"]`,
    String.raw`["\\"]`,
    String.raw`["\\\\"]`,
    String.raw`["\\\""]`,
    String.raw`["\u0022"]`,
    String.raw`["\u005c"]`,
    String.raw`["\u005C\u0022"]`,
    String.raw`{"\u003a":1}`,
    String.raw`{"\"":"\"","\\":"\\"}`,
    String.raw`["\b\f\n\r\t\/"]`,
    String.raw`["\ud83d\ude00"]`,
    String.raw`["\ud800"]`,
    String.raw`["\udc00"]`,
    '["\ud83d\ude00"]',
    '["\ud800"]',
    '["\u2028:\u2029,"]',
    String.raw`{"k\":":"v\":","x":["\",\"]"]}`,
  ];
  // Runs of 1–8 backslashes before a quote: odd runs escape the quote, even runs do not.
  for (let k = 1; k <= 8; k += 1) {
    const content = BS.repeat(k) + (k % 2 === 1 ? '"' : "");
    texts.push(`["${content}",1]`, `{"${content}":"${content}"}`);
  }
  return texts;
}

export function t2Failures(scan: ScanExceeds): Failure[] {
  return exactness(scan, referenced(t2Texts()));
}

// ------------------------------------------------------------------ T3

/** T3 fixtures: duplicate keys and unknown top-level fields (§5.9.6 case table). */
export function t3Texts(): string[] {
  return [
    '{"a":1,"a":2}',
    '{"a":[1,2],"a":{}}',
    '{"payload":{"a":1,"a":2}}',
    '{"a":{"a":{"a":1,"a":2},"a":3},"a":[4,{"a":5,"a":6}]}',
    '{"v":1,"type":"t","id":"i","x":[1,2],"y":{"z":null}}',
    '{"v":1,"v":1,"type":"t","id":"i","id":"j","payload":0}',
  ];
}

/**
 * The frame that only an occurrence-counting scanner rejects: `limit + 1` occurrences in
 * the text, but 6 values after `JSON.parse`, because the large array sits under a key
 * that is repeated later.
 */
export function duplicateKeyBeyondLimit(limit: number): string {
  const m = limit + 1 - 7;
  const zeros = "[" + new Array<string>(m).fill("0").join(",") + "]";
  return `{"v":1,"type":"t","id":"dup","payload":{"a":${zeros},"a":0}}`;
}

export function t3Failures(scan: ScanExceeds, limit: number): Failure[] {
  const failures = exactness(scan, referenced(t3Texts()));
  const frame = duplicateKeyBeyondLimit(limit);
  if (!scan(frame, limit)) {
    failures.push({
      text: clip(frame),
      problem: `does not exceed ${String(limit)} although the text has ${String(limit + 1)} occurrences`,
    });
  }
  return failures;
}
