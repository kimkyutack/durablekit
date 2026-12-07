import { describe, expect, it } from "vitest";

import { parseClientRequest } from "../../src/protocol/envelope.js";
import { generateText, mutate, Rng } from "./support/json-generator.js";
import { parsedCount, referenceCount } from "./support/json-reference.js";

// docs/SLICE_4_1_DESIGN.md §5.9.6: the reference counters R-A (grammar-driven recogniser)
// and R-B (generator model) that the Slice 4.1 scanner will be checked against (T1, T3).
// These tests check the references themselves and the numbers stated in §5.9.2 and
// §5.9.6. They do not test any production code of Slice 4.1, which does not exist yet.

function countOf(text: string): number {
  const result = referenceCount(text);
  if (!result.valid) throw new Error(`expected valid JSON: ${text}`);
  return result.count;
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

describe("R-A on the mandatory cases (§5.9.6)", () => {
  const cases: readonly (readonly [string, string, number])[] = [
    ["duplicate key", '{"a":1,"a":2}', 3],
    ["duplicate key with container values", '{"a":[1,2],"a":{}}', 5],
    ["nested objects and arrays", '{"a":[{"b":[[]]}]}', 5],
    ["escaped quote", String.raw`["a\"b"]`, 2],
    ["one escaped backslash", String.raw`["\\"]`, 2],
    ["two escaped backslashes", String.raw`["\\\\"]`, 2],
    ["escaped backslash then escaped quote", String.raw`["\\\""]`, 2],
    ["unicode escape of a quote", String.raw`["\u0022"]`, 2],
    ["unicode escape of a backslash", String.raw`["\u005c"]`, 2],
    ["unicode escape of a colon in a key", String.raw`{"\u003a":1}`, 2],
    ["literal surrogate pair", '["\ud83d\ude00"]', 2],
    ["escaped surrogate pair", String.raw`["\ud83d\ude00"]`, 2],
    ["colon inside a key", '{"a:b":1}', 2],
    ["colon inside a string value (object)", '{"a":"x:y"}', 2],
    ["colon inside a string value (array)", '["x:y"]', 2],
    ["unknown top-level fields", '{"v":1,"type":"t","id":"i","x":[1,2],"y":{"z":null}}', 9],
    ["whitespace everywhere", '{ "a" : [ 1 , 2 ] }', 4],
    ["scalar root", "0", 1],
    ["string root", '"a"', 1],
    ["empty containers", "[[],{}]", 3],
    ["§5.9.1 nested example", '{"a":{"b":[1,2]}}', 5],
    ["§5.9.1 unknown-field example", '{"payload":1,"unknown":[1,2,3]}', 6],
  ];

  for (const [name, text, expected] of cases) {
    it(`${name}: ${String(expected)}`, () => {
      expect(parses(text)).toBe(true);
      expect(countOf(text)).toBe(expected);
    });
  }

  const invalid = [
    '{"a":1',
    "[1 2]",
    '{"a" 1}',
    "[1,]",
    String.raw`["\x"]`,
    ":",
    "",
    "[01]",
    "tru",
  ];
  for (const text of invalid) {
    it(`rejects invalid ${JSON.stringify(text)} like JSON.parse`, () => {
      expect(parses(text)).toBe(false);
      expect(referenceCount(text).valid).toBe(false);
    });
  }
});

describe("duplicate keys: text count versus post-parse count (§5.9.6)", () => {
  const text = '{"payload":{"a":1,"a":2}}';

  it("counts 4 occurrences in the text but only 3 values after JSON.parse", () => {
    expect(countOf(text)).toBe(4);
    expect(parsedCount(JSON.parse(text))).toBe(3);
  });

  it("a JSON.parse reviver also sees only 3 values, so it cannot be a text-level reference", () => {
    let calls = 0;
    JSON.parse(text, (_key, value: unknown) => {
      calls += 1;
      return value;
    });
    expect(calls).toBe(3);
  });
});

describe("R-B against R-A (generated valid JSON with duplicates, escapes and whitespace)", () => {
  it("agrees with the model count and with JSON.parse on 3 000 generated texts", () => {
    const rng = new Rng(0x5eed_4101);
    for (let i = 0; i < 3_000; i += 1) {
      const { text, count } = generateText(rng, { maxDepth: 6, maxWidth: 5 });
      expect(parses(text), text).toBe(true);
      expect(referenceCount(text), text).toEqual({ valid: true, count });
    }
  });

  it("satisfies the size lemma U ≥ 2n − 1 (UTF-8 bytes) on every generated text", () => {
    const rng = new Rng(0x1e_aa_aa);
    const encoder = new TextEncoder();
    for (let i = 0; i < 1_000; i += 1) {
      const { text, count } = generateText(rng, { maxDepth: 5, maxWidth: 6 });
      expect(encoder.encode(text).length, text).toBeGreaterThanOrEqual(2 * count - 1);
    }
  });
});

describe("R-C: R-A's validity verdict equals JSON.parse", () => {
  it("on 5 000 single-edit mutations of generated texts", () => {
    const rng = new Rng(0xbad_0001);
    for (let i = 0; i < 5_000; i += 1) {
      const { text } = generateText(rng, { maxDepth: 4, maxWidth: 4 });
      const mutated = mutate(text, rng);
      expect(referenceCount(mutated).valid, mutated).toBe(parses(mutated));
    }
  });

  it("on every string of length ≤ 4 over a structural alphabet", () => {
    const alphabet = ["[", "]", "{", "}", ",", ":", '"', "\\", "0", "1", "-", " ", "e", ".", "u"];
    let texts = [""];
    let checked = 0;
    for (let length = 1; length <= 4; length += 1) {
      const next: string[] = [];
      for (const prefix of texts) {
        for (const ch of alphabet) {
          const text = prefix + ch;
          next.push(text);
          if (referenceCount(text).valid !== parses(text)) {
            throw new Error(`R-A and JSON.parse disagree on ${JSON.stringify(text)}`);
          }
          checked += 1;
        }
      }
      texts = next;
    }
    expect(checked).toBe(15 + 15 ** 2 + 15 ** 3 + 15 ** 4);
  });
});

describe("numbers stated in §5.9.2 (LIMIT = 16 400)", () => {
  const zeros = (m: number) => "[" + Array.from({ length: m }, () => "0").join(",") + "]";
  const frame = (payload: string) => `{"v":1,"type":"t","id":"i","payload":${payload}}`;

  it("the densest envelope-valid frame within 16 384 bytes has 8 177 values", () => {
    const text = frame(zeros(8_172));
    expect(text.length).toBe(16_383);
    expect(parseClientRequest(text).ok).toBe(true);
    expect(countOf(text)).toBe(8_177);
    // One more element no longer fits.
    expect(frame(zeros(8_173)).length).toBeGreaterThan(16_384);
  });

  it("the theoretical bound 8 192 is reached only by a non-request text", () => {
    const text = zeros(8_191);
    expect(text.length).toBe(16_383);
    expect(countOf(text)).toBe(8_192);
    expect(parseClientRequest(text).ok).toBe(false);
  });

  it("a flat 16 384-number payload counts 16 389; a nested 128 × 128 grid counts 16 517", () => {
    expect(countOf(frame(zeros(16_384)))).toBe(16_389);
    const row = zeros(128);
    const grid = "[" + Array.from({ length: 128 }, () => row).join(",") + "]";
    expect(countOf(frame(grid))).toBe(16_517);
  });

  it("the smallest text with 16 401 values is 32 801 bytes (scan trigger 2·LIMIT + 1)", () => {
    const text = zeros(16_400);
    expect(countOf(text)).toBe(16_401);
    expect(text.length).toBe(32_801);
  });
});
