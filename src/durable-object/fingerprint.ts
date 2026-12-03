/**
 * Request fingerprints for idempotency v2 (docs/SLICE_3_1_DESIGN.md §5). Internal.
 *
 * fingerprint = SHA-256( UTF-8( canonicalJson( ["dk-fp-1", type, payload] ) ) )
 *
 * Canonical JSON (a subset of RFC 8785 / JCS for values produced by `JSON.parse`):
 * object members sorted by key (UTF-16 code units, i.e. JS default sort), arrays in order,
 * strings and numbers serialized by ECMAScript `JSON.stringify`, a missing payload is `null`.
 * The serializer is iterative, so nesting depth never touches the call stack.
 */

/** Version tag hashed into every fingerprint; a future algorithm uses `dk-fp-2`. */
export const FINGERPRINT_VERSION_TAG = "dk-fp-1";

type Work = { readonly value: unknown } | { readonly text: string };

/** Canonical JSON text of a value produced by `JSON.parse` (`undefined` → `null`). */
export function canonicalJson(root: unknown): string {
  const out: string[] = [];
  const stack: Work[] = [{ value: root ?? null }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    if ("text" in item) {
      out.push(item.text);
      continue;
    }
    const value = item.value;
    if (value === null || typeof value === "boolean" || typeof value === "number") {
      // JSON.parse cannot produce non-finite numbers; -0 serializes as "0".
      out.push(JSON.stringify(value));
    } else if (typeof value === "string") {
      out.push(JSON.stringify(value));
    } else if (Array.isArray(value)) {
      // Pushed in reverse: the stack is LIFO.
      stack.push({ text: "]" });
      for (let i = value.length - 1; i >= 0; i -= 1) {
        stack.push({ value: (value[i] as unknown) ?? null });
        if (i > 0) stack.push({ text: "," });
      }
      stack.push({ text: "[" });
    } else if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      stack.push({ text: "}" });
      for (let i = keys.length - 1; i >= 0; i -= 1) {
        const key = keys[i] ?? "";
        stack.push({ value: record[key] ?? null });
        stack.push({ text: `${JSON.stringify(key)}:` });
        if (i > 0) stack.push({ text: "," });
      }
      stack.push({ text: "{" });
    } else {
      throw new TypeError(`Cannot canonicalize a ${typeof value} value.`);
    }
  }
  return out.join("");
}

/** Exact bytes hashed for a request: canonical `["dk-fp-1", type, payload]`. */
export function fingerprintInput(type: string, payload: unknown): string {
  return `[${JSON.stringify(FINGERPRINT_VERSION_TAG)},${JSON.stringify(type)},${canonicalJson(payload)}]`;
}

/** SHA-256 fingerprint of a request's type and raw payload (32 bytes). */
export async function requestFingerprint(type: string, payload: unknown): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(fingerprintInput(type, payload));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export function sameFingerprint(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}
