# Wire Protocol v1

DurableKit clients and rooms exchange JSON text frames over one WebSocket. The protocol is versioned **independently of the npm package** (`PROTOCOL_VERSION = 1`, ADR-0015). Constants and TypeScript types live in `durablekit/protocol`, which has no Cloudflare runtime imports and is safe to bundle into browser clients.

## Connecting

1. The client opens a WebSocket to **your** Worker route, for example `wss://example.com/rooms/<roomId>`.
2. Your Worker authenticates the client and calls `connectToRoom(env.ROOM, roomId, request, { id, data })`.
3. If the join is admitted, the first frame the client receives is the `dk:welcome` event:

```json
{
  "v": 1,
  "kind": "event",
  "type": "dk:welcome",
  "payload": {
    "protocolVersion": 1,
    "roomId": "lobby-42",
    "participantId": "user-123",
    "connectionId": "5b0f…",
    "rejoin": false,
    "stateVersion": 7
  }
}
```

`stateVersion` is the room's state version after the join committed, including any change made by `onJoin`. When the room configures `sync`, the welcome also carries `state`, the joiner's own view of that version (see [State sync](#state-sync)).

If the join is refused, the client instead receives one error response with `id: null`, and the socket then closes with a 44xx/45xx code (see [Close codes](#close-codes)). Browsers cannot read the HTTP status of a failed upgrade, so the close code is the reliable signal. A non-WebSocket request to the room gets HTTP 426 `UPGRADE_REQUIRED`.

## Client → server: request

```json
{ "v": 1, "type": "player:move", "id": "8f14e45f-…", "payload": { "x": 3, "y": 4 } }
```

| Field     | Required | Rules                                                                                                                                                                                                   |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`       | yes      | Integer protocol version. Only `1` is supported.                                                                                                                                                        |
| `type`    | yes      | 1–64 characters: `^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$`. The prefix `dk:` is reserved for DurableKit.                                                                                                     |
| `id`      | yes      | Request id, 1–128 printable ASCII characters with no spaces. Use a fresh UUID per logical action and **reuse it when retrying** that action. It correlates the response and powers duplicate detection. |
| `payload` | no       | Any JSON value. Validated by the room's `payload` parser for that type.                                                                                                                                 |

`payload` may nest objects and arrays at most **64** levels deep (`MAX_PAYLOAD_DEPTH`). Deeper payloads get `INVALID_MESSAGE`.

Unknown extra fields are ignored, so later minor additions stay compatible with v1 servers. The whole frame must not exceed the room's `maxMessageBytes` (default 16 KiB, measured in UTF-8 bytes). Larger frames close the socket with **1009**. Binary frames are rejected with `INVALID_MESSAGE`.

## Server → client: response

Every request gets exactly one response with the same `id`, unless the connection closes first, for example because the room closed.

```json
{
  "v": 1,
  "kind": "response",
  "id": "8f14e45f-…",
  "ok": true,
  "result": { "moved": true },
  "stateVersion": 42
}
```

```json
{
  "v": 1,
  "kind": "response",
  "id": "8f14e45f-…",
  "ok": false,
  "error": { "code": "FORBIDDEN", "message": "Not your turn.", "details": { "turn": "user-9" } }
}
```

- `result` is the handler's return value, or `null`.
- `error.code` is a stable code ([ERROR_CODES.md](ERROR_CODES.md)) or an application code (`^[A-Z][A-Z0-9_]{1,63}$`).
- `error.message` is safe to show to developers.
- `error.details` is an optional flat object.
- `id` is `null` only when the frame was too malformed to read an id from.

- `stateVersion` is the room's state version right after the request committed. Every committed state change increments it by one.
- `replayed: true` appears only on a **replayed** response (see [Idempotency](#idempotency)). It is absent otherwise.

## Idempotency

The request `id` is an idempotency key, scoped to **one participant in one room**. Within `requestIdRetentionMs` (default 10 minutes), the server behaves as follows:

| You send the same `id` again with…                     | You get                                                                                                                                                    |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the same `type` and payload, after it was applied      | The **original** response again, with `"replayed": true` and the original `stateVersion`. The handler does not run again, and no events are re-sent.       |
| the same `type` and payload while it is still running  | The server waits for the original. If it committed, you get the replay. If it did not (for example, its connection was replaced), your request runs fresh. |
| a different `type` or payload                          | `IDEMPOTENCY_CONFLICT`. Nothing runs.                                                                                                                      |
| an id whose result is no longer stored                 | `REQUEST_RESULT_UNAVAILABLE` (`details.reason`: `evicted`, `result-too-large` or `legacy`). It was applied; it is never re-run.                            |
| any `id` whose original was **rejected** with an error | A fresh evaluation. Rejections have no side effects, so they are not recorded.                                                                             |

How "same payload" is decided:

- The server takes the payload exactly as received, before your handler parses it.
- It computes `SHA-256` over the canonical JSON of `["dk-fp-1", type, payload]`: object keys sorted, numbers in JavaScript form, a missing payload counted as `null`.
- So `{"a":1,"b":2}` and `{"b":2,"a":1}` are the same payload, as are `1` and `1.0`.

Limits per participant:

- The **256** most recent results can be replayed. Older ones answer `REQUEST_RESULT_UNAVAILABLE` (`evicted`).
- Results larger than **16 KiB** are delivered once but are not stored (`result-too-large`).
- A participant can have at most **4 096** remembered ids. Beyond that, new ids get `RATE_LIMITED` until older ones expire.

Message types declared with `idempotent: false` (for example, high-frequency position updates) are not recorded and do not count toward these limits. Retrying one of their ids **runs the handler again**.

Practical rules for clients:

- Generate a fresh UUID per logical action.
- Reuse it only to retry that same action.
- Treat `REQUEST_RESULT_UNAVAILABLE` as "done, result unknown".

## Server → client: event

Events are pushed by the room and are not tied to a request.

```json
{ "v": 1, "kind": "event", "type": "item:claimed", "payload": { "item": "sword", "by": "user-1" } }
```

Event types prefixed `dk:` are DurableKit system events: `dk:welcome`, and in rooms that configure `sync`, `dk:state` and `dk:sync-error` (see [State sync](#state-sync)). All other events come from the application's `ctx.broadcast` and `ctx.sendTo`. Clients must ignore unknown `dk:` events and unknown fields.

## State sync

Rooms that configure `sync: { view(state, { id, data }) }` send each participant **its own view** of the authoritative state. Raw state is never sent. Snapshots are always complete: replace your local copy, never merge.

| Frame                                                 | When                                                                                         |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `dk:welcome` `{ …, stateVersion, state }`             | On join and rejoin: a fresh full snapshot.                                                   |
| `dk:state` `{ stateVersion, state }`                  | After every commit that changed the state, to every connected participant (sender included). |
| `dk:sync-error` `{ stateVersion, code, reason }`      | In place of `dk:state` when this participant's snapshot could not be built or was skipped.   |
| `dk:sync` request → `result: { stateVersion, state }` | On demand. Payload must be absent or `null`.                                                 |

```json
{
  "v": 1,
  "kind": "event",
  "type": "dk:state",
  "payload": { "stateVersion": 42, "state": { "myHand": ["7♠"] } }
}
```

```json
{ "v": 1, "type": "dk:sync", "id": "c0ffee…" }
```

```json
{
  "v": 1,
  "kind": "response",
  "id": "c0ffee…",
  "ok": true,
  "result": { "stateVersion": 42, "state": { "myHand": ["7♠"] } },
  "stateVersion": 42
}
```

`dk:sync-error` has `code: "INTERNAL_ERROR"` and `reason`:

- `view-failed`: the room's view threw, returned something that is not JSON, or its frame exceeded 1 MiB (`MAX_SYNC_FRAME_BYTES`);
- `fanout-budget`: the commit's snapshot frames reached the 8 MiB per-commit budget before this participant (participants are processed sender first, then by `participantId` ascending).

Tolerate unknown `reason` values. The state itself is committed either way; call `dk:sync` to fetch the snapshot.

Client rules:

- The authoritative state is the latest snapshot by `stateVersion`. Apply `dk:state` only if its version is greater than the last one applied; apply `dk:welcome.state` and `dk:sync` results if their version is greater than or equal.
- Events are notifications, not a source of truth. Application events are **not** filtered by views.
- A response's `stateVersion` says when the request was applied. It is not a state; never roll a snapshot back to it. A replayed response sends no snapshot.
- The response arrives **before** the `dk:state` for the same commit. Wait for `dk:state` with a version ≥ the response's `stateVersion` before assuming the local state reflects it.
- `dk:sync` is not idempotent and not recorded: re-sending an id returns the current snapshot.
- `dk:sync` is rate-limited per participant: a burst of 3, then 1 per second. Excess requests get `RATE_LIMITED` with `details: { reason: "sync-rate-limited", retryAfterMs }`. The limiter is in memory and resets when the room object restarts.
- The rate limit is checked on arrival, **before** the connection is authorized. A `dk:sync` sent on a connection that has meanwhile been replaced spends a token if one is left (no refund), then gets `FORBIDDEN`; with no token left, it gets `RATE_LIMITED`. Either way it never returns a snapshot.
- Without `sync`, `dk:sync` gets `UNKNOWN_MESSAGE_TYPE` and no snapshot frames are sent.

## Ordering and delivery

- Messages from **one connection** are processed in the order they were received, even when an earlier message has a slower asynchronous `validate`.
- Messages from different connections are processed concurrently. Every state transition still runs atomically on the latest state (ADR-0014).
- For a successful request, the sender receives its **response first**, then (in sync rooms) its `dk:state` or `dk:sync-error`, then any events the handler queued. Other participants receive their sync-status frame, then the events. Nothing a failed handler queued is ever sent.
- Requests rejected **on arrival** are answered immediately, without waiting for earlier requests still queued on the same connection: envelope errors (`INVALID_MESSAGE`, `UNSUPPORTED_PROTOCOL_VERSION`) and a rate-limited `dk:sync`. Match responses by `id`.
- Delivery is best-effort over one live connection, and events are not replayed after a disconnect. Do not assume exactly-once delivery. Retry a request with the **same id**: within the retention window the server applies it at most once and replays the stored response (see [Idempotency](#idempotency)).

## Close codes

| Code | Meaning                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------- |
| 1000 | Normal close, initiated by either side. The server always completes the close handshake.                      |
| 1009 | Frame larger than `maxMessageBytes`.                                                                          |
| 1011 | Server-side connection metadata was missing or invalid.                                                       |
| 4001 | `SESSION_REPLACED`: the same participant connected again; this older connection was replaced.                 |
| 4400 | `INVALID_REQUEST`, or an application-defined error code that rejected the join (the reason carries the code). |
| 4401 | `UNAUTHORIZED`: no participant identity (the Worker did not use `connectToRoom`).                             |
| 4403 | `FORBIDDEN`: the join was rejected by `onJoin`.                                                               |
| 4404 | `ROOM_NOT_FOUND`                                                                                              |
| 4409 | `ROOM_FULL`                                                                                                   |
| 4410 | `ROOM_CLOSED`: the room was closed (also sent to every connected socket when it closes).                      |
| 4429 | `RATE_LIMITED`: reserved as a close code; `RATE_LIMITED` is currently only an error response.                 |
| 4500 | `INTERNAL_ERROR`                                                                                              |
| 4503 | `STORAGE_UNAVAILABLE`                                                                                         |

The close **reason** is always the error code string, for example `ROOM_FULL`. Codes 4400–4599 are `4000 + HTTP status`.

## Versioning policy

- The server rejects any `v` it does not support with `UNSUPPORTED_PROTOCOL_VERSION`. The error's `details.supportedVersions` lists the versions it accepts. A missing or non-integer `v` gets `INVALID_MESSAGE`.
- Additive changes, such as new optional fields, new `dk:` events or new error codes, stay within v1. Clients must ignore unknown fields and unknown `dk:` events.
- Any change that alters the meaning of an existing field bumps the version. A server may support several versions during a migration window.
