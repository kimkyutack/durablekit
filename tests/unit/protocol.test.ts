import { describe, expect, it } from "vitest";

import { RoomError } from "../../src/index.js";
import { parseClientRequest } from "../../src/protocol/envelope.js";
import { closeCodeFor, httpStatusFor } from "../../src/protocol/error-codes.js";
import * as protocol from "../../src/protocol/index.js";

describe("parseClientRequest", () => {
  it("accepts a minimal valid v1 request and ignores unknown fields", () => {
    expect(parseClientRequest(JSON.stringify({ v: 1, type: "a:b", id: "1", extra: true }))).toEqual(
      { ok: true, request: { v: 1, type: "a:b", id: "1", payload: undefined } },
    );
    expect(
      parseClientRequest(JSON.stringify({ v: 1, type: "move", id: "r", payload: { x: 1 } })),
    ).toMatchObject({ ok: true, request: { payload: { x: 1 } } });
  });

  it.each([
    ["not json", "{", null, "INVALID_MESSAGE"],
    ["array", "[]", null, "INVALID_MESSAGE"],
    ["null", "null", null, "INVALID_MESSAGE"],
    ["missing v", JSON.stringify({ type: "a", id: "x" }), "x", "INVALID_MESSAGE"],
    ["string v", JSON.stringify({ v: "1", type: "a", id: "x" }), "x", "INVALID_MESSAGE"],
    ["fractional v", JSON.stringify({ v: 1.5, type: "a", id: "x" }), "x", "INVALID_MESSAGE"],
    ["v 2", JSON.stringify({ v: 2, type: "a", id: "x" }), "x", "UNSUPPORTED_PROTOCOL_VERSION"],
    ["v 0", JSON.stringify({ v: 0, type: "a", id: "x" }), "x", "UNSUPPORTED_PROTOCOL_VERSION"],
    ["bad type", JSON.stringify({ v: 1, type: "has space", id: "x" }), "x", "INVALID_MESSAGE"],
    ["long type", JSON.stringify({ v: 1, type: "a".repeat(65), id: "x" }), "x", "INVALID_MESSAGE"],
    ["missing id", JSON.stringify({ v: 1, type: "a" }), null, "INVALID_MESSAGE"],
    ["empty id", JSON.stringify({ v: 1, type: "a", id: "" }), null, "INVALID_MESSAGE"],
    ["long id", JSON.stringify({ v: 1, type: "a", id: "x".repeat(129) }), null, "INVALID_MESSAGE"],
    ["numeric id", JSON.stringify({ v: 1, type: "a", id: 7 }), null, "INVALID_MESSAGE"],
  ])("rejects %s", (_name, text, requestId, code) => {
    expect(parseClientRequest(text)).toMatchObject({ ok: false, requestId, code });
  });

  it("reports supported versions for an unsupported version", () => {
    expect(parseClientRequest(JSON.stringify({ v: 3, type: "a", id: "x" }))).toMatchObject({
      details: { supportedVersions: [1] },
    });
  });
});

describe("error codes", () => {
  it("contains the stable code set (additions must be deliberate)", () => {
    expect(Object.keys(protocol.ERROR_CODES).sort()).toEqual(
      [
        "FORBIDDEN",
        "IDEMPOTENCY_CONFLICT",
        "INTERNAL_ERROR",
        "INVALID_MESSAGE",
        "INVALID_REQUEST",
        "RATE_LIMITED",
        "REQUEST_RESULT_UNAVAILABLE",
        "REQUEST_TIMEOUT",
        "RESUME_REJECTED",
        "ROOM_ALREADY_EXISTS",
        "ROOM_CLOSED",
        "ROOM_FULL",
        "ROOM_NOT_FOUND",
        "STORAGE_UNAVAILABLE",
        "UNAUTHORIZED",
        "UNKNOWN_MESSAGE_TYPE",
        "UNSUPPORTED_PROTOCOL_VERSION",
        "UPGRADE_REQUIRED",
      ].sort(),
    );
  });

  it("uses 4000 + HTTP status for every code that can close a socket", () => {
    for (const [code, spec] of Object.entries(protocol.ERROR_CODES)) {
      if (spec.closeCode !== null) expect(spec.closeCode, code).toBe(4000 + spec.httpStatus);
      expect(httpStatusFor(code)).toBe(spec.httpStatus);
      expect(code).toMatch(protocol.APPLICATION_ERROR_CODE_PATTERN);
    }
    expect(closeCodeFor("ROOM_FULL")).toBe(4409);
    expect(closeCodeFor("SOMETHING_CUSTOM")).toBe(protocol.CLOSE_CODES.APPLICATION_REJECTED);
    expect(httpStatusFor("SOMETHING_CUSTOM")).toBe(400);
  });
});

describe("RoomError", () => {
  it("carries code, message and details; defaults the message for stable codes", () => {
    const error = new RoomError("FORBIDDEN");
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("FORBIDDEN");
    expect(error.message).toBe(protocol.ERROR_CODES.FORBIDDEN.description);
    const custom = new RoomError("CELL_TAKEN", "Taken.", { details: { cell: 3 } });
    expect(custom.details).toEqual({ cell: 3 });
  });

  it.each(["lowercase", "A", "WITH SPACE", "X".repeat(65), ""])(
    "refuses invalid code %j",
    (code) => {
      expect(() => new RoomError(code)).toThrow(TypeError);
    },
  );
});
