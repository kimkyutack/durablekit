# Room Lifecycle

One room maps to one SQLite-backed Durable Object, addressed by name (`namespace.getByName(roomId)`). This page defines its states, the transitions between them, and what is guaranteed at each step. The behaviour is verified by `tests/room/lifecycle.test.ts` and `tests/room/concurrency.test.ts`.

## Room states

```text
              createRoom()                 closeRoom() / ctx.closeRoom()
 (not created) ───────────▶  open  ──────────────────────────────────────▶  closed (terminal)
      │                      │  ▲                                              │
      │ join / info / close  │  │ join, leave, messages                        │ join, message, create,
      ▼                      ▼  │                                              ▼ close → ROOM_CLOSED
  ROOM_NOT_FOUND        participants 0..maxParticipants
```

| Operation                     | not created      | open                                      | closed        |
| ----------------------------- | ---------------- | ----------------------------------------- | ------------- |
| `createRoom`                  | → **open**       | `ROOM_ALREADY_EXISTS`                     | `ROOM_CLOSED` |
| `getRoomInfo`                 | `ROOM_NOT_FOUND` | info                                      | info          |
| `connectToRoom` (join)        | close 4404       | admit, or 4409 `ROOM_FULL` / onJoin error | close 4410    |
| message                       | (no connections) | processed                                 | `ROOM_CLOSED` |
| `closeRoom` / `ctx.closeRoom` | `ROOM_NOT_FOUND` | → **closed**, all sockets 4410            | `ROOM_CLOSED` |

- **Creation is exactly-once.** `createRoom` is a synchronous RPC method, and a Durable Object runs one event at a time between awaits. Concurrent calls therefore serialize: one succeeds and the rest get `ROOM_ALREADY_EXISTS` (tested with 5 concurrent calls).
- `initialState({ roomId, metadata })` runs once, at creation.
- **Closing is terminal and atomic.** The status change and the removal of all participants commit in one transaction. Sockets are closed only after the commit. `onLeave` is **not** called for participants removed by a close.
- **Room settings:**
  - `maxParticipants` and flat `metadata` are fixed at `createRoom`. Per-room `maxParticipants` may only lower the definition's limit.
  - `maxMessageBytes` and `requestIdRetentionMs` are per definition.
  - There is no runtime settings update in v0.x.

## Participants and connections

A **participant** is a logical identity chosen by your Worker, such as a user id. A **connection** is one WebSocket. A participant has at most one live connection.

| Event                                   | Effect                                                                                                                                                   | Hook                                    |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Join (new participant)                  | Capacity check, then participant row + `onJoin` + state change in **one transaction**, then socket accepted, `dk:welcome` sent, queued events delivered. | `onJoin` (`rejoin: false`)              |
| Join (same participant, new connection) | The participant row points to the new connection; the old socket closes with **4001 `SESSION_REPLACED`**. Does not count against capacity.               | `onJoin` (`rejoin: true`), no `onLeave` |
| `onJoin` throws                         | The whole join rolls back: no row, no state change, no events. The socket closes with the error's close code.                                            | —                                       |
| Client closes / socket errors (grace 0) | Row removed and `onLeave` run in one transaction (`reason: "disconnected"`). The server always completes the close handshake.                            | `onLeave`                               |
| `dk:leave` (any room)                   | Row removed and `onLeave` run in one transaction (`reason: "left"`); response `null`, then close 1000.                                                   | `onLeave`                               |
| Socket vanishes without close event     | Found by reconciliation (below) and removed (`reason: "stale"`).                                                                                         | `onLeave`                               |
| `onLeave` throws                        | The error is reported to `onError`. The participant is **still removed**.                                                                                | —                                       |

**Capacity is race-free.** Admission is fully synchronous: check, insert and accept happen with no `await` in between. With `maxParticipants: 3` and 7 simultaneous joins, exactly 3 are admitted and 4 are closed with 4409.

**Reconciliation.**

- Durable Objects can be evicted or reset at any time, and an abrupt reset drops sockets without calling `webSocketClose` (Phase 1, F9).
- Each new instance, and each admission, therefore compares stored participants with live hibernatable sockets (`ctx.getWebSockets()`). Participants without a live socket leave with reason `"stale"`.
- Hibernation keeps sockets alive, so it never removes anyone. This is tested with eviction.

## Instance lifecycle (why nothing lives in memory)

| Event                        | Constructor reruns | Room, participants, state           | In-memory queues                                      |
| ---------------------------- | ------------------ | ----------------------------------- | ----------------------------------------------------- |
| Hibernation / eviction       | yes                | kept (SQLite)                       | empty (nothing in flight)                             |
| Crash / reset                | yes                | kept; stale participants reconciled | lost (in-flight requests were never committed)        |
| Code deployment (production) | yes                | kept                                | lost; sockets disconnected (not reproducible locally) |

The constructor runs the startup storage check and schema migration (ADR-0016), then reconciliation. It never throws. If storage is unusable, every entry point answers `STORAGE_UNAVAILABLE`.

## State sync and memory (Slice 3.2)

Snapshots are computed from SQLite on demand, so nothing about sync depends on memory: after eviction or hibernation, `dk:welcome` and `dk:sync` return the persisted version. The one exception is the interim `dk:sync` rate limiter, which lives in memory and resets (every participant back to a full burst of 3) when the object restarts.

## Sessions with a reconnect grace period (Slice 3.3, experimental)

With `reconnectGraceMs > 0`, a participant row is a session (see below). The default is `0`, and with it the admission and leave behaviour above applies unchanged. One exception: the D11 request-id takeover on connection replacement applies in every room, grace 0 included; see [PROTOCOL.md › Connection replacement](PROTOCOL.md#connection-replacement-d11). With a grace period, a participant row is a **session** with a status:

```text
pending socket ──dk:hello──▶ connected ──socket lost──▶ disconnected ──expires_at <= now──▶ removed (onLeave "expired")
                                 ▲                          │
                                 └──── dk:hello (token: recovery; no token: supersede) ◀┘
connected ──dk:leave──▶ removed (onLeave "left")         any ──room close──▶ removed (no hook)
```

| Event                                                                                       | Effect                                                                                                                          | Hook                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Upgrade                                                                                     | Socket accepted as **pending**: no seat, nothing written. It must send `dk:hello` within 10 s (see [PROTOCOL.md](PROTOCOL.md)). | —                                          |
| `dk:hello` decided                                                                          | One transaction: row upserted, token hash rotated, `onJoin`, welcome built.                                                     | `onJoin` (`rejoin`, `resumed`)             |
| Socket closes / errors / found stale (also: still bound to a socket being closed with 4429) | Status `disconnected`, `expires_at = now + grace` (fenced on the connection id; exactly once).                                  | `onDisconnect` (`cause`)                   |
| Idle timeout (Slice 4.2b, opt-in)                                                           | Same transition as a lost socket, then close **4408** `IDLE_TIMEOUT` (commit → events → close).                                 | `onDisconnect` (`cause: "idle"`)           |
| `onDisconnect` throws                                                                       | Reported; the participant is **still** marked disconnected (without the hook's changes).                                        | —                                          |
| Grace ends                                                                                  | Row removed by the alarm, or lazily before the next admission decision.                                                         | `onLeave` (`"expired"`)                    |
| Reconnect within grace                                                                      | Seat, `joinedAt` and state kept; `participant.data` refreshed from the Worker identity.                                         | `onJoin` (`rejoin: true`), never `onLeave` |

- Seats (`participantCount`, capacity) count connected **and** disconnected-in-grace participants. `connectedCount` and `pendingCount` are reported separately.
- Snapshots and events go only to connected participants.
- **Alarm.** The SDK owns `alarm()`. A subclass override is ignored and reported once.
  - The single alarm slot is recomputed from SQLite and the live sockets: the earliest grace end, handshake deadline, repair time or (with `idleTimeoutMs`) idle deadline.
  - **Idle timeout** (Slice 4.2b, ADR-0027). Each admitted socket's last counted frame is kept in its attachment (`seenAt`, written at most every `W = idleTimeoutMs / 4`) and in memory. One classification of connected rows is shared by reconciliation and the idle sweep (ADR-0027 amendment): no live socket → `stale`; a socket being closed with 4429 (attachment or memory mark) → `stale` and the 4429 close is retried, never idle and never 4408; an active socket past its deadline → `idle` + 4408; otherwise kept. A sweep handles at most 256 sockets, earliest deadline first; the rest are continued 1 s later. If the alarm fails, the sweep also runs lazily (gated) on `dk:hello`, `getRoomInfo` and admitted frames. Sockets restored without a usable `seenAt` are stamped, never closed on first sight.
  - Failed `setAlarm` calls are retried (1, 2, 4, 8, 16, 32 s). After that, correctness relies on lazy expiry until the next event.
  - Repairs (`#requestRepair`, also requested by every 4429 decision) only lower an in-memory hint; the slot is always recomputed as the earliest of all deadlines, floored by the failure back-off (1 s doubling to 32 s). An alarm run for any deadline also reconciles, so a repair is never lost while the instance lives; after an eviction the constructor reconciles.
  - An alarm run before the idle continuation / back-off time (`Q-12`) handles handshakes, repairs and expiry but does not sweep idle sockets early.
  - **Known limitation (D28, kept):** if every `setAlarm` retry fails and no event arrives, a pending repair — for example a row still bound to a half-open socket closed with 4429 — waits for the next event. Every observing path (`getRoomInfo`, `dk:hello`, a new instance) reconciles first, so the stale `connected` state is never reported.
- **Storage failures.** Admission, the handshake, disconnects and the alarm never throw into the runtime. They report through `onError` (`phase`: `join`, `handshake`, `disconnect`, `alarm`, `leave`). A failed disconnect is repaired later from SQLite and the live sockets.

## What is not covered yet

- **Done in Slice 3.1:** idempotent replay of results and conflict detection; see [PROTOCOL.md › Idempotency](PROTOCOL.md#idempotency).
- **Done in Slice 3.3 (experimental, local tests only):** resume tokens and reconnect grace periods, `dk:leave`, alarm-based expiry.
- **Phase 4:**
  - general rate limiting (`RATE_LIMITED`);
  - idle timeouts — **done in Slice 4.2b** (experimental, opt-in, local tests only);
  - alarm-based cleanup of closed rooms.
