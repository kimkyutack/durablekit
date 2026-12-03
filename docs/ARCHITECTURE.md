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
frame ─▶ size/binary/JSON/envelope checks (sync) ─▶ per-connection FIFO
      ─▶ pre-checks: handler exists · room open · sender is the current connection
      ─▶ idempotency (Slice 3.1): fingerprint → claim id inside the queue (or wait) → ledger: replay / conflict / unavailable / limit
      ─▶ payload parse (sync)
      ─▶ validate(ctx with read-only snapshot)  ← may await; state can change meanwhile
      ─▶ critical section (sync, one transactionSync):
           re-check room/sender/id on latest storage → handler(draft of latest state)
           → persist state (+stateVersion) → record request id → optional room close
      ─▶ commit ─▶ response to sender ─▶ queued events ─▶ socket closes (if room closed)
```

Race-condition strategy:

- No `await` happens inside the critical section.
- Every decision made during `validate` is re-checked against committed state.
- The request-id ledger is written in the same transaction as the state change.
- Duplicates in flight are rejected from an in-memory set.
- One connection's messages keep their order.

Mutation tests confirm each mechanism is load-bearing: removing it fails the targeted test (Phase 2 report).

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
  durable-object/      RoomDurableObject, SQLite store + startup check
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
