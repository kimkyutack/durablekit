# Slice 3.1 — Idempotency v2: Detailed Design

Status: **Implemented** (Slice 3.1, 2026-12-02). Approved by the maintainer as S1–S8 with Option B. The [Implementation notes](#12-implementation-notes) list where the code differs from the text below. Local workerd only: nothing here has been verified on Cloudflare's production platform.

This document refines [PHASE_3_DESIGN.md](PHASE_3_DESIGN.md) §A for implementation. Where it **deviates** from that document, the deviation is called out with ⚠️ and a reason. One decision is still open: the retention vs count-cap policy, [§6](#6-retention-10-min-vs-count-cap-256). Fixed decisions from the maintainer are referenced as **D1–D10**, in the order given in the Slice 3.1 brief.

Scope: B2, B3 and B4 ([PHASE_2_REVIEW.md](PHASE_2_REVIEW.md)). Out of scope: state sync (3.2) and session grace periods (3.3).

---

## 0. Document ↔ code consistency check

Checked against the working tree on 2026-12-02.

| Claim in docs                                                                          | Code reality                                                                                                                                                                                                                                                         | Status |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Ledger `_dk_requests(participant_id, request_id, created_at)`, PK on both ids          | `room-store.ts:30-36`: `STRICT, WITHOUT ROWID`, plus index `_dk_requests_created_at`                                                                                                                                                                                 | ✅     |
| Retention is time-based; expired rows are pruned lazily on write                       | `hasRequest` filters `created_at >= now - retention` (`room-store.ts:255`). `recordRequest` first runs `DELETE … WHERE created_at < ?` for **all** participants, then an upsert that refreshes `created_at` (`room-store.ts:269-273`).                               | ✅     |
| Only committed requests are recorded                                                   | `recordRequest` is called in `#mutate`'s `after` step, inside the transaction (`room-object.ts:620`)                                                                                                                                                                 | ✅     |
| B1: response encoded before commit                                                     | `encodeSuccessFrame` is passed as `encode` (`room-object.ts:622`) and runs inside `transactionSync`                                                                                                                                                                  | ✅     |
| B1b: queue links isolated, top-level guard                                             | `previous.catch(…).then(#runRequest)` and `#runRequest` try/catch                                                                                                                                                                                                    | ✅     |
| Q8: replaced connection cannot act                                                     | `#checkSender` compares `_dk_participants.connection_id` with the attachment's, in the pre-check and in the in-transaction re-check (`room-object.ts:634-656`)                                                                                                       | ✅     |
| In-flight duplicates                                                                   | ⚠️ Checked **on arrival**, outside the FIFO, against an in-memory `Set` and answered `DUPLICATE_REQUEST` immediately (`room-object.ts:470-478`). The 3.1 design moves this **inside** the FIFO link (§3, deadlock argument).                                         | change |
| Migration engine supports a second step                                                | `openRoomStore` loops over `MIGRATIONS.slice(version)`, one `transactionSync` per step. It `INSERT`s the version row only when no row exists and it is step 1; otherwise it `UPDATE`s (`room-store.ts:107-113`). A v1 database has the row, so step 2 runs `UPDATE`. | ✅     |
| PHASE_3_DESIGN §A.1: `REQUEST_RESULT_UNAVAILABLE` is migration-only and can be retired | ⚠️ Under the recommended cap policy (§6, option B) it also covers **evicted** results, so it becomes a **permanent** code.                                                                                                                                           | change |
| ADR-0015: "codes are never renamed or removed"                                         | D2 removes `DUPLICATE_REQUEST` before the first publish. ADR-0015 must be amended so the rule applies from the first published release.                                                                                                                              | amend  |
| `docs/ERROR_CODES.md`, `docs/PROTOCOL.md` describe `DUPLICATE_REQUEST`                 | Still true. They are updated in this slice.                                                                                                                                                                                                                          | todo   |
| Tests depending on v1 semantics                                                        | `tests/unit/protocol.test.ts:48` (pinned code set); `tests/room/concurrency.test.ts:70-125` (4 tests expect `DUPLICATE_REQUEST`); `tests/room/failure-handling.test.ts:25,173` (query text and table shape used for fault injection)                                 | todo   |

**Not verified, and therefore not assumed:**

- The SQLite behaviour of the **production** Durable Object platform for `ALTER TABLE ADD COLUMN`. It was verified locally only (PHASE_3_DESIGN §A.2).
- Whether SQLite applies a `CHECK` constraint added by `ADD COLUMN` to existing rows in workerd. This design does not use such a constraint; the values are validated in code.
- How deeply nested a JSON payload workerd's `JSON.parse`/`JSON.stringify` accept before throwing `RangeError`. §5 adds an explicit depth limit so the behaviour does not depend on this.
- The cost of `crypto.subtle.digest` in production. It works locally (Phase 0 runtime test).

---

## 1. Current schema and migration analysis

```sql
-- schema v1 (STORAGE_SCHEMA_VERSION = 1)
CREATE TABLE _dk_requests (
  participant_id TEXT NOT NULL,
  request_id     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (participant_id, request_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX _dk_requests_created_at ON _dk_requests (created_at);
```

Gaps against the Slice 3.1 requirements:

| Need                                            | v1 has it? |
| ----------------------------------------------- | ---------- |
| Payload/type binding (fingerprint) — B3         | no         |
| Stored result for replay — B3                   | no         |
| State version at commit (D1)                    | no         |
| Per-participant counting (B4 cap)               | no index   |
| Distinguish "result kept" from "result dropped" | no         |

**Migration step 2** (non-destructive, D10). Runs in one `transactionSync`, gated by `_dk_schema.version`:

```sql
ALTER TABLE _dk_requests ADD COLUMN fingerprint   BLOB;     -- NULL ⇒ legacy (pre-v2) row
ALTER TABLE _dk_requests ADD COLUMN result        TEXT;     -- encoded JSON result; NULL ⇒ no result kept
ALTER TABLE _dk_requests ADD COLUMN result_status TEXT;     -- 'stored' | 'evicted' | 'too-large'; NULL for legacy
ALTER TABLE _dk_requests ADD COLUMN state_version INTEGER;  -- room stateVersion right after commit; NULL for legacy
CREATE INDEX _dk_requests_participant ON _dk_requests (participant_id, created_at);
UPDATE _dk_schema SET version = 2;
```

- No row is rewritten or deleted.
- If any statement fails, the transaction rolls back to v1 (verified locally). The startup check then serves `STORAGE_UNAVAILABLE` without touching data (ADR-0016).
- Re-running is safe: the step is skipped once `version = 2`, and the version update and DDL commit atomically.

## 2. Compatibility: legacy rows vs v2 rows

| Row kind      | `fingerprint` | `result_status` | `result`  | Meaning                                                                             |
| ------------- | ------------- | --------------- | --------- | ----------------------------------------------------------------------------------- |
| **legacy**    | NULL          | NULL            | NULL      | Applied before v2. Payload and result unknown.                                      |
| **stored**    | 32 bytes      | `stored`        | JSON text | Applied; result replayable (≤ stored-result limit). `"null"` encodes a null result. |
| **evicted**   | 32 bytes      | `evicted`       | NULL      | Applied; result dropped by the count cap (§6). Fingerprint kept.                    |
| **too-large** | 32 bytes      | `too-large`     | NULL      | Applied; result larger than the stored-result limit, never stored.                  |

Decision table for a request `(participant, id, fp)` that finds a **live** row (`created_at >= now - retention`):

| Row                 | Same `fp`                                            | Different `fp`                                         |
| ------------------- | ---------------------------------------------------- | ------------------------------------------------------ |
| stored              | **Replay** (`replayed: true`, stored `stateVersion`) | `IDEMPOTENCY_CONFLICT`                                 |
| evicted / too-large | `REQUEST_RESULT_UNAVAILABLE` (`details.reason`)      | `IDEMPOTENCY_CONFLICT`                                 |
| legacy              | `REQUEST_RESULT_UNAVAILABLE` (`reason: "legacy"`)    | same; a fingerprint cannot be compared, so fail closed |

A **legacy row is never re-executed and never replayed** (D10). Expired rows are ignored, as today: the id is treated as new. Legacy rows are exempt from count-cap handling (§6) and only expire by time.

## 3. Same-id concurrent requests

### 3.1 Data structures

```ts
// In memory, per instance. Settles when the registered request finishes (commit or not).
#inFlight: Map<`${participantId}\0${requestId}`, { fingerprint: Uint8Array; settled: Promise<void> }>
```

### 3.2 Per-request sequence (inside the connection's FIFO link)

```text
A. connection current? room open?               (sync; Q8 — fail → FORBIDDEN / ROOM_CLOSED)
B. fp = SHA-256(canonical(...))                  (await; see §5)
C. re-check A (state may have changed during B)
D. inFlight.get(key):
     same fp      → await entry.settled, then GOTO A   (re-run every check after waking)
     different fp → IDEMPOTENCY_CONFLICT
     none         → register { fp, settled }        (sync, same tick as the lookup)
E. ledger lookup (§2 table) → replay / conflict / unavailable, then settle
F. handler lookup → payload parse → validate       (unchanged)
G. critical section (one transactionSync):
     re-check connection, room, ledger (§2) and the back-pressure limit (§6)
     → handler → encode response (B1) → write state
     → insert ledger row (fp, result, status, stateVersion) → apply cap (§6)
H. commit → send response → flush events
I. finally: inFlight.delete(key); settle            (always, also after errors; B1b guard)
```

**Why registration is inside the FIFO link (deadlock freedom).**

- Only a request that is the _running head_ of its connection's FIFO can register.
- A request either registers (and never waits) or waits on a registered one. Waiting edges therefore always point to a registered head, which never waits, so a cycle is impossible.
- If requests registered **on arrival** (today's code), a registered request could sit queued behind a head that is itself waiting on the other connection's queue. Two connections can then wait on each other:
  - conn1 = [W waits on Q, P registered];
  - conn2 = [W' waits on P, Q registered].
    That is a deadlock.

### 3.3 Sequences

**Same connection, retry sent while the original is still queued or running.** The FIFO serializes them: the retry's link starts only after the original's `finally` (I). In D it finds no entry; in E it finds the committed row and replays it, or finds nothing if the original did not commit, and then executes.

**Two connections.** This only happens through replacement, since a session has one current connection; see §4.

**Different payload, same id, while the original is in flight.** `IDEMPOTENCY_CONFLICT` immediately. The conflict is judged against the in-flight fingerprint even if the original later fails, because the request id was already in use with another payload at that moment. This is documented. _(Amended in Slice 3.3, D11: this holds only while the original runs on the participant's current connection. If that connection was replaced, the new connection takes over the id instead; see PROTOCOL.md › Connection replacement.)_

## 4. Replacement while a request is in flight (B2 + Q8)

```text
t0  conn1: request X (id=A, fp=F) registers, enters validate (awaits)
t1  client loses conn1, reconnects → admission (sync transaction):
      _dk_participants.connection_id := conn2; conn1 closed 4001          ← conn1 invalid now
t2  conn2: retry X' (id=A, fp=F)
      A: conn2 current ✓   B: fp=F   D: entry for A exists, same fp → await settled
t3  conn1: X finishes validate → G: re-check "connection current?" ✗ → abort (rollback, no ledger row)
      response to conn1 is dropped (socket closed); I: settle
t4  conn2: X' wakes → GOTO A ✓ … E: no ledger row (X never committed) → F → G → commit
      → response {ok:true, …} on conn2. Applied exactly once.
```

_(Amended in Slice 3.3, D11, all rooms: at t2, X' no longer waits for conn1's claim. It takes the claim over, finds no ledger row in E and commits. X still aborts at its re-check at t3, so the outcome, applied exactly once, is the same.)_

Variant: X committed before t1. Admission and the critical section are both synchronous, so they cannot interleave; X either fully committed before the replacement or reaches its re-check after it.

- X committed at t0′ < t1: the ledger row exists. X' finds no in-flight entry, or waits for the already-settling one, and E replays: `replayed: true`, plus the `stateVersion` X committed.
- Variant: conn2 is **also** replaced while X' waits. When X' wakes, step A fails (`FORBIDDEN`) and it stops. Its own retry on conn3 repeats the same logic.

The guarantees:

- A replaced connection never commits (Q8).
- A retry is executed only if the original provably did not commit. That is decided by the SQLite ledger inside the transaction, not by memory.
- A committed original is always replayed, never re-executed.

## 5. Fingerprint: canonicalization and hash

**Input:** the request's `type` and the payload **as received** (`JSON.parse` of the frame), before the application's `payload` parser runs. Hashing the raw payload makes the fingerprint independent of application code changes between deploys. A missing `payload` is treated as `null`.

**Canonical JSON** (a subset of RFC 8785 JCS, matching ECMAScript serialization):

| Value   | Rule                                                                                                                                                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| object  | Members sorted by key, comparing UTF-16 code units (JS default `sort()`, as in JCS). `{"b":1,"a":2}` and `{"a":2,"b":1}` therefore get the same fingerprint. With duplicate keys, the last wins, because that is what `JSON.parse` keeps. |
| array   | Order preserved                                                                                                                                                                                                                           |
| string  | `JSON.stringify` escaping                                                                                                                                                                                                                 |
| number  | ECMAScript `Number → string`. `1`, `1.0` and `1e0` are identical. Integers beyond 2^53 are already rounded by `JSON.parse`, so distinct ones can collide; this is documented. `-0` becomes `0`.                                           |
| literal | `true`, `false`, `null`                                                                                                                                                                                                                   |
| depth   | **Max 64 levels.** Deeper payloads are rejected with `INVALID_MESSAGE` before hashing. This is a new rule (§7). It avoids stack-depth `RangeError`s, whose limits in workerd are unverified.                                              |

The canonicalizer is **iterative**, not recursive, so the depth limit is the only depth-dependent behaviour.

**Hash input bytes:** `UTF-8( canonicalJSON( ["dk-fp-1", type, payload] ) )`.

- The `"dk-fp-1"` tag domain-separates and versions the algorithm. A future change would use `dk-fp-2`; rows with an old version would then be treated as conflicts until they expire, which a migration note must state.
- **Digest:** SHA-256 through `crypto.subtle.digest`. The 32 raw bytes are stored in the `fingerprint BLOB`.
- The cost is one async digest over ≤ `maxMessageBytes` (16 KiB default) per request. It runs in step B, outside the critical section, as ADR-0011 allows.

## 6. Retention (10 min) vs count cap (256)

**The conflict (D9).** If the 256-result cap simply **deletes** the oldest rows, a retry of a deleted id that is still inside its 10-minute retention would look new and be **re-executed**. That violates at-most-once within retention and is unpredictable for the client, so the cap cannot be a plain delete.

Typical game traffic makes this realistic. A participant sending 20 messages/s fills 256 rows in about 13 s, so a command retried after 15 s would re-execute.

Options, with no default chosen until approved:

| Option                                              | Mechanism                                                                                                                                                                                                                                                                                                                                             | Retry of an id inside retention                                                                                                | Storage bound per participant                                      | Assessment                                                                                                                            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Count wins**                                   | Delete the oldest rows beyond 256                                                                                                                                                                                                                                                                                                                     | Replay if among the newest 256, otherwise **re-executed**                                                                      | 256 rows                                                           | Simple, but the guarantee becomes "10 min **and** last 256", and silent re-execution is possible. **Not recommended.**                |
| **B. Retention wins, results capped (recommended)** | Keep at most **256 stored results**. Beyond that, the oldest stored rows become **`evicted` tombstones** (fingerprint kept, result dropped). Tombstones expire by time only. A hard limit of **4 096 live rows** (results + tombstones + legacy) applies; at the limit, new idempotent requests are refused **before execution** with `RATE_LIMITED`. | Replay (stored), or `REQUEST_RESULT_UNAVAILABLE` (evicted/too-large/legacy), or `IDEMPOTENCY_CONFLICT`. **Never re-executed.** | ≈ 256 × 16 KiB results + 4 096 × ~0.3 KiB ≈ **5.2 MiB** worst case | Predictable and at-most-once within retention. The cost is the back-pressure error for sustained > ~6.8 idempotent req/s over 10 min. |
| **C. Retention wins, back-pressure only**           | No tombstones. Refuse new idempotent requests while 256 live rows exist.                                                                                                                                                                                                                                                                              | Replay or conflict; never re-executed                                                                                          | 256 rows                                                           | Strict, but caps a participant at 256 requests per 10 min (≈ 0.43/s). Unusable for games. **Not recommended.**                        |

**Recommendation: option B, plus per-type opt-out.**

- `onMessage(type, { idempotent: false, … })` (default `true`) marks high-frequency, naturally idempotent messages such as "set my cursor position". These are never recorded, never replayed, and never count toward either limit. This is the **one public API addition** in this slice and needs approval.
- Defaults: retention 10 min (D7, existing option), 256 stored results (D8), stored-result size ≤ 16 KiB, hard live-row limit 4 096. The last three are **internal constants** in 3.1, with no new configuration options; they can become options later if evidence requires it.
- A result larger than 16 KiB but within the 1 MiB response-frame limit (B1) is **delivered** normally and recorded as `too-large`. A retry gets `REQUEST_RESULT_UNAVAILABLE` with `reason: "result-too-large"`. This avoids rejecting large but legitimate results.
- `RATE_LIMITED` is currently "reserved for Phase 4". Option B makes it emitted from 3.1 for this one condition, with `details.reason = "idempotency-ledger-full"`. Phase 4's general rate limiting will reuse the same code.

**Cap mechanics (option B), inside the transaction:**

1. After inserting, if the participant has more than 256 `stored` live rows, update the oldest ones to `result = NULL, result_status = 'evicted'`. Legacy rows are never touched.
2. Before executing, as part of step G's re-check: if the participant has ≥ 4 096 live rows, abort with `RATE_LIMITED`. Nothing is executed or recorded.
3. Time pruning stays as it is (global `DELETE … WHERE created_at < now - retention` on each write, using the existing index).

## 7. New error codes and protocol changes

| Change                                               | Detail                                                                                                                                                                                                                                  | Kind                                                            |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Remove `DUPLICATE_REQUEST`                           | Deleted from `ERROR_CODES` (D2). ADR-0015 amended: removal is allowed before the first publish.                                                                                                                                         | breaking (approved; unpublished)                                |
| Add `IDEMPOTENCY_CONFLICT`                           | HTTP 409, no close code. The same id was used with a different type or payload, in flight or within retention. No details: the stored fingerprint is not exposed.                                                                       | additive                                                        |
| Add `REQUEST_RESULT_UNAVAILABLE`                     | HTTP 409, no close code. The id was **already applied**, but its result cannot be replayed. `details.reason`: `"legacy"`, `"evicted"` or `"result-too-large"`. Clients treat it as "applied; result unknown". Permanent under option B. | additive                                                        |
| `RATE_LIMITED` emitted                               | Only for the live-row limit, with `details.reason: "idempotency-ledger-full"` (option B)                                                                                                                                                | behaviour (code already exists)                                 |
| Success response: `stateVersion: number` (always)    | The room `stateVersion` right after the request committed. For replays, the stored value from the original commit (D1). Adding it to non-replayed responses too keeps the shape uniform and pre-empts 3.2.                              | additive; **needs approval** to include in non-replay responses |
| Success response: `replayed: true` (only on replays) | Absent otherwise                                                                                                                                                                                                                        | additive                                                        |
| Payload depth ≤ 64                                   | Deeper payloads get `INVALID_MESSAGE`                                                                                                                                                                                                   | new validation rule                                             |
| `payload` absent ≡ `null` for idempotency            | Documented                                                                                                                                                                                                                              | doc                                                             |
| `onMessage(…, { idempotent?: boolean })`             | Default `true` (§6)                                                                                                                                                                                                                     | additive; **needs approval**                                    |

Events are **not** re-sent on replay (D1). Replays do not run `payload`, `validate` or `handler`.

## 8. Test plan

All tests are integration tests against workerd unless marked unit. Existing tests that encode v1 semantics are **rewritten**, not deleted, and the reason is noted in the PR.

| #   | Test                                                                                                                                                                                                                    | Covers            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| U1  | Canonicalizer: key order, nested objects/arrays, number forms (`1`, `1.0`, `1e0`), `-0`, unicode keys sorted by UTF-16, escaping, missing payload ≡ null                                                                | §5                |
| U2  | Depth limit: 64 accepted, 65 rejected. A large flat payload is not falsely rejected.                                                                                                                                    | §5                |
| U3  | Fingerprint stability: known vectors (input → hex) pinned                                                                                                                                                               | §5                |
| U4  | Error code set pinned: `DUPLICATE_REQUEST` absent; `IDEMPOTENCY_CONFLICT` and `REQUEST_RESULT_UNAVAILABLE` present                                                                                                      | §7                |
| I1  | Same id + same payload after commit → replay. Same result, `replayed: true`, original `stateVersion`; state unchanged; **no events** to other participants                                                              | D1, B3            |
| I2  | Same id + different payload → `IDEMPOTENCY_CONFLICT`; state unchanged                                                                                                                                                   | D2, B3            |
| I3  | Same id + different `type` → `IDEMPOTENCY_CONFLICT`                                                                                                                                                                     | D2                |
| I4  | Payload with reordered keys → replay, not conflict                                                                                                                                                                      | §5                |
| I5  | Lost response: send, close socket before the response, reconnect, retry → replay                                                                                                                                        | B3 (probe P3)     |
| I6  | Same connection: retry sent while the original validates → both answered; the original executes, the retry replays; applied once                                                                                        | D3                |
| I7  | **B2 (probe P2):** original validating on conn1, reconnect (conn2), retry on conn2 → conn2 waits; conn1's original aborts; the retry executes once; counter = 1                                                         | B2, Q8, D3        |
| I8  | Original **committed** before replacement → retry on conn2 replays, does not re-execute                                                                                                                                 | B2, D3            |
| I9  | conn2 retry waits, then conn2 is replaced too → `FORBIDDEN` on conn2; a retry on conn3 executes once                                                                                                                    | Q8                |
| I10 | In-flight original + different payload on another connection → immediate `IDEMPOTENCY_CONFLICT`                                                                                                                         | §3.3              |
| I11 | Rejected request (validation or handler error) → not recorded; a retry re-executes                                                                                                                                      | D4                |
| I12 | Replay survives `evictDurableObject` and `abortAllDurableObjects`                                                                                                                                                       | D5                |
| I13 | Retention: replay before expiry, treated as new after expiry (`ShortRetentionRoom`)                                                                                                                                     | D7                |
| I14 | Cap: 256 + k committed → the oldest k become `evicted`; their retry → `REQUEST_RESULT_UNAVAILABLE` (reason `evicted`), **never re-executed**; the newest still replay                                                   | D8, D9 (option B) |
| I15 | Live-row limit: reaching it → `RATE_LIMITED`, nothing executed; after expiry, requests work again                                                                                                                       | option B          |
| I16 | `idempotent: false` type: duplicates re-execute, nothing recorded, limits unaffected                                                                                                                                    | option B          |
| I17 | Result > 16 KiB and ≤ 1 MiB: delivered, recorded `too-large`; retry → `REQUEST_RESULT_UNAVAILABLE` (reason `result-too-large`)                                                                                          | §6                |
| M1  | **Migration v1 → v2 with data:** v1 DB with ledger rows → migrate → rows preserved; legacy retry → `REQUEST_RESULT_UNAVAILABLE` (`legacy`), handler **not** run                                                         | D10               |
| M2  | Legacy rows expire only by time and are untouched by cap eviction                                                                                                                                                       | D10, §6           |
| M3  | Migration failure (fault-injected statement) → schema stays v1, rows intact, `STORAGE_UNAVAILABLE`; a later instance with the fault removed migrates successfully                                                       | D10               |
| M4  | Repeated startup after migration → no re-run (version 2, columns unchanged)                                                                                                                                             | D10               |
| R1  | B1 regression: unencodable result still rolls back, including the ledger row and fingerprint                                                                                                                            | B1                |
| R2  | B1b regression: fault-injected SQL error in the **ledger lookup** → `INTERNAL_ERROR`; queued requests still processed; in-flight entry released (a retry is not stuck)                                                  | B1b               |
| X1  | Mutation checks: (a) registration moved outside the FIFO → deadlock test times out; (b) cap as plain delete → I14 fails; (c) ledger lookup by id without fingerprint → I2/I3 fail; (d) wake without re-check → I9 fails | test strength     |

For M1–M3, a v1 database is produced by writing v1 tables and rows directly (via `runInDurableObject`) with `_dk_schema.version = 1`, then evicting the object so the new code's startup migrates it.

## 9. Expected file changes

| File                                                                  | Change                                                                                                                                                                                    |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/durable-object/room-store.ts`                                    | Migration step 2; `STORAGE_SCHEMA_VERSION = 2`; `getRequest`, `recordRequest` (fingerprint, result, status, version), cap and live-count queries; `hasRequest` removed                    |
| `src/durable-object/room-object.ts`                                   | In-flight map inside the FIFO link; fingerprint step; ledger decision (§2); replay frame; `stateVersion` in success frames; `idempotent: false` path                                      |
| `src/durable-object/fingerprint.ts` (new)                             | Iterative canonicalizer, depth check, SHA-256                                                                                                                                             |
| `src/protocol/error-codes.ts`                                         | −`DUPLICATE_REQUEST`, +`IDEMPOTENCY_CONFLICT`, +`REQUEST_RESULT_UNAVAILABLE`; `RATE_LIMITED` description                                                                                  |
| `src/protocol/envelope.ts`                                            | `SuccessResponse.stateVersion`, `replayed?`                                                                                                                                               |
| `src/room/types.ts`, `src/room/define-room.ts`                        | `MessageDefinition.idempotent?` (if approved)                                                                                                                                             |
| `tests/unit/fingerprint.test.ts` (new), `tests/unit/protocol.test.ts` | U1–U4                                                                                                                                                                                     |
| `tests/room/idempotency.test.ts` (new)                                | I1–I17                                                                                                                                                                                    |
| `tests/room/migration.test.ts` (new)                                  | M1–M4                                                                                                                                                                                     |
| `tests/room/concurrency.test.ts`                                      | The 4 `DUPLICATE_REQUEST` tests rewritten to replay/conflict semantics                                                                                                                    |
| `tests/room/failure-handling.test.ts`                                 | Ledger query and fault-injection matcher updated to the v2 table; R1, R2                                                                                                                  |
| `tests/room/fixture/worker.ts`                                        | An `idempotent: false` message type; a small-result-limit fixture if needed                                                                                                               |
| Docs                                                                  | PROTOCOL, ERROR_CODES, ROOM_LIFECYCLE, PHASE_3_DESIGN (point to this doc), PHASE_2_REVIEW (B2–B4 resolution), ACCEPTANCE_CRITERIA, DECISIONS (ADR-0015 amendment; ADR-0019 on acceptance) |

## 10. Risks and mitigations

| #   | Risk                                                                                                                     | Mitigation                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | A waiting retry blocks its connection's FIFO for as long as the original's `validate` runs. There is no timeout yet.     | Inherent to ordered delivery. Validate timeouts are a Phase 4 guardrail (T8). Documented.                                                                                             |
| K2  | Deadlock between waiting requests                                                                                        | Registration only by the running head (§3.2 argument). Mutation test X1(a).                                                                                                           |
| K3  | `RATE_LIMITED` from the live-row limit surprises developers who send high-frequency messages without `idempotent: false` | Clear `details.reason`, docs, and a fixture example. The limit (≈ 6.8 req/s sustained over 10 min) is far above typical command rates.                                                |
| K4  | Worst-case storage ≈ 5.2 MiB per participant, ≈ 84 MiB per room at 16 participants                                       | Bounded and documented. Revisit the constants with Phase 5 load data. Closed-room cleanup in Phase 4.                                                                                 |
| K5  | Fingerprint collisions of large integers (> 2^53) and `-0`/`0`                                                           | Inherent to JSON in JS. Documented. Only affects the sender's own ids.                                                                                                                |
| K6  | Algorithm change later invalidates fingerprints                                                                          | Versioned tag `dk-fp-1`. A change would require a documented transition window.                                                                                                       |
| K7  | Production SQLite differs from local for `ALTER TABLE ADD COLUMN`                                                        | Migration failure is safe (rollback + `STORAGE_UNAVAILABLE`, no data loss). The copy-migration fallback is pre-designed (PHASE_3_DESIGN §A.2). Real-environment check needs approval. |
| K8  | Extra SQL per commit (cap count, live count)                                                                             | Covered by the `(participant_id, created_at)` index. Measure in Phase 5.                                                                                                              |
| K9  | The new depth limit (64) rejects payloads that were accepted before                                                      | Pre-release; documented in PROTOCOL.md. 64 is far above typical game payloads.                                                                                                        |
| K10 | In-flight entries leak if a link never settles                                                                           | `finally` plus the B1b guard always settle. Test R2 checks that the entry is released after a fault.                                                                                  |
| K11 | Conflict against an in-flight original that later fails (§3.3) rejects a request that could have succeeded               | Documented. The client used the same id for two different payloads, which is a client error either way.                                                                               |

## 11. Decisions requested before implementation

| #   | Question                                                                                             | Recommendation                                                                    |
| --- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| S1  | Retention vs cap policy (§6)                                                                         | **Option B** (result cap 256 → tombstones; live-row limit 4 096 → `RATE_LIMITED`) |
| S2  | Add `onMessage(…, { idempotent: false })` opt-out                                                    | Yes; required to make option B practical for games                                |
| S3  | `REQUEST_RESULT_UNAVAILABLE` becomes a permanent code (it also covers evicted and too-large results) | Yes                                                                               |
| S4  | Include `stateVersion` in **all** success responses, not only replays                                | Yes; uniform shape, needed by 3.2 anyway                                          |
| S5  | Stored-result limit 16 KiB (internal); larger results delivered but not replayable                   | Yes                                                                               |
| S6  | Payload depth limit 64 → `INVALID_MESSAGE`                                                           | Yes                                                                               |
| S7  | Emit `RATE_LIMITED` from 3.1 for the ledger limit                                                    | Yes (with option B)                                                               |
| S8  | Amend ADR-0015 so that "codes are never removed" applies from the first published release            | Yes                                                                               |

## 12. Implementation notes

**Deviations from the design text above, and why:**

1. **Insertion order column `seq`.**
   - Cap eviction needs "oldest first". `created_at` is a millisecond timestamp, and `Date.now()` does not advance inside a request in Workers, so many rows share one value.
   - A per-participant `seq` (`MAX(seq) + 1`) and the index `_dk_requests_participant_seq` were added to migration step 2.
   - Legacy rows have `seq = NULL` and are never cap-evicted.
2. **Unknown types are rejected before the claim.**
   - `UNKNOWN_MESSAGE_TYPE` is answered first, then the active-connection check, then fingerprint and claim. §3.2 listed the handler lookup later.
   - Nothing can be executed or recorded for an unregistered type, so the outcome is the same. It also avoids hashing payloads that will be rejected anyway.
3. **Waking after a wait.** A waiting retry re-runs every check (current connection, then the in-flight lookup) in a loop before claiming.
4. **The live-row limit is checked twice.** Once in the pre-execution ledger decision and again inside the transaction, together with the ledger re-check.
5. **The depth limit lives in the envelope parser.** It applies to every request, including `idempotent: false` types, and is exported as `MAX_PAYLOAD_DEPTH` from `durablekit/protocol`.

**Test strength.** Mutation checks in `tests/room/idempotency.test.ts` and `migration.test.ts`; each mutant failed its targeted tests:

| Mutant                             | Failed tests                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| Cap deletes instead of tombstoning | 256 boundary                                                                   |
| Fingerprint ignored                | conflict ×3, TTL, 256 boundary, 4 096 boundary                                 |
| Legacy rows treated as unknown     | M1, M2                                                                         |
| No live-row limit                  | 4 096 boundary, limit recovery                                                 |
| Oversized results stored           | result-size                                                                    |
| No in-flight claim                 | replacement "during" (the timing assertion shows the wait), immediate conflict |

Two planned mutation checks from §8 X1 could not be built, for structural reasons:

- **(a) Registration moved outside the queue.** A deadlock needs two connections of the same session that both process messages. Q8 allows only one current connection, and a replaced connection fails its first check before it can claim, so no test can construct the cycle. The in-queue placement is kept as required, and the argument is in §3.2.
- **(d) Waking without re-checking the connection.** The in-transaction re-check aborts the request anyway, so the mutant has no observable effect. The outer check only saves wasted validate work.

**Not verified:**

- Production SQLite behaviour for the in-place `ALTER TABLE` migration (local workerd only).
- Production cost of SHA-256 per request and of the count queries.
- Whether `Date.now()` granularity in production affects TTL boundary behaviour beyond what local tests show.
