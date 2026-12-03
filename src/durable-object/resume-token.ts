/**
 * Resume tokens (docs/SLICE_3_3_DESIGN.md §3.6, D15): 32 random bytes, base64url, stored only
 * as SHA-256. A plain hash is enough because the token is 256 random bits, not a password.
 */

const TOKEN_BYTES = 32;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A fresh opaque token (43 characters). */
export function generateResumeToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)));
}

/** SHA-256 of the token's UTF-8 bytes. Asynchronous: call it before any synchronous section. */
export async function hashResumeToken(token: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return new Uint8Array(digest);
}

/** Constant-time comparison of two hashes (lengths are public: always 32). */
export function sameTokenHash(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}
