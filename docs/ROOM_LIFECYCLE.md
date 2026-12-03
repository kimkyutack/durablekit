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
| Client closes / socket errors           | Row removed and `onLeave` run in one transaction (`reason: "disconnected"`). The server always completes the close handshake.                            | `onLeave`                               |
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

## What is not covered yet

- **Done in Slice 3.1:** idempotent replay of results and conflict detection; see [PROTOCOL.md › Idempotency](PROTOCOL.md#idempotency).
- **Phase 4:**
  - resume tokens and reconnect grace periods (today a reconnect is a new join with `rejoin: true`);
  - rate limiting (`RATE_LIMITED`);
  - idle timeouts;
  - alarm-based cleanup of closed rooms.
