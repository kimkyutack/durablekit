/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";

import type { ScanExceeds } from "../../src/durable-object/internal-test-hooks.js";
import {
  duplicateKeyBeyondLimit,
  t1ExhaustiveFailures,
  t1Failures,
  t2Failures,
  t3Failures,
  type Failure,
} from "./support/scanner-checks.js";
import {
  countsKeys,
  designScanner,
  ignoresEscapes,
  postParseOnly,
} from "./support/scanner-controls.js";
import { parsedCount, referenceCount } from "./support/json-reference.js";

// docs/SLICE_4_1_DESIGN.md §12.3 T1–T3: the pre-parse value scanner (§5.9.3, D-3).
//
// The production scanner does not exist yet. It is expected as `scanExceeds` exported by
// src/durable-object/ingress.ts (§15) with the `ScanExceeds` contract. `import.meta.glob`
// resolves to an empty map while that file is missing, so this file still type-checks and
// the production tests fail with "not implemented" instead of an import error.
//
// The control suites run now: they show the checks accept the §5.9.3 pseudocode and
// reject the typical wrong implementations, including a post-parse-only counter (T3).

const LIMIT = 16_400;

const ingress = import.meta.glob<{ scanExceeds?: ScanExceeds }>(
  "../../src/durable-object/ingress.ts",
  { eager: true },
);

function productionScanner(): ScanExceeds {
  const scan = Object.values(ingress)[0]?.scanExceeds;
  if (scan === undefined) {
    throw new Error(
      "Slice 4.1 not implemented yet: src/durable-object/ingress.ts does not export scanExceeds",
    );
  }
  return scan;
}

const show = (failures: readonly Failure[]) => JSON.stringify(failures.slice(0, 5), null, 2);

describe("T1–T3 against the production scanner (needs the Slice 4.1 implementation)", () => {
  it("T1: exact on generated valid JSON (R-B, cross-checked by R-A); never throws on invalid input", () => {
    const failures = t1Failures(productionScanner());
    expect(failures, show(failures)).toEqual([]);
  });

  it("T1: exact on every valid text of length ≤ 4 over a structural alphabet", () => {
    const failures = t1ExhaustiveFailures(productionScanner());
    expect(failures, show(failures)).toEqual([]);
  });

  it("T2: escapes, backslash runs, unicode escapes and surrogates do not change the count", () => {
    const failures = t2Failures(productionScanner());
    expect(failures, show(failures)).toEqual([]);
  });

  it("T3: duplicate keys count by occurrence, including a frame only an occurrence count rejects", () => {
    const failures = t3Failures(productionScanner(), LIMIT);
    expect(failures, show(failures)).toEqual([]);
  });
});

describe("T3 premise: the post-parse count cannot see duplicate keys", () => {
  it(`the duplicate-key frame has ${String(LIMIT + 1)} occurrences but 6 parsed values`, () => {
    const frame = duplicateKeyBeyondLimit(LIMIT);
    expect(referenceCount(frame)).toEqual({ valid: true, count: LIMIT + 1 });
    expect(parsedCount(JSON.parse(frame))).toBe(6);
  });
});

describe("controls: the checks accept the §5.9.3 pseudocode (positive control)", () => {
  it("T1 generated", () => {
    const failures = t1Failures(designScanner);
    expect(failures, show(failures)).toEqual([]);
  });

  it("T1 exhaustive", () => {
    const failures = t1ExhaustiveFailures(designScanner);
    expect(failures, show(failures)).toEqual([]);
  });

  it("T2", () => {
    const failures = t2Failures(designScanner);
    expect(failures, show(failures)).toEqual([]);
  });

  it("T3", () => {
    const failures = t3Failures(designScanner, LIMIT);
    expect(failures, show(failures)).toEqual([]);
  });
});

describe("controls: the checks reject wrong implementations (negative controls)", () => {
  it("T3 rejects a post-parse-only counter (the duplicate-key gap of §5.9.6)", () => {
    const failures = t3Failures(postParseOnly, LIMIT);
    expect(failures.some((f) => f.text.startsWith('{"v":1,"type":"t","id":"dup"'))).toBe(true);
  });

  it("T1 also rejects the post-parse-only counter on generated texts with duplicate keys", () => {
    expect(t1Failures(postParseOnly).length).toBeGreaterThan(0);
  });

  it("T2 rejects a scanner that ignores escapes", () => {
    expect(t2Failures(ignoresEscapes).length).toBeGreaterThan(0);
  });

  it("T1 rejects a scanner that counts object keys", () => {
    expect(t1Failures(countsKeys).length).toBeGreaterThan(0);
  });
});
