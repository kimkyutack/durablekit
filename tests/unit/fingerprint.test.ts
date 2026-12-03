import { describe, expect, it } from "vitest";

import {
  canonicalJson,
  fingerprintInput,
  requestFingerprint,
  sameFingerprint,
} from "../../src/durable-object/fingerprint.js";
import { MAX_PAYLOAD_DEPTH, parseClientRequest } from "../../src/protocol/envelope.js";

// docs/SLICE_3_1_DESIGN.md §5 — canonical JSON and the fingerprint algorithm.

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

describe("canonicalJson (U1)", () => {
  it("sorts object keys by UTF-16 code units, recursively, and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson({ é: 1, z: 2, a: 3, B: 4 })).toBe('{"B":4,"a":3,"z":2,"é":1}');
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
  });

  it("normalizes numbers the way JSON.parse + ECMAScript serialization do", () => {
    const parsed = JSON.parse("[1, 1.0, 1e0, -0, 0.10, 1E2]") as unknown;
    expect(canonicalJson(parsed)).toBe("[1,1,1,0,0.1,100]");
  });

  it("escapes strings like JSON.stringify and treats a missing value as null", () => {
    expect(canonicalJson({ 'q"\n': "tab\t\u0001" })).toBe('{"q\\"\\n":"tab\\t\\u0001"}');
    expect(canonicalJson(undefined)).toBe("null");
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson({})).toBe("{}");
    expect(canonicalJson([])).toBe("[]");
  });

  it("is iterative: a 10 000-level array does not touch the call stack", () => {
    let deep: unknown = 0;
    for (let i = 0; i < 10_000; i += 1) deep = [deep];
    expect(canonicalJson(deep)).toHaveLength(20_001);
  });
});

describe("payload depth limit (U2)", () => {
  const nested = (levels: number): unknown => {
    let value: unknown = 1;
    for (let i = 0; i < levels; i += 1) value = { k: value };
    return value;
  };
  const frame = (payload: unknown) => JSON.stringify({ v: 1, type: "t", id: "x", payload });

  it(`accepts ${String(MAX_PAYLOAD_DEPTH)} levels and rejects ${String(MAX_PAYLOAD_DEPTH + 1)}`, () => {
    expect(parseClientRequest(frame(nested(MAX_PAYLOAD_DEPTH))).ok).toBe(true);
    expect(parseClientRequest(frame(nested(MAX_PAYLOAD_DEPTH + 1)))).toMatchObject({
      ok: false,
      code: "INVALID_MESSAGE",
      requestId: "x",
    });
  });

  it("does not reject large but flat payloads", () => {
    const wide = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${String(i)}`, [i]]));
    expect(parseClientRequest(frame(wide)).ok).toBe(true);
  });
});

describe("fingerprint (U3)", () => {
  it("hashes exactly the documented input bytes (vectors computed independently)", async () => {
    const vectors: [string, unknown, string, string][] = [
      [
        "counter:inc",
        { delayMs: 0, by: 1 },
        '["dk-fp-1","counter:inc",{"by":1,"delayMs":0}]',
        "ca65863e7794641674feccd6d90c7c8c76c4eeae64655facddc642be38f5cef5",
      ],
      [
        "t",
        undefined,
        '["dk-fp-1","t",null]',
        "44d6851ca0c3de9d5c4b927f61eca6dcbca2dcbf9216cb89b2a0e1fa5180765c",
      ],
      [
        "t",
        { é: 1, z: 2, a: 3, B: 4 },
        '["dk-fp-1","t",{"B":4,"a":3,"z":2,"é":1}]',
        "1a77266769433a0c59b26b82ea617afb273cff7874f917253ed8fabaac9b44a7",
      ],
    ];
    for (const [type, payload, input, digest] of vectors) {
      expect(fingerprintInput(type, payload)).toBe(input);
      expect(hex(await requestFingerprint(type, payload))).toBe(digest);
    }
  });

  it("binds the type and payload: any change gives a different fingerprint", async () => {
    const base = await requestFingerprint("a", { x: 1 });
    expect(sameFingerprint(base, await requestFingerprint("a", { x: 1 }))).toBe(true);
    expect(sameFingerprint(base, await requestFingerprint("b", { x: 1 }))).toBe(false);
    expect(sameFingerprint(base, await requestFingerprint("a", { x: 2 }))).toBe(false);
    expect(sameFingerprint(base, await requestFingerprint("a", null))).toBe(false);
    expect(
      sameFingerprint(
        await requestFingerprint("a", null),
        await requestFingerprint("a", undefined),
      ),
    ).toBe(true);
  });
});
