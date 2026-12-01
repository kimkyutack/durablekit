import { describe, expect, it } from "vitest";

import * as durablekit from "../../src/index.js";

// Phase 0 smoke tests. They prove that the test toolchain executes inside the
// Workers runtime (workerd) rather than Node.js, and that the runtime exposes
// the Web Platform / Workers APIs DurableKit will rely on in later phases.

describe("test runtime", () => {
  it("runs inside workerd, not Node.js", () => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
  });

  it("exposes the WebSocketPair constructor used for WebSocket upgrades", () => {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    expect(client).toBeInstanceOf(WebSocket);
    expect(server).toBeInstanceOf(WebSocket);
  });

  it("exposes Web Crypto for opaque token generation", async () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const digest = await crypto.subtle.digest("SHA-256", bytes);

    expect(bytes).toHaveLength(32);
    expect(digest.byteLength).toBe(32);
    expect(crypto.randomUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});

describe("package entry point", () => {
  it("exports no public API before Phase 1", () => {
    expect(Object.keys(durablekit)).toEqual([]);
  });
});
