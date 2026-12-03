import { describe, expect, it } from "vitest";

import * as protocol from "../../src/protocol/index.js";
import {
  encodeHello,
  encodeLeave,
  HELLO_MESSAGE_TYPE,
  LEAVE_MESSAGE_TYPE,
  MAX_HELLO_BYTES,
  readResumeInfo,
  RESUME_TOKEN_PATTERN,
  type WelcomePayload,
} from "../../src/protocol/index.js";
import { parseClientRequest, parseHello } from "../../src/protocol/envelope.js";

// Slice 3.3 — client protocol helpers (option B, docs/SLICE_3_3_DESIGN.md §3.7).

const token = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_6";

const welcome = (resume?: unknown): WelcomePayload =>
  ({
    protocolVersion: 1,
    roomId: "r",
    participantId: "p",
    connectionId: "c",
    rejoin: false,
    stateVersion: 0,
    ...(resume === undefined ? {} : { resume }),
  }) as WelcomePayload;

describe("encodeHello", () => {
  it("encodes an empty payload without a token (undefined or null)", () => {
    for (const value of [undefined, null]) {
      expect(JSON.parse(encodeHello(value))).toEqual({
        v: 1,
        type: HELLO_MESSAGE_TYPE,
        payload: {},
      });
    }
  });

  it("encodes a valid token within MAX_HELLO_BYTES and round-trips through parseHello", () => {
    expect(token).toMatch(RESUME_TOKEN_PATTERN);
    const frame = encodeHello(token);
    expect(new TextEncoder().encode(frame).byteLength).toBeLessThanOrEqual(MAX_HELLO_BYTES);
    expect(parseHello(frame)).toEqual({ ok: true, resumeToken: token });
    expect(parseHello(encodeHello())).toEqual({ ok: true, resumeToken: null });
  });

  it("throws TypeError on a token that is not a resume token", () => {
    for (const bad of ["", "short", `${token}x`, "a".repeat(42) + "!", 42 as unknown as string]) {
      expect(() => encodeHello(bad)).toThrow(TypeError);
    }
  });
});

describe("parseHello (room side)", () => {
  it("rejects anything that is not a dk:hello envelope", () => {
    for (const frame of [
      "nope",
      "[]",
      JSON.stringify({ v: 2, type: "dk:hello" }),
      JSON.stringify({ v: 1, type: "dk:sync", id: "x" }),
      JSON.stringify({ v: 1, type: "dk:hello", payload: [] }),
      JSON.stringify({ v: 1, type: "dk:hello", payload: { resumeToken: 1 } }),
    ]) {
      expect(parseHello(frame)).toEqual({ ok: false });
    }
    expect(parseHello(JSON.stringify({ v: 1, type: "dk:hello", payload: null }))).toEqual({
      ok: true,
      resumeToken: null,
    });
  });

  it("parseClientRequest never treats dk:hello as a request", () => {
    const parsed = parseClientRequest(encodeHello());
    expect(parsed).toMatchObject({
      ok: false,
      code: "INVALID_MESSAGE",
      details: { reason: "handshake-unexpected" },
    });
  });
});

describe("encodeLeave / readResumeInfo", () => {
  it("encodes dk:leave as a request without payload", () => {
    expect(JSON.parse(encodeLeave("bye"))).toEqual({ v: 1, type: LEAVE_MESSAGE_TYPE, id: "bye" });
    expect(() => encodeLeave("")).toThrow(TypeError);
    expect(() => encodeLeave("has space")).toThrow(TypeError);
  });

  it("returns resume info only when present and well-formed", () => {
    expect(readResumeInfo(welcome())).toBeNull();
    expect(readResumeInfo(welcome(null))).toBeNull();
    expect(readResumeInfo(welcome({ token: "short", graceMs: 1 }))).toBeNull();
    expect(readResumeInfo(welcome({ token, graceMs: -1 }))).toBeNull();
    expect(readResumeInfo(welcome({ token, graceMs: 1.5 }))).toBeNull();
    expect(readResumeInfo(welcome({ token, graceMs: 30_000 }))).toEqual({
      token,
      graceMs: 30_000,
    });
  });

  it("adds RESUME_REJECTED (401 / 4401) and the 1008 close code", () => {
    expect(protocol.ERROR_CODES.RESUME_REJECTED).toMatchObject({
      httpStatus: 401,
      closeCode: 4401,
    });
    expect(protocol.CLOSE_CODES.POLICY_VIOLATION).toBe(1008);
    expect(protocol.HANDSHAKE_CLOSE_REASONS).toEqual({
      required: "HANDSHAKE_REQUIRED",
      timeout: "HANDSHAKE_TIMEOUT",
    });
  });
});
