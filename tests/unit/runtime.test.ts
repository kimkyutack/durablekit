import { describe, expect, it } from "vitest";

import * as durablekit from "../../src/index.js";
import * as protocolEntry from "../../src/protocol/index.js";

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

describe("package entry points", () => {
  it("exports exactly the intended runtime API from the root entry", () => {
    expect(Object.keys(durablekit).sort()).toEqual(
      [
        "APPLICATION_ERROR_CODE_PATTERN",
        "CLOSE_CODES",
        "DEFAULT_MAX_MESSAGE_BYTES",
        "DEFAULT_MAX_PARTICIPANTS",
        // Slice 4.1 rateLimit defaults (docs/SLICE_4_1_DESIGN.md §9).
        "DEFAULT_MESSAGE_BURST",
        "DEFAULT_MESSAGES_PER_SECOND",
        "DEFAULT_REQUEST_ID_RETENTION_MS",
        "ERROR_CODES",
        "MAX_PAYLOAD_DEPTH",
        "MAX_SYNC_FRAME_BYTES",
        "MESSAGE_TYPE_PATTERN",
        "PROTOCOL_VERSION",
        "REQUEST_ID_PATTERN",
        "RESERVED_TYPE_PREFIX",
        "RoomError",
        "SUPPORTED_PROTOCOL_VERSIONS",
        // Slice 3.3 handshake helpers (option B, SLICE_3_3_DESIGN §3.7).
        "HANDSHAKE_CLOSE_REASONS",
        "HELLO_MESSAGE_TYPE",
        "HELLO_TIMEOUT_MS",
        "LEAVE_MESSAGE_TYPE",
        "MAX_HELLO_BYTES",
        "RESUME_TOKEN_PATTERN",
        "encodeHello",
        "encodeLeave",
        "readResumeInfo",
        "closeRoom",
        "connectToRoom",
        "createRoom",
        "defineRoom",
        "getRoomInfo",
      ].sort(),
    );
  });

  it("keeps the protocol entry free of server APIs", () => {
    expect(Object.keys(protocolEntry).sort()).toEqual(
      [
        "APPLICATION_ERROR_CODE_PATTERN",
        "CLOSE_CODES",
        "ERROR_CODES",
        "MAX_PAYLOAD_DEPTH",
        "MAX_SYNC_FRAME_BYTES",
        "MESSAGE_TYPE_PATTERN",
        "PROTOCOL_VERSION",
        "REQUEST_ID_PATTERN",
        "RESERVED_TYPE_PREFIX",
        "SUPPORTED_PROTOCOL_VERSIONS",
        // Slice 3.3 handshake helpers (option B, SLICE_3_3_DESIGN §3.7).
        "HANDSHAKE_CLOSE_REASONS",
        "HELLO_MESSAGE_TYPE",
        "HELLO_TIMEOUT_MS",
        "LEAVE_MESSAGE_TYPE",
        "MAX_HELLO_BYTES",
        "RESUME_TOKEN_PATTERN",
        "encodeHello",
        "encodeLeave",
        "readResumeInfo",
      ].sort(),
    );
  });
});
