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

In rooms with a reconnect grace period, the client must first send `dk:hello`; see [Handshake and session recovery](#handshake-and-session-recovery-slice-33).

## Handshake and session recovery (Slice 3.3)

Experimental, opt-in per room with `reconnectGraceMs > 0` (default `0`). Rooms with grace `0` behave exactly as described above; a `dk:hello` sent there is answered with `INVALID_MESSAGE` (`details.reason: "handshake-not-enabled"`). Verified only in local workerd tests, not on Cloudflare.

**Handshake.** After the socket opens, the first frame must be `dk:hello` (build it with `encodeHello(token?)` from `durablekit/protocol`):

```json
{ "v": 1, "type": "dk:hello", "payload": { "resumeToken": "<43 characters>" } }
```

- Omit the token (`payload: {}`) on a first connection or after losing it.
- Until `dk:hello` is decided, the connection is **pending**: it holds no seat, receives nothing, and changes nothing in the room.
- The hello frame:
  - must be a text frame of at most `MAX_HELLO_BYTES` (1 024);
  - must arrive within `HELLO_TIMEOUT_MS` (10 s) of the upgrade, judged by arrival time.
- Anything else as the first frame closes the socket with **1008 `HANDSHAKE_REQUIRED`**: application messages, `dk:sync`, `dk:leave`, binary, oversized or unparsable frames.
- A late hello closes with **1008 `HANDSHAKE_TIMEOUT`**.
- At most 64 sockets per room may be pending. Above that, the upgrade closes **4429 `RATE_LIMITED`** (`details.reason: "handshake-pending-limit"`).
- Frames sent right after `dk:hello` are processed after a successful decision, in order. They are dropped if the decision fails.
- A second `dk:hello` gets `INVALID_MESSAGE` (`details.reason: "handshake-complete"`).

**Outcomes.** The participant is the one your Worker authenticated; the token never selects it.

| `dk:hello`                     | Existing seat for the participant | Result                                                                                                                 |
| ------------------------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| valid token                    | connected or within grace         | **recovery**: `dk:welcome` with `rejoin: true, resumed: true`; an older socket closes 4001                             |
| no token                       | none                              | **new join** (capacity checked)                                                                                        |
| no token                       | connected or within grace         | **supersede**: `rejoin: true, resumed: false`; seat, `joinedAt` and room state are kept; an older socket closes 4001   |
| invalid / used / expired token | any                               | error `RESUME_REJECTED`, then close **4401**. Nothing changes. Reconnect with `encodeHello()` (no token) to supersede. |

**Resume tokens.**

- In grace rooms, every `dk:welcome` carries `resume: { token, graceMs }` and `resumed`. Read them with `readResumeInfo(welcome)`.
- Store the new token immediately, replacing the previous one: the previous token is already invalid. Tokens are single-use.
- The room stores only the token's SHA-256.
- A token is valid while the session is connected, or disconnected and within its grace period.
- `dk:leave`, expiry, supersede and room close revoke the token.
- If the welcome is lost after the server rotated the token, the old token gets `RESUME_REJECTED`. A token-less `dk:hello` then supersedes, with nothing lost.

**Disconnects (grace > 0).** A lost socket marks the participant disconnected and runs `onDisconnect`. The seat and room state are kept until the participant reconnects, or until the grace period ends (`onLeave` reason `"expired"`). Disconnected participants receive no frames.

## Leaving: `dk:leave`

`{ "v": 1, "type": "dk:leave", "id": "<request id>" }` (`encodeLeave(id)`) ends the membership in any room:

- `onLeave` runs with reason `"left"`;
- the sender receives the response `result: null`;
- the other participants receive their `dk:state` and the events;
- the socket closes **1000**.

It is not recorded in the idempotency ledger. If storage fails, the client gets `INTERNAL_ERROR` and the socket stays open. A payload other than absent/`null` is `INVALID_MESSAGE`.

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

| You send the same `id` again with…                     | You get                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the same `type` and payload, after it was applied      | The **original** response again, with `"replayed": true` and the original `stateVersion`. The handler does not run again, and no events are re-sent.          |
| the same `type` and payload while it is still running  | On your **current** connection: the server waits for the original, then replays it or (if it did not commit) runs yours. On a replaced connection: see below. |
| a different `type` or payload                          | `IDEMPOTENCY_CONFLICT` if the original committed, or is still running on your current connection. Nothing runs. On a replaced connection: see below.          |
| an id whose result is no longer stored                 | `REQUEST_RESULT_UNAVAILABLE` (`details.reason`: `evicted`, `result-too-large` or `legacy`). It was applied; it is never re-run.                               |
| any `id` whose original was **rejected** with an error | A fresh evaluation. Rejections have no side effects, so they are not recorded.                                                                                |

How "same payload" is decided:

- The server takes the payload exactly as received, before your handler parses it.
- It computes `SHA-256` over the canonical JSON of `["dk-fp-1", type, payload]`: object keys sorted, numbers in JavaScript form, a missing payload counted as `null`.
- So `{"a":1,"b":2}` and `{"b":2,"a":1}` are the same payload, as are `1` and `1.0`.

### Connection replacement (D11)

These rules apply in **every** room, whatever `reconnectGraceMs` is. A participant has one current connection, and a new connection for the same participant replaces the old one. That happens through a grace-0 rejoin, or through a recovery or supersede in a grace room. When a request id is still in use on the old connection, the outcome depends on whether that request committed:

| Situation                                                               | What happens                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The old connection's request **committed** before the replacement       | The ledger decides as usual. The same `type` and payload get a replay (`replayed: true`); a different one gets `IDEMPOTENCY_CONFLICT`. It never runs again.                                                                                                                                      |
| The old connection's request had **not committed** when it was replaced | The new connection does not wait for it. It takes over the request id and runs its own request through the normal ledger decision. This holds even with a **different** payload. From then on the id is bound to whatever the new connection committed.                                          |
| A **late** request from the replaced connection                         | Blocked by the "current connection" check. That check runs when the request reaches the head of its connection's queue, again before the id is claimed, and again inside the commit transaction. It never commits and leaves no ledger row. If its socket is still open, it answers `FORBIDDEN`. |

So whether a different payload for the same id gets `IDEMPOTENCY_CONFLICT` or is taken over depends on the original. If the original committed, or is still running on the participant's current connection, the answer is `IDEMPOTENCY_CONFLICT`. If the original was running on a connection that has since been replaced, it can no longer commit, so the new request takes the id over. Either way a request id is applied at most once.

`reconnectGraceMs: 0` keeps single-step admission, with no `dk:hello` handshake (sending one gets `INVALID_MESSAGE`, `handshake-not-enabled`). It does **not** keep the pre-3.3 behaviour on replacement exactly. Before Slice 3.3 a retry on the new connection waited for the replaced connection's request to settle, and a different payload got `IDEMPOTENCY_CONFLICT` at once. Both are now replaced by the takeover above.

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

| Code | Meaning                                                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------------------------------- |
| 1000 | Normal close, initiated by either side (also after `dk:leave`). The server always completes the close handshake.            |
| 1008 | Handshake violation in grace rooms: reason `HANDSHAKE_REQUIRED` or `HANDSHAKE_TIMEOUT` (not error codes).                   |
| 1009 | Frame larger than `maxMessageBytes`.                                                                                        |
| 1011 | Server-side connection metadata was missing or invalid.                                                                     |
| 4001 | `SESSION_REPLACED`: the same participant connected again; this older connection was replaced.                               |
| 4400 | `INVALID_REQUEST`, or an application-defined error code that rejected the join (the reason carries the code).               |
| 4401 | `UNAUTHORIZED`: no participant identity (the Worker did not use `connectToRoom`); or `RESUME_REJECTED` (reason says which). |
| 4403 | `FORBIDDEN`: the join was rejected by `onJoin`.                                                                             |
| 4404 | `ROOM_NOT_FOUND`                                                                                                            |
| 4409 | `ROOM_FULL`                                                                                                                 |
| 4410 | `ROOM_CLOSED`: the room was closed (also sent to every connected socket when it closes).                                    |
| 4429 | `RATE_LIMITED`: too many sockets waiting for `dk:hello` (`handshake-pending-limit`); otherwise a response.                  |
| 4500 | `INTERNAL_ERROR`                                                                                                            |
| 4503 | `STORAGE_UNAVAILABLE`                                                                                                       |

The close **reason** is the error code string, for example `ROOM_FULL` (1008 carries a handshake reason instead). Codes 4400–4599 are `4000 + HTTP status`.

## Versioning policy

- The server rejects any `v` it does not support with `UNSUPPORTED_PROTOCOL_VERSION`. The error's `details.supportedVersions` lists the versions it accepts. A missing or non-integer `v` gets `INVALID_MESSAGE`.
- Additive changes, such as new optional fields, new `dk:` events or new error codes, stay within v1. Clients must ignore unknown fields and unknown `dk:` events.
- Any change that alters the meaning of an existing field bumps the version. A server may support several versions during a migration window.
