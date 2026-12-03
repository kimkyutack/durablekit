# Phase 3 Design — Idempotency, Authoritative State, State Sync, Session Recovery

Status: **Partially approved** (decisions recorded 2026-12-02, see [§8](#8-maintainer-decisions)). Slice 3.0 is **implemented**. Slices 3.1 and 3.2 are implemented. Slice 3.3 is implemented (local tests only) as designed in `docs/SLICE_3_3_DESIGN.md`, which supersedes §D here (resume tokens are now part of it). The ADR drafts in [§7](#7-adr-drafts) stay **Proposed** until each slice lands and the maintainer accepts it; they are not in `docs/DECISIONS.md` yet.

Inputs:

- [PHASE_2_REVIEW.md](PHASE_2_REVIEW.md): defects B1–B4, R1 and S1.
- ADR-0011 to ADR-0018.
- [PLATFORM_SPIKE.md](PLATFORM_SPIKE.md): F3, F6, F7 and F9.
- The Phase 3 and Phase 4 sections of the implementation plan.

## 0. Scope and plan alignment

The request groups four themes into Phase 3. `docs/IMPLEMENTATION_PLAN.md` places "expiring resume tokens / session recovery" in **Phase 4**. To keep each slice reviewable, this design proposes:

| Slice | Content                                                                                          | Plan phase                     |
| ----- | ------------------------------------------------------------------------------------------------ | ------------------------------ |
| 3.0   | Fix Phase 2 defects B1, B1b, B2 (pipeline hardening; no API change except B2's semantics)        | pre-Phase 3                    |
| 3.1   | Complete idempotency (A)                                                                         | Phase 3                        |
| 3.2   | Authoritative state guarantees + state synchronisation (B, C) — **implemented, awaiting review** | Phase 3                        |
| 3.3   | Session recovery: session/connection split, grace period, explicit leave (D)                     | Phase 3, moved up from Phase 4 |
| later | Resume tokens, rate limiting, Origin policy, idle timeouts                                       | Phase 4                        |

**Decision needed:** confirm that slice 3.3 moves session recovery into Phase 3 (Q1 in §8). Resume tokens are deliberately **not** part of it (§D.6).

## Design principles applied

- **SQLite is the source of truth.** Memory holds only in-flight work (promise chains and in-flight request futures) that cannot outlive an event anyway.
- **Reuse Phase 2 unchanged** wherever possible: the `#mutate` transaction and outbox, the per-connection FIFO, reconciliation, and the `_dk_` schema with versioned migrations (ADR-0016).
- **Add a feature only when a failure mode requires it.** Every addition below cites the defect or scenario it addresses. Diffs or patches, event replay logs, resume tokens and memory result caches are explicitly deferred.

---

## A. Complete idempotency

> **Refined in [SLICE_3_1_DESIGN.md](SLICE_3_1_DESIGN.md)** (submitted 2026-12-02). Where the two differ, the slice document wins: in-flight registration moves inside the FIFO link (deadlock freedom), a cap policy is proposed (results → tombstones, live-row limit), `REQUEST_RESULT_UNAVAILABLE` becomes permanent, and a fingerprint depth limit is added.

### A.1 Semantics (per room, per participant session, per request id) — approved (Q2)

| Situation (same `participantId` + `id`, within retention)                                | Phase 2                         | Phase 3                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Original **committed**, retry has the same fingerprint (same `type` and payload)         | `DUPLICATE_REQUEST`, no result  | **Replay:** `{ ok: true, result: <stored>, replayed: true, stateVersion: <at commit> }`. No events are re-sent.                                                                                                             |
| Original committed, retry has a **different payload**                                    | `DUPLICATE_REQUEST`             | **`IDEMPOTENCY_CONFLICT`** (new code, HTTP 409)                                                                                                                                                                             |
| Original committed, retry has a **different `type`**                                     | `DUPLICATE_REQUEST`             | **`IDEMPOTENCY_CONFLICT`** (the type is part of the fingerprint)                                                                                                                                                            |
| Original **in flight** (queued, validating or awaiting its transition), same fingerprint | `DUPLICATE_REQUEST`             | **Wait** for the original to settle. If it committed, the retry gets the replay. If it did not commit (rejected, or aborted because its connection was replaced — Q8), the retry is evaluated as a fresh request. Fixes B2. |
| Original in flight, different fingerprint                                                | `DUPLICATE_REQUEST`             | `IDEMPOTENCY_CONFLICT` immediately                                                                                                                                                                                          |
| Original **rejected** (validation or handler error, nothing committed)                   | not recorded, retry re-executes | unchanged: not recorded, retry re-executes                                                                                                                                                                                  |
| A **legacy** (pre-migration) ledger row matches, with no fingerprint and no result (Q4)  | —                               | **`REQUEST_RESULT_UNAVAILABLE`** (migration-compatibility code, HTTP 409). Never replayed, never re-executed. See A.2.                                                                                                      |
| Retention expired                                                                        | treated as new                  | unchanged: treated as new                                                                                                                                                                                                   |

The **fingerprint** is a SHA-256 of the canonical JSON of `[type, payload]`, with object keys sorted, so key order in the client's JSON does not matter.

- It is computed with `crypto.subtle.digest`, which is asynchronous, **before** the critical section. That is allowed, because the pre-critical phase may await (ADR-0011).
- Only the 32-byte hash is stored, never the payload.

**Why rejected requests are not recorded.** A rejection has no side effect, so re-evaluating a retry preserves "applied at most once". Recording rejections would freeze a transient condition for the whole retention window. Q3 is still open; the recommendation is unchanged.

**Why "wait, then decide" instead of "return the original's outcome".**

- If the original commits, the waiting retry receives the same replay any later retry would get.
- If the original fails, its error is not a property of the retry. For example, an original aborted because its connection was replaced must not make the retry on the new connection fail too.
- Waiting and then re-evaluating keeps both properties, and stays at-most-once because only one execution can commit (ledger re-check inside the transaction).

**`DUPLICATE_REQUEST` is removed from the protocol (Q2, approved).**

- DurableKit is unpublished, so the code is removed from `ERROR_CODES` rather than deprecated.
- ADR-0015's "codes are never removed" rule is amended to apply **from the first published release**.
- `REQUEST_RESULT_UNAVAILABLE` is the only migration-compatibility code. It can appear only while legacy ledger rows are inside their retention window. After that it is never emitted, and it can be retired before the first release once no pre-v2 data can exist.

### A.2 Storage: non-destructive ledger migration v1 → v2 (Q4: destructive deletion rejected)

The ledger table is **altered in place**. No row is deleted by the migration.

```sql
-- migration step 2: one transactionSync, gated by _dk_schema.version (ADR-0016)
ALTER TABLE _dk_requests ADD COLUMN fingerprint   BLOB;     -- NULL ⇒ legacy row (pre-v2)
ALTER TABLE _dk_requests ADD COLUMN result        TEXT;     -- encoded handler result
ALTER TABLE _dk_requests ADD COLUMN state_version INTEGER;  -- room state version after commit
CREATE INDEX _dk_requests_participant ON _dk_requests (participant_id, created_at);
UPDATE _dk_schema SET version = 2;
```

**Feasibility, verified locally on 2026-12-02** (throw-away probe in workerd, deleted afterwards):

- `ALTER TABLE … ADD COLUMN` works on the `STRICT, WITHOUT ROWID` ledger table.
- Existing rows are preserved, with the new columns `NULL`.
- An exception inside the migration's `transactionSync` rolls back the DDL; the column was absent afterwards.
- STRICT column types are still enforced on the new columns.

Production SQLite behaviour is assumed to match, but that is not verified (risk T1).

| Requirement (Q4)                                     | How it is met                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Preserve existing records                            | In-place `ALTER TABLE ADD COLUMN`. No `DROP` or `DELETE` in the migration.                                                                                                                                                                                                                                                                            |
| Legacy rows (no fingerprint/result) never re-execute | A legacy row is matched by `(participant_id, request_id)` alone and answered with `REQUEST_RESULT_UNAVAILABLE`, in both the pre-check and the in-transaction re-check. The handler never runs.                                                                                                                                                        |
| Conflicting requests safely rejected                 | Without a fingerprint, same-payload and different-payload retries cannot be told apart, so **every** reuse of a legacy id gets `REQUEST_RESULT_UNAVAILABLE`. That is fail-closed.                                                                                                                                                                     |
| Retention and expiry documented                      | Legacy rows expire on the **same time rule** (`created_at + requestIdRetentionMs`, default 10 min, max 24 h). They are **exempt from the per-participant count cap**, so they can never be evicted early, which would turn their ids "new" and allow re-execution. After at most the retention window following the upgrade, no legacy row can match. |
| Migration failure protects data                      | The whole step runs in one `transactionSync`. On failure it rolls back to schema v1 with all rows intact. The startup check then reports `STORAGE_UNAVAILABLE` (ADR-0016) and serves nothing until a fixed version is deployed. The v1 data is never touched by v1-incompatible code.                                                                 |
| Safe to repeat                                       | Gated by `_dk_schema.version` inside the same transaction. A retried instance either sees version 1 (nothing applied, so it runs again) or version 2 (skips). A schema newer than the code still refuses to start (Phase 2 test).                                                                                                                     |

If a production check ever shows that in-place `ALTER` is unavailable, the fallback is a copy migration: `CREATE TABLE … v2`, then `INSERT … SELECT` of all rows with NULL fingerprints, then a swap, all in one transaction. That is also non-destructive. Implementation would stop and report before choosing it.

### A.3 Memory vs SQLite roles

| Data                                                          | Where                    | Lifetime                       | Why                                                                                                            |
| ------------------------------------------------------------- | ------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Committed outcomes (fingerprint, result, stateVersion)        | SQLite `_dk_requests_v2` | Retention window and count cap | Must survive eviction, restarts and deployments                                                                |
| In-flight futures: `key → { fingerprint, Promise<Response> }` | Memory `Map`             | Until the original finishes    | An object cannot be evicted mid-event. After a crash the original never committed, so re-execution is correct. |
| Result cache                                                  | **none**                 | —                              | SQLite point reads are local and synchronous; there is no evidence a cache is needed                           |

### A.4 Pipeline changes (on top of ADR-0014 and Slice 3.0)

1. Envelope parse → **fingerprint** (await digest).
2. In-flight lookup by `participantId\0id`:
   - Same fingerprint: **await the original's settlement**, then continue at step 4. Its commit, if any, is now in the ledger.
   - Different fingerprint: `IDEMPOTENCY_CONFLICT`.
   - Otherwise register this request as in flight.
3. Per-connection FIFO. Already isolated per link since Slice 3.0 (B1b).
4. Pre-check ledger lookup:
   - Fingerprint match: replay.
   - Mismatch: conflict.
   - Legacy row: `REQUEST_RESULT_UNAVAILABLE`.
5. `payload` → `validate` (unchanged).
6. Critical section:
   - re-check room status, and that the sender's connection is **still the session's current connection** (Q8);
   - re-check the ledger (replay, conflict or legacy decided inside the transaction);
   - run `handler`;
   - encode the result inside the transaction (done in Slice 3.0, B1), now also storing it, with `maxResultBytes` replacing the internal 1 MiB frame cap;
   - write state;
   - insert the ledger row with fingerprint, result and `stateVersion`;
   - enforce the **per-participant cap** by deleting the oldest **non-legacy** rows beyond `maxRequestIdsPerParticipant`.
7. Commit → settle the in-flight entry → send the response (and `dk:state`/events, §C).

### A.5 Retention and bounds (defaults are proposals, Q5)

| Option                        | Default | Bound    | Purpose                                                 |
| ----------------------------- | ------- | -------- | ------------------------------------------------------- |
| `requestIdRetentionMs`        | 10 min  | ≤ 24 h   | Time window for replay and conflict detection (exists)  |
| `maxRequestIdsPerParticipant` | 256     | ≤ 10 000 | Count cap; the oldest rows are evicted first (fixes B4) |
| `maxResultBytes`              | 16 KiB  | ≤ 1 MiB  | Bounds stored results and response frames               |

Worst-case ledger size per participant is about 256 × 16 KiB ≈ 4 MiB. Expired rows are pruned lazily on each ledger write, as today. An alarm-based sweep is **not** added: rows are bounded by count, so idle rooms cannot grow.

The guarantee, documented honestly: **within the retention window and count cap, a request id is applied at most once per participant per room.** Beyond either bound, a retry is treated as a new request.

---

## B. Server-authoritative state

Phase 2 already makes the server the only writer: clients send intents (`type` + `payload`), only `handler`/`onJoin`/`onLeave` mutate a draft, and every mutation commits atomically or not at all. Phase 3 makes the remaining guarantees explicit and enforced:

| Guarantee                                            | Mechanism                                                                                                                                                              | New? |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Clients cannot write state                           | No protocol message writes state. `dk:*` client messages (`dk:leave`, `dk:sync`) are read-only or lifecycle-only.                                                      | doc  |
| Only server hooks mutate                             | The draft exists only inside `#mutate`. `validate` gets a deep-read-only snapshot (type-level).                                                                        | —    |
| Atomic state, ledger and lifecycle changes           | One `transactionSync` per transition (ADR-0014)                                                                                                                        | —    |
| Failed transition → no events and no response result | The outbox is discarded on rollback, and with B1 fixed the result is encoded inside the transaction                                                                    | fix  |
| Versioning                                           | `stateVersion` increments by 1 on every commit that changes the state JSON. It is now also returned in responses and `dk:state` events.                                | ext  |
| Size bound                                           | **`maxStateBytes`** (default 1 MiB, ≤ 4 MiB). Larger state rolls back with `INTERNAL_ERROR` and an `onError` report. This keeps well clear of SQLite's 8 MB row limit. | new  |
| Server-only fields never leak                        | State is sent to clients only through an application-defined **view** (§C)                                                                                             | new  |

## C. State synchronisation

### C.1 Model: versioned full snapshots of a per-participant view (opt-in)

```ts
const game = defineRoom<GameState, Player, Env, PublicView>({
  initialState: …,
  sync: {
    // Pure, synchronous, JSON-returning. Called per recipient after each state-changing commit.
    view: (state, participant) => ({ board: state.board, myHand: state.hands[participant.id] }),
  },
});
```

- Without `sync`, Phase 2 behaviour is unchanged: the application broadcasts what it wants. This keeps the feature opt-in and non-breaking.
- With `sync`, the SDK sends `dk:state` events:

```json
{ "v": 1, "kind": "event", "type": "dk:state", "payload": { "version": 42, "state": { … view … } } }
```

**Why full snapshots, not patches.**

- Snapshots are absolute, so a missed snapshot is harmless: the next one fully corrects the client.
- No per-connection "last sent" bookkeeping is needed, which matters because memory is lost on hibernation.
- No patch-format dependency.
- Patches cut bandwidth only for large states with small changes, and there is no evidence yet that this matters. The cost is O(participants × view size) per state change. This is measured in Phase 5 load tests and revisited with data (risk T4).

**Why `view` is required for sync.** It forces developers to decide what each participant may see, such as hidden hands or secret roles. Automatically sending the raw state would make the SDK leak server-only data by default.

### C.2 Delivery order (per committed transition)

For every committed transition, each recipient gets frames in this order. All frames are sent synchronously right after commit, so no other transition can interleave.

1. **sender only:** the response `{ ok: true, result, stateVersion }`;
2. **every connected participant:** `dk:state { version, state: view(...) }`, only if the state changed;
3. **recipients of application events:** the events, in the order the handler queued them.

The rule for clients: **the authoritative state is the latest `dk:state` by version. Application events are notifications** ("sword claimed!"), not a source of truth. Across transitions, frames on one connection arrive in commit order, because WebSocket preserves order. Q6 asks whether `dk:state` should instead precede the response.

### C.3 New participants and reconnects

`dk:welcome` gains `stateVersion` and, when `sync` is configured, `state` (the participant's view). After `onJoin` commits, the joiner's first frame already contains a state that includes its own join. No separate fetch is needed.

### C.4 Missed events policy

- There is **no event replay log**. Events are ephemeral; durable truth is the state.
- Within one connection, frames cannot be lost without the connection dropping, because WebSocket over TCP is ordered and reliable.
- After any reconnect, `dk:welcome` delivers a fresh snapshot.
- A client that suspects divergence, for example because a `dk:state.version` is not greater than the last one it saw, can send the system request `{ v: 1, type: "dk:sync", id }`. The response is `{ ok: true, result: { version, state } }`. This is read-only, so it is not recorded in the ledger.
- Applications that need durable event history, such as a chat log, keep it in their own state or tables. The SDK does not guess retention for them.

---

## D. Session recovery

### D.1 Concepts

| Concept         | Identity                                 | Lifetime                                               | Stored                                        |
| --------------- | ---------------------------------------- | ------------------------------------------------------ | --------------------------------------------- |
| **Participant** | `participantId` (from the Worker's auth) | Per room: from join until it **leaves** or **expires** | `_dk_participants`                            |
| **Session**     | = participant membership (1:1)           | Survives connection drops during the grace period      | `_dk_participants.status`, `disconnected_at`  |
| **Connection**  | `connectionId` (random per socket)       | One WebSocket                                          | attachment + `_dk_participants.connection_id` |

A separate session id is **not** introduced. Within one room, a participant has exactly one session, so the participant row is the session.

### D.2 Participant state machine (`_dk_participants` v2 adds `status`, `disconnected_at`)

```text
            join                      socket drops / reconcile finds no socket
 (none) ─────────▶ connected ─────────────────────────────────────▶ disconnected
                     ▲  │ dk:leave / kick / room close                │  │
     reconnect       │  ▼                                             │  │ grace expires
  (same id, any time │ (removed) ◀────────────────────────────────────┘  │ (alarm or lazy)
   before removal)   └────────────────────────────────────────────────────┘
```

| Transition                      | Trigger                                                                                              | Hook                                               | Capacity       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------- |
| join                            | `connectToRoom`, participant not present                                                             | `onJoin({ rejoin: false })`                        | takes a seat   |
| connected → disconnected        | `webSocketClose`/`webSocketError` without a prior `dk:leave`, or reconcile finds no live socket (F9) | `onDisconnect` (new, optional, sync)               | **keeps** seat |
| disconnected → connected        | Same participant connects within grace                                                               | `onJoin({ rejoin: true })`                         | keeps seat     |
| connected → connected (replace) | Same participant connects while connected                                                            | `onJoin({ rejoin: true })`; old socket closes 4001 | keeps seat     |
| connected → removed             | `dk:leave` request (explicit leave)                                                                  | `onLeave({ reason: "left" })`                      | frees seat     |
| disconnected → removed          | `disconnected_at + reconnectGraceMs` passed (alarm, or lazily at admission/reconcile)                | `onLeave({ reason: "expired" })`                   | frees seat     |
| any → removed                   | Room closes                                                                                          | none (as Phase 2)                                  | —              |

- **Explicit vs transient leave.** Only the system request `{ type: "dk:leave" }` is an explicit leave. The server commits the removal, answers, then closes with 1000. Close codes are **not** interpreted, because browsers send 1001 on navigation and other codes on network loss, so they are unreliable intent signals.
- **`reconnectGraceMs`:** default 30 s, range 0 to 1 h. `0` restores Phase 2 behaviour: an immediate leave on drop, with reason `"expired"`.
- **Grace expiry timer:** a Durable Object **alarm** set to the earliest pending expiry.
  - Alarms are at-least-once, so the handler is idempotent: it removes only participants whose expiry has passed, then re-arms for the next one.
  - Admission and reconcile also expire lazily, so correctness does not depend on the alarm firing on time.
  - An alarm does not keep the object awake while it waits; it is a scheduled wake-up.
  - Platform note: alarms can be delayed by up to about a minute during failover (PLATFORM_NOTES).
  - Applications cannot define their own `alarm()` on the room class today. If they need alarms later, the SDK must multiplex them (Q7).

### D.3 Authorization by session (Q8, approved with conditions)

The **session** (the participant membership of an authenticated identity in one room) is the unit of identity, request ledger, in-flight tracking and membership. The session's **current connection** is the only channel allowed to act for it.

| Condition (Q8)                                       | Mechanism                                                                                                                                                                                                                                                      |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Worker re-authenticates on every (re)connect     | Unchanged contract: every connection goes through the application's Worker and `connectToRoom` (ADR-0017). There is no SDK resume path that bypasses it (Q9).                                                                                                  |
| Client payload participant ids are never trusted     | The sender is always taken from the server-side socket attachment written at admission, never from `payload` or the envelope.                                                                                                                                  |
| Identity only crosses the Worker trust boundary      | `connectToRoom` overwrites the internal identity header. A raw client header is ignored (Phase 2 test).                                                                                                                                                        |
| A replaced connection is invalidated **immediately** | Admission switches `_dk_participants.connection_id` to the new connection in the same synchronous transaction that admits it, then closes the old socket with 4001.                                                                                            |
| A replaced connection cannot process messages        | Messages arriving on it fail the pre-check. Its **in-flight** requests fail the in-transaction re-check (current connection ≠ theirs) and are **aborted without committing**. Admission and critical sections are both synchronous, so they cannot interleave. |
| Only the new connection may act for the session      | Same re-check. A retry of an aborted request on the new connection waits for the original to settle (A.1) and then runs as a fresh request.                                                                                                                    |
| No escalation to other rooms or sessions             | Sessions, ledgers and sockets are per room Durable Object. In-flight and ledger keys are `(participantId, requestId)` inside one room.                                                                                                                         |
| A disconnected (in-grace) session                    | Has no current connection, so nothing can act for it until a re-authenticated reconnect.                                                                                                                                                                       |

**Change from the original draft.** The earlier proposal let an in-flight request from a dropped or replaced connection still commit. That violates the approved condition "a replaced connection cannot process messages". The B2 fix is therefore the **wait-then-re-evaluate** rule in A.1 combined with immediate invalidation, not "commit on the old connection".

### D.4 Duplicate connections

The policy stays **latest-wins**: a new connection replaces the old one with close code 4001. A `reject` alternative ("already connected elsewhere") is not added until a use case requires it.

### D.5 Expiry and capacity

Disconnected participants keep their seat until expiry, so a full room stays full during the grace period. `RoomInfo` gains `connectedCount` next to `participantCount`. `Participant` gains `connected: boolean` and `disconnectedAt: number | null`.

### D.6 Anonymous guests and resume tokens (Q9: not in MVP scope)

Supported users are those the application's Worker can re-authenticate on every connection (cookie, JWT). The SDK does **not** issue or verify resume tokens. Applications with guests can issue their own signed guest id in the Worker.

To keep the door open without building anything now:

- Identity enters a room only through the `connectToRoom` participant argument. A future resume-token verifier would be one more way for the Worker to _derive_ that argument, and would need no room-side change.
- No room-side logic assumes how the Worker authenticated the participant.
- The `dk:` message namespace and the error-code set can grow additively, for example with an `INVALID_RESUME_TOKEN` code later.

---

## 5. Public API and protocol changes (all need approval; experimental API, unpublished)

| Change                                                                                                                                  | Kind                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Response adds `replayed?: true` and `stateVersion?: number`                                                                             | additive (protocol v1)                                                           |
| Error code `IDEMPOTENCY_CONFLICT` (409)                                                                                                 | additive                                                                         |
| `DUPLICATE_REQUEST` removed from `ERROR_CODES` and the protocol (Q2); migration-only `REQUEST_RESULT_UNAVAILABLE` added (409)           | **behavioural change** (approved; unpublished)                                   |
| A request in flight on a replaced connection is aborted, and a retry on the new connection waits for it, then runs fresh (B2 fix, Q8)   | **behavioural change** (approved)                                                |
| System requests `dk:leave`, `dk:sync`; system event `dk:state`; `dk:welcome` adds `stateVersion`, `state?`                              | additive (the `dk:` namespace was reserved for this)                             |
| `defineRoom` options: `sync.view`, `reconnectGraceMs`, `onDisconnect`, `maxResultBytes`, `maxStateBytes`, `maxRequestIdsPerParticipant` | additive (`defineRoom` gains a 4th type parameter `View`, defaulting to `never`) |
| `onLeave` reasons: `"disconnected" \| "stale"` → `"left" \| "expired"`                                                                  | **breaking** (experimental API)                                                  |
| `Participant.connected`, `Participant.disconnectedAt`, `RoomInfo.connectedCount`                                                        | additive                                                                         |
| Storage schema v1 → v2 (`_dk_requests_v2`, participant status columns)                                                                  | migration (ADR-0016 rules)                                                       |

## 6. Implementation order (each step: tests first, then all gates, then a report)

1. **3.0 Pipeline hardening (no API change): ✅ DONE 2026-12-02** (see PHASE_2_REVIEW.md › Resolution log).
   - B1: encode the result inside the transaction.
   - B1b: isolate FIFO links and add a top-level guard.
   - Regression tests reproducing probes P1 and P1b.
   - Tests for the untested paths from the review: `onLeave` failure, cross-connection event order, `webSocketError`.
2. **Schema v2 migration infrastructure:**
   - a multi-step migration test (v1 database with rows → v2);
   - a "newer than supported" guard test, kept from Phase 2.
3. **3.1 Idempotency: ✅ DONE 2026-12-02** (see SLICE_3_1_DESIGN.md › Implementation notes):
   - fingerprint;
   - ledger v2 with replay and conflict;
   - in-flight coalescing;
   - count cap;
   - tests: lost-response replay; conflict on payload and type; coalescing across two connections (P2); eviction between original and retry; cap eviction; mutation tests for each mechanism.
4. **3.2 State guarantees and sync:**
   - `maxStateBytes`;
   - `stateVersion` in responses;
   - `sync.view`, `dk:state`, `dk:welcome.state`, `dk:sync`;
   - tests: per-participant view secrecy; order (response → state → events); reconnect snapshot; no `dk:state` after a rollback.
5. **3.3 Session recovery:**
   - participant status columns;
   - `dk:leave`;
   - grace period with alarm and lazy expiry;
   - `onDisconnect`;
   - session-scoped re-check;
   - tests: transient drop → reconnect within grace (no `onLeave`, seat kept); expiry through `runDurableObjectAlarm`; explicit leave; abort (F9) → disconnected, not removed; capacity during grace; in-flight request commits across the drop and the retry replays.
6. **Docs:** PROTOCOL, ERROR_CODES, ROOM_LIFECYCLE, ARCHITECTURE, ACCEPTANCE_CRITERIA; move the approved ADR drafts into DECISIONS.md.

---

## 7. ADR drafts

These remain **Proposed**. Each moves to `docs/DECISIONS.md` as Accepted only after its slice is implemented and reviewed, even where the underlying question was approved in §8.

### ADR-0019 (draft): Idempotency v2 — fingerprinted ledger with stored results

- Status: **Proposed**
- Decision:
  - The ledger stores SHA-256(canonical `[type, payload]`), the encoded result, and `stateVersion` per (participant, request id), committed with the transition.
  - Same fingerprint → replay. Different fingerprint → `IDEMPOTENCY_CONFLICT`. In-flight duplicates coalesce. Rejections are not recorded.
  - Bounded by time (`requestIdRetentionMs`) and count (`maxRequestIdsPerParticipant`).
  - `DUPLICATE_REQUEST` is removed. Legacy ledger rows answer `REQUEST_RESULT_UNAVAILABLE` and are exempt from cap eviction.
- Consequences:
  - Lost responses become recoverable (B3).
  - Storage per participant is bounded (B4).
  - Requires a non-destructive in-place v1 → v2 migration (Q4).

### ADR-0020 (draft): Pipeline hardening — result encoding inside the transaction, isolated FIFO links

- Status: **Implemented in Slice 3.0** (bug fix; no API change). Awaiting maintainer acceptance into DECISIONS.md.
- Decision:
  - Handler results are JSON-encoded and size-checked inside the transaction.
  - Each per-connection FIFO link catches its predecessor's failure.
  - `#processRequest` has a top-level guard that answers `INTERNAL_ERROR`.
- Consequence: fixes B1 and B1b. A result that is not JSON-serializable becomes a rollback, not a silent commit.

### ADR-0021 (draft): Authoritative state sync through versioned per-participant view snapshots

- Status: **Proposed**
- Decision:
  - Opt-in `sync.view(state, participant)`.
  - `dk:state { version, state }` is sent to every connected participant after each state-changing commit, in the order response → `dk:state` → events.
  - `dk:welcome` carries the joiner's view. `dk:sync` returns it on demand.
  - No patches and no event replay log.
  - `maxStateBytes` bound.
- Consequences:
  - The client's source of truth is the latest snapshot.
  - Missed frames self-heal.
  - Bandwidth is O(participants × view) per change; revisit with load-test data.

### ADR-0022 (draft): Session model — participant-bound sessions with a reconnect grace period

- Status: **Proposed**
- Decision:
  - Participant status is connected or disconnected. `reconnectGraceMs` defaults to 30 s.
  - The only explicit leave is `dk:leave`. Expiry is driven by an alarm, plus lazy expiry.
  - Identity, ledger and membership are per session. Only the session's current connection may act. Requests in flight on a replaced connection abort, and retries wait, then re-evaluate (fixes B2).
  - Duplicate connections are latest-wins.
  - No SDK resume tokens; the Worker re-authenticates on reconnect.
  - `onLeave` reasons become `left` | `expired`, and `onDisconnect` is added.
- Consequences:
  - Transient drops no longer churn `onLeave`/`onJoin`.
  - Seats are held during grace.
  - The SDK owns the class's `alarm()` handler.
  - Session recovery moves from Phase 4 to Phase 3 (Q1).

---

## 8. Maintainer decisions

| #   | Question                                         | Decision (2026-12-02)                                                                                                                                                                                                 |
| --- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | Move session recovery from Phase 4 into Phase 3? | **Approved.** Order: 3.0, then idempotency (3.1), then state (3.2), then session recovery (3.3).                                                                                                                      |
| Q2  | Fate of `DUPLICATE_REQUEST`                      | **Approved with migration safety:** removed from the new protocol. Replay, conflict on a different payload or type, and wait-for-in-flight. A migration-compatibility code is allowed (`REQUEST_RESULT_UNAVAILABLE`). |
| Q3  | Record deterministic rejections?                 | Open; recommendation: no                                                                                                                                                                                              |
| Q4  | Drop v1 ledger rows?                             | **Rejected.** Non-destructive in-place migration; legacy rows never re-execute (A.2). Feasibility probed locally.                                                                                                     |
| Q5  | Default limits                                   | Open; recommendation unchanged                                                                                                                                                                                        |
| Q6  | Frame order                                      | **Resolved (Slice 3.2):** response first, then `dk:state` / `dk:sync-error`, then events (SLICE_3_2_DESIGN.md §7).                                                                                                    |
| Q7  | Application alarm hook                           | Open; recommendation: not now                                                                                                                                                                                         |
| Q8  | Authorization by session                         | **Approved with conditions** (D.3). This refined the B2 fix to wait-then-re-evaluate.                                                                                                                                 |
| Q9  | Anonymous guests / resume tokens                 | **Not in MVP scope.** No structural barriers (D.6).                                                                                                                                                                   |

## 9. Technical risks that remain

| #   | Risk                                                                                                                                                                                                    | Mitigation / status                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Production behaviour is still unverified: idle hibernation, deploy disconnects, close auto-reply (F3), and **alarm timing** (the grace-period expiry depends on it).                                    | Lazy expiry keeps correctness independent of alarm timing. A real-environment check needs approval.                                               |
| T2  | `crypto.subtle.digest` adds an async step and CPU per request.                                                                                                                                          | Small (≤ 16 KiB input). Measure in Phase 5.                                                                                                       |
| T3  | Ledger with stored results: up to about 4 MiB per participant with the default cap and result size, so storage cost grows with participants.                                                            | Count and size caps, retention, docs. Closed-room cleanup is in Phase 4.                                                                          |
| T4  | Snapshot sync costs O(participants × view) CPU and bandwidth per change. Large states or high-frequency updates (movement ticks) may be too heavy.                                                      | Opt-in. Document "don't sync per-tick positions". Measure, then consider patches or throttling with data.                                         |
| T5  | Repeated JSON parse/stringify of the full state per message (review "minor observations").                                                                                                              | Measure first; an in-memory parsed-state cache keyed by `stateVersion` is the likely fix if needed.                                               |
| T6  | Outbound frame size limits are not documented by Cloudflare (inbound is 32 MiB).                                                                                                                        | `maxResultBytes`/`maxStateBytes` keep frames bounded. Verify in production.                                                                       |
| T7  | Owning `alarm()` limits applications that need their own alarms.                                                                                                                                        | Q7. Additive multiplexing later.                                                                                                                  |
| T8  | Coalescing keeps a socket's FIFO waiting on another connection's request. A slow `validate` therefore delays the retrying connection's later messages.                                                  | This is inherent to ordered delivery. Validate timeouts are a Phase 4 guardrail.                                                                  |
| T9  | No rate limiting yet, so one participant can still create ledger rows at message rate up to the cap.                                                                                                    | The count cap bounds storage. Rate limiting is Phase 4.                                                                                           |
| T10 | R1: rejected-upgrade sockets may pin the instance.                                                                                                                                                      | Measure. Switching to hibernatable accept-and-close is an option.                                                                                 |
| T11 | Storage errors in admission (`fetch`) and in `webSocketClose`/`webSocketError` are still unguarded (outside Slice 3.0's message-queue scope). They surface as an uncaught exception for that one event. | Add the same top-level guard pattern when those paths are touched in Slice 3.3.                                                                   |
| T12 | `REQUEST_RESULT_UNAVAILABLE` tells a client "applied, but no result". Clients must treat it as success-without-result for that id.                                                                      | Document it in the protocol. It only occurs within one retention window after upgrading pre-v2 data, and no such data exists outside tests today. |
