# Slice 3.3 — Storage Failure Hardening and Session Recovery (design, approved)

- Status: **Approved, revision 4 (final approval 2026-12-03). Implemented 2026-12-03 (local workerd tests only; §11 not verified on Cloudflare).** No source, test, config or dependency file has changed for this slice, and no other document has been edited.
- Date: 2026-12-03
- Builds on:
  - [PHASE_3_DESIGN.md §D](PHASE_3_DESIGN.md) (ADR-0022 draft; Q1, Q7, Q8, Q9; risks T1, T8, T10, T11);
  - Slice 3.0 (B1/B1b);
  - Slice 3.1 (ADR-0019, idempotency v2);
  - Slice 3.2 (ADR-0021, state sync and the `dk:sync` token bucket).
- Scope:
  - **A.** Storage-failure handling on the connection lifecycle paths: admission, handshake, close, error, reconciliation, alarm.
  - **B.** Opt-in session recovery: a reconnect grace period, a resume token presented in an in-band handshake, explicit leave, and session-scoped authorization.
  - **Out of scope:** application-defined alarms, the general rate limiter (Phase 4), validate timeouts in general (T8 outside the replacement case), and production verification.

Everything marked "verified" below was verified **locally** (workerd + SQLite under Vitest) unless it says otherwise. Cloudflare documentation facts were read on 2026-12-03 from the pages cited in §11. **Nothing in this document is verified on real Cloudflare.**

### Decisions taken in review

| Question | Decision                                                                                                                                                                                      | Where     |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| Q-1      | `reconnectGraceMs` defaults to **0**. Recovery is opt-in; with 0, admission is exactly today's (single step, no handshake). D11 still applies (§7.7).                                         | D6        |
| Q-2      | Schema v2 → v3 **approved**; existing data must be preserved.                                                                                                                                 | D5, D24   |
| Q-3      | **Q8 kept.** A new connection never waits for the old connection's in-flight request.                                                                                                         | D11       |
| Q-4      | `acceptWebSocket` runs **before** any participant transaction.                                                                                                                                | D4        |
| Q-5      | `dk:leave` is **in** Slice 3.3.                                                                                                                                                               | D8, §7.6  |
| Q-6      | Maximum `reconnectGraceMs` is 1 h; the `≤ requestIdRetentionMs` rule stays.                                                                                                                   | D12       |
| Q-7      | The SDK-owned `alarm()` is protected **in code**.                                                                                                                                             | D21       |
| Q-8      | **Token-less supersede is allowed, for Worker-authenticated participants only.**                                                                                                              | D16, §3.6 |
| Q-9      | **`RESUME_REJECTED`** is a separate, new error code.                                                                                                                                          | D19       |
| Q-10     | **The token travels in the first in-band message (`dk:hello`)**, never in headers, subprotocols or URLs.                                                                                      | D18, §3.5 |
| Q-11     | **Strict single use** is kept.                                                                                                                                                                | D17, §3.6 |
| Q-12     | PHASE_3 **Q9 is amended** to match ADR-0022 (recorded when the implementation updates DECISIONS / PHASE_3_DESIGN).                                                                            | D25       |
| Q-13     | **Option B:** the application sends `dk:hello` and stores the token itself; DurableKit ships a browser-safe protocol API (`durablekit/protocol`), not a client connection SDK, in this slice. | D29, §3.7 |

Each decision's reason, alternatives and trade-offs are in §13.

### Changes in revision 4

- **Client ownership of the handshake (Q-13, D29):** option B is chosen and specified: public `dk:hello` type, frame builder, welcome token accessor, send-before-welcome rules, `connectToRoom` compatibility (§3.7). The changed-file list and public API are restated accordingly (§3.1, §14). `src/worker/room-client.ts` is the **Worker-side** helper; it forwards the upgrade and never sees frames, so it stays unchanged under either option.
- **Pending accounting (D30):** the pending count is derived from live attachments, never kept as a counter, so it cannot be double-reserved or leak; timeout vs `dk:hello` is decided by frame arrival time (§3.5).
- **Rotation then welcome failure (D31):** one rule for every admission path, with exact `rejoin` / `resumed` values (§3.8).
- In grace-0 rooms `dk:hello` is now a known type answered with `INVALID_MESSAGE` (`handshake-not-enabled`) instead of `UNKNOWN_MESSAGE_TYPE`, so a misconfigured client gets a specific signal.
- Tests P1–P12 (pending concurrency) and W1–W9 (welcome failure on every path) added (§10).

### Changes in revision 3

- **Q-10:** `Sec-WebSocket-Protocol` is removed as a token transport. Grace-enabled rooms use a two-phase admission: the upgrade is accepted into a **pending** state, and the first frame, `dk:hello`, carries the optional token (§3.5, D18, D26).
- **Token loss** is specified, and a "new session" is separated from "reset of `participant.data` and game state": supersede keeps the seat, the stored data and the room state (§3.6, D16, D27).
- **Alarm and repair:** override detection, `onError` failure, DB-derived repair after the memory hint is lost, and the `setAlarm` retry policy (§6.3–§6.5, D20, D21, D28).
- **Q-8 to Q-12** are decided (table above, §13).
- The `onLeave` reason `"replaced"` from revision 2 is **dropped**: supersede no longer runs `onLeave` (D27).
- The Worker API (`connectToRoom`) is **unchanged**; `readResumeToken` and the subprotocol constants of revision 2 are removed.

---

## 1. Current behaviour and limits

### 1.1 Identity model today

| Concept     | Identity                                                           | Stored                                                                                              | Lifetime                                                     |
| ----------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Participant | `participantId`, set by the application's Worker (ADR-0017)        | `_dk_participants (participant_id, connection_id, joined_at, data)`                                 | From join until the socket closes, errors, or is found stale |
| Connection  | `connectionId` (random UUID per admitted socket)                   | socket attachment `{ v, roomId, participantId, connectionId }` and `_dk_participants.connection_id` | One WebSocket                                                |
| Session     | **Not a separate concept.** The participant row is the membership. | —                                                                                                   | Ends on the first disconnect                                 |

- **Authentication:** the application's Worker authenticates every connection and calls `connectToRoom`, which overwrites the internal identity header (ADR-0017). The identity header holds `{ id, data }`, at most `MAX_JSON_BYTES` = 4 096 bytes of JSON. The room trusts only that header and the attachment it writes.
- **Current-connection rule (Q8):** `#checkActive` requires the room to be open **and** `_dk_participants.connection_id = attachment.connectionId`. It runs before queueing work, while claiming the request id, and **inside** the transaction.
- **Replacement today:** a new connection the Worker authenticates as `P` replaces `P`'s connection (latest wins, 4001 to the old socket, `onJoin({ rejoin: true })`). Admission upserts the row: `connection_id` and `data` are overwritten; `joined_at` is kept.
- **`onError`:** every report goes through `#report`, which calls `onError` inside `try/catch` and ignores its exceptions.

### 1.2 Lifecycle paths and their storage calls (as implemented)

| Path                                | Storage calls                                                                                                  | Guarded?                                                                                           |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Constructor                         | `openRoomStore` (check + migrations), `#reconcileParticipants`                                                 | **Yes.** A failed open sets `#store = null`; every entry point then answers `STORAGE_UNAVAILABLE`. |
| `fetch` (admission)                 | `getRoom`, `#reconcileParticipants`, `getParticipant`, `countParticipants`, `#mutate` (join)                   | **Partly.** Only `#mutate` is guarded.                                                             |
| `fetch` after the join commit       | `acceptWebSocket`, `serializeAttachment`, close the replaced socket, welcome, `#flush`                         | Sends and closes are guarded; accept and attachment are not.                                       |
| `webSocketClose` / `webSocketError` | `#handleDisconnect` → `getParticipant` → `#leave` (`#mutate`, then a fallback `deleteParticipant` transaction) | **No.**                                                                                            |
| `#reconcileParticipants`            | `getRoom`, `listParticipants`, `#leave` per stale row                                                          | Only from the constructor.                                                                         |
| Message queue                       | everything                                                                                                     | **Yes** (Slice 3.0 B1b).                                                                           |

Migrations (`room-store.ts`): an ordered list; each version step runs in **one** `transactionSync` together with the `_dk_schema.version` update. A failing step returns `{ ok: false }`; the object answers `STORAGE_UNAVAILABLE`, and the next constructor run retries.

### 1.3 What a failure does today (evidence)

| #   | Finding                                                                                                                                                                                                   | Evidence                                                              |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| F1  | **An exception in `fetch` reaches the Worker as a rejected `stub.fetch`, not as a close code.** `connectToRoom` has no `try/catch`; the browser sees a failed upgrade without a status.                   | `src/worker/room-client.ts` `connectToRoom`; `room-object.ts` `fetch` |
| F2  | **A failing `#leave` can throw out of `webSocketClose` / `webSocketError`.** The fallback delete is unguarded; the row keeps pointing at a closed connection.                                             | `#leave`, `#handleDisconnect`                                         |
| F3  | **A stale row heals only lazily** (next admission or constructor run).                                                                                                                                    | `#reconcileParticipants` call sites                                   |
| F4  | **Reconciliation during admission can fail the join.**                                                                                                                                                    | `fetch`                                                               |
| F5  | **A post-commit failure in admission leaves an orphan row.** Not observed in practice; a robustness gap.                                                                                                  | `fetch` order                                                         |
| F6  | **Rejected upgrades use a non-hibernatable socket** (`server.accept()`), which may pin the instance (T10, unmeasured).                                                                                    | `#rejectUpgrade`                                                      |
| F7  | **No session recovery.** Any disconnect is a full leave; a reconnect a second later can lose its seat.                                                                                                    | `#handleDisconnect` → `#leave`                                        |
| F8  | **A retry on a new connection can wait without bound** on the claim of a replaced connection (T8).                                                                                                        | `#processRequest` claim loop                                          |
| F9  | **An in-flight request on a dropped connection never commits** (Q8). The PHASE_3 test item "in-flight request commits across the drop" contradicts Q8 and is withdrawn (Q-3).                             | `#execute`; PHASE_3_DESIGN §6 item 5                                  |
| F10 | **Nothing but the Worker's identity identifies a session.** A design keyed only on `participantId` cannot tell "the same client coming back" from "another client authenticated as the same participant". | `fetch`: `rejoin = previous !== null`                                 |

Already correct and kept (with tests): late messages from a replaced connection are refused (`FORBIDDEN`); the old connection's cleanup cannot delete the new row; no duplicate participants; retries after a failed transaction are consistent (B1, ADR-0020).

### 1.4 Platform facts this design relies on (Cloudflare docs and web standards, read 2026-12-03)

| Fact                                                                                                                                                                                     | Source                    | Verified locally?   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------- |
| `transactionSync`: if the callback throws, the transaction rolls back.                                                                                                                   | SQLite storage API        | yes (B1 tests)      |
| A failed write "will reset the Object": documented for `put()` / `delete()`, **not** for `sql.exec` / `transactionSync`.                                                                 | SQLite storage API        | no                  |
| Uncaught exceptions propagate to the caller; whether the object resets after one in `webSocketClose` / `webSocketError` is not documented.                                               | Error handling            | no                  |
| **One alarm per object**; `setAlarm` **overrides**; at-least-once; up to about a minute late; an uncaught exception in `alarm()` is retried with backoff from 2 s, up to 6 times.        | Alarms API                | no                  |
| `setAlarm` / `getAlarm` / `deleteAlarm` are asynchronous storage operations.                                                                                                             | Alarms API                | no                  |
| The constructor runs before `alarm()` when an alarm wakes an evicted object.                                                                                                             | Alarms API                | no                  |
| WebSocket attachments: at most 16 384 bytes; they survive hibernation.                                                                                                                   | WebSockets best practices | size: —             |
| A hibernatable socket can receive frames only after `acceptWebSocket`; frames arrive through `webSocketMessage`, possibly in a new instance after hibernation.                           | WebSocket Hibernation API | yes (Phase 1 spike) |
| A Worker that returns the Durable Object's 101 response **does not see** later WebSocket frames; in-band data can only be checked inside the Durable Object.                             | Workers WebSockets        | yes (architecture)  |
| Pending `setTimeout` timers are documented as preventing hibernation; whether a timer survives an eviction is **not** documented (it does not: memory is lost).                          | WebSockets best practices | no                  |
| `crypto.getRandomValues` is synchronous; `crypto.subtle.digest` is asynchronous; `crypto.subtle.timingSafeEqual` exists in Workers.                                                      | Workers Web Crypto        | no                  |
| **Browser WebSocket API:** the constructor takes only a URL and subprotocols. Scripts cannot set other headers (no `Authorization`). Cookies for the target host are sent automatically. | WHATWG WebSockets         | n/a                 |
| URLs (including query strings) appear in access logs, proxies and `Referer`-like telemetry; subprotocol values are request headers and may be logged by intermediaries.                  | general                   | n/a                 |

---

## 2. Problems to solve

| #   | Problem                                                                                                                  | Addressed by      |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| P1  | Storage errors on lifecycle paths escape as uncaught exceptions (F1, F2, F4).                                            | D2, D3            |
| P2  | Orphan rows after a post-commit failure (F5); pinning reject sockets (F6).                                               | D4                |
| P3  | A transient drop costs the seat (F7).                                                                                    | D5–D10 (opt-in)   |
| P4  | Recovery must prove it is **the same client session**, with a credential that is not sent where it can leak (F10, Q-10). | D15–D19, D26      |
| P5  | Losing the credential must not wipe the participant's data or the game state.                                            | D16, D27          |
| P6  | A retry after replacement can block the new connection's queue (F8).                                                     | D11               |
| P7  | Expiry, repair and handshake deadlines share **one** alarm slot; the repair hint is memory-only.                         | D20, D21, D28     |
| P8  | close, error, reconcile and alarm can observe one disconnect several times; expiry and reconnect can race.               | D22, D23          |
| P9  | Session lifetime vs idempotency retention; compatibility with Slices 3.1 and 3.2.                                        | D12, D13, D14, §9 |

---

## 3. Proposed API and internal data structures

### 3.1 Public API (additive, experimental)

```ts
defineRoom<State, Data, Env, View>({
  // New. Default 0 = today's behaviour: single-phase admission, no tokens, no handshake.
  reconnectGraceMs: 30_000, // integer 0 – 3_600_000, and ≤ requestIdRetentionMs (D12)
  onJoin: (ctx) => {
    // ctx.rejoin:  this participant already had a row (seat) before this admission
    // ctx.resumed: the client proved continuity with a valid resume token (grace > 0 only)
    if (ctx.rejoin && !ctx.resumed && requireSameDevice) {
      throw new RoomError("FORBIDDEN"); // optional app policy: refuse token-less takeover
    }
  },
  onDisconnect: (ctx) => {
    // New, grace > 0 only. Seat and state are kept.
    ctx.state.players[ctx.participant.id].online = false;
  },
  onLeave: (ctx) => {
    // reason: "left" | "expired" | "disconnected" | "stale"   (D9)
  },
});

// Worker side: unchanged.
return connectToRoom(env.GAME, roomId, request, { id: user.id, data: user.profile });
```

```jsonc
// Client, grace-enabled rooms only: first frame after the socket opens
{ "v": 1, "type": "dk:hello", "payload": { "resumeToken": "<43 chars>" } } // or payload {} / null
```

| Type / field                                                          | Change                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RoomOptions.reconnectGraceMs`                                        | new, default `0`                                                                                                                                                                                                                                                                             |
| `RoomOptions.onDisconnect`                                            | new: `(ctx: DisconnectContext) => SyncResult`; `cause: "closed" \| "error" \| "stale"`                                                                                                                                                                                                       |
| `JoinContext.resumed: boolean`                                        | new; always `false` when grace is 0                                                                                                                                                                                                                                                          |
| `LeaveContext.reason`                                                 | union widened with `"left"`, `"expired"` (D9)                                                                                                                                                                                                                                                |
| `Participant.connected`, `Participant.disconnectedAt`                 | new fields                                                                                                                                                                                                                                                                                   |
| `RoomInfo.connectedCount`, `RoomInfo.pendingCount`                    | new (`participantCount` keeps counting seats)                                                                                                                                                                                                                                                |
| `ErrorInfo.phase`                                                     | gains `"handshake"`, `"disconnect"`, `"alarm"`, `"leave"`                                                                                                                                                                                                                                    |
| Protocol: `dk:hello` (client → room)                                  | new handshake frame, grace-enabled rooms only (D18)                                                                                                                                                                                                                                          |
| Protocol: `dk:welcome.resume`                                         | new optional `{ token: string, graceMs: number }`, grace > 0 only (D15)                                                                                                                                                                                                                      |
| Protocol: `dk:welcome.resumed`                                        | new boolean                                                                                                                                                                                                                                                                                  |
| Protocol: `dk:leave` (client → room)                                  | new system request (D8)                                                                                                                                                                                                                                                                      |
| Error code `RESUME_REJECTED`                                          | **new**: HTTP 401, close 4401, reason `RESUME_REJECTED` (D19)                                                                                                                                                                                                                                |
| `RATE_LIMITED` `details.reason: "handshake-pending-limit"`            | new reason under an existing code (D26)                                                                                                                                                                                                                                                      |
| Close **1008** with reason `HANDSHAKE_REQUIRED` / `HANDSHAKE_TIMEOUT` | standard close code for pre-authentication protocol violations; **not** error codes (like 1009) (D26)                                                                                                                                                                                        |
| Durable Object `alarm()`                                              | implemented and protected by the SDK (D20, D21)                                                                                                                                                                                                                                              |
| `connectToRoom`                                                       | **unchanged** (Worker-side; never sees frames)                                                                                                                                                                                                                                               |
| `durablekit/protocol` exports                                         | new: `HELLO_MESSAGE_TYPE`, `LEAVE_MESSAGE_TYPE`, `HelloPayload`, `ResumeInfo`, `RESUME_TOKEN_PATTERN`, `MAX_HELLO_BYTES`, `HELLO_TIMEOUT_MS`, `HANDSHAKE_CLOSE_REASONS`, `encodeHello()`, `encodeLeave()`, `readResumeInfo()`; `WelcomePayload` gains optional `resume` and `resumed` (§3.7) |
| Browser connection SDK (`durablekit/client`)                          | **not** in this slice (D29)                                                                                                                                                                                                                                                                  |

### 3.2 Storage schema v3 (D5, D24)

```sql
-- migration 2 → 3: one transactionSync together with the version update
ALTER TABLE _dk_participants ADD COLUMN status TEXT NOT NULL DEFAULT 'connected'
  CHECK (status IN ('connected', 'disconnected'));
ALTER TABLE _dk_participants ADD COLUMN disconnected_at INTEGER;     -- NULL while connected
ALTER TABLE _dk_participants ADD COLUMN expires_at INTEGER;          -- NULL while connected
ALTER TABLE _dk_participants ADD COLUMN resume_token_hash BLOB;      -- SHA-256; NULL when grace is 0
CREATE INDEX _dk_participants_expiry ON _dk_participants (status, expires_at);
```

- `connection_id` stays `NOT NULL`; while disconnected it keeps the **last** connection id, the fence for that connection's events (D22).
- `expires_at` is written once, at the disconnect transition; a redeploy that changes `reconnectGraceMs` does not move existing deadlines.
- Existing rows become `connected` without a token; the constructor's reconciliation handles rows without a live socket.
- `_dk_participants` is `STRICT`; the new column types are valid; the `NOT NULL` column has a non-null default, as SQLite requires for `ADD COLUMN`.
- `STORAGE_SCHEMA_VERSION` 2 → 3; older code refuses a v3 database (ADR-0016).
- **Pending connections write nothing to SQLite** (D26).

### 3.3 Socket attachment v2

```ts
type Attachment =
  | { v: 2; phase: "pending"; roomId; participantId; connectionId; dataJson; helloDeadline: number }
  | { v: 2; phase: "active"; roomId; participantId; connectionId };
```

- The pending attachment holds the Worker-authenticated identity (`dataJson` ≤ 4 096 bytes, so the attachment stays far below 16 384 bytes). It survives hibernation, so the handshake does not depend on memory.
- v1 attachments (written by the previous code) are read as `phase: "active"`.

### 3.4 In-memory structures

| Structure                              | Change                                                                                                   |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `#inFlight`                            | `InFlightClaim` gains `connectionId` and a unique `token`; `release()` deletes only its own entry (D11). |
| `#alarmChain: Promise<void>`           | serializes alarm recomputation (D20).                                                                    |
| `#repairAt: number \| null`            | earliest wanted repair run; an optimization only, re-derivable from SQLite + live sockets (D28).         |
| `#alarmRetry: { attempts, timer }`     | `setAlarm` retry state (D28).                                                                            |
| `#handshakeTimers: Map<connId, timer>` | one `setTimeout` per pending socket; a backstop only (D26).                                              |
| `#chains`, `#syncRate`                 | unchanged                                                                                                |

### 3.5 Handshake: resume token in the first message (Q-10, D18, D26)

**Why in-band.** The browser WebSocket API cannot set an `Authorization` header. The two header-like channels it has are both unsuitable for a bearer token: URLs (query strings) end up in access logs, and `Sec-WebSocket-Protocol` values are request headers that intermediaries may log and that the server must echo correctly or the browser fails the connection. Cookies belong to the application, are sent to every request on the host, and do not identify one tab's session. The Worker never sees frames after the 101 response, so an in-band token can only be verified **inside the Durable Object**, which is also where its hash is stored. An in-band frame travels only inside the TLS-protected WebSocket stream.

**Two-phase admission (grace > 0).** With `reconnectGraceMs: 0` admission stays single-phase and unchanged (D4 order), and a `dk:hello` sent there is answered with `INVALID_MESSAGE` (`details.reason: "handshake-not-enabled"`) and changes nothing.

```text
client ── upgrade ──▶ Worker (authenticates; connectToRoom sets identity header)
                    ──▶ Durable Object fetch:
                          checks without writes (identity header, room open, pending limit)
                          acceptWebSocket(server), attachment {phase: "pending", identity, helloDeadline}
                          ◀── 101 ──  (no dk:welcome yet; no participant row touched)
client ── dk:hello {resumeToken?} ──▶ webSocketMessage (pending socket)
                          hash presented token and a new token   (async, no storage)
                          synchronous decision + one transaction  (D16)
                          success: attachment {phase: "active"}; dk:welcome {resume, resumed, …}
                          failure: error frame, then close (table below)
```

**Pending-state policy.**

| Policy                                       | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What a pending connection is                 | An accepted hibernatable socket with a `pending` attachment. It holds **no seat**, has **no participant row change**, receives **no** `dk:state`, events or welcome, and is **not** a recipient of anything except its own handshake reply.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| No participant changes before auth           | Until a `dk:hello` is accepted, nothing is written to SQLite on behalf of this connection: no row, no data overwrite, no token rotation, no ledger row, no hook. An existing session of the same participant (connected or disconnected) is **untouched** while another connection is pending.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Handshake timeout                            | `HELLO_TIMEOUT_MS = 10 000` (constant, not an option). Enforced three ways, any of which suffices: (1) a `setTimeout` per pending socket; (2) `helloDeadline` in the attachment, checked on every frame and in the constructor after a restart; (3) the earliest `helloDeadline` of live pending sockets is part of the alarm's `wanted` time (D20). On expiry: close **1008 `HANDSHAKE_TIMEOUT`**. Every enforcement path first checks that the socket is still `pending` and not already deciding, so a timer that fires after a decision started, succeeded or failed is a no-op.                                                                                                                                    |
| Timeout vs `dk:hello` (D30)                  | Decided by **arrival time**: the `webSocketMessage` handler compares `Date.now()` with `helloDeadline` synchronously, **before** any `await`. Arrival before the deadline → the socket is marked deciding (in memory, same synchronous step) and the decision runs to completion even if hashing crosses the deadline; timers and the alarm skip deciding sockets. Arrival at or after the deadline → close 1008 `HANDSHAKE_TIMEOUT`, the frame is not parsed further, nothing is written. Handlers run one at a time, so exactly one of "decision" and "timeout" wins.                                                                                                                                                 |
| Pending accounting (D30)                     | There is **no counter**. "Pending" means "a live socket whose attachment says `phase: "pending"`", computed from `ctx.getWebSockets()` when needed. Reservation = writing the pending attachment in the synchronous upgrade step; release = the attachment becoming `active` (success) or the socket closing (failure, timeout, client close). A socket can only be counted while it exists and is pending, so double reservation and leaked reservations are impossible by construction, and release happens exactly once because each socket leaves the pending phase once. The only per-socket memory is the timer and the "deciding" mark, both keyed by connection id and cleared idempotently on every exit path. |
| Messages allowed before auth                 | **Only** `dk:hello`. The first frame must be a text frame of at most **1 024 bytes** that parses as a `dk:hello` envelope. Anything else (application types, `dk:sync`, `dk:leave`, binary, oversized, unparsable) closes the socket with **1008 `HANDSHAKE_REQUIRED`** without being processed: no handler, no ledger, no in-flight claim, no `dk:sync` token.                                                                                                                                                                                                                                                                                                                                                         |
| Frames after `dk:hello`, before the decision | The decision awaits hashing, so later frames can arrive meanwhile. They are queued on the connection's FIFO chain behind the handshake and processed **after** a successful decision, with the normal `#checkActive`. If the handshake fails, they are dropped with the socket.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Duplicate `dk:hello`                         | Only the first `dk:hello` of a socket is a handshake. A second one (queued behind the first, or sent after admission) is answered with `INVALID_MESSAGE` (`details.reason: "handshake-complete"`) and changes nothing. On a pending socket that is already deciding, it is queued behind the decision and answered the same way.                                                                                                                                                                                                                                                                                                                                                                                        |
| Pending limit                                | At most `MAX_PENDING_CONNECTIONS = 64` pending sockets per room, counted from live `pending` attachments at upgrade time. Above that, the upgrade is rejected with close **4429 `RATE_LIMITED`** (`details.reason: "handshake-pending-limit"`) through a hibernatable socket (D4). Admission is synchronous, so the count is race-free.                                                                                                                                                                                                                                                                                                                                                                                 |
| Authentication failure                       | Invalid, expired, reused or foreign token → error frame `RESUME_REJECTED`, then close **4401** (reason `RESUME_REJECTED`). The same frame and code for every cause (no oracle). The client must open a **new** connection (with no token, see §3.6); a second attempt on the same socket is not offered.                                                                                                                                                                                                                                                                                                                                                                                                                |
| Other admission failures at hello            | Room closed → 4410; room full (new participant) → 4409; `onJoin` throws → its code; storage error → 4500 `INTERNAL_ERROR`. In every case the error frame precedes the close, and nothing was written (the decision is one transaction).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Storage error during the decision            | The transaction rolls back: the previous session, its token hash and its deadline are unchanged; the client may reconnect and present **the same token** again (it was not rotated). Reported with `phase: "handshake"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Pending socket closes / errors               | No storage access, no hook; its timer is cleared. If it closes **while** its decision is awaiting the hash, the decision re-checks (synchronously, before any write) that the socket is still open and still `pending`, and aborts without writing.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Room closes while pending                    | `closeRoom` closes every socket, pending ones included, with 4410.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Restart while pending                        | Hibernation: the attachment survives; the handshake continues normally (the `setTimeout` is gone, but (2) and (3) above still enforce the deadline). Reset / deploy: sockets are dropped; nothing was written, nothing to clean.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `dk:sync` rate limit, ledger                 | Not touched before auth.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

**Why not the alternatives.**

| Transport                                | Rejected because                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Query string                             | logged by edges, proxies and the application's own request logging; visible in browser history and dev tools.                                             |
| `Sec-WebSocket-Protocol` (revision 2)    | a header that intermediaries may log; overloads protocol negotiation; the selected protocol must be echoed or browsers fail the connection (review Q-10). |
| Cookie                                   | application-owned, shared by all tabs, sent with every request on the host; not a per-session credential.                                                 |
| `connectToRoom` option set by the Worker | the Worker would still need to get the token from the browser through one of the channels above.                                                          |

**Costs of the in-band handshake (accepted).** One extra round trip before `dk:welcome` in grace-enabled rooms; up to 64 pending sockets and 10 s per socket of Durable Object wall time (timers prevent hibernation); a new client-side obligation (send `dk:hello` first) that grace-0 rooms do not have.

### 3.6 Resume token, loss, and state preservation (D15–D17, D27)

**Credential.** 32 bytes from `crypto.getRandomValues`, base64url (43 characters), opaque. Bound to a participant and a room **by where its hash is stored**: that participant's row in that room's Durable Object. Only `SHA-256(token)` is stored (`resume_token_hash`); a plain hash is sufficient because the token is 256 random bits, not a password.

**Issuance.** Grace > 0 only. Every successful handshake decision (new join, recovery, supersede) stores the hash of a fresh token in the same transaction and sends the plaintext once, in `dk:welcome.resume`, to that socket only. The token never appears in `onError`, `onMetrics`, other participants' frames, `RoomInfo`, logs or close reasons.

**Verification (at `dk:hello`).**

1. Hash the presented token and the next token (async, no storage).
2. Synchronously: re-check the socket is open and pending; lazy-expire due rows (D23).
3. Read the row of the **Worker-authenticated** participant (from the attachment). Recovery requires: room open; row exists; `resume_token_hash` not NULL; `timingSafeEqual(stored, presentedHash)`; `status = 'connected'`, or `status = 'disconnected' AND expires_at > now`.
4. Commit: rotate the hash, `status = 'connected'`, new `connection_id`, clear `disconnected_at` / `expires_at`, `onJoin({ rejoin: true, resumed: true })`.

A foreign participant's token compares against the authenticated participant's own hash and fails; there is no lookup by token.

**Outcomes of a `dk:hello` (D16, Q-8):**

| Presented token                      | Existing row for `P`  | Outcome                                                                                                                                                              |
| ------------------------------------ | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| valid                                | connected or in grace | **recovery**: `resumed: true`, `rejoin: true`; old socket (if any) 4001; token rotated                                                                               |
| none                                 | none (or expired)     | **new join**: capacity check; `rejoin: false`, `resumed: false`                                                                                                      |
| none                                 | connected or in grace | **supersede** (Worker-authenticated only): `rejoin: true`, `resumed: false`; old socket (if any) 4001; token rotated; **row, seat, data policy and room state kept** |
| invalid / reused / foreign / expired | any                   | **`RESUME_REJECTED`** (4401); nothing changes                                                                                                                        |

**New session ≠ reset (D27).** The SDK never resets `participant.data` or room state because a session changed:

| Event                  | Seat  | `joined_at` | `participant.data`                                                        | Room state              | Hooks                                                         |
| ---------------------- | ----- | ----------- | ------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------- |
| Recovery               | kept  | kept        | replaced by the Worker's current identity data (as every admission today) | untouched by the SDK    | `onJoin({ rejoin: true, resumed: true })`                     |
| Supersede (token lost) | kept  | kept        | same as recovery                                                          | untouched by the SDK    | `onJoin({ rejoin: true, resumed: false })` — **no `onLeave`** |
| Expiry / `dk:leave`    | freed | —           | row deleted                                                               | whatever `onLeave` does | `onLeave("expired" \| "left")`                                |
| New join after expiry  | taken | new         | from the Worker                                                           | whatever `onJoin` does  | `onJoin({ rejoin: false })`                                   |

Only `onLeave` ends a membership, and it runs only for expiry, `dk:leave`, and the grace-0 reasons. Applications that clean up per-player state in `onLeave` therefore do **not** lose it when a token is lost. Applications that want to refuse token-less takeovers throw in `onJoin` when `rejoin && !resumed` (an explicit app policy, not an SDK default).

**Token-loss scenarios.**

| Scenario                                                                               | Server state                                                        | What the client sees and does                                                                                                  | Data / state           |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| L1 Rotation committed, welcome not delivered (drop right after commit)                 | row `connected` with the new hash; socket gone → disconnect → grace | holds only the old token → `RESUME_REJECTED` → reconnects with `dk:hello {}` → supersede                                       | kept                   |
| L2 Welcome delivered, client failed to persist the token (storage quota, private mode) | as normal                                                           | after the next drop: `dk:hello {}` → supersede                                                                                 | kept                   |
| L3 Client lost the token while disconnected (tab reload with memory-only storage)      | `disconnected`, in grace                                            | `dk:hello {}` → supersede                                                                                                      | kept                   |
| L4 Token lost and grace expired                                                        | row deleted by expiry (`onLeave("expired")`)                        | `dk:hello {}` → new join                                                                                                       | whatever `onLeave` did |
| L5 Storage error during the rotating transaction                                       | rolled back: old hash still valid                                   | 4500; reconnect with the **same** token → recovery                                                                             | kept                   |
| L6 Two tabs of the same user, one token                                                | first hello rotates                                                 | the other tab gets `RESUME_REJECTED` → `dk:hello {}` → supersede, which closes the first tab with 4001 (latest wins, as today) | kept                   |

Client-side handling (storage timing, failures, retry rules) is specified in §3.7; the welcome-failure rule for every admission path is in §3.8.

**Expiry and revocation.** A token is valid only while its row is `connected`, or `disconnected` with `expires_at > now`; it has no separate TTL. Revoked by rotation, `dk:leave`, expiry, supersede (new hash) and room close. With grace 0, no token exists.

**Threats.**

| Threat                                                       | Mitigation / status                                                                                                                                                                                                                          |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token copied from logs, URLs, headers                        | never placed there (D18)                                                                                                                                                                                                                     |
| Old token replayed                                           | single use (D17)                                                                                                                                                                                                                             |
| Two connections race with one token                          | decisions are synchronous; the first rotates                                                                                                                                                                                                 |
| Token of another participant                                 | compared against the authenticated participant's own hash only                                                                                                                                                                               |
| Guessing                                                     | 256-bit; one comparison per authenticated connection; pending limit                                                                                                                                                                          |
| Attacker who can authenticate as `P` at the Worker           | **not defended by the token** (non-goal). Q-8 lets them supersede, exactly as replacement allows today. The token distinguishes continuity (`resumed`), it does not gate the seat or state. Apps may forbid token-less takeover in `onJoin`. |
| Token stolen from a live client                              | mitigated only by single use: thief and owner race; the loser gets `RESUME_REJECTED` and supersedes the winner                                                                                                                               |
| Cross-site WebSocket hijacking (cookie-authenticated Worker) | the Worker's `Origin` check is the application's job; the token is not readable cross-site and is never sent automatically                                                                                                                   |

### 3.7 Who sends `dk:hello`: option B, application-driven (Q-13, D29)

**Decision: B.** The application's client code sends `dk:hello` and stores the token. DurableKit provides the wire contract and pure, I/O-free helpers in the browser-safe `durablekit/protocol` entry point. It does **not** ship a client connection SDK in Slice 3.3.

**Why B.**

- The repository has **no client connection code** today. `package.json` exports `.` (Worker/Durable Object runtime) and `./protocol` (types and constants "safe to use from browser or other client code"). `src/worker/room-client.ts` is the **Worker-side** helper (`connectToRoom`, `createRoom`, …): it forwards the HTTP upgrade and returns the 101 response, and never sees a WebSocket frame. Neither option changes it.
- Option A means a new public module (`durablekit/client`: socket lifecycle, reconnect loop with back-off, storage adapters, tab coordination, event dispatch). That is a public API comparable in size to this whole slice and belongs with the Phase 5 "minimal browser example" in IMPLEMENTATION_PLAN.
- B is forward-compatible with A: a later client SDK is a consumer of the same frames and helpers, with no protocol change.
- Trade-off: every application with `reconnectGraceMs > 0` writes ~20 lines of handshake code, and mistakes are possible. They surface as specific close codes (1008 `HANDSHAKE_*`, 4401), and the server enforces every safety rule regardless of client behaviour.

**Public protocol API (additive, `durablekit/protocol`, also re-exported from `durablekit`).**

```ts
export const HELLO_MESSAGE_TYPE = "dk:hello";
export const LEAVE_MESSAGE_TYPE = "dk:leave";
export const RESUME_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // base64url, 32 bytes
export const MAX_HELLO_BYTES = 1024;
export const HELLO_TIMEOUT_MS = 10_000;
export const HANDSHAKE_CLOSE_REASONS = {
  required: "HANDSHAKE_REQUIRED",
  timeout: "HANDSHAKE_TIMEOUT",
} as const; // close code 1008

export interface HelloPayload {
  readonly resumeToken?: string;
}
export interface ResumeInfo {
  readonly token: string;
  readonly graceMs: number;
}
export interface WelcomePayload<View = unknown> {
  // …existing fields unchanged…
  readonly resume?: ResumeInfo; // present only in grace-enabled rooms
  readonly resumed?: boolean; // true only after a verified token
}

/** Builds the handshake frame. Throws TypeError for a token not matching RESUME_TOKEN_PATTERN. */
export function encodeHello(resumeToken?: string | null): string;
/** Builds a dk:leave request frame with the given request id. */
export function encodeLeave(requestId: string): string;
/** Returns welcome.resume when present and well-formed, else null. */
export function readResumeInfo(welcome: WelcomePayload): ResumeInfo | null;
```

Wire format: `{"v":1,"type":"dk:hello","payload":{"resumeToken":"…"}}` or `{"v":1,"type":"dk:hello","payload":{}}`. `dk:hello` has no request `id` (it is a handshake, not a request; an `id`, if present, is ignored). It never gets a response frame: success is `dk:welcome`, failure is an error frame followed by a close.

**Client flow (normative; documented in PROTOCOL.md during implementation).**

| Step                | Client                                                                                                                                                                                                       | Server                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| 1. Connect          | `new WebSocket(appUrl)`; the app's Worker authenticates and calls `connectToRoom` (unchanged)                                                                                                                | accept as `pending`                                                              |
| 2. Hello            | on `open`, **first frame**: `ws.send(encodeHello(storedToken ?? null))`                                                                                                                                      | decision (§3.6)                                                                  |
| 3. Wait             | send **nothing else** until `dk:welcome`                                                                                                                                                                     | non-hello first frame → 1008; frames after the hello are held until the decision |
| 4. Store            | on `dk:welcome`: `const r = readResumeInfo(welcome)`; if `r`, **overwrite** the stored token with `r.token` immediately, before handling any other frame. If the write fails, keep it in memory and continue | old token already invalid (rotated in the deciding transaction)                  |
| 5a. Rejected        | close 4401 `RESUME_REJECTED`: delete the stored token; reconnect **once** with `encodeHello(null)`                                                                                                           | tokenless supersede or new join                                                  |
| 5b. Replaced        | close 4001 `SESSION_REPLACED`: another tab or device took over; **do not** reconnect automatically (prevents two tabs superseding each other in a loop)                                                      | —                                                                                |
| 5c. Handshake error | 1008 `HANDSHAKE_*`: client bug or very slow client; back off, do not loop                                                                                                                                    | —                                                                                |
| 5d. Other drops     | reconnect with back-off, presenting the stored token                                                                                                                                                         | recovery within grace                                                            |
| 6. Leave            | `ws.send(encodeLeave(id))`; on close 1000 delete the stored token                                                                                                                                            | `onLeave("left")`                                                                |

**Token storage** is the application's choice (that is what "the app can replace the storage" means under B: there is no SDK store to replace).

| Storage          | Resume after reload | Shared across tabs | Recommendation                                           |
| ---------------- | ------------------- | ------------------ | -------------------------------------------------------- |
| memory           | no                  | no                 | always (primary copy)                                    |
| `sessionStorage` | yes (same tab)      | no                 | recommended mirror when reloads should resume            |
| `localStorage`   | yes                 | **yes**            | not recommended: tabs race for one single-use token (L6) |
| cookie, URL      | —                   | —                  | never (sent automatically / logged)                      |

**Preventing normal messages before authentication.** The SDK cannot stop an application from calling `ws.send`, so protection is on the server: (1) a non-hello first frame closes the socket with 1008 without being processed; (2) frames that follow a valid hello are held on the connection's FIFO chain and run only after a **successful** decision, through the normal `#checkActive`; on failure they are dropped with the socket. Nothing a client sends is ever executed before authentication. The test client helper (`tests/room/client.ts`) gets a `hello()` step and waits for the welcome, so tests model correct clients and separate tests send frames out of order on purpose.

**Compatibility with `connectToRoom` and existing clients.**

- `connectToRoom`'s signature and behaviour are unchanged; the Worker code of existing applications needs no change.
- Rooms with `reconnectGraceMs: 0` (the default) behave exactly as today; existing clients need no change; the new welcome fields are optional and absent.
- Turning grace on for a room is a **coordinated client and server change**: clients that do not send `dk:hello` are closed after 10 s with 1008 `HANDSHAKE_TIMEOUT`. This is documented as a migration note; there is no automatic fallback, because a fallback ("treat a silent client as tokenless") would make the handshake optional and let pre-auth frames through.

### 3.8 Rotation committed, welcome not received (D31)

The deciding transaction rotates the hash **and then** the welcome is sent. The server cannot know whether the welcome was delivered (`send` on a socket that is dying may succeed locally). The design therefore never tries to detect it and instead guarantees the same recovery path for every way the new token can be lost.

**Invariants (all admission paths, grace > 0):**

1. After a deciding transaction commits, **only** the new token is valid; the previous token is rejected forever (single use, Q-11).
2. A Worker-authenticated client without a valid token can always continue its membership within grace through **tokenless supersede** (Q-8).
3. The SDK never clears or resets room state or `participant.data` on any path. `participant.data` is set from the Worker's identity on **every** admission path identically (today's rule), so recovery and supersede leave it in exactly the same state; if the Worker passes the same identity, the stored data is unchanged.
4. Hook flags are exact: `rejoin` = "a row for this participant existed when this decision started"; `resumed` = "this decision verified a token". `resumed: true` implies `rejoin: true`.

| #   | Path where the new token was lost                     | Committed decision                          | Next connection                                    | Its outcome and flags                                                          | Data / state                     |
| --- | ----------------------------------------------------- | ------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------- |
| W1  | recovery (token `t1` → `t2`), welcome lost            | `onJoin({ rejoin: true, resumed: true })`   | `t1` → `RESUME_REJECTED`; then `encodeHello(null)` | supersede: `onJoin({ rejoin: true, resumed: false })`                          | unchanged                        |
| W2  | recovery from a still-connected session, welcome lost | same; old socket got 4001                   | same as W1                                         | same as W1                                                                     | unchanged                        |
| W3  | supersede (no token → `t2`), welcome lost             | `onJoin({ rejoin: true, resumed: false })`  | no token → `encodeHello(null)`                     | supersede again: `onJoin({ rejoin: true, resumed: false })`                    | unchanged                        |
| W4  | new join (no row → `t1`), welcome lost                | `onJoin({ rejoin: false, resumed: false })` | no token → `encodeHello(null)`                     | supersede: `onJoin({ rejoin: true, resumed: false })` (a seat already existed) | unchanged                        |
| W5  | any of W1–W4, client returns **after** grace          | as above, then expiry `onLeave("expired")`  | stale token → `RESUME_REJECTED`, or no token       | new join: `onJoin({ rejoin: false, resumed: false })`                          | whatever `onLeave` / `onJoin` do |
| W6  | welcome delivered, client failed to store it (L2)     | as above                                    | memory copy if the page lives; else no token       | recovery, or supersede as W1                                                   | unchanged                        |
| W7  | deciding transaction failed (storage)                 | nothing committed, no rotation              | same token again                                   | recovery: `onJoin({ rejoin: true, resumed: true })`                            | unchanged                        |
| W8  | grace 0                                               | no tokens                                   | plain reconnect                                    | today's replacement / join                                                     | as today                         |

**Hook sequence in W1** (two valid orders, same final state):

- the dead socket's close is processed first: `onJoin(resumed: true)` → `onDisconnect({ cause: "closed" })` → `onJoin(rejoin: true, resumed: false)`;
- the client's next hello is processed first: `onJoin(resumed: true)` → `onJoin(rejoin: true, resumed: false)` (the old socket gets 4001; its late close is fenced, so no `onDisconnect`).

Applications must not assume that every `onJoin` is paired with an `onDisconnect`.

---

## 4. Session and connection responsibilities

| Concern                  | Session (= participant row)                                      | Connection (= one socket)                        |
| ------------------------ | ---------------------------------------------------------------- | ------------------------------------------------ |
| Identity                 | `participantId` from the Worker on **every** connect             | `connectionId`, random, in the attachment        |
| Continuity proof         | current `resume_token_hash` (grace > 0)                          | presents the plaintext token once, in `dk:hello` |
| Pre-auth state           | untouched while another connection is pending                    | `pending` attachment; no seat, no writes         |
| Seat / capacity          | held while `connected` or `disconnected` in grace                | none                                             |
| Ledger, `dk:sync` bucket | per participant, unchanged                                       | none (a claim records its connection, D11)       |
| Authority to act         | only through its current connection while `status = 'connected'` | only after the handshake and while current       |
| Ends when                | `dk:leave`, expiry, room close, or (grace 0) disconnect          | close, error, 4001, 4410, 1000, 1008, 4401       |

**D1: session = participant row; generation = connection id + token hash.** No separate session id.

---

## 5. State transitions

```text
                pending ──(timeout / wrong first frame)──▶ closed 1008, nothing written
                   │ dk:hello
                   ├── invalid token ─────────────────────▶ closed 4401 RESUME_REJECTED, nothing written
                   ├── no token, no row ──────────────────▶ CONNECTED(c, h)          onJoin(rejoin:false)
                   ├── no token, row exists ──────────────▶ CONNECTED(c, h') supersede onJoin(rejoin:true, resumed:false)
                   └── valid token ───────────────────────▶ CONNECTED(c, h') recovery  onJoin(rejoin:true, resumed:true)

   CONNECTED(c1) ──close/error of c1, or reconcile──▶ DISCONNECTED(c1, expires_at)   onDisconnect(cause)
   DISCONNECTED ──now ≥ expires_at (alarm or lazily)──▶ removed                     onLeave("expired")
   CONNECTED ──dk:leave──▶ removed, close 1000                                       onLeave("left")
   any ──room close──▶ removed, 4410                                                 (no hook)
```

With `reconnectGraceMs: 0` (default): no pending state, no tokens, no `onDisconnect`; disconnect → `onLeave("disconnected")`, stale → `"stale"`, replacement → `onJoin({ rejoin: true, resumed: false })`. `dk:leave` works in both modes.

Hook-failure rule (D10): `onDisconnect` throws → still disconnected; `onLeave` throws on expiry or leave → still removed. `onJoin` throws at a hello → the whole decision rolls back (nothing changes) and the socket closes with the error's code.

---

## 6. Transactions, storage errors, alarm and repair

### 6.1 Guards (D2) and self-healing (D3)

| Entry point                                         | On an unexpected (non-`RoomError`) exception                                                                                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch` (upgrade)                                   | `onError` (`phase: "join"`); close 4500 on the accepted socket. Never throws to the Worker (fixes F1).                                                     |
| `webSocketMessage` on a pending socket (`dk:hello`) | `onError` (`phase: "handshake"`); error frame + 4500; transaction rolled back.                                                                             |
| `webSocketClose` / `webSocketError`                 | reciprocate, then guarded disconnect; on failure `onError` (`phase: "disconnect"`), `#repairAt = now + 1 s`, recompute the alarm. The row stays as it was. |
| `alarm`                                             | catch everything, `onError` (`phase: "alarm"`), recompute with back-off. **Never throws.**                                                                 |
| reconciliation inside admission                     | guarded separately; reported; admission continues (fixes F4).                                                                                              |

**D3.** Each transition is one `transactionSync`; a failure leaves the previous consistent state. The only possible leftover is "a `connected` row whose connection has no live socket", which reconciliation derives from **SQLite + `ctx.getWebSockets()`** at any time. No compensating writes. While storage keeps failing, nothing heals (X1).

**`onError` failure.** `onError` is always called **after** the transaction it reports on, through `#report` (existing `try/catch`). If it throws, the exception is swallowed; it can never roll back a transition, skip a recompute, or stop the alarm handler. If `onError` itself is the only symptom channel and it fails, the failure is invisible to the application (X14); the SDK does not add `console.error` noise by default.

**Undeliverable replies.** Dropped, never retried; the client reconnects and retries with the same request id within retention.

**Retry consistency.** State change, ledger row and response frame are one transaction. Unverified: whether a commit can fail after `transactionSync` returned (§11.1).

### 6.2 Admission order (D4, Q-4)

- **Grace 0:** checks without writes → guarded reconciliation → lazy expiry → `acceptWebSocket` + attachment (`active`) → capacity check → join transaction → success: 4001 to the replaced socket, welcome, flush; failure: error frame and close of the **accepted** socket.
- **Grace > 0:** checks without writes (including the pending limit) → `acceptWebSocket` + attachment (`pending`) → 101. The participant decision happens at `dk:hello` (§3.5), still after the accept.

Either way no row is ever committed for a socket that was not accepted (fixes F5), and rejections never use `server.accept()` (F6).

### 6.3 Alarm scheduling with one slot (D20)

`setAlarm` replaces the single slot, so the design has **no per-task reservations**:

> `wanted = min( MIN(expires_at) over disconnected rows, earliest helloDeadline of live pending sockets, #repairAt )`, or none.
> Every component **recomputes** `wanted` from SQLite, the live sockets' attachments and `#repairAt`, and writes it. Nobody writes "their own" time.

`#scheduleAlarm()` appends a step to `#alarmChain`; the step reads `wanted` **when it runs**, then calls `setAlarm(max(wanted, now))` or `deleteAlarm()`. Steps never run concurrently, so the last one always reflects the latest state and an earlier deadline can never be replaced by a later one.

Called after: every transition that writes or clears `expires_at`; every pending socket accepted or finished; every failed lifecycle write; the end of every alarm run; the constructor.

| Scenario                                         | Behaviour                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Several deadlines (expiries, handshakes, repair) | slot = the earliest; each run handles everything due and recomputes                                   |
| A later event "would set" a later time           | recompute uses `min`; the earlier time stays                                                          |
| Event during an alarm run                        | handler transactions are synchronous; the event's recompute step is chained and reads the final state |
| Early, late or duplicate firing                  | handler acts only on due rows / sockets with idempotent predicates (D22, D23), then recomputes        |
| Nothing due                                      | no-op; recompute deletes the slot when nothing remains                                                |
| Eviction                                         | slot and deadlines are durable (SQLite, attachments); the constructor recomputes                      |

**Alarm handler** (D7): reconcile (guarded) → close pending sockets past `helloDeadline` (1008) → expire every due row, one transaction per row → clear `#repairAt` if reconciliation succeeded → recompute. Correctness never depends on alarm timing: admission performs lazy expiry, and every frame on a pending socket checks its deadline.

**Unverified (§11.3):** whether a `setAlarm` issued while `alarm()` runs survives the handler's completion. Not relied on: the final recompute is chained after the handler body, and the constructor recomputes.

### 6.4 `setAlarm` failure and retry (D28)

| Step                         | Policy                                                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A recompute step fails       | `onError` (`phase: "alarm"`), then retry via `setTimeout` with back-off **1 s, 2 s, 4 s, 8 s, 16 s, 32 s** (6 attempts, ~63 s total). Each retry recomputes `wanted` afresh (it may have changed).                                                                                         |
| A later successful recompute | resets the retry state (any event's recompute counts).                                                                                                                                                                                                                                     |
| All 6 attempts fail          | stop retrying (no unbounded loop, no permanent wake-up). The next event of any kind (admission, message, close, info RPC, constructor) recomputes again.                                                                                                                                   |
| While no alarm is set        | **correctness is preserved lazily**: admission expires due rows before deciding; recovery requires `expires_at > now`; a pending socket's frame checks `helloDeadline`. What is lost is only **promptness**: `onLeave("expired")` and seat release are delayed until the next event (X13). |
| Retry timers and hibernation | pending timers prevent hibernation for at most ~63 s; acceptable for a storage incident.                                                                                                                                                                                                   |

### 6.5 Repair after the memory hint is lost (D28)

`#repairAt` is an optimization only. The repair condition is **derived**, not remembered: "a `connected` row whose `connection_id` has no live socket" (from SQLite and `ctx.getWebSockets()`), and "a pending socket past its `helloDeadline`" (from attachments).

| Hint lost because…     | DB-based recovery                                                                                                                                                                                                |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eviction / hibernation | The constructor reconciles on the next wake (alarm or event). If a repair alarm was already written, the slot is durable and wakes the object.                                                                   |
| Reset / deploy         | Constructor reconciliation on the next event; sockets dropped by the reset are found by the same rule (R8).                                                                                                      |
| `setAlarm` also failed | §6.4: bounded retries, then the next event.                                                                                                                                                                      |
| No event ever arrives  | The stale row stays, but nothing observes it: it can affect only `participantCount` / capacity / `RoomInfo`, and every one of those paths reconciles first (**new:** `getRoomInfo` reconciles before answering). |

### 6.6 Alarm ownership in code (D21, Q-7)

Applications export `class GameRoom extends game.DurableObject {}`, so a subclass can declare `alarm()`.

- **Prevention:** the SDK constructor defines `alarm` as an **own, non-writable, non-configurable** property of the instance, bound to the SDK handler. Property lookup finds the own property before any subclass prototype method. Assigning `this.alarm = …` later throws in strict mode (class bodies are strict).
- **Detection:** the constructor walks the prototype chain from `Object.getPrototypeOf(this)` up to (excluding) the SDK base class and checks `Object.prototype.hasOwnProperty.call(proto, "alarm")`. A hit is reported once per instance through `onError` (`phase: "startup"`, message "alarm() is owned by DurableKit; the subclass override is ignored."). The class keeps working.
- **Runtime self-check:** the SDK handler records that it ran. If an event finds a past-due `expires_at` while a slot time in the past was observed and the SDK handler never ran in this instance, it reports once (`phase: "alarm"`, "SDK alarm handler did not run") and expires lazily. This catches a runtime that does not dispatch through the own property (§11.4).
- **Hooks** receive no `ctx.storage`, so hook code cannot call `setAlarm` / `deleteAlarm`.

---

## 7. Races and how each is resolved

All admission decisions, disconnects, expiries, leaves and alarm steps are **synchronous transactions** in one Durable Object; races are about **ordering**, and every transition re-checks its precondition inside its transaction.

### 7.1 Transition fences (D22)

| Transition           | Commits only if (inside the transaction)                                                                | Otherwise                 |
| -------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------- |
| handshake decision   | socket open and still `pending`; then the rules of §3.6                                                 | abort / `RESUME_REJECTED` |
| disconnect           | `connection_id = <closing socket's id>` and `status = 'connected'`                                      | no-op, no hook            |
| expiry               | `status = 'disconnected'` and `expires_at <= now`                                                       | no-op, no hook            |
| `dk:leave`, messages | `#checkActive`: room open, `status = 'connected'`, `connection_id = <sender's id>`, attachment `active` | `FORBIDDEN`               |

SQL writes repeat the predicate (`UPDATE … WHERE participant_id = ? AND connection_id = ? AND status = 'connected'`).

### 7.2 Exactly-once disconnect

`webSocketClose`, `webSocketError`, reconciliation and the alarm can all observe the same lost connection `c1`. Only the first transaction that finds `(c1, connected)` commits and runs `onDisconnect`; later ones find another status or connection id. Connection ids are never reused. Exactly once applies to **committed** transitions; a hook may **execute** again after a rolled-back attempt, whose state changes and queued events are discarded with it. Pending sockets never trigger `onDisconnect` (they have no row).

### 7.3 Expiry vs reconnect (D23)

Expiry is decided **by time**: recovery requires `expires_at > now`, expiry `expires_at <= now`; each transaction reads `now` once. The handshake lazily expires due rows before the token check.

| Order                                        | Outcome                                                       |
| -------------------------------------------- | ------------------------------------------------------------- |
| hello decided before `expires_at`            | recovered; a later alarm finds nothing due                    |
| hello at or after `expires_at`               | expiry commits (`onLeave("expired")`), then `RESUME_REJECTED` |
| two hellos, one token                        | first recovers; second `RESUME_REJECTED`                      |
| hello without token at or after `expires_at` | expiry, then a new join (capacity checked)                    |

### 7.4 Events of old connections

| Event after recovery / supersede (current `c2`) | Result                                           |
| ----------------------------------------------- | ------------------------------------------------ |
| `webSocketClose` / `webSocketError` of `c1`     | fence fails; no-op                               |
| message / `dk:sync` / `dk:leave` on `c1`        | `FORBIDDEN`; nothing committed                   |
| `c1`'s in-flight request                        | aborts (Q8); a retry on `c2` does not wait (D11) |
| a pending socket of `P` closes                  | no row involved; no-op                           |
| a rejected socket closes                        | never registered; no-op                          |

### 7.5 Remaining races

| #   | Race / risk                                        | Resolution                                                                              | Status                                      |
| --- | -------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------- |
| R1  | Old connection acts with new authority             | §7.4                                                                                    | enforced; extended                          |
| R2  | Duplicate participant                              | primary key; decisions update the row                                                   | solved by construction                      |
| R3  | Recovery vs room close                             | first transaction wins; after a close, hello answers 4410                               | solved                                      |
| R4  | Retry after a storage error                        | all-or-nothing; the token is not rotated unless the decision commits (L5)               | solved locally; commit failure unverified   |
| R5  | Old cleanup deletes new state                      | fences                                                                                  | enforced                                    |
| R6  | Expiry vs idempotency TTL                          | D12, D13                                                                                | configuration conflict blocked              |
| R7  | Reconnect waits forever / stalls a queue           | handshakes time out (10 s); decisions never wait on other connections; D11              | replacement case solved; general T8 remains |
| R8  | Recovery after eviction / reset                    | durable status, deadlines, hashes, attachments; reconcile marks disconnected with `now` | solved with imprecision (X2)                |
| R9  | Pending connection vs live session of the same `P` | pending writes nothing; the live session is untouched until the hello decides           | solved by construction                      |
| R10 | Pending socket closes during its async hash        | synchronous re-check before writing                                                     | solved                                      |

### 7.6 `dk:leave` (D8)

- Request `dk:leave`, payload absent or `null`; carries an `id`; **not ledgered**. Allowed only on an `active` connection (pending → 1008 `HANDSHAKE_REQUIRED`).
- Processed in the FIFO queue. Transaction: `#checkActive` → delete row (revokes the token) → `onLeave({ reason: "left" })` → commit. Then response `null` → `dk:state` → events → close **1000** → recompute the alarm.
- `onLeave` throws → still removed (guarded fallback, `phase: "leave"`); success response.
- Storage fails → `INTERNAL_ERROR`, nothing changed, socket open; the client may retry.
- Duplicate `dk:leave`: the first commits and closes; a queued second fails `#checkActive` (`FORBIDDEN`, undeliverable).
- `dk:leave` on `c1` vs recovery/supersede on `c2`: whichever transaction runs first wins — recovery first → leave `FORBIDDEN`; leave first → the hello finds no row (token → `RESUME_REJECTED`; no token → new join).

### 7.7 Claim takeover (D11)

`InFlightClaim` records the holder's `connectionId` and a unique `token`. A waiter does not wait on a claim whose connection is no longer current and connected; it takes the claim and makes the normal ledger decision (replay if the holder committed before being replaced). The stale holder's `release()` compares tokens. A holder on the current connection is still waited for, and a different payload against it is still `IDEMPOTENCY_CONFLICT`. D11 is independent of `reconnectGraceMs`: it applies to grace-0 replacement too. So Q-1/D6's "behaviour is exactly today's" holds for admission and the handshake, not for in-flight claims on replacement (owner-approved 2026-12-03, together with the two updated Slice 3.1 tests).

---

## 8. Compatibility with the existing protocol and public API

| Change                                                                                 | Kind                                                                                               | Status         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------- |
| `reconnectGraceMs` default 0                                                           | additive; no admission change by default (D11 applies in all rooms, §7.7)                          | approved (Q-1) |
| Two-phase admission with `dk:hello` (grace > 0 only)                                   | opt-in protocol addition; clients must send `dk:hello` first in such rooms                         | decided (Q-10) |
| Supersede (grace > 0 only)                                                             | token-less connection keeps seat and state; `onJoin({ rejoin: true, resumed: false })`             | decided (Q-8)  |
| `RESUME_REJECTED` (401 / 4401)                                                         | new stable error code                                                                              | decided (Q-9)  |
| Close 1008 `HANDSHAKE_REQUIRED` / `HANDSHAKE_TIMEOUT`                                  | standard close code, not error codes                                                               | in this design |
| `RATE_LIMITED` reason `handshake-pending-limit`                                        | new `details.reason` under an existing code                                                        | in this design |
| `onDisconnect`, `JoinContext.resumed`, reasons `"left"`, `"expired"`                   | additive / widened union                                                                           | in this design |
| `Participant.connected` / `disconnectedAt`, `RoomInfo.connectedCount` / `pendingCount` | additive fields                                                                                    | in this design |
| `ErrorInfo.phase` + `"handshake"`, `"disconnect"`, `"alarm"`, `"leave"`                | widened union                                                                                      | in this design |
| `dk:welcome.resume`, `dk:welcome.resumed`                                              | additive fields                                                                                    | in this design |
| `dk:leave`                                                                             | additive within protocol v1                                                                        | approved (Q-5) |
| Admission storage failure → close 4500                                                 | behavioural fix (F1)                                                                               | in this design |
| Accept before any participant transaction                                              | not observable on the wire                                                                         | approved (Q-4) |
| SDK-owned `alarm()`                                                                    | a subclass override is ignored and reported                                                        | approved (Q-7) |
| Schema v3, attachment v2                                                               | non-destructive; v1 attachments read as `active`                                                   | approved (Q-2) |
| `connectToRoom`                                                                        | **unchanged**                                                                                      | —              |
| `dk:welcome.rejoin`                                                                    | "already had a seat before this admission": `true` for recovery, supersede and grace-0 replacement | —              |

---

## 9. Interaction with Slice 3.1 and Slice 3.2

| Guarantee                                          | Effect of 3.3                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.1 ledger, retention, 256 / 4 096 limits          | unchanged; never touched by disconnect, expiry, leave, supersede or a pending connection (D13)                                                                                                                                                                                      |
| 3.1 replay never re-executes; conflict; tombstones | replay and tombstones unchanged. D11, in every room including grace 0, changes in-flight handling for a claim held by a replaced connection: no wait, and a different payload takes over the id instead of `IDEMPOTENCY_CONFLICT`. A committed original still replays or conflicts. |
| 3.1 Q8 abort on replaced connection                | kept (Q-3); extended to disconnected and superseded sessions                                                                                                                                                                                                                        |
| 3.2 snapshots, budget, 100-participant cap         | recipients are `status = 'connected'` rows with `active` sockets; pending sockets receive nothing; the cap counts seats (D14)                                                                                                                                                       |
| 3.2 welcome with full snapshot                     | sent at the handshake decision (grace > 0) or at admission (grace 0)                                                                                                                                                                                                                |
| 3.2 `dk:sync` bucket                               | unchanged; not consumed by pending sockets; `dk:leave` is not rate-limited                                                                                                                                                                                                          |
| 3.2 order response → `dk:state` → events → close   | `dk:leave` follows it                                                                                                                                                                                                                                                               |

---

## 10. Test plan and failure scenarios

New files: `tests/room/handshake.test.ts` (H), `tests/room/session.test.ts` (A, S, T, C, E, L), `tests/room/alarm.test.ts` (AL), `tests/room/storage-failure.test.ts` (F). Techniques: fault injection by patching `state.storage.sql.exec`, `setAlarm` or `deleteAlarm` inside `runInDurableObject` (and restoring); `runDurableObjectAlarm`; `getAlarm()` through `runInDurableObject`; deadlines set directly in SQL or attachments (no clock mocking), which makes boundary races deterministic; "concurrent" means every interleaving order the runtime permits.

**Handshake (Q-10)**

| #   | Scenario                                                                                                             | Expected                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| H1  | Grace > 0: upgrade, no frame within the deadline                                                                     | close 1008 `HANDSHAKE_TIMEOUT`; no SQLite write (row count, state version, ledger unchanged)                     |
| H2  | First frame is an application message / `dk:sync` / `dk:leave` / binary / > 1 024 bytes / not JSON                   | close 1008 `HANDSHAKE_REQUIRED`; handler, validate and ledger never run; no `dk:sync` token consumed             |
| H3  | Pending socket while `P` has a live session                                                                          | `P`'s session, row, data and token unchanged until the hello                                                     |
| H4  | Duplicate `dk:hello` (queued; and after admission)                                                                   | `INVALID_MESSAGE` `handshake-complete`; nothing changes                                                          |
| H5  | Frames sent right after `dk:hello`                                                                                   | processed after a successful decision, in order; dropped on failure                                              |
| H6  | Pending socket closes before hello / during hashing                                                                  | no write, no hook; no row created                                                                                |
| H7  | 65th pending socket                                                                                                  | close 4429 `RATE_LIMITED` (`handshake-pending-limit`)                                                            |
| H8  | Room closed while pending; hello to a closed room                                                                    | 4410                                                                                                             |
| H9  | Capacity: new participant hello when full; pending sockets do not count                                              | 4409; `pendingCount` reported separately                                                                         |
| H10 | Storage error during the decision                                                                                    | 4500; old hash still valid; reconnect with the same token recovers (L5)                                          |
| H11 | Eviction while pending (hibernation)                                                                                 | attachment survives; hello still works; an expired deadline closes 1008 on the next frame or alarm               |
| H12 | Grace 0: unchanged single-phase admission; `dk:hello` → `INVALID_MESSAGE` (`handshake-not-enabled`), nothing changes | as today otherwise                                                                                               |
| H13 | Token secrecy                                                                                                        | token never in `onError`, `onMetrics`, other frames, `RoomInfo`, close reasons; SQLite holds only a 32-byte hash |

**Pending connections: concurrency and accounting (D30)**

"Concurrent" connections are many upgrades issued together (`Promise.all`); the Durable Object serializes them, and each test asserts the result for every interleaving the runtime produces. After every scenario the test also asserts `RoomInfo.pendingCount`, the number of live `pending` attachments (through `runInDurableObject`), and that no handshake timer remains for a finished socket.

| #   | Scenario                                                                                                                                                  | Expected                                                                                                           |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| P1  | 70 upgrades at once, none sends a hello                                                                                                                   | exactly 64 pending, exactly 6 closed 4429 `handshake-pending-limit`; never 65                                      |
| P2  | Limit refill: at 64 pending, one completes its hello, one closes, one times out; then 4 new upgrades                                                      | exactly 3 accepted as pending, 1 rejected                                                                          |
| P3  | No double reservation: the same socket's upgrade path and its first hello both run; a duplicate hello arrives                                             | `pendingCount` changes by exactly +1 at upgrade and −1 at the decision                                             |
| P4  | Release on client close before the hello, on `webSocketError`, and on close during hashing                                                                | `pendingCount` −1 exactly once each; no SQLite write; a later timer firing is a no-op                              |
| P5  | Release on handshake success                                                                                                                              | attachment `active`; `pendingCount` −1 once; timer cleared; the timeout later fires a no-op (socket stays open)    |
| P6  | Release on handshake failure (`RESUME_REJECTED`, 4409, 4410, `onJoin` throws, storage error)                                                              | socket closed; `pendingCount` −1 once; no second close; no row written                                             |
| P7  | Hibernation while pending (`evictDurableObject` with open pending sockets), then hello                                                                    | new instance reads the `pending` attachment; decision succeeds; `pendingCount` correct before and after            |
| P8  | Hibernation while pending, deadline passes, then any frame / alarm                                                                                        | 1008 `HANDSHAKE_TIMEOUT`; nothing written                                                                          |
| P9  | **Timeout vs hello**: hello arrives 1 ms before `helloDeadline` (deadline set in the attachment), hashing crosses the deadline, the timer fires meanwhile | the decision completes (welcome); the timer is a no-op; exactly one outcome                                        |
| P10 | **Hello after timeout**: hello arrives at `helloDeadline` exactly and after it                                                                            | 1008 `HANDSHAKE_TIMEOUT`; frame not processed; no hash computed; nothing written                                   |
| P11 | Timer and alarm both fire for the same expired pending socket                                                                                             | one close; the second path sees no pending socket                                                                  |
| P12 | Pending sockets never count as seats: room at `maxParticipants` with 10 pending sockets of new participants                                               | each hello → 4409; the pending sockets did not block, and were not blocked by, recovery of an existing participant |

**Welcome failure after rotation (D31, §3.8)**

The test drops the welcome by closing the client side immediately after the decision commits (the test client discards frames after a marker), so the commit happens and the token is never read.

| #   | Scenario                                    | Expected                                                                                                                                              |
| --- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1  | recovery, welcome dropped                   | old token → `RESUME_REJECTED`; `encodeHello(null)` → supersede with `rejoin: true, resumed: false`; state version unchanged; `participant.data` equal |
| W2  | recovery from a connected session, dropped  | same as W1; old socket got 4001                                                                                                                       |
| W3  | supersede, welcome dropped                  | second supersede; flags `rejoin: true, resumed: false`; state unchanged                                                                               |
| W4  | new join, welcome dropped                   | next tokenless hello → supersede with `rejoin: true` (not a second new join; capacity not consumed twice)                                             |
| W5  | dropped, then grace expires                 | `onLeave("expired")` once, then new join `rejoin: false`                                                                                              |
| W6  | storage failure in the deciding transaction | no rotation; same token recovers with `resumed: true`                                                                                                 |
| W7  | both hook orders of §3.8                    | final row, state and token identical in both orders; `onDisconnect` present only in the close-first order                                             |
| W8  | flags exactness on every path               | `resumed: true` only after a verified token; `rejoin` matches "row existed at decision start" for new join, recovery, supersede, grace-0 replacement  |
| W9  | `participant.data` on every path            | refreshed from the Worker identity identically for recovery and supersede; never cleared; unchanged when the Worker passes the same identity          |

**Client protocol helpers (unit tests, `tests/unit/protocol-handshake.test.ts`)**: `encodeHello` with no token / `null` / a valid token / an invalid token (`TypeError`); output parses as the wire format and is ≤ `MAX_HELLO_BYTES`; `encodeLeave`; `readResumeInfo` with missing, malformed and valid `resume`; the protocol entry point still imports no Cloudflare runtime module.

**Resume authentication**

| #   | Scenario                                                 | Expected                                                        |
| --- | -------------------------------------------------------- | --------------------------------------------------------------- |
| A1  | Connection authenticated as `Q` presents `P`'s token     | `RESUME_REJECTED`; `P` unchanged; `Q` not admitted              |
| A2  | Random / malformed / empty token                         | `RESUME_REJECTED`                                               |
| A3  | Token after `expires_at` (alarm not run)                 | `onLeave("expired")` once, then `RESUME_REJECTED`               |
| A4  | Reuse: recover with `t1` (gets `t2`), present `t1` again | `RESUME_REJECTED`                                               |
| A5  | Two hellos with `t1` back to back                        | one recovers, one `RESUME_REJECTED`                             |
| A6  | Token revoked by `dk:leave` / supersede / room close     | `RESUME_REJECTED` (room close: 4410)                            |
| A7  | Recovery while still connected (other socket)            | old socket 4001; `resumed: true`; no `onDisconnect` / `onLeave` |

**Token loss and state preservation**

| #   | Scenario                                                      | Expected                                                                                  |
| --- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| T1  | L1: drop right after the rotating commit; old token presented | `RESUME_REJECTED`; then `dk:hello {}` → supersede; `joinedAt`, seat, room state unchanged |
| T2  | L2/L3: `dk:hello {}` during grace                             | supersede; `onJoin({ rejoin: true, resumed: false })`; **no `onLeave`**; state unchanged  |
| T3  | L4: token lost and grace expired                              | `onLeave("expired")`, then new join                                                       |
| T4  | App policy: `onJoin` throws when `rejoin && !resumed`         | token-less takeover refused; existing session untouched                                   |
| T5  | L6: two tabs, one token                                       | one recovers; the other supersedes; first closed 4001                                     |

**Session recovery** (S1–S14 of revision 2, kept): recovery within grace; expiry by alarm; capacity during grace; boundary `expires_at` = future / `now` / past (strict); alarm after recovery is a no-op; recovery vs room close in both orders; slow `validate` + drop + retry does not wait (D11); release safety; grace-0 regression; eviction during grace; reset marks disconnected; ledger across supersede and expiry; sync recipients exclude disconnected and pending sockets; `defineRoom` validation.

**Exactly-once disconnect and old connections**: C1 error then close → one `onDisconnect`; C2 close + reconcile + alarm → one; C3 `onDisconnect` throws → still disconnected; C4 a failed disconnect then a repair run → executed twice, committed once; E1 old close/error after recovery → no effect; E2 old socket close after supersede → no effect; E3 late frames on `c1` → `FORBIDDEN`; E4 rejected/pending socket close → no-op.

**`dk:leave`**: L1 order and close 1000; L2 duplicate → one `onLeave`; L3 queued behind a slow request; L4 leave vs recovery/supersede in both orders; L5 `onLeave` throws; L6 storage failure; L7 grace 0; L8 `dk:leave` on a pending socket → 1008.

**Alarm and repair**

| #    | Scenario                                                                         | Expected                                                                                 |
| ---- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| AL1  | Deadlines `t1 < t2` set in either order                                          | slot = `t1`, then `t2`                                                                   |
| AL2  | Handshake deadline earlier than any expiry                                       | slot = handshake deadline; run closes the socket 1008                                    |
| AL3  | Disconnect committed between the handler's transactions                          | final slot includes the new deadline                                                     |
| AL4  | Repair, expiry and handshake due together                                        | one run handles all                                                                      |
| AL5  | Nothing pending                                                                  | slot deleted                                                                             |
| AL6  | Duplicate / early firing                                                         | no duplicate hooks                                                                       |
| AL7  | Storage fails inside the handler                                                 | no exception escapes; retried                                                            |
| AL8  | **`setAlarm` fails** (patched) 3 times, then succeeds                            | 1 s / 2 s / 4 s retries; slot correct afterwards; retry state reset                      |
| AL9  | `setAlarm` fails 6 times                                                         | retries stop; next admission recomputes; due rows still expired lazily at that admission |
| AL10 | **Repair hint lost**: disconnect write fails, then evict before the repair alarm | constructor (on the next event or the durable slot) reconciles the row to `disconnected` |
| AL11 | Hint lost and no slot: `getRoomInfo` after the failure                           | reconciles first; `connectedCount` correct                                               |
| AL12 | **Subclass overrides `alarm()`**                                                 | SDK handler runs; override never called; one `onError` (`startup`)                       |
| AL13 | `this.alarm = fn` in a subclass constructor                                      | `TypeError` (non-writable); SDK handler still in place                                   |
| AL14 | **`onError` throws** during alarm, disconnect and handshake failures             | transitions, recompute and handler unaffected                                            |
| AL15 | Eviction, then wake by alarm                                                     | constructor, then handler; deadlines honoured                                            |

**Storage failures**: F-1 `getRoom` at upgrade → 4500, `stub.fetch` resolves; F-2 reconciliation at admission → reported, admission proceeds; F-3 decision transaction → 4500, no row, no rotation; F-4/F-5 disconnect via close/error → no exception, row unchanged, repaired later; F-6 expiry → retried once; F-7 rotation failure → old token still valid; F-8 existing R2 ledger test; F-9 continuous failure then recovery → one heal, no duplicate hooks.

**Migration v2 → v3**: MG1 data preserved byte-for-byte; MG2 failure on the second `ALTER` → rolled back to v2, `STORAGE_UNAVAILABLE`; MG3 restore + evict → retried to v3, data intact; MG4 v3 refused by v2 code; MG5 v1 attachments of live sockets read as `active` after the upgrade.

**Mutation checks** (each must fail a test): drop `status` from `#checkActive` (E3); expiry without `expires_at <= now` (S-boundary); disconnect without `connection_id` (E1); no hash comparison (A2); cross-participant lookup (A1); no rotation (A4); `>=` in the recovery check (boundary); per-task `setAlarm` (AL1); recompute outside `#alarmChain` (AL3); handler rethrows (AL7); unbounded `setAlarm` retry (AL9); `alarm` only on the prototype (AL12); writable `alarm` (AL13); guards removed (F-1, F-4); accept after the transaction (F-3); always wait on claims (S, D11); delete ledger on expiry (ledger test); migration outside one transaction (MG2); plaintext token stored (H13); **pending socket writes a row** (H3); **non-hello frame processed before auth** (H2); **supersede calls `onLeave`** (T2); **`getRoomInfo` without reconcile** (AL11); **pending count kept as an in-memory counter that is not decremented on one exit path** (P4/P6); **deadline checked after hashing instead of at arrival** (P9/P10); **timer not skipping deciding sockets** (P9); **old token accepted until the first frame on the new connection** (W1); **`resumed` set from "token present" instead of "token verified"** (W8).

**Regression:** all 224 existing tests must pass unchanged (default grace 0); any that would need a change is reported, not loosened.

---

## 11. To verify on real Cloudflare (needs approval; none of this is claimed here)

1. Whether a failed `sql.exec` write or `transactionSync` commit resets the object; whether a sent response can refer to a lost write.
2. Whether an uncaught exception in `webSocketClose` / `webSocketError` resets the object.
3. Alarm delay and duplicates in production; whether `setAlarm` during `alarm()` survives its completion; `getAlarm()` inside the handler.
4. That the runtime dispatches `alarm` through ordinary property lookup (own property wins, D21); the runtime self-check is the fallback.
5. `webSocketClose` delivery and detection latency for abrupt network loss.
6. Behaviour across a code deployment.
7. Whether hibernatable rejected **and pending** sockets avoid pinning; whether pending `setTimeout` timers keep the object resident as documented.
8. Hibernation during a handshake: attachment-based pending state restored and the hello processed by a fresh instance.
9. `crypto.subtle.digest` / `timingSafeEqual` availability and cost under compatibility date 2026-11-27.
10. Browser behaviour: frames sent immediately after `open` arrive after the 101 is processed (expected by the WebSocket protocol; confirm through Cloudflare's edge).

---

## 12. Non-goals and remaining risks

**Non-goals**

- Defending against an attacker who can authenticate as `P` at the Worker (identity is the Worker's job, ADR-0017). The token proves continuity, not identity.
- Guest identities that bypass the Worker (Q9 as amended, D25).
- Device or channel binding of tokens.
- Application-defined alarms.
- General `validate` timeouts, queue caps, connection-attempt rate limits (Phase 4).
- Replay of missed events after recovery.
- A client SDK (token storage is documented guidance only).
- Production verification of §11.

**Remaining risks**

| #   | Risk                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| X1  | Continuous storage failure degrades the room until storage recovers.                                                                                                                                                                                                                                                                                                                                                                        |
| X2  | After a reset, grace starts when the loss is noticed; a seat can be held up to one extra grace period.                                                                                                                                                                                                                                                                                                                                      |
| X3  | Seat squatting for up to `reconnectGraceMs` when enabled.                                                                                                                                                                                                                                                                                                                                                                                   |
| X4  | `transactionSync` commit-failure semantics are undocumented.                                                                                                                                                                                                                                                                                                                                                                                |
| X5  | Lost welcome after rotation forces a supersede (strict single use, Q-11). Seat and state are kept, but `resumed` is `false`, so apps that refuse token-less takeovers (T4) lock that user out until grace expires.                                                                                                                                                                                                                          |
| X6  | T8 remains for a slow `validate` on a current connection.                                                                                                                                                                                                                                                                                                                                                                                   |
| X7  | `webSocketClose` may never arrive; no SDK heartbeat.                                                                                                                                                                                                                                                                                                                                                                                        |
| X8  | Retries after `requestIdRetentionMs` run again (3.1 contract).                                                                                                                                                                                                                                                                                                                                                                              |
| X9  | Token theft from a live client is mitigated only by single use.                                                                                                                                                                                                                                                                                                                                                                             |
| X10 | **Handshake cost:** one extra round trip in grace-enabled rooms; up to 64 pending sockets × 10 s of timers that prevent hibernation; a slow-loris style holder of pending sockets is bounded but not prevented (Phase 4 rate limits).                                                                                                                                                                                                       |
| X11 | **Client obligation:** a client that does not send `dk:hello` in a grace-enabled room is closed after 10 s (1008). Misconfiguration surfaces as a handshake error, not a silent hang.                                                                                                                                                                                                                                                       |
| X12 | Alarm-override protection relies on runtime property lookup (§11.4); the self-check detects a bypass only after a missed deadline.                                                                                                                                                                                                                                                                                                          |
| X13 | After 6 failed `setAlarm` retries and no further events, expiry hooks and seat release are delayed until the next event (correctness kept lazily, promptness lost).                                                                                                                                                                                                                                                                         |
| X14 | If `onError` itself fails, failures are invisible to the application.                                                                                                                                                                                                                                                                                                                                                                       |
| X15 | Supersede lets any Worker-authenticated connection of `P` take over `P`'s seat (Q-8), as replacement does today; the token does not gate it.                                                                                                                                                                                                                                                                                                |
| X16 | **Client correctness is the application's responsibility (option B).** A client that ignores the flow of §3.7 cannot break server safety, but can degrade its own experience: `localStorage` sharing causes rejected tokens, auto-reconnect on 4001 causes two tabs to supersede each other in a loop, and storing the token late widens the W-window. Mitigated by documentation and specific close codes only, until a client SDK exists. |
| X17 | **Enabling grace is a breaking change for that room's clients** (they must send `dk:hello`). Deliberately no fallback (§3.7).                                                                                                                                                                                                                                                                                                               |
| X18 | `participant.data` follows the Worker's identity on every path (D31). If an application's Worker passes different data on reconnect (for example a refreshed profile), the stored data changes on recovery and supersede alike. This is today's behaviour, kept consistent, not a reset.                                                                                                                                                    |

---

## 13. Decision list

| #   | Decision                                                                                                                                                                                                                                                               | Reason                                                                                                                    | Alternatives considered                                                         | Trade-off                                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Session = participant row; generation = connection id + token hash                                                                                                                                                                                                     | fence and proof already exist                                                                                             | separate `sessionId`                                                            | fewer identifiers                                                                                                                 |
| D2  | One top-level guard per lifecycle entry point; 4500 on admission/handshake failures; no handler throws                                                                                                                                                                 | F1, F2, F4                                                                                                                | propagate; reuse `STORAGE_UNAVAILABLE`                                          | predictable client signal                                                                                                         |
| D3  | Self-healing via reconciliation derived from SQLite + live sockets                                                                                                                                                                                                     | every leftover has one detectable shape                                                                                   | compensating writes                                                             | nothing heals during continuous failure                                                                                           |
| D4  | Accept before any participant transaction (Q-4)                                                                                                                                                                                                                        | no orphan rows; no pinning reject sockets                                                                                 | compensate after commit                                                         | a rejected socket briefly exists                                                                                                  |
| D5  | Schema v3 columns + index (Q-2)                                                                                                                                                                                                                                        | durable session state                                                                                                     | `_dk_sessions` table; memory                                                    | non-destructive migration                                                                                                         |
| D6  | `reconnectGraceMs` default 0, max 1 h (Q-1, Q-6)                                                                                                                                                                                                                       | no behavioural change by default                                                                                          | 30 s default                                                                    | recovery is opt-in                                                                                                                |
| D7  | Expiry by alarm **and** lazily                                                                                                                                                                                                                                         | correctness independent of alarm timing                                                                                   | alarm only; lazy only                                                           | two code paths, one predicate                                                                                                     |
| D8  | `dk:leave`, not ledgered (Q-5)                                                                                                                                                                                                                                         | explicit, unambiguous end of membership                                                                                   | close code 1000 as leave                                                        | a retry after a lost response is a harmless `FORBIDDEN`                                                                           |
| D9  | Reasons `"left"`, `"expired"`; `"disconnected"` / `"stale"` for grace 0; **no `"replaced"`**                                                                                                                                                                           | `onLeave` means "membership ended" only                                                                                   | `"replaced"` (revision 2)                                                       | supersede is visible through `onJoin` instead                                                                                     |
| D10 | `onDisconnect({ cause })`, grace > 0 only                                                                                                                                                                                                                              | "offline" without losing the seat                                                                                         | reuse `onLeave`                                                                 | one more hook                                                                                                                     |
| D11 | No waiting on claims of non-current connections; token-checked `release()` (Q-3)                                                                                                                                                                                       | F8                                                                                                                        | per-claim timeout                                                               | general T8 remains                                                                                                                |
| D12 | `reconnectGraceMs ≤ requestIdRetentionMs`, ≤ 1 h                                                                                                                                                                                                                       | recoverable sessions keep their retries                                                                                   | document only                                                                   | default retention (10 min) caps grace unless raised                                                                               |
| D13 | Ledger independent of sessions                                                                                                                                                                                                                                         | 3.1 replay promise                                                                                                        | delete on expiry                                                                | storage bounded by retention only                                                                                                 |
| D14 | Only connected, active sockets receive snapshots; cap counts seats                                                                                                                                                                                                     | no replay log                                                                                                             | queue snapshots                                                                 | full snapshot at every welcome                                                                                                    |
| D15 | Opaque 256-bit token, SHA-256 stored, issued in `dk:welcome.resume`                                                                                                                                                                                                    | simple, revocable, nothing to forge                                                                                       | HMAC/JWT; app-issued tickets                                                    | needs state (already present)                                                                                                     |
| D16 | **Q-8:** outcomes valid → recovery; none → supersede (Worker-authenticated only); invalid → `RESUME_REJECTED`                                                                                                                                                          | a lost token must never lock a legitimately authenticated user out for up to 1 h; Worker auth stays the identity boundary | reject token-less connections until expiry                                      | the token does not gate the seat (X15); apps can refuse in `onJoin` (T4)                                                          |
| D17 | **Q-11:** strict single use; rotate in the deciding transaction; no TTL beyond the session                                                                                                                                                                             | replay and race safety with no extra state                                                                                | accept the previous token once more until the first frame on the new connection | lost welcome → supersede (X5), now harmless to data and state because of D27                                                      |
| D18 | **Q-10:** token only in the first in-band frame `dk:hello`; never in URL, subprotocol, header or cookie                                                                                                                                                                | the only browser channel that is neither logged nor shared; verified where the hash lives                                 | query string; `Sec-WebSocket-Protocol`; cookie; Worker option                   | an extra round trip and a pending state (D26)                                                                                     |
| D19 | **Q-9:** new code `RESUME_REJECTED` (401 / 4401), one response for every failure cause                                                                                                                                                                                 | clients must distinguish "drop the token and reconnect" from "not authenticated"; close frames carry no details           | `UNAUTHORIZED` + `details.reason`                                               | one more stable code to keep forever                                                                                              |
| D20 | Alarm = recomputed `min` of durable deadlines and the hint, serialized                                                                                                                                                                                                 | one slot, no overwrites                                                                                                   | per-task `setAlarm`; task table                                                 | every deadline must be derivable                                                                                                  |
| D21 | Own non-writable `alarm` + prototype-chain detection + runtime self-check (Q-7)                                                                                                                                                                                        | neutralize overrides without an outage                                                                                    | refuse to start; document only                                                  | relies on property lookup (X12)                                                                                                   |
| D22 | Transition fences on `(connection_id, status)` / `expires_at` / attachment phase                                                                                                                                                                                       | exactly-once commits across all observers                                                                                 | in-memory "handled" sets                                                        | conditional SQL everywhere                                                                                                        |
| D23 | Time-decided expiry, strict `>` / `<=`, lazy expiry first                                                                                                                                                                                                              | one outcome per instant                                                                                                   | first-come                                                                      | —                                                                                                                                 |
| D24 | Migration v2 → v3 in one transaction, retried by the next constructor                                                                                                                                                                                                  | never half-migrated                                                                                                       | step by step                                                                    | the whole room is unavailable while the migration keeps failing                                                                   |
| D25 | **Q-12:** amend PHASE_3 Q9 in ADR-0022: "The Worker authenticates every connection. A resume token is an additional proof of session continuity, issued and verified by the room, never a substitute for Worker authentication. Guest identities remain out of scope." | Q9 ("no resume tokens") conflicts with D15–D18                                                                            | keep Q9 and drop tokens                                                         | the amendment is written to DECISIONS / PHASE_3_DESIGN during implementation (other documents are not edited in this design step) |
| D26 | Pending state: attachment-backed, 10 s deadline (three enforcement paths), hello-only, ≤ 1 024 bytes, ≤ 64 per room, no writes                                                                                                                                         | pre-auth connections must not affect any participant; robust to hibernation                                               | memory-only pending map; no deadline                                            | small extra resource use (X10)                                                                                                    |
| D27 | Supersede keeps seat, `joined_at` and state; no `onLeave`; `onJoin({ rejoin: true, resumed: false })`                                                                                                                                                                  | separate "new session" from "reset"; token loss must not destroy data                                                     | supersede as leave + join (revision 2)                                          | apps that want resets do them explicitly                                                                                          |
| D28 | `setAlarm` retries 1–32 s (6 attempts), then lazy correctness until the next event; repair derived from SQLite + sockets; `getRoomInfo` reconciles                                                                                                                     | bounded work; no memory dependency                                                                                        | unbounded retry; durable repair marker                                          | promptness lost after 6 failures (X13)                                                                                            |
| D29 | **Q-13, option B:** the application sends `dk:hello` and stores the token; DurableKit adds browser-safe constants, types and pure helpers to `durablekit/protocol`; no client SDK; `room-client.ts` unchanged                                                          | no client code exists; a connection SDK is a separate public surface (Phase 5); B is forward-compatible with A            | **A:** SDK-managed hello, token store API, pluggable storage, reconnect loop    | apps write the handshake (X16); grace becomes a coordinated client change (X17)                                                   |
| D30 | Pending accounting derived from live `pending` attachments (no counter); timeout vs hello decided by arrival time before any `await`; timers and alarm skip deciding sockets                                                                                           | exactly-once reservation and release by construction; one outcome per socket                                              | in-memory counter; deadline checked after hashing                               | counting walks `ctx.getWebSockets()` (bounded by 64 pending + seats)                                                              |
| D31 | One welcome-failure rule for all paths: old token dead after commit; tokenless supersede within grace; data refreshed from the Worker identically on every path; exact `rejoin` / `resumed` semantics                                                                  | the server cannot observe delivery; recovery must not depend on it                                                        | detect delivery with an acknowledgement frame and keep the old token until then | simpler and single-use; costs `resumed: false` after a lost welcome (X5)                                                          |

## 14. Expected changed files (implementation slice, after approval)

| File                                                           | Change                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/durable-object/room-store.ts`                             | migration 2 → 3; `markDisconnected`, `recover`, `supersede`, `expireDue`, `nextDeadline`; status-aware reads                                                                                                                                           |
| `src/durable-object/room-object.ts`                            | guards; admission reorder; pending state and `dk:hello`; decisions; transitions; `alarm()` ownership; `#scheduleAlarm`; `dk:leave`; claim takeover; `getRoomInfo` reconcile                                                                            |
| `src/durable-object/resume-token.ts` (new)                     | token generation, encoding, hashing, constant-time compare                                                                                                                                                                                             |
| `src/durable-object/attachment.ts` (new or inside room-object) | attachment v2 encode/decode, v1 compatibility                                                                                                                                                                                                          |
| `src/room/types.ts`, `src/room/define-room.ts`                 | options, hooks, `resumed`, reasons, fields, phases, validation                                                                                                                                                                                         |
| `src/protocol/envelope.ts`, `src/protocol/error-codes.ts`      | `dk:hello` / `dk:leave` types and constants, `HelloPayload`, `ResumeInfo`, welcome fields, `RESUME_TOKEN_PATTERN`, `MAX_HELLO_BYTES`, `HELLO_TIMEOUT_MS`, `HANDSHAKE_CLOSE_REASONS`, `encodeHello`, `encodeLeave`, `readResumeInfo`; `RESUME_REJECTED` |
| `src/protocol/index.ts`, `src/index.ts`                        | export the above (browser-safe entry point stays free of Cloudflare runtime imports)                                                                                                                                                                   |
| `src/worker/room-client.ts`                                    | **no change.** It is the Worker-side helper; it forwards the upgrade and never sees frames, so the handshake does not touch it under option B (or A)                                                                                                   |
| `src/client/*`, `durablekit/client` export                     | **not created** in this slice (option A rejected, D29)                                                                                                                                                                                                 |
| `package.json`                                                 | **no change** (no new entry point, no dependency)                                                                                                                                                                                                      |
| Tests (new)                                                    | `handshake.test.ts` (H, P), `session.test.ts` (A, T, W, S, C, E, L), `alarm.test.ts`, `storage-failure.test.ts`, `tests/unit/protocol-handshake.test.ts`                                                                                               |
| Tests (extended)                                               | `migration.test.ts`, `define-room.test.ts`, error-code test, exports test, test client (`hello()` step, frame-drop marker for W-tests, deliberate out-of-order sends), fixture worker and wrangler config (grace-enabled room)                         |
| Docs (during implementation)                                   | PROTOCOL, ERROR_CODES, ROOM_LIFECYCLE, ARCHITECTURE, SECURITY (token and handshake threat model), DECISIONS (ADR-0022 Accepted with the Q9 amendment), ACCEPTANCE_CRITERIA, PHASE_3_DESIGN (Q9 note, withdrawn test item)                              |

## 15. Open questions

None blocking. All review questions (Q-1 to Q-13) are decided above. One point the reviewer may want to confirm explicitly: D31 keeps today's rule that `participant.data` is refreshed from the Worker's identity on every admission (identically for recovery and supersede), rather than freezing the stored data on reconnect. Constants chosen without a review question, which the reviewer may adjust before implementation: `HELLO_TIMEOUT_MS = 10 000`, `MAX_PENDING_CONNECTIONS = 64`, hello frame limit 1 024 bytes, `setAlarm` retry schedule 1–32 s × 6.
