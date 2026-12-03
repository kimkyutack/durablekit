# Architecture Notes

## Runtime model

A Worker entry point validates HTTP requests and routes a room identifier to a Durable Object stub. One room maps to one Durable Object instance, providing a single coordination point for that room. SQLite-backed Durable Object storage holds durable room/session metadata and application-defined persistent state.

## Connection model

Use the Hibernatable WebSocket API by default. The Durable Object accepts the server socket through the platform's hibernation-aware API and implements the corresponding Durable Object WebSocket handlers. Do not mix this with the standard `ws.accept()` event-listener model.

Connection-local metadata that must survive hibernation should use the platform-supported WebSocket attachment mechanism, with a versioned, validated attachment schema. Treat in-memory maps as disposable caches and rebuild them from durable storage and active socket metadata after re-instantiation.

Verified in the Phase 1 spike (docs/PLATFORM_SPIKE.md, ADR-0012):

- Hibernatable sockets survive instance teardown, and their attachment and tags are visible to the new instance.
- Standard `ws.accept()` sockets pin the instance and cannot hibernate.
- `webSocketClose` must reciprocate the close (`ws.close(code, reason)`). Without it, no automatic reply was observed locally.
- Abrupt drops (crash, forced close-eviction) skip `webSocketClose`, so durable session cleanup must be expiry-based.

## Suggested request path

1. Client requests a room WebSocket endpoint.
2. Worker validates path, method, origin policy, and any application-provided authentication context.
3. Worker derives a stable room routing key and obtains the Durable Object stub.
4. Durable Object validates upgrade and capacity, then accepts the WebSocket.
5. Client messages are size-checked, parsed, schema-validated, rate-limited, authorized, and dispatched.
6. Server handler applies state transitions and durable writes.
7. Server broadcasts a versioned event to eligible room members.
8. Disconnect/reconnect paths update session state with explicit expiry and replay semantics.

## Message pipeline (Phase 2, ADR-0014)

```text
frame ─▶ size/binary/JSON/envelope checks (sync)
      ─▶ dk:sync only, sync rooms only: token bucket (memory only; empty → RATE_LIMITED, never queued)
      ─▶ per-connection FIFO
      ─▶ dk:sync (sync rooms): room open · current connection → read state → view → response (read-only)
      ─▶ pre-checks: handler exists · room open · sender is the current connection
      ─▶ idempotency (Slice 3.1): fingerprint → claim id inside the queue (wait only for a holder on the current connection; take over a replaced one's claim, D11) → ledger: replay / conflict / unavailable / limit
      ─▶ payload parse (sync)
      ─▶ validate(ctx with read-only snapshot)  ← may await; state can change meanwhile
      ─▶ critical section (sync, one transactionSync):
           re-check room/sender/id on latest storage → handler(draft of latest state)
           → persist state (+stateVersion) → record request id → optional room close
      ─▶ commit ─▶ response to sender
      ─▶ snapshot fan-out (sync rooms, state changed; same synchronous turn, no await)
      ─▶ per recipient: dk:state or dk:sync-error ─▶ its queued events
      ─▶ socket closes (if room closed)
```

Race-condition strategy:

- No `await` happens inside the critical section.
- Every decision made during `validate` is re-checked against committed state.
- The request-id ledger is written in the same transaction as the state change.
- Duplicates in flight are rejected from an in-memory set.
- One connection's messages keep their order.

Mutation tests confirm each mechanism is load-bearing: removing it fails the targeted test (Phase 2 report).

## State synchronization (Slice 3.2, ADR-0021)

Opt-in through `sync: { view(state, { id, data }) }`. Design: [SLICE_3_2_DESIGN.md](SLICE_3_2_DESIGN.md). Everything below is verified locally (workerd + SQLite under Vitest), not on Cloudflare.

### Pipeline

```text
transactionSync: hook → JSON.stringify → maxStateBytes check → writeState (+stateVersion)
                 → response frame + ledger row → capture recipients (participant rows)
commit
  → response to the sender
  → fan-out (only if the state JSON changed):
      parse committed JSON once → deep-freeze
      order: sender first, then participantId ascending (fixed, never rotated)
      for each recipient (own try/catch):
        budget exhausted? → dk:sync-error "fanout-budget", view NOT called
        else freeze { id, data } (fresh parse) → view → strict JSON → frame
             frame > 1 MiB or view failed → dk:sync-error "view-failed"
             used + frame ≤ 8 MiB         → dk:state
             otherwise                    → discard frame, dk:sync-error "fanout-budget", exhausted
  → send, recipient by recipient: sync-status frame, then that recipient's events
  → onMetrics (after every send)
```

- **Views run after commit.** A view failure costs only that recipient its snapshot. The state, the ledger row and the response are already committed, and nothing is rolled back. The one exception is the joiner's own welcome view: it runs inside the join transaction, and a failure rejects the join with 4500.
- **Snapshots are computed from SQLite**, not from memory, so eviction and hibernation lose nothing. Snapshots are always complete; there are no patches and no replay log.
- **No `await`** happens between commit and the last send, so the next transition cannot commit until this one's frames are queued. Each connection sees exactly one sync-status frame (`dk:state` or `dk:sync-error`) per state-changing commit, with strictly increasing versions.

### Per-participant isolation

- Each frame is built for one participant and sent only to that participant's current connection (captured inside the transaction). Frames are never shared, cached, stored or logged, and are never passed to `onError`.
- `dk:sync` returns only the requester's own view; the client cannot name another participant.
- Application events from `ctx.broadcast` / `ctx.sendTo` are **not** filtered by views.

### Frozen view inputs

- The committed state is parsed once per commit and deep-frozen. It is shared by every recipient of that commit.
- `participant` and `participant.data` are rebuilt from the stored JSON for every call and deep-frozen.
- What freezing guarantees: whatever a view does, its inputs do not change. So a view cannot alter what the next recipient's view sees, cannot carry data into its next call through `data`, and cannot reach the authoritative state, which is SQLite text.
- What freezing does **not** guarantee: that a mutation attempt throws.
  - In strict-mode code, an assignment, `push` or `delete` on a frozen object throws `TypeError`. The SDK reports that as a view failure for that participant (`dk:sync-error`, `onError` with `phase: "sync"`).
  - In sloppy-mode code, the same assignment is **silently ignored**. Nothing changes, but no failure is reported, and the view carries on with values it did not write.
  - Some operations never throw, even in strict mode. For example, `Reflect.set` returns `false`.
- **Recommendation:** write views in strict mode. ES modules, which is how Workers code is normally written and bundled, are always strict. Code that is not compiled as a module should start with `"use strict"`. The SDK adds no mutation-detection proxies.

### Fan-out limits

| Limit                                             | Bounds                                                                   | Does not bound                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------- |
| ≤ 100 participants per sync room                  | number of view calls per commit                                          | CPU of one view                                            |
| 8 MiB per-commit budget (`MAX_SYNC_FANOUT_BYTES`) | cumulative bytes of sent `dk:state` frames, measured after serialization | view CPU (a frame's size is known only after its view ran) |
| 1 MiB per frame (`MAX_SYNC_FRAME_BYTES`)          | one welcome, `dk:state` or `dk:sync` frame                               | view CPU                                                   |
| `maxStateBytes` (default 1 MiB, max 4 MiB)        | stored state; a larger state rolls the transition back                   | —                                                          |

- The order is fixed: sender first, then `participantId` ascending. When views are consistently large, the same participants (the highest ids) are skipped on every commit. This starvation risk is accepted and documented, and those clients fall back to `dk:sync`.
- The view whose frame would overflow the budget has already run. Its frame is discarded, so the bytes sent never exceed 8 MiB. No view is called for later recipients.
- `onError` gets one report per commit that hits the budget.

### Failure isolation and event delivery

- Each recipient's view, encoding and size check run in their own `try/catch`. Errors go through `#report`, which also catches an exception thrown by `onError`. Sends go through `#safeSend`, which catches a throwing `ws.send`. So a failing view, `onError` or socket for one recipient cannot stop the others.
- A recipient that gets `dk:sync-error` still receives its application events, in the normal slot after the sync-status frame.
- Order on one connection: response (sender only) → `dk:state` or `dk:sync-error` → events → close 4410 if the transition closed the room. Replays, rejected requests and rolled-back transitions send no snapshot.

### `dk:sync` and the token bucket

- `dk:sync` is read-only. It runs no transaction and no hook, and it does not touch the ledger or the in-flight map. It is queued in the connection's FIFO, so it reflects every earlier commit from that connection.
- **Token bucket (interim, until Phase 4):** one bucket per `participantId`. Capacity is 3, it starts full, refills 1 token per second, and each `dk:sync` costs 1. The values are internal constants, not configuration.
- **Check order:**
  1. **On arrival:** the frame checks (size, envelope).
  2. **On arrival:** the token check, using memory only. With no token, the request gets `RATE_LIMITED` (`details.reason: "sync-rate-limited"`, `retryAfterMs`) at once. It is never queued and makes no SQLite read, no view call and no ledger access.
  3. **In the queue:** connection authorization (`#checkActive`: room open, sender is the participant's current connection).
  4. **In the queue:** read the state, call the view, respond.
- **So rate-limit rejection takes precedence over connection authorization.** A late `dk:sync` from a **replaced** connection:
  - with no token left, gets `RATE_LIMITED`;
  - with a token left, **spends it**, with no refund, and then gets `FORBIDDEN` in the queue.

  Either way it **never runs the view or returns a snapshot**. The server has already closed a replaced socket with 4001, so in practice the client usually does not receive either reply.

- The bucket is keyed by participant, so reconnecting, being replaced, or leaving and rejoining does not reset it while the object stays in memory. Participants have independent buckets.
- Limitations:
  - The buckets live in memory, so eviction, hibernation or a restart resets every one of them to full.
  - A `RATE_LIMITED` reply can arrive before responses to requests still queued on the same connection. This matches envelope errors; match responses by `id`.
  - Other message types have no rate limit yet (Phase 4).
- Rooms without `sync` never touch a bucket. There, `dk:sync` gets `UNKNOWN_MESSAGE_TYPE` from the queue, exactly as before Slice 3.2.

## Sessions and the handshake (Slice 3.3, ADR-0022, ADR-0024)

**Admission (`fetch`).** Never throws: an unexpected failure becomes close 4500.

- Grace 0: reconcile (guarded) → lazy expiry → accept the socket (`active` attachment) → capacity → join transaction.
- Grace > 0: accept the socket with a `pending` attachment that carries the Worker identity and a `helloDeadline`. Nothing is written.

**Handshake (`webSocketMessage` on a pending socket).**

1. On arrival, synchronously: deadline, size and parse checks. The socket is then marked deciding.
2. Hash the presented token and a fresh token (async, no storage).
3. Decide synchronously in one transaction: recovery, supersede, new join or `RESUME_REJECTED`.
4. The attachment becomes `active`.
5. Frames that arrived meanwhile wait on the connection's FIFO chain.

**Lifecycle transitions.** One shared helper runs every lifecycle transition (disconnect, leave, expiry):

1. a fence inside the transaction (connection id and status, or `expires_at <= now`);
2. the hook;
3. if the hook fails, a retry without it, so the state change always happens.

**Alarm.**

- `alarm` is an own non-writable property set in the constructor.
- The wanted time is `min(next expiry, pending deadlines, repair hint)`, recomputed on a serial chain.
- `setAlarm` failures are retried with bounded back-off.
- Failed alarm runs back off so storage outages cannot cause a tight loop.

## Storage design guidance

- Keep schema minimal and versioned.
- Use SQLite-backed Durable Object migrations for new classes.
- Use parameterized SQL and transactional writes for related updates.
- Avoid persisting every transient position/tick unless the product use case requires it.
- Define cleanup/TTL behavior for idempotency records and disconnected sessions.
- Never assume a Durable Object remains resident in memory.

## Durable Object lifecycle (verified in Phase 1)

| Event                                                       | Constructor runs again | In-memory fields | SQLite data | Hibernatable sockets              | `webSocketClose` called |
| ----------------------------------------------------------- | ---------------------- | ---------------- | ----------- | --------------------------------- | ----------------------- |
| First request to the room                                   | yes (first time)       | fresh            | migrated    | n/a                               | n/a                     |
| Hibernation / graceful eviction                             | yes, on next event     | lost             | kept        | stay connected, attachments kept  | no                      |
| Hard abort (crash, `abortAll…` in tests)                    | yes, on next event     | lost             | kept        | dropped with 1006                 | **no**                  |
| Client closes                                               | no                     | kept             | kept        | removed after the close completes | yes                     |
| Code deployment (production only, not reproducible locally) | yes                    | lost             | kept        | disconnected (per docs)           | unverified              |

Consequences: the constructor must be cheap, synchronous and idempotent (schema migration in a version table). Anything a later event needs must be in SQLite or in a socket attachment.

## Concurrency and delivery

A room Durable Object serializes its event handling context, but async operations can still interleave around awaits depending on implementation. Identify critical sections and use storage transactions or explicit sequencing where required.

The Phase 1 spike measured this. 50 concurrent synchronous read-modify-write calls lost nothing. The same logic with one timer `await` between the read and the write turned 20 concurrent increments into a final value of 1. Rule (ADR-0011): authoritative state transitions run synchronously, from SQL read to SQL write, inside `transactionSync`. Async application hooks run before them. Define whether messages are best-effort, acknowledged, replayable, or durable. Do not promise exactly-once delivery. Idempotency prevents duplicate side effects within a defined key scope and retention period; it does not make the network exactly-once.

## Capacity and performance

Do not advertise a fixed max clients-per-room based only on platform maximums. Benchmark representative workloads. Configure conservative limits and document that CPU, memory, message size, frequency, and handler cost determine practical capacity. Add load tests with reproducible parameters and report methodology.

## Initial module layout

```text
spike/                 Phase 1 platform spike (not shipped, not public API; ADR-0010)
src/
  index.ts             root entry (`durablekit`)
  core/                RoomError
  protocol/            envelope, error codes (`durablekit/protocol`, no Cloudflare imports)
  room/                defineRoom builder, public types
  durable-object/      RoomDurableObject, SQLite store + startup check, deep-freeze, dk:sync token bucket
  worker/              connectToRoom / createRoom / getRoomInfo / closeRoom
  session/, testing/   (Phases 4–5)
examples/              (Phase 5)
tests/
  unit/                workerd unit tests (protocol, defineRoom, entry points, type tests)
  integration/         Phase 1 spike tests
  room/                Phase 2 room API tests + fixture Worker (tests/room/fixture)
docs/
```

Start as a single package. Extract packages only when independent release cadence or dependency boundaries provide clear value.
