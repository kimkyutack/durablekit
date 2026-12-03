# Phase 2 Review — Code Audit

Date: 2026-12-02. Scope: the Phase 2 implementation (`src/`, `tests/room/`) as it exists in the working tree. The audit made **no SDK changes**.

Method:

1. Read `src/durable-object/room-object.ts`, `room-store.ts`, `src/worker/room-client.ts` and the tests line by line.
2. Turn each suspected defect into a reproduction against workerd, using throw-away probe tests and one temporary probe handler in the fixture.
3. Delete the probes, restore the fixture, and confirm the `src/` checksums are unchanged.

The probe results are quoted below; they were real runtime observations, not mocks.

Legend: ✅ sound and tested · ⚠️ sound by construction but untested, or with a documented limitation · ❌ defect.

## Summary

| Area               | Verdict                 | Defects found                                                                                                                                                |
| ------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Idempotency        | ❌                      | B2 (in-flight retry after reconnect is lost), B3 (no result replay, no conflict), B4 (unbounded per-request ledger growth)                                   |
| Room lifecycle     | ✅ / ⚠️                 | Minor: R1 (rejected-upgrade socket may pin the object)                                                                                                       |
| Message processing | ✅ (fixed in Slice 3.0) | B1 (non-JSON handler result commits without a response) and B1b (FIFO stall drops queued messages): both **resolved**; see [Resolution log](#resolution-log) |
| Security           | ✅ / ⚠️                 | Minor: S1 (all client headers forwarded to the room)                                                                                                         |

**Update 2026-12-02:** B1 and B1b were fixed in Phase 3 Slice 3.0 (see [Resolution log](#resolution-log)). B2, B3 and B4 remain open and are scheduled for Slices 3.1 and 3.3.

None of the defects breaks the Phase 2 exit criteria as tested. B1, B1b and B2 are real correctness bugs that a client can hit, and they should be fixed **before** Phase 3 builds on the pipeline (see the implementation order in [PHASE_3_DESIGN.md](PHASE_3_DESIGN.md)).

---

## 1. Idempotency

| Question                              | Current behaviour (evidence)                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Verdict |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| How duplicates are prevented          | Two layers: (a) an in-memory `#inFlight` set keyed `participantId\0requestId` rejects a second copy while the first is queued or running (`room-object.ts:432-441`); (b) the SQLite ledger `_dk_requests` records `(participant_id, request_id, created_at)` **in the same transaction** as the state change (`room-object.ts:543-545`, `room-store.ts:269`). The ledger is checked before `validate` and again inside the transaction (`#checkSender`, `room-object.ts:556-576`). | ✅      |
| Concurrent copies of the same id      | Same connection: rejected by the in-flight set, and also serialized by the FIFO. Tested: `concurrency.test.ts` › "rejects a concurrent duplicate while the original is still validating". **Across connections of the same participant:** see **B2**.                                                                                                                                                                                                                              | ❌ (B2) |
| After Durable Object re-instantiation | The ledger is in SQLite, so it survives. The in-flight set is in memory, but an object is never evicted while an event is in flight, and a crash means the original never committed, so a retry is correctly re-executed. Tested indirectly through reconnect (`dup-scope`).                                                                                                                                                                                                       | ✅      |
| Request id ↔ payload binding          | **None.** The ledger stores neither the type nor a payload fingerprint. Probe P3: the same id with a different payload, or even a different `type`, returns `DUPLICATE_REQUEST`.                                                                                                                                                                                                                                                                                                   | ❌ (B3) |
| Result storage                        | **None.** A retry of an applied request gets `DUPLICATE_REQUEST` without the original result (probe P3). A client whose response was lost cannot learn the outcome.                                                                                                                                                                                                                                                                                                                | ❌ (B3) |
| Retention and expiry                  | Time-based: rows older than `requestIdRetentionMs` (default 10 min) are ignored by `hasRequest` and pruned lazily on the next `recordRequest`. Tested: `ShortRetentionRoom`. There is **no count bound**: every committed request, including read-only ones, adds a row (probe P4: 200 `echo` requests → 200 rows). Pruning only happens on writes, so an idle room keeps expired rows until its next write.                                                                       | ⚠️ (B4) |

## 2. Room lifecycle

| Question                        | Current behaviour (evidence)                                                                                                                                                                                                                                                                                                  | Verdict |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Creation atomicity              | `createRoom` is a synchronous RPC: existence check, `initialState`, and `insertRoom` inside `transactionSync`, with no `await` (`room-object.ts:228-285`). Tested: 5 concurrent creates give exactly 1 success.                                                                                                               | ✅      |
| Close atomicity                 | The status change and `DELETE FROM _dk_participants` run in one transaction (`room-store.ts:188-194`). Sockets are closed afterwards. Tested from both RPC and handler.                                                                                                                                                       | ✅      |
| Event delivery on close         | `ctx.closeRoom()`: queued events are delivered **before** the 4410 close. A Phase 2 bug was fixed so recipients are captured before the participants are cleared (`room-object.ts:707-712`); tested by "lets a handler close the room…". `closeRoom()` RPC: no event, only close 4410 with reason `ROOM_CLOSED` (documented). | ✅      |
| Reconnect / existing connection | The same participant id replaces the old connection: the participant row points to the new `connectionId`, the old socket closes with 4001, and `onJoin(rejoin: true)` runs (`room-object.ts:334-375`). Tested. Limitation: every unclean disconnect is an immediate **leave**; there is no grace period (Phase 3 D).         | ⚠️      |
| Stale participant removal       | Constructor and admission reconcile `_dk_participants` against `ctx.getWebSockets()` attachments (`room-object.ts:609-622`). Tested with `abortAllDurableObjects` (reason `stale`) and with eviction (nobody removed). `onLeave` failure still deletes the row (`room-object.ts:640-642`), but this is **not tested**.        | ⚠️      |
| Isolation between rooms         | One room is one Durable Object with its own SQLite. Request-id scope is per room. A room-id mismatch is rejected. Tested: "room isolation", name-mismatch `createRoom`, spike broadcast isolation.                                                                                                                            | ✅      |

**R1 (minor, unverified):** `#rejectUpgrade` uses a standard `server.accept()` socket, then closes it (`room-object.ts:392-398`). Phase 1 F8 showed that standard sockets pin the instance. If a client never answers the close frame, the object may stay pinned until the runtime gives up. This is a cost/DoS concern and has not been measured.

## 3. Message processing

| Question                                      | Current behaviour (evidence)                                                                                                                                                                                                                                                                                                                                            | Verdict       |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Re-check on latest state after async validate | The critical section re-reads the room, the sender and the ledger inside the transaction (`room-object.ts:522-525`). The handler receives a draft of the **current** row. Mutation-tested in Phase 2 (stale-state and no-recheck mutants fail tests).                                                                                                                   | ✅            |
| Transactional handler                         | `before` → handler → state write → ledger → optional close, all inside one `transactionSync` (`#mutate`, `room-object.ts:653-719`).                                                                                                                                                                                                                                     | ✅            |
| Rollback on failure                           | Any throw inside rolls back SQL; the JS draft and outbox are discarded. Tested for `Error`, `RoomError`, async handler, invalid event type. **Exception:** see **B1**. The handler result is serialized _after_ commit.                                                                                                                                                 | ❌ (B1)       |
| Events only after commit                      | The outbox is flushed after `#mutate` returns successfully (`room-object.ts:551-552`). Tested ("should:not-arrive").                                                                                                                                                                                                                                                    | ✅            |
| Ordering scope                                | Per connection: FIFO promise chain (`room-object.ts:443-453`), tested. Across connections: commit order. Each successful critical section is followed **synchronously** by its sends, so one transition's events precede the next transition's. This holds by construction but is **not directly tested**. Within one transition: response, then events in queue order. | ✅ / ⚠️ (B1b) |

## 4. Security

| Question                                  | Current behaviour (evidence)                                                                                                                                                                                                                                                                           | Verdict |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| Trust boundary for authenticated identity | `connectToRoom` always overwrites `x-durablekit-participant` and `x-durablekit-room` (`room-client.ts:118-121`). The room trusts the header because only binding holders can reach it (ADR-0017). Tested: a spoofed client header is ignored, a missing header gives 4401, a malformed one gives 4400. | ✅      |
| Who verifies the identity                 | The SDK validates **format only** (id pattern, data ≤ 4 KiB JSON). **Authenticity is the application's job** in the Worker before `connectToRoom`. This is documented in SECURITY.md and the helper's TSDoc.                                                                                           | ✅      |
| Authority isolation between connections   | The sender identity always comes from the server-side attachment (`room-object.ts:408`), never from the payload. A replaced connection's later messages fail the active-connection check with `FORBIDDEN` (but see B2 for the side effect on retries).                                                 | ✅      |
| Access to other rooms                     | Not possible: sockets, storage and ledgers are per object, and routing mismatches are rejected.                                                                                                                                                                                                        | ✅      |
| Invalid payloads                          | The envelope parser never throws. Payload parser failures map to `INVALID_MESSAGE` with a generic message (a `RoomError` message is passed through). Size cap → 1009. Tested.                                                                                                                          | ✅      |

**S1 (minor):** `connectToRoom` copies **all** client request headers (cookies, `Authorization`) into the request sent to the room (`room-client.ts:118`). The room ignores them, and both sides belong to the same application, so nothing leaks to a third party. Least-privilege suggests forwarding only the headers the upgrade needs. Not a bug, but worth hardening in Phase 3 or 4.

---

## Defects

### B1 — A handler result that cannot be JSON-encoded commits silently, with no response (❌ correctness)

- **Where:** `room-object.ts:551`, where `JSON.stringify(successResponse(…, outcome.value))` runs **after** the transaction committed and outside any `try`.
- **Type system gap:** `SyncResult` permits any non-thenable object, so values such as `{ big: 1n }` or cyclic objects type-check.
- **Probe P1:** the handler returned `{ big: 1n }`.
  - State **was** committed (counter +1) and the request id **was** recorded.
  - The client received **no response**, and workerd logged `Uncaught TypeError: Do not know how to serialize a BigInt`.
  - A retry with the same id got `DUPLICATE_REQUEST`.
- **Fix proposal:** encode the result **inside** the transaction. Treat an encoding failure (or a result over a size cap) like a handler throw: roll back and answer `INTERNAL_ERROR`.

### B1b — An exception outside the guarded steps stalls the connection's FIFO and silently drops queued messages (❌ correctness)

- **Where:** `room-object.ts:445-446`. The chain is `previous.then(() => this.#processRequest(…))`. If `#processRequest` rejects, every message already chained behind it skips its `.then` callback. They get no response and are not applied. The in-flight keys are released, so a later retry works.
- **What can throw there:** B1, and any SQLite read error in the unguarded pre-checks (`#checkSender`, `#info`).
- **Probe P1b:**
  - Sent `slow` (validate delay 100 ms), then `big` (B1), then `queued-1` and `queued-2`.
  - `slow` succeeded. `big`, `queued-1` and `queued-2` got **no response**; the counter shows only `slow` and `big` were applied.
  - A message sent after the chain drained worked again.
- **Fix proposal:**
  - Make each chain link independent: `previous.catch(() => {}).then(…)`.
  - Wrap `#processRequest` in a top-level `try/catch` that reports to `onError` and answers `INTERNAL_ERROR`.

### B2 — A retry on a new connection, while the original is still in flight, is reported as `DUPLICATE_REQUEST` and then never applied (❌ correctness)

- **Where:** two mechanisms combine:
  1. The in-flight set is keyed by **participant** (`room-object.ts:432`).
  2. The critical-section re-check requires the **same connection** (`room-object.ts:565`).
- **Scenario:** a typical mobile network blip:
  1. The client sends request X, and its `validate` is slow.
  2. The connection drops, and the client reconnects, replacing the old connection.
  3. The client retries X on the new connection and gets `DUPLICATE_REQUEST` ("in progress").
  4. The original X then fails the re-check, because its connection was replaced, and is discarded.
- **Probe P2:** the retry got `DUPLICATE_REQUEST`, and the counter afterwards was **0**. A further retry was applied (counter 1). A client that treats `DUPLICATE_REQUEST` as "already applied", which the current docs allow, **loses the action**.
- **Fix proposal (Phase 3 A + D):**
  - Bind requests to the participant **session**, not the connection.
  - A duplicate arriving while the original is in flight **waits for the original's outcome** instead of failing.

### B3 — No result replay and no conflict detection (❌ — known Phase 3 scope, confirmed)

- **Probe P3:** after the first response was lost, a retry of `pay-1` got `DUPLICATE_REQUEST` and no result. Reusing `pay-1` with `by: 999`, or with another message type, also got `DUPLICATE_REQUEST` instead of a conflict.
- This is the main Phase 3 idempotency work (see design §A).

### B4 — Ledger growth is bounded only by time (⚠️ resource)

- **Probe P4:** 200 committed `echo` requests produced 200 ledger rows.
- Without rate limiting (Phase 4), one participant can create roughly one row per message for 10 minutes. The rows are small (~100 B before results are stored), but Phase 3 will add stored results, so a **count cap per participant** is needed alongside the time-based expiry.

### Minor observations (no fix required now)

- **Repeated JSON work per message:** the full state JSON is parsed and stringified per message, the room row (including the state blob) is read up to three times per message, and `countParticipants` runs inside `#info`. This is fine for small states. It is a scaling risk for large states, and should be measured before any optimisation.
- **UTF-8 length check:** `utf8Length` encodes the whole frame just to measure it. A cheap `length * 3` upper bound could short-circuit most frames. Nit.
- **Untested code paths:**
  - `onLeave` failing during a disconnect (the participant must still be removed);
  - cross-connection event order;
  - `webSocketError` path;
  - R1.

---

## Resolution log

### Slice 3.0 (2026-12-02): B1 and B1b resolved

**B1: result encoding moved into the transaction** (`src/durable-object/room-object.ts`).

- `#mutate` takes an optional `encode` step that runs **inside** `transactionSync`, after the handler and before commit. The handler path passes `encodeSuccessFrame(requestId, result)`, which produces the complete response frame.
- If encoding fails, or the frame exceeds `MAX_RESPONSE_FRAME_BYTES` (1 MiB, internal; Slice 3.1 makes it configurable), the step throws a `ResultEncodingError`. That rolls back the state write, the ledger row and the queued events. The client gets `INTERNAL_ERROR` with the generic message, and `onError` receives the cause (phase `handler`).
- `encodeStrictJson` rejects values that `JSON.stringify` would throw on (BigInt, circular references) **and** values it would silently corrupt (functions, symbols, `NaN` and `±Infinity`).
- No encoding happens after commit any more:
  - **Success frame:** pre-encoded inside the transaction.
  - **`dk:welcome`:** encoded before the join transition.
  - **Event frames:** already encoded at enqueue time, inside the transaction.
  - **Error frames:** go through `#encodeErrorFrame`. If application-supplied `RoomError` details cannot be encoded, it falls back to a plain `INTERNAL_ERROR` and reports the cause. Error frames are only built when nothing committed.

**B1b: queue links isolated and every request guarded** (`src/durable-object/room-object.ts`).

- Each per-connection FIFO link now waits for its predecessor to **settle** (`previous.catch(() => undefined).then(…)`), so a rejected link cannot skip later ones.
- The new `#runRequest` wraps `#processRequest` in a top-level `try/catch`. Any error escaping the per-step guards, such as an SQL read failure in a pre-check, is reported to `onError` with the current phase and answered with `INTERNAL_ERROR`, unless a response was already sent. Each request therefore gets **exactly one** response.
- Transaction rollback is unaffected: it is still performed by `transactionSync` itself before any error reaches the guard.

**Regression tests:** `tests/room/failure-handling.test.ts`, 14 tests.

| Test                                                                                                                        | Proves                                                                                                                                                                  | Fails on the old behaviour?                                                          |
| --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| B1 › rolls back … when the result is bigint / nested-bigint / circular / function / symbol / nan / infinity / oversized (8) | Error response delivered. State, version, ledger row and broadcast all rolled back. Cause reported. Retry re-executes.                                                  | yes (all 8)                                                                          |
| B1 › still delivers a large result that fits the 1 MiB frame limit                                                          | The limit does not reject legitimate large results                                                                                                                      | n/a (boundary)                                                                       |
| B1 › answers INTERNAL_ERROR when a RoomError carries unencodable details                                                    | Error frames cannot crash the pipeline either                                                                                                                           | yes (no response before)                                                             |
| B1b › answers a failing first message and still processes the queued second one                                             | The required 5-step scenario: error response, success, send order, only the second commits                                                                              | no: handler throws were already contained by `#mutate` in Phase 2                    |
| B1b › keeps processing queued messages after an unencodable result (P1b reproduction)                                       | The original P1b sequence: every message answered, later ones committed                                                                                                 | yes (via B1)                                                                         |
| B1b › recovers from an unexpected SQL error outside any transaction                                                         | Fault injection makes the unguarded duplicate pre-check throw for one request id. Before and after it succeed; it gets `INTERNAL_ERROR`; `onError` gets phase `payload` | **yes**: with the guard removed, the request gets no response and the test times out |
| B1b › leaves the connection and the participant consistent after failures                                                   | The socket stays open, the participant is kept, and there is exactly one response per request                                                                           | yes (via B1)                                                                         |

"Fails on the old behaviour" was verified by temporarily reverting each fix in the current code (mutation check). With encoding after commit, 10 tests fail. With the top-level guard removed, the SQL-fault test fails.

**Still open from this review:** B2, B3, B4 (Slices 3.1 and 3.3), R1, S1, and the untested `onLeave`-failure and `webSocketError` paths. Unguarded storage errors in `fetch` (admission) and `webSocketClose`/`webSocketError` are outside B1b's message-queue scope and remain a residual risk (see PHASE_3_DESIGN.md §9, T11).

### Slice 3.1 (2026-12-02): B2, B3 and B4 resolved

| Defect                                                                                          | Resolution                                                                                                                                                                                                                                                                     | Regression tests                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **B2:** a retry after a reconnect was told `DUPLICATE_REQUEST`, then the original was discarded | Claims on request ids are taken inside the connection queue. A retry on the new connection waits for the in-flight original. The original aborts at the in-transaction "current connection" re-check (Q8). The retry then executes exactly once, decided by the SQLite ledger. | `idempotency.test.ts` › connection replacement around a retry (6 tests: before, during, between claim and commit, after, conflicting payload, double replacement) |
| **B3:** no result replay; no payload/type binding                                               | The ledger stores a SHA-256 fingerprint of canonical `[type, payload]` plus the encoded result and `stateVersion`. Same id + same fingerprint → replay (`replayed: true`). Different → `IDEMPOTENCY_CONFLICT`.                                                                 | `idempotency.test.ts` › replay and conflict, lost responses, concurrent duplicates; `fingerprint.test.ts`                                                         |
| **B4:** ledger growth bounded only by time                                                      | Option B: 256 replayable results per participant (older ones become tombstones, never re-executed); at most 4 096 live rows (beyond that, `RATE_LIMITED` before execution); 16 KiB stored-result limit; `idempotent: false` opt-out                                            | `idempotency.test.ts` › retention and limits (256 boundary, 4 096 boundary, TTL before/after, opt-out, result size)                                               |

Mutation checks: six deliberate breakages, each caught by its targeted tests:

1. cap deletes instead of tombstoning;
2. fingerprint ignored;
3. legacy rows treated as unknown;
4. no live-row limit;
5. oversized results stored;
6. no in-flight claim.

Details are in SLICE_3_1_DESIGN.md › Implementation notes.
