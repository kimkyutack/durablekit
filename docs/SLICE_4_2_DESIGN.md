# Slice 4.2 Design — Validate Deadline, Idle Timeout, Heartbeat

- Status: **Approved baseline (Revision 4, maintainer decision 2026-12-04: Q-A8 VRA trade-off, Q-A9 room cap, Q-A10 budget 2 × `maxStateBytes`, Q-A11 participant-list protection P0, internal sharing before any public type change). Slice 4.2a implemented 2026-12-04 (ADR-0026). Revision 5 (2026-12-04): 4.2b / 4.2c redefined by maintainer decision; 4.2b and 4.2c not started.**
- **4.2a implementation notes:** participant lists are shared per participant revision (an in-memory counter bumped by every `_dk_participants` write in `RoomStore`); their pinned size is budgeted like the state, ≤ 2 · `maxParticipants` · (`MAX_JSON_BYTES` + 256) bytes, so Q-A11 needs no public type change. `ctx.sender` is the frozen entry of the shared list. Line numbers below refer to the pre-4.2a tree.
- Scope: [PHASE_4_PLAN.md §4.C](PHASE_4_PLAN.md) (C6, C7; residues T8 / X6 / X7). Cloudflare Workers + SQLite-backed Durable Objects only.
- Inputs read for this draft: `AGENTS.md`, `docs/PHASE_4_PLAN.md`, `docs/SLICE_4_1_DESIGN.md`, `docs/SLICE_3_3_DESIGN.md`, `docs/DECISIONS.md` (ADR-0011 – ADR-0025), `docs/PROTOCOL.md`, `docs/ROOM_LIFECYCLE.md`, `docs/PLATFORM_NOTES.md`, `docs/PLATFORM_SPIKE.md`, `src/durable-object/room-object.ts`, `src/room/define-room.ts`, `src/room/types.ts`, `src/protocol/envelope.ts`, `src/protocol/error-codes.ts`, `tests/room/alarm.test.ts`, `tests/room/handshake.test.ts`, `tests/room/fixture/gates.ts`.
- Cloudflare facts were re-read on 2026-12-04 from the official pages listed in §1.8. Where the docs are silent, this document says so and does not assume behaviour.
- Line numbers refer to the working tree on 2026-12-04 (Slice 4.1 uncommitted).
- **Revision 2 (2026-12-04, maintainer review follow-up):** added §4.8 (limits on outstanding `validate` runs), rewrote §6.2 (heartbeat ingress policy and reserved-message contract), added §6.5–§6.6 (auto-response API and timestamp verification, plan B trigger) and §5.7 (activity time); updated §5.1, §5.2, §5.4, §9, §11, §13 and §15. Q-C2 is the only earlier recommendation that changed (see §13). Other first-draft decisions are unchanged.
- **Revision 3 (2026-12-04, resource-cap arithmetic review):** rewrote §4.8 against the 4.1 accounting code (§4.8.1–§4.8.7). Revision 2's participant au limit (196 736 au) and both "three quarters stay usable" statements were shown not to hold and were removed or replaced; proposed two accounting-rule changes (Q-A8, Q-A9) without new options or 4.1 capacity changes; added worked cases C1–C9 and an open memory question (Q-A10). Updated §9 (OR4, OR5), §11, §13 and §15.
- **Revision 3 final gate (2026-12-04):** added §4.8.8–§4.8.11 after checking `admission.ts` and the `validate` call path. O6 cannot be reused unchanged (allowance release is keyed by the current owner); the minimal change is `allowanceOf` + `orphan()`. Q-A9 invariants and the empty exception are defined; Q-A10 recommends frozen state sharing per `stateVersion` and documents the unmeasured memory bound. Updated §4.8.7, §13, §14 and §15.
- **Revision 5 (2026-12-04, maintainer decisions on the 4.2b review):** **4.2b = idle timeout + SDK-handled `dk:ping`** (no auto-response, no timestamp dependency); **4.2c = auto-response and its optimization**. The normative 4.2b design is [SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md); it wins where it differs from §5–§6 here. Aligned in this document: §5 (deadline formula, closing sockets, shared eligibility predicate, constructor stamp, commit-then-close, lazy sweep, per-sweep cap), §6 (scope note), §7.3 S8, §11, §13 (status note), §14. Decided: review Q-1, Q-2, Q-3, Q-4, Q-6, Q-10, Q-11, Q-12. Final approval (2026-12-04): Q-5, Q-7, Q-8, Q-9, Q-13, Q-14 decided — no open question; ADR-0027 written.
- **Revision 4 (2026-12-04, final P0 corrections):** added §4.8.12 (the allowance is returned at the deadline and the pool at settle; `allowanceReleased`; split `release`; `VRA` limit; isolation trade-off stated), §4.8.13 (cross-version snapshot bound, reference-counted snapshots, pinned-snapshot budget; participant-list copies raised as Q-A11) and §4.8.14 (tests FG13–FG27). Notes added to §4.8.3, §4.8.4, §4.8.8, §4.8.9 and §4.8.10; updated §13, §14 and §15.

---

## 1. Current implementation (confirmed in code)

### 1.1 Message path and the per-connection queue

| Step      | Where                                    | Fact                                                                                                                                                                   |
| --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arrival   | `webSocketMessage` (room-object.ts:1123) | Reads the attachment (fail-closed), dispatches `closing` / `pending` / `active`.                                                                                       |
| Admission | `#arrive` (:1167)                        | Synchronous: size → closing mark → ingress token → parse → `dk:sync` token → admission record (Slice 4.1).                                                             |
| Queue     | `#enqueue` (:1438)                       | One promise chain per **connection** (`#chains`). A link waits for its predecessor to _settle_. The admission record is returned in the link's `finally` (:1155–1157). |
| Request   | `#processRequest` (:1488)                | `#checkActive` → fingerprint (`await`) → claim loop (:1531–1569) → ledger decision → `#execute`. The claim is released in `finally` (:1588–1590).                      |
| Validate  | `#execute` (:1594)                       | Payload parse (sync) → `await definition.validate(ctx, payload)` (:1642) with **no deadline**.                                                                         |
| Commit    | `#mutate` (:1655)                        | First statement inside the transaction is `#checkActive` (:1658). Invariant I4 (:1650): no `await` between `validate` resuming and that re-check.                      |

Consequences today:

- A `validate` that never settles keeps its link at the head of the connection's queue **forever**. Later frames from that connection wait (bounded since Slice 4.1 by the participant quota: 32 links, then `queue-full`), the admission record is never returned, and the request-id claim is never released (PHASE_4_PLAN C6; T8 / X6).
- A retry of the same id on the **same, current** connection waits on `holder.settled` (:1568), so it also waits forever. A retry on a **new** connection takes the claim over (D11), so replacement already escapes the wait.

### 1.2 Connection, participant, session

- A participant is the SQLite row (`_dk_participants`); a connection is a socket with an attachment (`connectionId`). `#checkActive` (:1780) requires: room open, connection not marked closing, row's `connectionId` equals the sender's and `status = connected`.
- Attachments (:152–231): v1 / v2 `active`, v2 `pending` (`helloDeadline`), v3 `closing` (`reason: "rate-limit"`). The v2 `active` parser **ignores extra fields** (:218), which matters for §5.4.
- Lost connection: `webSocketClose` / `webSocketError` → `#handleDisconnect` (:1954) → `#loseConnection` (:1971). Grace 0: row deleted, `onLeave("disconnected" | "stale")`. Grace > 0: `markDisconnected`, `onDisconnect({ cause })`, `expiresAt = now + grace`, alarm rescheduled.
- Stale repair: `#reconcileParticipants` (:2082) finds `connected` rows without a live admitted socket (`cause: "stale"`). It cannot detect a **half-open** socket, because that socket is still listed by `getWebSockets()`.
- `DisconnectContext.cause` is `"closed" | "error" | "stale"`; `LeaveContext.reason` is `"left" | "expired" | "disconnected" | "stale"` (types.ts).

### 1.3 Alarm (SDK-owned, Slice 3.3 D20/D21/D28)

- `alarm` is an own, non-writable property (:489–509); subclass overrides are ignored and reported.
- One slot, recomputed from durable data: `#wantedAlarm` (:2153) = min(`store.nextExpiry()`, pending `helloDeadline`s, repair hint), floored by the failure back-off.
- `#scheduleAlarm` (:2172) appends to `#alarmChain`, so recomputations never overlap; `setAlarm` failures retry with 1–32 s back-off.
- `#runAlarm` (:2214): reconcile → close timed-out handshakes → expire due rows → recompute. Never throws, so Cloudflare's own alarm retries are not used.
- Tests force deadlines by rewriting durable data and calling `runDurableObjectAlarm` (alarm.test.ts:86, :116–128), not by sleeping.

### 1.4 Existing timeouts and timers

| Timer                      | Where                                                                                | Durable?           |
| -------------------------- | ------------------------------------------------------------------------------------ | ------------------ |
| `dk:hello` deadline (10 s) | `helloDeadline` in the pending attachment + `setTimeout` backstop (:690–698) + alarm | Attachment + alarm |
| Grace expiry               | `expires_at` in SQLite + alarm + lazy expiry                                         | SQLite             |
| `setAlarm` retry           | `setTimeout` (:2201)                                                                 | Memory             |
| `validate`                 | **none**                                                                             | —                  |
| Idle / heartbeat           | **none**; no `setWebSocketAutoResponse` in `src/` (PHASE_4_PLAN C7)                  | —                  |

### 1.5 Close codes and errors in use

`1000` normal / leave, `1008` handshake, `1009` too large, `1011` bad attachment, `4001` replaced, `4000 + HTTP` for error codes (`4401`, `4403`, `4404`, `4409`, `4410`, `4429`, `4500`, `4503`). Error codes are pre-release and may still change through an ADR (ADR-0015 amendment).

### 1.6 Rate limiting and admission (Slice 4.1)

Every frame of an active connection takes an ingress token; queued links hold admission records against a participant quota and room pools; sustained violation closes 4429 with a v3 `closing` attachment. Lifecycle after a 4429 close still depends on `webSocketClose` arriving (SLICE_4_1 §7.4 table).

### 1.7 What is not present

- No browser/client SDK in `src/` (only Worker-side helpers in `src/worker/room-client.ts`). Any client heartbeat must be specified as protocol and implemented by application clients (or a later client package).
- No clock injection: the code uses `Date.now()` directly.

### 1.8 Cloudflare platform facts (official docs, read 2026-12-04)

Sources: [WebSockets best practices](https://developers.cloudflare.com/durable-objects/best-practices/websockets/), [State API](https://developers.cloudflare.com/durable-objects/api/state/), [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [Base class](https://developers.cloudflare.com/durable-objects/api/base/), [Limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [Workers WebSockets](https://developers.cloudflare.com/workers/runtime-apis/websockets/).

| #    | Fact                                                                                                                                                                                                                                                                     | Stated?                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| CF1  | Incoming protocol **pings** are answered with pongs automatically, without interrupting hibernation; handlers are not called for control frames.                                                                                                                         | Stated                             |
| CF2  | There is **no** documented API for Worker code to send a protocol ping or observe pongs. Browser JS cannot send protocol pings (browser WebSocket API).                                                                                                                  | Docs silent → treat as unavailable |
| CF3  | `setWebSocketAutoResponse(pair)` answers a matching request string with the response string **without waking** a hibernated object and without billable duration. One pair per object; each side ≤ 2,048 characters. Exact-match semantics are implied, not spelled out. | Stated (match rule implied)        |
| CF4  | `getWebSocketAutoResponseTimestamp(ws)` returns the time of the last auto-response for that socket, or `null`. **Whether it survives hibernation is not stated.**                                                                                                        | Partly                             |
| CF5  | One alarm per object; `setAlarm` overwrites; `alarm()` is retried on throw (exponential back-off from 2 s, up to 6 retries); at-least-once; an alarm wakes the object (constructor runs first).                                                                          | Stated                             |
| CF6  | `setTimeout` / `setInterval`, alarms and incoming events prevent hibernation; in-memory state is reset on hibernation.                                                                                                                                                   | Stated                             |
| CF7  | CPU limit 30 s per invocation (configurable to 5 min); waiting on I/O does not count. No separate wall-clock limit for a WebSocket message event is documented.                                                                                                          | Stated                             |
| CF8  | `setHibernatableWebSocketEventTimeout(ms)` exists (max 7 days); what happens on expiry is not stated.                                                                                                                                                                    | Partly                             |
| CF9  | No documented idle timeout for inbound WebSockets through Workers/DOs. Runtime updates and crashes can disconnect clients; clients must reconnect.                                                                                                                       | Stated (no idle figure)            |
| CF10 | `webSocketClose` is not documented as guaranteed on abrupt network loss; `send()` after a failure may silently discard. No dead-peer detection is provided.                                                                                                              | Stated (no guarantee)              |

Local spike results already recorded: auto-response is answered while the object is evicted (PLATFORM_SPIKE F6); hard aborts drop sockets with 1006 and skip `webSocketClose` (F9). The auto-response **timestamp** across eviction has **not** been tested.

---

## 2. Reusable parts

| Need                                                    | Reuse                                                                                                                                                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Late result cannot commit"                             | The single critical section after `validate` with `#checkActive` inside the transaction (I4). The deadline only has to guarantee that the code path that enters `#mutate` runs **once**. |
| Bounding resources held by stuck requests               | Slice 4.1 admission records (participant quota + pools).                                                                                                                                 |
| Timed lifecycle decisions                               | SDK-owned alarm, `#wantedAlarm`, `#alarmChain`, lazy predicates, D22 fences (`connection_id`, `status`) inside one transaction.                                                          |
| Ending a connection without relying on `webSocketClose` | `#loseConnection` with a fenced transition (already used by reconciliation, `cause: "stale"`).                                                                                           |
| Durable per-socket metadata across hibernation          | Attachments (precedent: `helloDeadline`, v3 `closing`).                                                                                                                                  |
| Deterministic tests                                     | `fixture/gates.ts` (deferred gates + event log), `runInDurableObject`, `runDurableObjectAlarm`, attachment / SQL rewrites to make deadlines due (alarm.test.ts AL1/AL4 pattern).         |

---

## 3. Problem definition

- **P-A (validate).** A slow or never-settling `validate` stalls one connection's queue, holds an admission record, holds a request-id claim, and makes same-connection retries wait without bound. JavaScript promises cannot be cancelled, so "timing out" cannot stop the user's code; it can only stop the SDK from **using** its result.
- **P-B (idle).** A half-open socket (peer gone, no close frame) keeps its participant `connected` indefinitely: the seat counts toward `maxParticipants`, the grace period never starts, and broadcasts are sent into the void (CF10, X7).
- **P-C (heartbeat).** Neither side can currently prove liveness. Protocol pings are not usable from Worker code or browsers (CF1, CF2). Any mechanism must keep idle rooms hibernating (cost) and must not punish backgrounded mobile clients with premature evictions.

Non-goals: cancelling user code; CPU-bound `validate` loops (only the CPU limit stops them, CF7); handler timeouts (handlers are synchronous); server-initiated heartbeats; per-type timeouts (Q-E, later).

---

## 4. Design A — Validate deadline

### 4.1 Mechanism

Inside `#execute`, replace the bare `await definition.validate(...)` with a race between the validate outcome and a deadline timer. Only the race's continuation can reach `#mutate`.

```text
start     = when validate is invoked (queue wait, fingerprint and claim wait excluded)
run       = Promise.resolve().then(() => validate(ctx, payload))     // also captures a sync throw
outcome   = await race(run → {ok, value} | {ok:false, error},  timer(validateTimeoutMs) → TIMED_OUT)
clearTimeout(timer)
if outcome is TIMED_OUT:
    reply REQUEST_TIMEOUT (details.reason "validate-timeout")
    hand the admission record to `run` (released when run settles, §4.3)
    report once to onError (phase "validate")
    return                       // the link ends: claim released, queue advances
else: existing path (error → reply; ok → #mutate with the in-transaction #checkActive)
```

**Why a late result can never commit (proof sketch).**

1. `#mutate` for this request is called only on the line after the single `await race(...)`.
2. That continuation runs exactly once, with whichever side settled first.
3. If the timer won, the function returns before `#mutate`. The later settlement of `run` resolves a promise nobody awaits on the commit path; its continuation only releases the admission record.
4. If `run` won, the timer is cleared; a timer callback that is already queued resolves a promise that has lost the race (no effect).
5. I4 still holds: the only `await` between `validate` and `#mutate` is the race itself, and the in-transaction `#checkActive` is unchanged, so a connection closed or replaced during `validate` still cannot commit.

### 4.2 The four moments, separated

| Moment                 | When                                           | Effect                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Timeout response sent  | At the deadline, if `validate` has not settled | `{ id, ok: false, error: { code: "REQUEST_TIMEOUT", details: { reason: "validate-timeout" } } }`. Sent even if the connection was replaced meanwhile (a send on a closed socket is a no-op). |
| Result no longer valid | Same instant                                   | The race is decided; nothing that settles later is read.                                                                                                                                     |
| Handler / transaction  | Never for a timed-out request                  | Proof above.                                                                                                                                                                                 |
| Queue advances         | Same instant (the link returns)                | Next frame of the connection starts. Its `validate` may overlap the orphan in time (§4.5).                                                                                                   |

### 4.3 The trade-off: hold the queue vs. release it

| Option                                                                                                                 | Queue                                                | Orphans                                                               | Verdict                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1: answer at the deadline, keep the link until `validate` settles                                                     | Stays blocked (forever for a never-settling promise) | None                                                                  | Rejected: the stall P-A remains; only the response changes.                                                                                                                                                                                                                                                       |
| Q2: answer and release everything at the deadline                                                                      | Advances                                             | Unbounded: each timed-out `validate` keeps running and holding memory | Rejected: a client can drive a slow `validate` repeatedly.                                                                                                                                                                                                                                                        |
| **Q3 (recommended): answer and advance the queue at the deadline; keep the admission record until the orphan settles** | Advances                                             | Bounded by the Slice 4.1 participant quota (32 links) and room pools  | The stall ends; orphans count against the same budget as queued frames; a never-settling `validate` permanently consumes one record until the instance restarts, which is bounded and visible (`queue-full` for that participant, test-hook counts). Revision 2 adds explicit participant and room limits (§4.8). |

Q3 amends SLICE_4_1 §5.7 ("the record is returned in the link's finally"): the record is returned **once**, either in the link's `finally` (normal) or in the orphan's settlement (timed out). The `admitted = returned` drain check in tests must then wait for orphans to settle (release the gates).

### 4.4 Idempotency and retries

- A timed-out request is a **rejection**: nothing is ledgered (ADR-0014 retention rule). The in-memory claim is released when the link returns (existing `finally`).
- A retry with the same id after the timeout re-runs `validate` and may commit. The orphan of the first attempt can still be running at that moment; it never commits (§4.1). The handler therefore runs at most once per id; **`validate` may run more than once**, possibly concurrently. Documentation must say: `validate` must be free of side effects that cannot be repeated (it already runs again on every rejected retry).
- A retry sent **before** the deadline on the same connection waits behind the original in the FIFO, or on `holder.settled` in the claim loop; both are now bounded by the deadline (T8 / X6 closed for the current-connection case).
- A retry on a new connection: unchanged D11 takeover. The original's deadline later answers on the dead socket (dropped).

### 4.5 Ordering change (ADR-0014 point 3)

Commits and responses of one connection stay in arrival order. What changes: after a timeout, the next request's `validate` may run **while** the orphan of the previous one is still running. Today `validate` already overlaps with other connections' requests and commits, and every decision is re-checked in the transaction, so correctness is unchanged; only application code that assumed "one `validate` at a time per connection" is affected. This needs an ADR-0014 amendment.

### 4.6 Hibernation, eviction, CPU

- The deadline timer is a `setTimeout`, which prevents hibernation (CF6) for at most `validateTimeoutMs`; a pending `validate` that awaits I/O keeps the object active anyway. No durable state is needed: if the object is evicted or crashes, the request, its timer and its orphan disappear together, the client sees 1006, and the unrecorded request may be retried.
- A CPU-bound `validate` blocks the event loop, so the timer cannot fire. Only the CPU limit (CF7) ends it. Out of scope; documented.

### 4.7 Options and errors (proposal)

| Item           | Proposal                                                                                                                                        | Rationale / trade-off                                                                                                                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Option         | `defineRoom({ validateTimeoutMs })`, per room (Q-E: per type later if needed)                                                                   | Matches existing `*Ms` integer options validated by `integerOption`.                                                                                                                                                                                               |
| Default        | **Decision Q-A1.** Recommended 10 000 ms; alternatives 5 000 / 30 000                                                                           | 10 s matches `HELLO_TIMEOUT_MS`, leaves room for one slow external call with a retry, and still bounds a stalled queue. 5 s gives faster recovery but times out legitimate slow APIs, which causes repeated `validate` runs. 30 s makes stalls visible to players. |
| Range          | Integer 100 – 60 000 ms                                                                                                                         | Below 100 ms the timer resolution and I/O scheduling dominate; above 60 s a player-facing request is effectively lost.                                                                                                                                             |
| Disable        | **Not allowed** (like `rateLimit`, which has no off switch)                                                                                     | A disabled deadline re-opens P-A. Rooms with very slow checks can use 60 s.                                                                                                                                                                                        |
| Error          | **Decision Q-A3.** Recommended new code `REQUEST_TIMEOUT` (HTTP 504, no close code), `details.reason: "validate-timeout"`                       | Additive; pre-release codes may still be added (ADR-0015 amendment). `INTERNAL_ERROR` would hide an operational cause; `RATE_LIMITED` would make clients back off wrongly.                                                                                         |
| Retry contract | Same as other unrecorded rejections: resend with the same id; it was not applied.                                                               | PROTOCOL.md §10.4 of SLICE_4_1.                                                                                                                                                                                                                                    |
| `onError`      | Report the timeout once (`phase: "validate"`, a `ValidateTimeoutError`); late settlements are not reported in 4.2 (observability is Slice 4.5). | Keeps logs bounded.                                                                                                                                                                                                                                                |
| Optional, P1   | `ValidateContext.signal: AbortSignal`, aborted at the deadline, so `fetch(..., { signal })` stops early                                         | Additive; reduces orphan lifetime. Not required for safety.                                                                                                                                                                                                        |

### 4.8 Limits on outstanding `validate` runs (revision 3)

Terms: a **running** `validate` has been invoked and its deadline has not passed; an **orphan** is a `validate` whose deadline passed and whose promise has not settled. **Outstanding** = running + orphans. Every outstanding `validate` belongs to a queued link that holds one Slice 4.1 admission record.

Revision 3 re-derives these limits from the 4.1 code (`src/durable-object/admission.ts`). It found that two Revision 2 claims ("8 links" and "196 736 au" leave three quarters for live traffic; "the room keeps 75 % of the shared pool") **do not hold** in the current accounting. §4.8.2 shows why, §4.8.3 states what can be guaranteed, and §4.8.4 lists the minimal design changes that restore a real guarantee for the room's shared pool and remove the participant lock-out (the participant "three quarters" claim is not restored; the participant limit becomes a concurrency cap only). Nothing here is implemented.

#### 4.8.1 The 4.1 accounting, as implemented

Symbols: `N` = the room's effective `maxParticipants` (fixed when the accounting object is created, admission.ts:119–128); `M` = `maxMessageBytes`; `c` = the admission cost of one frame, `4U + 24L + 64B + 512` au (ingress.ts:82); `F(M)` = `4M + min(44M, 88 · 16 400) + 512` (ingress.ts:91).

| Counter                                    | Capacity (code)                                                                              | Who can use it                                                                                                      | Checked                                                                                                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Participant quota (owner `participant(p)`) | `PARTICIPANT_LINKS` = 32 links and `P_cost = max(262 144, F(M))` au (admission.ts:17, :127)  | Every record owned by `p`, in any pool                                                                              | First, for every ordinary frame (:138): `used.au + c ≤ P_cost` and `used.links + 1 ≤ 32`, else `queue-full`                                           |
| Own allowance of `p`                       | `a_links = max(1, floor(1 024 / N))` links and `a_cost = floor(4 194 304 / N)` au (:121–122) | Only `p`, only while seated (has a row)                                                                             | Second (:141, :275–281): own usage fits **and** the allowance-pool total fits. A frame with `c > a_cost` never uses the allowance.                    |
| Allowance pool total                       | 1 024 links, 4 194 304 au                                                                    | Sum of all allowances                                                                                               | With seats ≤ N, `N · a_links ≤ 1 024` and `N · a_cost ≤ 4 194 304` for every N ≤ 1 000, so the total never binds before an individual allowance does. |
| Shared pool                                | 1 024 links and `S = max(4 194 304, F(M))` au (:126)                                         | Everyone: frames beyond an allowance, frames of unseated participants, handshake backlogs, leaves beyond their slot | Third (:144), first come first served; else `room-overloaded`                                                                                         |

So a participant has two different quotas:

- **Nominal quota** (the ceiling): 32 links and `P_cost` au, independent of N.
- **Guaranteed quota** (what nobody else can take): its own allowance, `min(32, a_links)` links and `min(P_cost, a_cost)` au, and only for frames with `c ≤ a_cost`. Everything between the guaranteed and the nominal quota comes from the shared pool and is **best effort**.

For one frame size `c`, the number of links `p` can hold:

```text
guaranteed(c) = c ≤ a_cost ? min(32, a_links, floor(a_cost / c), floor(P_cost / c)) : 0
nominal(c)    = min(32, floor(P_cost / c))                 // reachable only while the shared pool has room
```

Which of the participant's limits binds first: links when `c ≤ P_cost / 32`, au when `c > P_cost / 32`. With the default `M` = 16 KiB, `P_cost / 32` = 24 592 au (about a 6 KiB string payload).

#### 4.8.2 Revision 2 checked against this

| Revision 2 statement                                                                    | Arithmetic                                                                                          | Holds?                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `V_p_links` = 32 / 4 = 8                                                                | Correct as a fraction of the **nominal** quota                                                      | The number is consistent, but "≥ 24 of the participant's 32 links stay usable" is **false** whenever the guaranteed quota is below 32: at N = 100 `p` is guaranteed 10 links (small frames), at N = 1 000 only 1. The other links are shared-pool capacity that other participants may already hold.                                                                                                                                                           |
| `V_p_cost` = floor(`P_cost` / 4) = 196 736 au                                           | Correct only for `M` = 16 KiB (`P_cost` = `F(16 384)` = 786 944). With `M` = 1 MiB it is 1 409 504. | The au limit never protects anything for small frames (links bind first: 8 × 1 256 au = 10 048 au). For large frames the "first request always fits" rule admits one frame larger than the limit; with a worst-case `M` = 16 KiB frame (`c = F(M)` = `P_cost`) **one orphan fills the entire participant quota**, so every later ordinary frame of `p` gets `queue-full` until the orphan settles or the instance restarts.                                    |
| Room: orphans ≤ 256 links / floor(`S` / 4) au, so "≥ ¾ of the shared pool stays usable" | The room counters counted orphans only                                                              | **False.** Running validates hold shared-pool records too, and each of them may become an orphan after the check. Example, N = 1 000, `M` = 16 KiB, worst-case frames: `c` = 786 944 > `a_cost` = 4 194, so every such frame is in the shared pool, which holds floor(4 194 304 / 786 944) = **5** of them. Five running validates fill it, all five time out, and the shared pool stays full; the room cap was never reached because it only counted orphans. |

Conclusion: with the record of an orphan still owned by `p` and the room cap counting orphans only, neither the participant guarantee nor the room guarantee holds. The "75 %" wording is removed from the design.

#### 4.8.3 What the current structure does guarantee (no change to 4.1)

- **Allowance isolation (proved by the code):** a record in `p`'s allowance can only be `p`'s. Outstanding validates of other participants never reduce `p`'s guaranteed quota. _(Revision 4: weakened, and bounded by `VRA`, once allowances are returned at the deadline; see §4.8.12.)_
- **Absolute bound:** every outstanding `validate` holds a record, so their number and au are bounded by the 4.1 capacities: at most 1 024 allowance links + 1 024 shared links room-wide, and at most 32 links / `P_cost` per participant.
- **Not guaranteed:** that a participant keeps any part of its **nominal** quota while its own orphans exist, and that the shared pool keeps any fixed fraction for live traffic.

#### 4.8.4 Minimal design changes (proposed, not implemented; Decision Q-A8, Q-A9)

No new option and no change to any 4.1 capacity or constant. Two accounting-rule changes inside 4.2:

**(1) Orphan owner transfer (Q-A8).** At the deadline, the orphan's record moves from owner `participant(p)` to owner `orphan(p)`, modelled on the 4.1 O6 owner transfer (admission.ts:212–224) but **not** that method unchanged; the final form, with `allowanceOf`, is in §4.8.8: owner counters move, **pools do not change**. The record stays in its pool (allowance or shared) and keeps `p`'s allowance usage (the allowance is still occupied). _(Revision 4 replaces this last point: `p`'s allowance is returned at the deadline; see §4.8.12.)_ Effects:

- The participant quota (32 / `P_cost`) again measures live work only, so an orphan cannot lock `p` out (fixes the `F(M)` case above).
- `p`'s allowance still shrinks by its own orphans (self-inflicted, `p` only).
- Orphans remain bounded by the pools and by the limits below. The record is still returned exactly once, when the orphan settles (V4).

**(2) Room limit on shared-pool records of outstanding validates (Q-A9).** The room counter covers **running and orphaned** validates whose record is in the **shared** pool (validates whose record is in an allowance are excluded: they only affect their own participant). Checked before `validate` is invoked, when the record's pool is already known:

```text
held = shared-pool records of outstanding validates (links, au)
allow if  (held.links + 1 ≤ 256 and held.au + c ≤ floor(S / 4))  or  held.links = 0
```

- `256` = `POOL_LINKS / 4` and `floor(S / 4)` are the shared pool's own capacities divided by four; no new constant.
- The `held.links = 0` clause keeps "one legal frame always fits": a frame with `c > S / 4` can still validate when no other validate holds the shared pool. That happens only when `F(M) > S / 4`, i.e. `M` > 21 834 bytes for worst-case (value-dense) frames.
- Guarantee: shared-pool records of outstanding validates ≤ max(¼ of the shared pool, one frame). For the default `M` = 16 KiB, `F(M)` = 786 944 ≤ 1 048 576, so **at least ¾ of the shared pool (768 links, 3 145 728 au) stays available to frames that are not in a `validate`**.
- Price: in rooms where validated frames do not fit the allowance (large N or large frames), at most this many validates can run at the same time; normal validates finish in milliseconds, so the limit bites mainly when a dependency is slow, which is when protection matters.

**Participant limit with (1) and (2).** Outstanding validates of `p` ≤ `V_p` = 8 links (`PARTICIPANT_LINKS / 4`), counted as running + orphans, keyed by participant id. The separate au limit `V_p_cost` of Revision 2 is **dropped**: after (1) orphans no longer consume the participant quota, running validates are live work already limited by `P_cost`, and the shared share is limited by (2). The 8 is a cap on concurrency per participant, not a capacity promise; how many of the 8 actually fit is decided by the 4.1 accounting (table below).

**If (1) is rejected:** keep Revision 2's participant counters, document that one large orphan can block the participant's ordinary frames until it settles or the instance restarts (`dk:leave` still works through its slot), and remove any fraction guarantee for the participant. **If (2) is rejected:** keep the orphan-only room counter and document only the absolute bound of §4.8.3.

**Rejections (existing reasons, unchanged from Revision 2).** Participant limit → `RATE_LIMITED` `queue-full`; room limit → `RATE_LIMITED` `room-overloaded`. Neither is a violation, neither is ledgered. Without (1)/(2) the same reasons come from the 4.1 checks themselves.

#### 4.8.5 Worked cases (4.1 constants, with changes (1) and (2))

Defaults unless stated: `M` = 16 KiB, so `P_cost` = 786 944 au, `S` = 4 194 304 au, room validate limit 256 links / 1 048 576 au. Frame sizes:

- **small**: a 100-byte frame with 10 JSON values and 2 containers: `c` = 4·100 + 24·9 + 64·2 + 512 = **1 256 au**;
- **max**: the worst-case cost of a 16 KiB frame, `c = F(M)` = **786 944 au** (a value-dense frame; a 16 KiB frame that is mostly one string costs about 66 000 au).

| #   | Case                                                                                       | Own allowance `a_links` / `a_cost`                 | Guaranteed links for `p`                             | Nominal links for `p` | Participant validate limit                                                                                           | Room validate limit (shared records)                         | Left for frames not in `validate`                                                                                                                                                    | Rejection reason                                                                                                            |
| --- | ------------------------------------------------------------------------------------------ | -------------------------------------------------- | ---------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| C1  | N = 1, small                                                                               | 1 024 / 4 194 304                                  | 32 (quota binds)                                     | 32                    | 8                                                                                                                    | not reached: all records fit the allowance                   | `p`: 32 − running links; shared pool untouched                                                                                                                                       | `queue-full` (9th validate)                                                                                                 |
| C2  | N = 1, max                                                                                 | 1 024 / 4 194 304                                  | 1 (`P_cost` binds: 786 944 / 786 944)                | 1                     | 8 nominal; effectively ≤ 6 (5 orphans fit the allowance, floor(4 194 304 / 786 944) = 5, plus 1 in the shared share) | 1 max frame (786 944 ≤ 1 048 576; a second would exceed)     | Without (1): **0** while one max orphan exists. With (1): 1 live max frame; allowance left 4 194 304 − 786 944 · k for k orphans                                                     | `queue-full` (quota, or the 9th validate); `room-overloaded` once 5 orphans fill the allowance and 1 holds the shared share |
| C3  | N = 100, small                                                                             | 10 / 41 943                                        | 10                                                   | 32                    | 8 (all can be in `p`'s allowance)                                                                                    | Not reached while `p`'s validates fit its allowance          | `p`: 2 guaranteed links + best-effort shared; shared pool untouched by validates in allowances                                                                                       | `queue-full`                                                                                                                |
| C4  | N = 100, max                                                                               | 10 / 41 943 (max frame does not fit: `c > a_cost`) | **0** (4.1 already: max frames are shared-pool only) | 1                     | 8 nominal; effectively 1 room-wide (room validate limit)                                                             | 1 max frame room-wide                                        | Shared: ≥ 4 194 304 − 786 944 = 3 407 360 au (81 %)                                                                                                                                  | `room-overloaded` (room validate limit or shared pool)                                                                      |
| C5  | N = 1 000, small                                                                           | 1 / 4 194                                          | 1                                                    | 32                    | 8: 1 in the allowance, up to 7 in the shared pool                                                                    | 256 links (links bind: 256 · 1 256 = 321 536 au < 1 048 576) | Shared: ≥ 768 links; every seated participant keeps its own 1 guaranteed link                                                                                                        | `queue-full` (participant) or `room-overloaded` (room limit)                                                                |
| C6  | N = 1 000, max                                                                             | 1 / 4 194 (does not fit)                           | **0**                                                | 1                     | effectively 1                                                                                                        | 1 max frame room-wide                                        | Shared: ≥ 3 407 360 au, i.e. 4 more max frames                                                                                                                                       | `room-overloaded`                                                                                                           |
| C7  | Simultaneous timeouts: N = 1 000, small, 300 participants with 8 hanging validates each    | 1 / 4 194                                          | 1 each                                               | 32                    | 8 each                                                                                                               | 256 shared links                                             | 300 orphans sit in the 300 allowances; at most 256 more in the shared pool; the remaining 300 · 7 − 256 = 1 844 requests are refused before `validate`; ≥ 768 shared links stay free | `room-overloaded` (room limit), then `queue-full` per participant after 8                                                   |
| C8  | Running + orphans mixed: N = 100, small, 20 participants each with 3 orphans and 5 running | 10 / 41 943                                        | 10 each                                              | 32                    | 8 each (3 + 5)                                                                                                       | Not reached: 8 ≤ 10 per allowance                            | Each participant: 2 guaranteed links; shared pool untouched                                                                                                                          | `queue-full` for the 9th outstanding validate                                                                               |
| C9  | Same as C7 **without** changes (1)/(2) (Revision 2 counting)                               | —                                                  | —                                                    | —                     | 8 each                                                                                                               | orphans only                                                 | Running validates can take all 1 024 shared links before they time out; after the timeouts the room counter is far above 256, but the shared pool is already full                    | `room-overloaded` for **every** frame that needs the shared pool, until orphans settle                                      |

`M` = 1 MiB (largest allowed): `P_cost` = `S` = 5 638 016 au; a worst-case frame equals the whole shared pool, so at most one such frame (validated or not) can be queued in the shared pool at all — a 4.1 property, not changed here; the room validate limit then reduces to the `held.links = 0` clause.

#### 4.8.6 Lifetime, hibernation, replacement (unchanged from Revision 2)

- All counters are in memory, keyed by participant id, and live exactly as long as the records and the orphans (4.1 O9). Eviction or a crash drops all three together; nothing is restored.
- Connection replacement does not reset them (otherwise reconnecting would bypass the limit).
- A participant that leaves keeps its counters until its orphans settle; its orphans' allowance records are released when they settle. A participant without a seat cannot use an allowance, so its new frames are shared-pool only (4.1).
- The internal test hooks gain the outstanding-validate counters and the `orphan(p)` owner in `accounting()` (internal only).

#### 4.8.7 Facts, open facts, needed changes, decisions

| Kind                            | Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Confirmed in code               | Quota formulas and check order (admission.ts:119–148, :275–281); O6 transfer mechanism (:212–224); records returned once (:227–245); cost formulas (ingress.ts:82, :91); `validate` gets a freshly parsed state snapshot and participant list per call (room-object.ts:1630–1641).                                                                                                                                                                                                                                                                                                                                        |
| Not confirmed                   | **Real memory per outstanding `validate`.** au counts the frame only (4.1 §5.12). Each `ValidateContext` also holds a `JSON.parse` copy of the room state (up to `maxStateBytes`, default 1 MiB, as JSON text) and the participant list, which no limit here accounts for. With the bounds above (up to ~1 024 allowance + 256 shared outstanding validates), state copies could exceed the isolate's memory limit for large states. This also exists today for running validates (one per connection head), but orphans make it longer-lived. Not measured; Cloudflare's memory limit was not re-read for this revision. |
| Needed design change            | (1) orphan owner transfer (final form in §4.8.8); (2) room limit over shared-pool records of running + orphaned validates (§4.8.9); drop `V_p_cost`; frozen state sharing (§4.8.10).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Decisions before implementation | Q-A8, Q-A9, Q-A10 — resolved as recommendations in the final gate (§4.8.8–§4.8.10), pending maintainer approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

#### 4.8.8 Final gate — Q-A8: ownership transfer at the deadline

> Revision 4: the owner transfer, conditions 1, 2, 4, 5 and 6 and the `hasRecords` / `snapshot` changes below stay as written. The allowance rule (item 1, and condition 3 "allowance not returned early") is **superseded by §4.8.12**: the allowance is returned at the deadline, and the pool at settle.

**Facts from the code (admission.ts).**

| Counter                                         | Keyed by                                     | Changed by `#add` (:284–297)                            | Changed by `transfer` (O6, :212–224) | Changed by `release` (:227–245)                                                                                |
| ----------------------------------------------- | -------------------------------------------- | ------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Pool usage (`#pools[pool]`, links + au)         | Pool                                         | +                                                       | **not touched**                      | − (record's pool)                                                                                              |
| Owner usage (`#owners`, links + au)             | `kind\0id` of the record's **current** owner | +                                                       | moved from old owner to new owner    | − (current owner)                                                                                              |
| Own allowance use (`#allowanceUse`, links + au) | Participant id                               | + only if `pool = allowance` and owner is a participant | **not touched**                      | − only if `pool = allowance` **and `record.owner.kind === "participant"`**, using `record.owner.id` (:234–238) |
| Backlog set (`#socketBacklog`)                  | Connection id                                | via `admitBacklog`                                      | deleted for that socket              | − if owner is a socket                                                                                         |
| `admitted` / `returned`                         | —                                            | +1 admitted                                             | —                                    | +1 returned, guarded by `record.released`                                                                      |

Other readers of owner usage: the participant-quota check (:137–139), `hasRecords(p)` for limiter pruning (:248–250, called from room-object.ts:1189), and the test-hook `snapshot()`, which classifies every non-`participant` owner as a socket (:255–260).

**Can O6 be reused unchanged? No.** O6 is `transfer(connectionId, participantId)`: it moves _all backlog records of a socket_ to a participant. It was only ever used for shared-pool records. Reusing its mechanism for an orphan owner `orphan(p)` fails condition 3: `release` would skip the allowance decrement because the owner is no longer a participant, so `p`'s own allowance would stay occupied **forever** after an allowance-pool orphan settles.

**Minimal change (design; not implemented).**

1. `AdmissionRecord` gains an immutable `allowanceOf: string | null`, set by `#add` to the participant id when `pool = allowance`. `release` decrements `#allowanceUse` by `allowanceOf` instead of by the current owner.
2. New method `orphan(record)`: requires `!record.released` and `record.owner.kind === "participant"`; moves owner usage from `participant(p)` to `orphan(p)` (a new owner kind); does not touch pools, allowance use, `admitted` or `returned`. A second call is a no-op.
3. `hasRecords(p)` also returns `true` while `orphan(p)` has records (the limiter keeps `p`'s state while orphans exist; conservative).
4. `snapshot()` reports `orphans` separately (test hooks only).

**Conditions.**

| #   | Condition                                                 | Holds with the change | Why                                                                                                                                                                                                                                                                                                                                    |
| --- | --------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Participant quota released                                | Yes                   | `participant(p)` owner usage −links −au; later frames see the freed quota.                                                                                                                                                                                                                                                             |
| 2   | Total usage unchanged                                     | Yes                   | Pools, `admitted`, `returned` untouched; the sum over owners is unchanged (moved).                                                                                                                                                                                                                                                     |
| 3   | No new shared usage; allowance not returned early or lost | Yes                   | No pool call; `allowanceUse(p)` stays charged until `release`, which now uses `allowanceOf`.                                                                                                                                                                                                                                           |
| 4   | Late completion returns the record exactly once           | Yes                   | Ownership of the `release` call is decided once, in the single race continuation (§4.1): normal path → the link's `finally`; timeout path → the link is marked handed off and its `finally` skips the release; the orphan's settlement (`run.finally`) calls `release`. `release` is idempotent (`released` flag) as defence in depth. |
| 5   | No bypass by replacement or reconnect                     | Yes                   | `orphan(p)` and the outstanding-validate counters are keyed by participant id (Worker-authenticated), not by connection. A new connection of `p` sees the same counters.                                                                                                                                                               |
| 6   | No mismatch after a restart                               | Yes                   | Records, owners, orphans and counters all live in the same instance memory (4.1 O9). Eviction or a crash drops them together; the new instance starts at zero for all of them.                                                                                                                                                         |

#### 4.8.9 Final gate — Q-A9: room limit over shared-pool validates

**Hold object.** Each `validate` that is admitted to run gets one `ValidateHold { participant p, pool, cost c, ended: false }`, created and counted **synchronously** in the same step as the checks, immediately before `definition.validate` is invoked. `end()` is idempotent.

**Counters and invariants.**

| Symbol              | Definition                                                                                              | Invariant                                                                                                                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VS.links`, `VS.au` | Holds not ended whose record is in the **shared** pool (running and orphaned)                           | `VS.links ≤ 256`; `VS.au ≤ max(floor(S / 4), c₀)`, where `c₀` is the cost of a hold admitted while `VS.links = 0` (≤ `F(M)`). For the default `M` = 16 KiB, `F(M)` = 786 944 ≤ 1 048 576, so `VS.au ≤ floor(S / 4)`. |
| `VA(p)`             | Holds not ended of `p` whose record is in `p`'s allowance                                               | Not counted by `VS`; counted room-wide by `VRA` (Revision 4, §4.8.12); bounded by `p`'s own allowance (`a_links`, `a_cost`) through 4.1. Revision 4: no longer affects only `p` (allowance-pool headroom, R17).      |
| `VP(p)`             | All holds not ended of `p` (running + orphaned, any pool)                                               | `VP(p) ≤ 8`                                                                                                                                                                                                          |
| Ownership transfer  | At the deadline the record moves to `orphan(p)`                                                         | `VS`, `VA`, `VP` **unchanged** by the transfer (the record keeps its pool, and the hold keeps `p`).                                                                                                                  |
| Return              | `end()` on settle (before the deadline: in the race continuation; after it: in the orphan's settlement) | Each hold decrements its counters exactly once; the admission record is released exactly once by the same owner of the call (§4.8.8 condition 4).                                                                    |

**Admission rule at `validate` start** (record already admitted by 4.1, so its pool and `c` are known):

```text
if VP(p) ≥ 8                                     → RATE_LIMITED "queue-full"       (validate not invoked)
if pool = shared and VS.links > 0 and
   (VS.links + 1 > 256 or VS.au + c > floor(S/4)) → RATE_LIMITED "room-overloaded"  (validate not invoked)
otherwise: create the hold, add to VP(p) (and VS if shared), invoke validate
```

Revision 4 adds the mirror rule for allowance-pool records (`VRA`, §4.8.12) and the pinned-snapshot check (§4.8.13). All three checks run in the same synchronous block, in this order: `VP(p)`, then `VS` or `VRA` (by the record's pool), then the snapshot budget. A refusal at any step creates no hold and pins nothing.

- **Empty exception, defined:** when `VS.links = 0`, a shared-pool validate is allowed whatever its `c` (it already passed 4.1 admission, so `c ≤ S`). This is the only way `VS.au` can exceed `floor(S / 4)`, and only by one hold.
- **Concurrency:** the checks and the counter updates run in one synchronous block with no `await`, and a Durable Object runs one JavaScript task at a time, so two requests cannot both pass a check that only one of them fits. No over-admission.
- **What is and is not claimed:** the rule bounds how much of the shared pool validates can hold. It does **not** reclaim shared capacity already used by frames that are not in a `validate`, and it does **not** guarantee that 75 % of the shared pool is free: the rest of the pool can still be full of ordinary queued frames, handshake backlogs or leaves (4.1 rules unchanged).

#### 4.8.10 Final gate — Q-A10: memory of `ValidateContext`

> Revision 4: the single cache below is replaced by the reference-counted table and the pinned-snapshot budget in §4.8.13. The count bound here is restated there (1 256 at `N` = 1 000, 1 280 at most, 512 with `VRA`).

**Facts from the code (room-object.ts:1606–1642, room-store.ts:223, :282).** Per `validate` call:

| Data                              | Created per call                                                                                                                                                                           | Held until                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Room row incl. `stateJson` string | Yes: `#checkActive` runs `SELECT * FROM _dk_room` (room-store.ts:223)                                                                                                                      | The `precheck` variable lives in `#execute` until the link ends (it is used again for `sender` in the handler) |
| Parsed state                      | Yes: `JSON.parse(room.stateJson)` (room-object.ts:1637), mutable at runtime, `DeepReadonly` in the type (types.ts; asserted by `@ts-expect-error` in tests/unit/define-room.test.ts:68–75) | As long as the application's `validate` keeps `ctx` (an orphan: until it settles)                              |
| Participant list                  | Yes: `store.listParticipants()` SQL read + `#toParticipant` per row, which `JSON.parse`s each `dataJson` (≤ 4 KiB each)                                                                    | Same                                                                                                           |
| `RoomInfo`                        | Yes: `#info(room)` with `JSON.parse(metadataJson)` and two `COUNT` queries                                                                                                                 | Same                                                                                                           |
| `sender`                          | Yes (from `#checkActive`)                                                                                                                                                                  | Same                                                                                                           |
| Payload                           | Parsed once per request by the payload parser                                                                                                                                              | Same                                                                                                           |

**Can a snapshot be shared for one `stateVersion`?** For the **state**: yes.

- `stateVersion` increases exactly when the stored state JSON changes (room-object.ts:2309–2312), so within one instance `stateVersion` identifies one state.
- The `validate` state is already typed read-only, and DurableKit already deep-freezes parsed state for `sync.view` (`deepFreeze`, room-object.ts:793, :1759, :2400). Sharing therefore keeps the documented contract.

Recommended change (minimal):

- Keep one in-memory cache `{ stateVersion, state: deepFreeze(JSON.parse(stateJson)) }`. A `validate` whose `room.stateVersion` equals the cached version reuses the frozen object; otherwise parse, freeze and replace the cache.
- Runtime behaviour change: an application that mutates `ctx.state` in `validate` (already a type error) now gets a `TypeError` in strict-mode code, which becomes `INTERNAL_ERROR`. This needs an ADR note (ADR-0026) and a changelog line.

For the **participant list**: not without an API change. `Participant.data` is typed `Data`, not read-only, so freezing and sharing it changes a typed contract. Options: P1 change `ctx.participants` to `readonly DeepReadonly<Participant<Data>>[]` with sharing per membership revision, or keep per-call copies.

**Memory bound (count only; bytes not measured).**

- Live state copies ≤ number of distinct `stateVersion`s among outstanding validates (plus the cache). In the worst case, when every outstanding `validate` started on a different version, that is the number of outstanding validates.
- Outstanding validates per room ≤ `VA` total + `VS.links` ≤ min(1 024, N · `a_links`) + 256 (§4.8.9), and ≤ 8 per participant. Participant-list copies have the same count bound.
- **Bytes per copy are not known.** The size of a parsed object relative to its JSON text was not measured, and the isolate memory limit was not re-read for this revision. No byte figure is claimed.

**Where a limit can apply:** the same synchronous check at `validate` start (§4.8.9). That is the only point where a copy can still be avoided.

**Minimum protection before the public beta:**

1. The participant and room limits of §4.8.9.
2. Frozen state sharing per `stateVersion` (removes the copies in the common case, where many validates see the same version).
3. Documentation: `validate` must not retain `ctx` beyond its own lifetime, and large `maxStateBytes` combined with slow validates raises memory use.
4. A measurement task before general availability (Cloudflare, approval needed): memory with `maxStateBytes` = 1 MiB, N = 100, outstanding validates at the limits.

**Not claimed:** that the bound fits the isolate memory limit for the largest states. This is an accepted, documented risk for the beta (Q-A10), not a contradiction in the design.

#### 4.8.11 Final-gate tests (scenarios only; none written)

| ID   | Scenario                                                     | Expected                                                                                                                                                                                                                            |
| ---- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FG1  | Timeout releases the participant quota but keeps total usage | Hooks before/after the deadline: `participants[p]` −1 link / −c; `orphans[p]` +1 / +c; `pools.*` and `admitted − returned` unchanged                                                                                                |
| FG2  | Allowance orphan settles late                                | `allowanceUse(p)` stays charged until settle, then −1 / −c exactly once; `returned` +1; second release call no-op (mutation: release by owner instead of `allowanceOf` → the test fails)                                            |
| FG3  | Shared orphan settles late                                   | `pools.shared` −1 / −c once at settle; `VS` −1 / −c once                                                                                                                                                                            |
| FG4  | Timeout and completion in the same turn                      | Validate resolves in the same macrotask as the timer (gate released from the timer's turn via hooks); exactly one of {response ok, `REQUEST_TIMEOUT`}; one release; counters back to zero                                           |
| FG5  | Many participants approach the room limit together           | 300 participants (N = 1 000, small frames) start validates in one burst: `VS.links` never exceeds 256 (hooks sample after each admission); excess gets `room-overloaded` before `validate-start`                                    |
| FG6  | Empty exception                                              | `VS.links = 0`, one frame with `c > S/4` (large `M` fixture): admitted; a second shared validate: `room-overloaded`                                                                                                                 |
| FG7  | Replacement and reconnect                                    | Orphans of `p` on connection A; replace with B; `VP(p)` and `orphans[p]` unchanged; ninth outstanding validate on B: `queue-full`                                                                                                   |
| FG8  | Restart                                                      | Orphans exist, `evictDurableObject`; new instance: all counters zero; no release reaches the new instance from the old one                                                                                                          |
| FG9  | Shared frozen snapshot                                       | Two validates at the same `stateVersion` get the identical object (`===`); `Object.isFrozen` deep; a mutation attempt throws and the request gets `INTERNAL_ERROR`; a commit then gives the next validate a new object              |
| FG10 | Snapshot after commit                                        | Validate A holds version v, a commit makes v+1, validate B sees v+1; A's object unchanged                                                                                                                                           |
| FG11 | Max state with concurrent validates                          | `maxStateBytes` = 4 MiB fixture, state near the limit, 8 held validates × several participants at one version: one cached state object (identity check), counters at limits; memory itself is not asserted (not measurable locally) |
| FG12 | Limiter pruning with orphans                                 | Participant with orphans only: `hasRecords(p)` true; limiter state kept                                                                                                                                                             |

#### 4.8.12 Revision 4 — Q-A8: allowance returned at the deadline, pool returned at settle

This replaces the allowance part of §4.8.8. Revision 3 kept `p`'s own allowance charged until the orphan settled, so a `validate` that never settles held part of `p`'s allowance until the instance restarted. Revision 4 splits the record's return into two independent parts.

**Required behaviour.**

| Moment                           | Participant allowance (`#allowanceUse(p)`) | Pool usage (`#pools[pool]`) | `admitted` / `returned` | Owner usage                    |
| -------------------------------- | ------------------------------------------ | --------------------------- | ----------------------- | ------------------------------ |
| Deadline (orphan created)        | **returned now** (−1 link, −c)             | unchanged                   | unchanged               | `participant(p)` → `orphan(p)` |
| Late settle of the orphan        | not touched again                          | returned (−1 link, −c)      | `returned` +1           | `orphan(p)` −1 link, −c        |
| Normal end (before the deadline) | returned                                   | returned                    | `returned` +1           | `participant(p)` −1 link, −c   |

**Record state.** `AdmissionRecord` gets two fields next to the existing `released`:

- `allowanceOf: string | null` — immutable; the participant id when `#add` put the record in the allowance pool, else `null`.
- `allowanceReleased: boolean` — `true` from the start when `allowanceOf` is `null`.
- `released` keeps its 4.1 meaning: the record (pool, owner, `returned`) was returned.

A separate flag is needed. The decrement cannot be derived from the current owner (that was Revision 3's bug, §4.8.8), and it cannot be derived from `released`, because at the deadline the allowance is returned while the record is still outstanding.

**Methods.** The two parts are split internally and the public 4.1 entry point is kept:

| Method                                  | Effect                                                                                                                                                             | Idempotence                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `#releaseAllowance(record)` (private)   | If `allowanceOf ≠ null` and not `allowanceReleased`: set the flag, `#allowanceUse(allowanceOf)` −1 link −c, delete the entry at 0 links                            | Guarded by `allowanceReleased`                 |
| `release(record)` (4.1, signature kept) | If not `released`: set it, `returned` +1, pool −c, current owner −c, `#releaseAllowance(record)`, leave slot, backlog set (all as in 4.1)                          | Guarded by `released` (4.1)                    |
| `orphan(record)` (new)                  | If not `released` and the owner is `participant(p)`: move owner usage to `orphan(p)`, then `#releaseAllowance(record)`. No pool, no `admitted` / `returned` change | Second call: owner already `orphan(p)` → no-op |

**Backward compatibility with 4.1 call sites.** `release` is called at room-object.ts:938 (leave slot), :984 (hello slot) and :1156 (the link's `finally`); `transfer` (O6) only moves shared-pool backlog records. In 4.1 the owner of an allowance record never changes, so `allowanceOf` always equals `record.owner.id` when the old code decremented, and `allowanceReleased` is `false` until `release`. Every 4.1 path therefore performs the same decrements as today; only the new `orphan` path differs. No 4.1 constant, quota or rejection reason changes.

**Invariants.**

| #   | Invariant                                                             | Why it holds                                                                                                                                                                                                           |
| --- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | Right after the deadline, `p`'s allowance is returned                 | `orphan` calls `#releaseAllowance` synchronously in the timeout continuation, before any other task can run                                                                                                            |
| I2  | Right after the deadline, pool usage is unchanged                     | `orphan` does not touch `#pools`, `admitted` or `returned`                                                                                                                                                             |
| I3  | A late settle returns the pool usage                                  | The orphan's settlement calls `release`, which returns pool and owner usage once                                                                                                                                       |
| I4  | Neither part is returned twice                                        | Allowance: `allowanceReleased`. Pool, owner, `returned`: `released`. The two guards are independent, so the order deadline → settle and the order settle (normal) → no orphan both decrement each counter exactly once |
| I5  | A `validate` that never settles does not hold `p`'s allowance forever | I1 happens at the deadline whether or not the promise ever settles. Its pool usage remains until the instance resets (4.1 O9); that usage is bounded by §4.8.9 and the allowance-pool validate limit below             |

**Races.**

| Case                                          | Sequence                                                                                                         | Result                                                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Settle before the deadline                    | Race continuation picks "settled"; `orphan` is never called; the link's `finally` calls `release`                | Allowance once, pool once                                                                           |
| Deadline first, settle later                  | Continuation picks "timeout": `orphan` (allowance once); link marked handed off; later `run.finally` → `release` | Allowance once (at deadline), pool once (at settle); the allowance step inside `release` is a no-op |
| Both in one macrotask                         | Only one continuation runs first and decides (§4.1); the other branch is ignored                                 | One of the two rows above                                                                           |
| Never settles                                 | `orphan` only                                                                                                    | Allowance returned; pool held until instance reset                                                  |
| `release` reached before `orphan` (defensive) | `orphan` sees `released` → no-op                                                                                 | No double decrement                                                                                 |
| Connection replaced / reconnect               | Counters are keyed by participant id, not by connection                                                          | Same `VP(p)`, same `orphan(p)`; the new connection sees the returned allowance (intended)           |
| Leave, then rejoin with the same id           | The allowance was already returned at the deadline; the rejoined seat starts from the current `#allowanceUse(p)` | No negative or double decrement (flag)                                                              |
| Eviction / crash / hibernation                | All counters, records and orphans are instance memory (§4.8.6)                                                   | Dropped together; the new instance starts at zero                                                   |

**Consequence that must be decided: allowance isolation.** Returning the allowance at the deadline while keeping the allowance-pool usage means the allowance pool holds usage that no participant's own allowance accounts for. The 4.1 pool total has no spare capacity in many rooms: with `N` = 1, 2 or 4, for example, `N · a_cost = 4 194 304` and `N · a_links = 1 024` exactly. Example, `N` = 2: `p` has one allowance orphan of cost `c`; its allowance is returned and `p` fills it again with live frames; `q` then sends a frame that fits its own allowance, but the pool-total check (admission.ts:281) fails by `c`, so `q`'s frame falls through to the shared pool. The three properties below cannot all hold together:

1. `p`'s allowance is returned at the deadline (maintainer invariant 1 and 5);
2. 4.1 pool capacities are not exceeded (maintainer invariant 2);
3. every seated participant keeps its full guaranteed allowance (§4.8.3, "allowance isolation").

Revision 3 kept 2 and 3. The maintainer requirement keeps 1 and 2, so 3 is weakened. To keep that loss bounded without a new constant, Revision 4 adds a room limit for validates whose record is in the **allowance** pool, mirroring §4.8.9:

```text
VRA = holds not ended whose record is in the allowance pool (running + orphaned), room-wide
allow if VRA.links = 0  or  (VRA.links + 1 ≤ 256 and VRA.au + c ≤ floor(4 194 304 / 4))
otherwise → RATE_LIMITED "room-overloaded" (validate not invoked)
```

- `256` and `1 048 576` are the allowance pool's own capacities divided by four, the same rule as `VS` for the shared pool. `VS` and `VRA` are separate counters; a hold is in exactly one of them, fixed by its record's pool.
- Result: allowance-pool usage held by orphans whose allowance was returned is at most 256 links and 1 048 576 au, plus one frame through the empty exception (only possible when `a_cost` > 1 048 576, i.e. `N` ≤ 3).
- The weakened guarantee, stated exactly: a seated participant's frame that fits its own allowance is admitted to the allowance pool unless orphans hold allowance-pool capacity that the pool total needs. In that case it falls through to the shared pool (best effort, 4.1 order) and is rejected only if the shared pool is also full. No new rejection reason appears.
- Price: room-wide, at most 256 allowance-pool validates can be outstanding at once. Cases C3 and C8 (§4.8.5) stay under it (8 × 20 = 160). In C7, 256 of the 300 allowance validates run and 44 get `room-overloaded`. In C2 (`N` = 1, max frames), one max-frame allowance `validate` fits under 1 048 576 au. A second one (its record is also in the allowance pool, because the first one's allowance was returned at the deadline) gets `room-overloaded` while the first is outstanding.

**Alternatives (for the decision).**

| Option                                                               | Keeps         | Breaks                                                                                        |
| -------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------- |
| **R4 (recommended):** return allowance at the deadline + `VRA` limit | 1, 2          | 3, bounded by `VRA` (≤ ¼ of the allowance pool)                                               |
| Revision 3: return allowance at settle                               | 2, 3          | 1 / I5: a never-settling `validate` holds `p`'s allowance until restart (only `p` affected)   |
| Return allowance, exclude orphan usage from the pool-total check     | 1, 3          | 2: the allowance pool may exceed 4 194 304 au by the orphans' usage (a 4.1 capacity change)   |
| Move the orphan's charge from the allowance pool to the shared pool  | 1, 3 (partly) | The shared pool may be full at the deadline, and the deadline cannot refuse; would exceed `S` |

#### 4.8.13 Revision 4 — Q-A10: snapshots of different `stateVersion`s

Sharing one frozen snapshot per `stateVersion` (§4.8.10) removes copies only when validates see the same version. Validates that start on different versions each pin their own snapshot until they end, and an orphan may never end.

**Theoretical upper bound (arithmetic, not a measurement).** Outstanding validates per room under Revision 3:

```text
outstanding ≤ min(8 · N, min(1 024, N · a_links) + 256)
N = 1 000: min(8 000, 1 000 + 256) = 1 256
N =   512: min(4 096, 1 024 + 256) = 1 280   (largest value over 1 ≤ N ≤ 1 000)
```

With one distinct version per outstanding `validate`, the pinned state as JSON text is at most:

| `maxStateBytes`                   | 1 256 validates        | 1 280 validates        | Revision 4 (`VS` + `VRA` ≤ 512) |
| --------------------------------- | ---------------------- | ---------------------- | ------------------------------- |
| 1 MiB (`DEFAULT_MAX_STATE_BYTES`) | 1 256 MiB (≈ 1.23 GiB) | 1 280 MiB (≈ 1.25 GiB) | 512 MiB                         |
| 4 MiB (`MAX_STATE_BYTES_LIMIT`)   | 5 024 MiB (≈ 4.9 GiB)  | 5 120 MiB (5 GiB)      | 2 GiB                           |

These figures are bytes of **JSON text**. The heap size of the parsed object is a different, unmeasured number, and the isolate memory limit was not re-read for this revision. Reaching the bound needs a commit between every two `validate` starts while all earlier validates are still outstanding. That is possible (other participants' handlers and the alarm commit), but unlikely; the bound is a worst case.

**Retention rules (all options).**

- A table `Map<stateVersion, { state (deep-frozen), jsonBytes, refs }>`. A hold takes one reference at `validate` start (synchronously, with the §4.8.9 checks) and drops it in its `end()` (exactly once).
- An entry is deleted when `refs` reaches 0 and never while `refs > 0`. A running or orphaned `validate` never loses its snapshot.
- There is no separate cache reference. A version that no `validate` references is not kept, so the next `validate` parses again (today's cost, no regression). This removes the stale cache entry automatically.
- `jsonBytes` = UTF-8 length of the stored `stateJson` (exact and cheap; already bounded by `maxStateBytes`).

**Options compared.**

| Option                                                  | Mechanism                                                                                           | Needs a new number?                                      | Liveness when old versions are pinned by orphans                                                               |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| A. Limit on pinned versions (count or `jsonBytes` sum)  | At `validate` start, if the current version is not pinned, pin it only if the limit allows          | Yes (count or byte budget)                               | Validates needing a new version are refused while old pins fill the limit                                      |
| B. Over budget → refuse or delay `validate` start       | Refuse: `RATE_LIMITED` `room-overloaded`, not invoked. Delay: keep the link queued until a pin ends | Same budget as A                                         | Refuse: visible and immediate. Delay: holds the connection queue and the 4.1 record longer; no upper wait time |
| C. Lower existing limits (`maxStateBytes`, `VS`, `VRA`) | Smaller states or fewer outstanding validates                                                       | Changes existing values (not allowed without a decision) | Restricts every room, including rooms that never hang                                                          |

A and B are one mechanism: A defines the budget, and B decides what happens when it is exceeded. Delaying (B-delay) adds an unbounded wait inside the per-connection queue, so B-refuse is the only variant considered.

**Recommended minimum protection for the public beta: a pinned-snapshot budget expressed in the existing `maxStateBytes` (A + B-refuse).**

```text
P = versions with refs > 0;  pinnedBytes = Σ jsonBytes over P
validate start on version v:
  v ∈ P                                    → share, no check
  P = ∅                                    → pin v (always allowed)
  pinnedBytes + jsonBytes(v) ≤ 2 · maxStateBytes → pin v
  otherwise                                → RATE_LIMITED "room-overloaded" (validate not invoked, not ledgered)
```

Why this one:

- It bounds what grows. The count limits of §4.8.9 / §4.8.12 do not depend on state size; this budget does. Pinned JSON text stays at most `2 · maxStateBytes` (2 MiB by default, 8 MiB at the limit), whatever the number of outstanding validates. All of them share those snapshots.
- It needs no new option: the budget scales with the room's own `maxStateBytes`.
- The factor 2 means "the current state plus one state's worth of history". With factor 1, every commit would block new validates for a large state until all validates on the previous version end. With factor 2, a single hung orphan on an old max-size version does not block validates on the current version. The factor is a design choice and is listed as a decision (Q-A10).
- The refusal is visible (`room-overloaded`), applies only to messages with `validate`, and recovers as soon as pins end or the instance resets. Removing a referenced snapshot is never needed.

**Residual risk (documented, not hidden).**

- When orphans that never settle pin old versions, validates on new versions can be refused until the instance resets. This happens only with large states, because small states fit many versions in `2 · maxStateBytes`. It is the deliberate trade against an out-of-memory reset of the whole room.
- **Participant lists are not covered by the state budget.** They are copied per call, not per version (§4.8.10). Each copy holds up to `N` × `MAX_JSON_BYTES` (4 096) bytes of participant data as JSON: at `N` = 1 000 that is about 3.9 MiB per copy, and with 512 outstanding validates about 1.95 GiB, again as JSON text and as arithmetic only. The P1 sharing of §4.8.10 (read-only participant type, shared per membership change) is the fix. This revision raises it as decision Q-A11 and risk R16 instead of hiding it inside Q-A10.

#### 4.8.14 Revision 4 — added tests (scenarios only; none written)

Q-A9, the empty exception and the accounting split:

| ID   | Scenario                                                      | Expected                                                                                                                                                                                                                                                                                                                                    |
| ---- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FG13 | `VS.links = 0`, first shared `validate` with `c > floor(S/4)` | Fixture with `M` > 21 834 bytes and a value-dense frame whose record lands in the shared pool (unseated sender or `c > a_cost`): `validate-start` event; hooks show `VS.links = 1`, `VS.au = c > floor(S/4)`                                                                                                                                |
| FG14 | Second shared `validate` while the first is running           | Gate holds the first; the second gets `RATE_LIMITED` `room-overloaded`, no `validate-start` event for it, its record returned (`pools.shared` back to the first record only), not ledgered                                                                                                                                                  |
| FG15 | Second after the first completes                              | Release the first gate and await its response; `VS` back to 0; the same second request is now admitted (`validate-start`)                                                                                                                                                                                                                   |
| FG16 | First times out; second while it is an orphan                 | After the deadline, hooks show `VS` unchanged and the owner `orphan(p)`; the second gets `room-overloaded`; after the orphan's gate is released and it settles, a third request is admitted                                                                                                                                                 |
| FG17 | Allowance and shared validates are counted apart              | Participant A (small frame, fits `a_cost`) and participant B (`c > a_cost`) hold one `validate` each: `VRA` = 1 / `c_A`, `VS` = 1 / `c_B`; filling `VS` does not refuse A's next allowance validate, and filling `VRA` does not refuse B's next shared validate; timing out A changes `allowanceUse(A)` but neither `VS` nor `pools.shared` |
| FG18 | Concurrent admission at the limit                             | Several sockets send in the same turn while `VS` (and in a second run `VRA`) is one below its limit: exactly one is admitted, the rest get `room-overloaded`; the hook sampled after every admission never shows `links > 256` or `au > floor(pool/4)` (except the FG13 single-hold case)                                                   |

Q-A8 (allowance returned at the deadline):

| ID   | Scenario                                 | Expected                                                                                                                                                                             |
| ---- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FG19 | Deadline of an allowance-pool `validate` | Immediately after the timeout response: `allowanceUse(p)` −1 / −c; `pools.allowance`, `admitted`, `returned` unchanged; owner `orphan(p)` +1 / +c                                    |
| FG20 | Late settle of that orphan               | `pools.allowance` −1 / −c once, `returned` +1, `allowanceUse(p)` unchanged (mutation: decrementing allowance in `release` without the flag → the test fails with a double decrement) |
| FG21 | Never-settling `validate`                | Gate never released: after the deadline, `p` sends frames that use its returned allowance (record pool = allowance when the pool total fits); `VRA` still counts the orphan          |
| FG22 | `VRA` limit                              | 256 allowance-pool validates held room-wide: the 257th (fits its own allowance) gets `room-overloaded`; a frame without `validate` from the same participant is still admitted       |
| FG23 | Isolation loss stays inside the bound    | `N` = 2 fixture: `p`'s allowance orphan + refill; `q`'s next allowance-size frame lands in the shared pool (hook shows pool = shared), not rejected while the shared pool has room   |

Q-A10 (pinned snapshots):

| ID   | Scenario                             | Expected                                                                                                                                                                                                   |
| ---- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FG24 | Reference counting by `stateVersion` | Two validates on v share one entry (`refs` = 2); after both end the entry is gone (hook); the next `validate` on v gets a new object (`!==`)                                                               |
| FG25 | Pinned entry survives later commits  | Orphan pins v; commits make v+1, v+2; the orphan, when its gate is released, still sees the identical frozen v object                                                                                      |
| FG26 | Budget refusal and recovery          | State near `maxStateBytes`; orphans pin v and v+1 (≈ 2 · `maxStateBytes`); a `validate` on v+2 gets `room-overloaded` without `validate-start`; after one pin ends, the next `validate` on v+2 is admitted |
| FG27 | `P = ∅` always admits                | State at `maxStateBytes`, no pins: a `validate` is admitted regardless of the budget                                                                                                                       |

These supersede FG2 (allowance returned at settle) and extend FG11 (one entry per version, plus the budget).

---

## 5. Design B — Idle timeout

> **Revision 5:** idle timeout is **Slice 4.2b**. The normative specification is [SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md) §3–§8; the text below is kept as the design history and was aligned where it conflicted (marked "Revision 5").

### 5.1 Unit and meaning

- Unit: the **connection** (transport liveness). The participant is affected only through the existing lifecycle: the idle connection is treated like a connection lost without a close event.
- Activity: any frame that reaches the SDK on an active socket (including frames later rejected by the rate limiter, which still prove the peer is alive), plus SDK heartbeats answered by the runtime (§6, CF4). Outbound frames never count (CF10).
- Idle: `now ≥ lastActivity + idleTimeoutMs + W`, with `lastActivity` and the margin `W` defined in §5.7.

### 5.2 What happens on idle

The idle sweep runs inside `#runAlarm`, after reconciliation and before expiry:

```text
for each socket with an active or closing (4429) attachment whose row is still bound to it (row.connectionId == attachment.connectionId, status connected):
    if lastActivity + idleTimeoutMs + W <= now:          // §5.7, computed synchronously right before the transaction
        #loseConnection(store, row, "idle")        // fenced transaction; grace > 0 only (mandatory, Revision 5) → onDisconnect({cause:"idle"})
        if committed: flush outbox, then #safeClose(ws, 4408, "IDLE_TIMEOUT")   // Revision 5: close strictly after commit
        if fence miss: no close by idle;  if failed: socket stays open, back-off, retry
```

- The transition happens **before and independently of** the close, because a half-open peer will never answer the close (ADR-0012 (5), CF10). This differs from the 4429 path, which still waits for `webSocketClose`.
- If `webSocketClose` later arrives, `#handleDisconnect` finds the row no longer bound to this connection (fence) and does nothing.
- Frames that still arrive on that socket fail `#checkActive` (row not `connected` for this connection) and are answered `FORBIDDEN`; no closing attachment is needed.
- Revision 5: the WebSocket is closed only after the transition is committed; a fence miss sends nothing; a failed transition leaves the socket open for a retry after the back-off ([SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md) §4.5). Grace is mandatory, so the grace-0 / `onLeave("idle")` path does not exist.
- With grace > 0 the seat is kept and `expiresAt = now + reconnectGraceMs`; a client that was only backgrounded reconnects with its resume token and is **resumed** (no state loss). With grace 0 the membership ends. Documentation will recommend `reconnectGraceMs > 0` whenever `idleTimeoutMs` is set.

### 5.3 Mobile and background clients

- Browsers throttle timers in background tabs (in some cases to about once per minute); mobile OSes may suspend the app, and the socket then dies anyway. A server idle timeout cannot distinguish "backgrounded" from "dead"; only the **grace period plus resume** makes a false idle decision harmless.
- Therefore: idle timeout is **opt-in** (default 0 = off, **decided, Revision 5 / review Q-6**; grace mandatory), with a minimum of 30 s, and the guidance `idleTimeoutMs ≥ 3 × client heartbeat interval` (for example heartbeat 25 s, idle 90 s).

### 5.4 Durable `lastActivity` across hibernation

Memory alone does not work: an idle room hibernates between alarms, each alarm wake starts a fresh instance, and a "first seen at wake time" fallback would postpone detection forever.

| Source                                                          | Durable?                             | Write cost                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `seenAt` in the active attachment                               | Yes (attachment)                     | One `serializeAttachment` at admission, then on frame arrival **only if** `now − seenAt ≥ W` (≤ ~4 writes per idle period per socket with `W = idleTimeoutMs / 4`). Revision 5: on a `closing` socket the value copied by `closingAttachment()` is kept and **never refreshed** |
| `getWebSocketAutoResponseTimestamp(ws)` (4.2c only, Revision 5) | **Unknown across hibernation (CF4)** | None (runtime)                                                                                                                                                                                                                                                                  |

- Attachment encoding: keep `v: 2, phase: "active"` and add an optional numeric `seenAt`. The current parser already ignores extra fields on v2 active attachments (room-object.ts:218), so rolling back to the 4.1 code keeps those sockets working (unlike a new version number, which old code would close with 1011).
- `Date.now()` in a Durable Object is the time at the last I/O, so deadlines are coarse by up to one event; harmless at ≥ 30 s granularity.
- **Gate G1 (stop condition for 4.2c):** the auto-response timestamp is used only after the local checks in §6.5 pass. The exact conditions that switch to plan B are in §6.5. Production behaviour still needs Cloudflare verification (V-H2).

### 5.5 Alarm integration

- Revision 5 (one formula, one predicate): `#wantedAlarm` adds `lastActivity + idleTimeoutMs + W` — the same deadline the sweep uses (§5.7) — for exactly the sockets accepted by the shared `eligible()` predicate that the alarm sweep and the lazy sweep also use; a capped sweep defers the next idle term by a continuation delay ([SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md) §4.2–§4.4). Sockets whose row is not `connected` for them never produce a deadline (no hot loop).
- Revision 5: a lazy idle sweep runs at admission, `dk:hello`, `getRoomInfo` and active-socket frames when its memory gate is open, so alarm write failures cannot leave due sockets unprocessed ([SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md) §4.6).
- Cost: a room with silent but healthy clients (auto-response heartbeats do not wake the object) is woken about once per idle period to re-read timestamps and reschedule. With `idleTimeoutMs` 90 s that is ~960 short wakes per room per day, only for rooms that opt in.
- The alarm handler never throws, so Cloudflare's automatic alarm retries (CF5) stay unused; failed rows go through the existing repair/back-off path.

### 5.6 Options (proposal)

| Item      | Proposal                                                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Option    | `defineRoom({ idleTimeoutMs })`                                                                                                                     |
| Default   | **0 (off)** — decided (Revision 5, review Q-6); range 30 000 – 3 600 000; grace mandatory                                                           |
| Range     | 0, or integer 30 000 – 3 600 000                                                                                                                    |
| Close     | **4408**, reason `IDLE_TIMEOUT`, a `CLOSE_CODES` constant (not an error code), like 4001 — decided (review Q-4)                                     |
| Lifecycle | Decided (review Q-3): new value `"idle"` in `DisconnectContext.cause` only; `LeaveContext.reason` unchanged (grace mandatory); `"stale"` not reused |

### 5.7 Activity time (revision 2)

**Inputs per socket.**

| Name         | Source                                                                                                                                            | Meaning                                           | Survives hibernation                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `seenAt`     | Attachment field (v2 `active`, optional; copied into the v3 `closing` attachment by `closingAttachment()` and never refreshed there — Revision 5) | Last SDK-seen frame, **recorded with throttling** | Yes (attachment)                                                                    |
| `memSeenAt`  | Map in memory, `connectionId → time`                                                                                                              | Last SDK-seen frame, exact                        | No                                                                                  |
| `autoAt`     | `getWebSocketAutoResponseTimestamp(ws)?.getTime()`                                                                                                | Last exact `dk:ping` answered by the runtime      | **Unknown** (§6.5); **not used in 4.2b** (Revision 5); 4.2c only, after G1 and V-H2 |
| `admittedAt` | `seenAt` written at admission (`dk:welcome`)                                                                                                      | Start of the connection                           | Yes                                                                                 |

Revision 5 (review Q-8, final): **counted frame** = a frame on an `active` socket that passed authentication, protocol validation, the ingress token and admission (admitted application requests and `dk:sync`), or a canonical `dk:ping` after its ingress token. Malformed, non-canonical, oversized, rate-limited and admission-rejected frames, frames on `closing` sockets and frames on pending sockets do **not** count. Outbound frames never count. (Superseded first-draft rule: any frame at the very start of the handler.)

**Throttled write.** On an SDK-seen frame: `memSeenAt = now`; and if `now − seenAt ≥ W`, `serializeAttachment({ ...attachment, seenAt: now })`. `W = floor(idleTimeoutMs / 4)`. A write never changes the phase (it never overwrites a `closing` attachment with `active`). With idle off, nothing is written.

**Formula.**

```text
lastActivity = max(seenAt, memSeenAt ?? −∞)                                  // 4.2b (Revision 5)
              (4.2c may add: G1 and V-H2 passed ? (autoAt ?? −∞) : −∞)
idle when     now ≥ lastActivity + idleTimeoutMs + W
```

- The margin `W` compensates the throttling: after hibernation `memSeenAt` is gone and `seenAt` can lag the true last frame by at most `W`, so a close never happens earlier than `idleTimeoutMs` after the true last activity. The latest close is `idleTimeoutMs + W` (= 1.25 × `idleTimeoutMs`) after it, plus alarm latency.
- **No heartbeats** (client sends none; in 4.2b every `dk:ping` is an SDK-seen frame): only SDK-seen frames count. A client that is silent for longer than the timeout is closed. Rooms that enable idle must document "send `dk:ping`".
- **Old sockets without `seenAt`** (admitted by older code or before idle was enabled): Revision 5 — the **constructor** stamps `seenAt = now` on every such socket (the first sweep alone would never be scheduled, because a socket without `seenAt` has no deadline); a socket without a usable `seenAt` is never closed by idle on any path, only stamped. A deploy therefore never closes connected clients at once ([SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md) §7.3).
- **Clock.** `seenAt`, `memSeenAt` and `now` come from `Date.now()` in the object. `autoAt` comes from the runtime; whether it is on the same clock is not documented, so G1 checks it (G1g). If `autoAt > now + 1 000 ms` it is ignored and reported once (defence against skew).

**Which sockets are evaluated.**

| Socket                                            | Evaluated   | Reason                                                                 |
| ------------------------------------------------- | ----------- | ---------------------------------------------------------------------- |
| `active`, row bound to it and `connected`         | Yes         | The normal case                                                        |
| `closing` (4429), row still bound and `connected` | Yes         | Covers a half-open socket after a 4429 decision (R11); same transition |
| Replaced (row bound to another connection)        | No          | Already superseded (4001); its row belongs to the new connection       |
| Row `disconnected` (in grace) or missing          | No          | No live membership to end; grace expiry or nothing applies             |
| `pending`                                         | No          | Has its own `helloDeadline`                                            |
| Stale row (no live socket)                        | Not by idle | Reconciliation (`cause: "stale"`) handles it                           |

**Race with new activity during the alarm.**

- Durable Object events are delivered one at a time between `await`s. The sweep computes `lastActivity` for a socket and runs that socket's fenced transaction in one synchronous step, so no `webSocketMessage` can run in between. A frame that arrives after the transition fails `#checkActive` (`FORBIDDEN`) and the client gets 4408 → reconnect (and resume in grace rooms).
- Exact pings answered by the runtime are not serialized with the alarm. A ping answered in the same instant as the decision can be missed; the window is one event and lies inside the margin `W` only if the client pings at least every `idleTimeoutMs − W`. The guidance (§5.3: idle ≥ 3 × ping interval) keeps that true.
- A frame that arrives while the alarm handler awaits `#alarmChain` updates `memSeenAt`; the next recompute uses it.

**False timeouts on mobile.**

| Situation                                                                                                                                       | What happens                                             | Mitigation                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Tab in background, timers throttled (browsers may delay timers to about once per minute; exact rules vary by browser and are not verified here) | Pings arrive late                                        | Minimum `idleTimeoutMs` 30 s; recommended ≥ 90 s and ≥ 3 × ping interval; `W` adds 25 %                             |
| App suspended by the OS                                                                                                                         | Socket is usually lost anyway                            | Grace period + resume token: the player is resumed, nothing is lost                                                 |
| Network handover (Wi-Fi ↔ cellular)                                                                                                             | Old socket half-open                                     | Idle detects it; the client reconnects on the new network                                                           |
| Grace 0 room with idle on                                                                                                                       | A false idle **ends the membership** (`onLeave("idle")`) | Revision 5: impossible — grace is mandatory when `idleTimeoutMs > 0` (review Q-6; `TypeError` at `defineRoom`, Q-7) |

---

## 6. Design C — Heartbeat

> **Revision 5:** in **4.2b** no auto-response pair is installed; every `dk:ping` reaches `webSocketMessage` and is handled by the SDK (the "SDK fallback" row of §6.2: pong, ingress token, liveness only). Rows and checks that depend on `setWebSocketAutoResponse` or its timestamp (§6.2 row 1, §6.4 trigger, §6.5 G1) belong to **4.2c**. A `dk:ping` on a `pending` socket is closed with 1008 under D26 (review Q-11). Non-canonical `dk:ping` and client `dk:pong` get `INVALID_MESSAGE` and are not activity (review Q-8, Q-9). See [SLICE_4_2B_DESIGN_REVIEW.md](SLICE_4_2B_DESIGN_REVIEW.md) §3, §5, §6.4.

### 6.1 Options compared

| Approach                                                 | Works in browsers | Server learns liveness                   | Keeps hibernation                   | Verdict                  |
| -------------------------------------------------------- | ----------------- | ---------------------------------------- | ----------------------------------- | ------------------------ |
| Protocol ping from client                                | No (browser API)  | No (pongs/pings not observable, CF1/CF2) | Yes                                 | Not usable for detection |
| Protocol ping from server                                | —                 | No API (CF2)                             | —                                   | Not available            |
| App heartbeat through `webSocketMessage`                 | Yes               | Yes                                      | **No**: every ping wakes the object | Fallback only (plan B)   |
| **App heartbeat answered by `setWebSocketAutoResponse`** | Yes               | Yes, through the timestamp (CF4)         | Yes (CF3)                           | **Recommended**          |
| Server-sent heartbeat                                    | Yes               | No (`send` may silently discard, CF10)   | Needs a timer or alarm              | Not needed               |

### 6.2 Protocol and ingress policy (revision 2)

**Frames.**

- `PING_FRAME` (client → server), exact text `{"v":1,"type":"dk:ping"}`, exported from `durablekit/protocol` (with `encodePing()` returning the same string).
- `PONG_FRAME` (server → client), exact text `{"v":1,"type":"dk:pong"}`: an event without payload; old clients already ignore unknown `dk:` events.
- No `id`, like `dk:hello`.
- The SDK calls `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_FRAME, PONG_FRAME))` in the constructor of every room, independent of `idleTimeoutMs` (Q-C1).

**Two ingress paths.**

| Input on the socket                                                                                                                                                            | Path                                                                                                                   | Rate limit / admission                                                                                       | Response                                                                                                              | Effects                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Exactly `PING_FRAME` (byte-identical), runtime auto-response active                                                                                                            | **Cloudflare auto-response**, outside the SDK (CF3): the object is not woken and `webSocketMessage` is not called      | **Not applied**: no ingress token, no admission record, no violation counting — the SDK never sees the frame | `PONG_FRAME` from the runtime                                                                                         | Only the runtime's per-socket timestamp (`autoAt`) changes. No participant lifecycle, no state, no ledger, no `onError`. |
| Exactly `PING_FRAME` but delivered to `webSocketMessage` (the runtime did not auto-respond, e.g. pair replaced by the app, plan B, or a runtime state where it does not apply) | SDK fallback, **general ingress** steps 1–3 (size, closing mark, ingress token), then recognised before the full parse | Ingress token taken like any frame; no admission record (never queued)                                       | `PONG_FRAME` sent by the SDK                                                                                          | Activity (`memSeenAt`/`seenAt`). No lifecycle, state or ledger change.                                                   |
| Any other frame whose `type` is `dk:ping` (whitespace, key order, extra fields, an `id`, a payload)                                                                            | **General ingress**, all existing steps                                                                                | Ingress token, scanner and parse as for any frame; never queued                                              | Recommended (Q-C2): `INVALID_MESSAGE`, `details.reason: "heartbeat-not-canonical"`, `id` echoed if valid; **no pong** | Counts as activity (it is an SDK-seen frame). Nothing else.                                                              |
| `dk:pong` sent by a client                                                                                                                                                     | General ingress                                                                                                        | As any frame                                                                                                 | `INVALID_MESSAGE` (server-only type)                                                                                  | Activity only                                                                                                            |
| Any frame on a `pending` socket that is not an exact ping                                                                                                                      | Handshake rules (unchanged)                                                                                            | —                                                                                                            | non-hello → 1008 `HANDSHAKE_REQUIRED`                                                                                 | —                                                                                                                        |
| Any frame on a `closing` (4429) socket                                                                                                                                         | Unchanged (discarded, close repeated)                                                                                  | —                                                                                                            | none                                                                                                                  | Activity only (§5.7)                                                                                                     |

Notes:

- Q-C2 is revised from the first draft ("answer the non-exact ping with a pong") to "reject with `INVALID_MESSAGE`". Reason: non-canonical pings come from buggy clients; a pong would hide the bug while every such ping wakes the object, which costs more than the canonical path. A rejection surfaces the bug and still keeps the connection alive. Either option leaves rate limiting and validation unchanged.
- A heartbeat, on any path, never runs a hook, never changes `stateVersion`, never writes the ledger, never takes or releases a seat, and never resets the 4.1 violation counter.
- Exact pings bypass the SDK rate limiter by design (the SDK cannot observe them). Their cost and abuse limits on Cloudflare are not documented (V-H4); local tests cannot measure them.
- Pending sockets: an exact ping is answered by the runtime even before `dk:hello`; the hello deadline still applies. Clients should start heartbeats after `dk:welcome`.

**Reserved-message contract (applications).**

| Rule                                                                                        | Enforced today                                                                                                    | 4.2 change                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Applications cannot register handlers for `dk:` types                                       | Yes: `defineRoom().onMessage` throws `TypeError` (define-room.ts:239)                                             | `dk:ping` / `dk:pong` are covered automatically                                                                                                                                                                  |
| Applications cannot emit `dk:` events through `ctx.broadcast` / `ctx.sendTo`                | Yes: `encodeEvent` throws `TypeError` (room-object.ts:2688)                                                       | Covered automatically                                                                                                                                                                                            |
| Clients may send only `dk:hello` (first frame), `dk:leave`, `dk:sync` and `dk:ping` (exact) | `dk:hello` / `dk:leave` / `dk:sync` handled; other `dk:` requests get `UNKNOWN_MESSAGE_TYPE` or `INVALID_MESSAGE` | Document `dk:ping`; `dk:pong` and non-canonical pings get `INVALID_MESSAGE`                                                                                                                                      |
| Applications must not call `ctx.setWebSocketAutoResponse`                                   | **Not enforceable** (the subclass constructor runs after the SDK's and can replace the pair)                      | Documented as SDK-owned, like `alarm()`. P1 self-check: the alarm compares `getWebSocketAutoResponse()` with the SDK pair and reports a mismatch once; it does **not** silently overwrite the application's pair |
| `PROTOCOL.md` reserved-prefix rule                                                          | "The prefix `dk:` is reserved for DurableKit"                                                                     | Add the list of system types and the rule above                                                                                                                                                                  |

### 6.3 Client guidance (documentation only; no client package in 4.2)

- Send `dk:ping` every 25 s while the socket is open; if no `dk:pong` (or any frame) arrives within 2 intervals, close and reconnect with the resume token.
- Do not treat a missing pong while backgrounded as fatal until the app is foregrounded again.

### 6.4 Plan B if the timestamp is unusable (Gate G1 fails)

Remove the exact-match pair (`setWebSocketAutoResponse()` with no argument) and handle every `dk:ping` in `webSocketMessage` through the SDK fallback row of §6.2 (token, pong, `seenAt`). Correct, but every heartbeat wakes the object: cost scales with connected clients × 1 / ping interval. The trigger conditions are in §6.5.

### 6.5 Auto-response APIs and the timestamp (revision 2)

**API review.**

| API                                     | Officially documented (state API page, 2026-12-04)                                                                                                                                                                         | Not documented                                                                                                                                                                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setWebSocketAutoResponse(pair?)`       | Sets **one** request/response pair for all WebSockets of the object; no argument removes it; a matching request is answered without waking a hibernated object and without billable duration; each side ≤ 2 048 characters | Exact-match rule (implied by "matching", not defined); whether the pair persists across eviction or must be set again (the constructor sets it on every start, so DurableKit does not depend on it); request billing of auto-responses; rate limits                                 |
| `getWebSocketAutoResponse()`            | Returns the configured pair or `null`                                                                                                                                                                                      | Whether it reflects a pair set by an earlier instance before eviction                                                                                                                                                                                                               |
| `getWebSocketAutoResponseTimestamp(ws)` | Returns the `Date` of the most recent auto-response sent on that socket, or `null` if none; keeps its value after the pair is removed                                                                                      | **Whether the value survives hibernation or eviction**; whether it is updated while the object is awake (or whether an awake object receives the ping in `webSocketMessage` instead); its clock and resolution relative to `Date.now()` inside the object; behaviour after a deploy |

Nothing in the "Not documented" column is treated as guaranteed. DurableKit uses the timestamp only after the local checks below pass, and the public docs will say that production behaviour is unverified until V-H1/V-H2 are run.

**Local checks in workerd / Miniflare (Gate G1, first task of 4.2c — Revision 5).**

| ID  | Check                                               | Pass condition                                                                                                                                     |
| --- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1a | Exact ping while the object is **awake**            | Pong arrives; `webSocketMessage` not called (event log); timestamp non-null and ≥ the object's `Date.now()` before the ping                        |
| G1b | Exact ping while **evicted** (`evictDurableObject`) | Pong arrives without a constructor run (spike F6 repeated); after a wake (RPC), the timestamp is ≥ the time of the ping                            |
| G1c | Timestamp across eviction                           | Ping, read `T1`, evict, wake, read `T2`: `T2 = T1`                                                                                                 |
| G1d | Pair across eviction                                | `getWebSocketAutoResponse()` after a wake returns the SDK pair (the constructor sets it again; the check records whether the runtime also kept it) |
| G1e | New socket                                          | Timestamp `null` before its first ping; a ping on another socket does not change it                                                                |
| G1f | Non-exact ping                                      | Delivered to `webSocketMessage`; timestamp unchanged                                                                                               |
| G1g | Clock                                               | Timestamp is within ±1 000 ms of the object's `Date.now()` observed in the same test step, never in the future by more than that                   |

**Plan B trigger (decided mechanically, reported to the maintainer).**

- Plan B is applied if **G1b, G1c or G1g fails**, or if G1a shows that an awake object does not update the timestamp **and** does not deliver the ping to `webSocketMessage` (pings would then be invisible).
- If G1a shows that an awake object delivers exact pings to `webSocketMessage` (no auto-response while awake), the design still works: the SDK fallback row of §6.2 answers them and records activity; the timestamp covers the hibernated case. This is recorded, not treated as a failure.
- G1d and G1e are informational unless they contradict the others.
- A local pass does **not** prove production behaviour. If V-H2 later fails on Cloudflare, plan B is applied before general availability; the beta documentation states the dependency.

---

### 6.6 Summary of guarantees used

| Behaviour                                 | Basis                                                  |
| ----------------------------------------- | ------------------------------------------------------ |
| Exact pings answered without waking       | Official (CF3)                                         |
| Timestamp exists per socket               | Official (CF4)                                         |
| Timestamp survives hibernation / eviction | **Local G1 only**, Cloudflare V-H2 pending             |
| SDK never sees exact pings                | Official for hibernated objects; G1a for awake objects |

---

## 7. Lifecycle and state transitions

### 7.1 Request (one link)

```text
queued ──head──▶ checks ──▶ [claim] ──▶ validate ──┬─ settles first ──▶ #mutate ──▶ committed | rejected
                                                  └─ deadline first ──▶ REQUEST_TIMEOUT (link ends, claim released)
                                                                          └─ orphan ──settles──▶ admission record released (no state, no ledger)
```

### 7.2 Connection (active socket)

```text
active ──frame/ping──▶ active (seenAt refreshed, throttled)
active ──idle sweep──▶ row transition (onDisconnect "idle" | onLeave "idle") ──▶ close 4408 ──▶ (webSocketClose: fenced no-op)
active ──close/error──▶ existing paths      active ──replaced──▶ 4001 (existing)      active ──4429──▶ existing
```

### 7.3 Integration scenarios

| #   | Scenario                                    | Sequence and result                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | Idle timeout during `validate`              | The sweep transitions the row first. `validate` later settles → in-transaction `#checkActive` fails → `FORBIDDEN` to a closed socket (dropped); or the deadline fires first → `REQUEST_TIMEOUT`. Never a commit. A client waiting on a slow request still heartbeats, so this needs a dead peer.                      |
| S2  | Heartbeat timeout during `validate`         | Same as S1: there is no separate heartbeat timer; a missing heartbeat is idle.                                                                                                                                                                                                                                        |
| S3  | Replacement during `validate`               | Unchanged D11: new connection takes the claim; the original fails the re-check. Its deadline, if it fires first, answers on the replaced socket (dropped) and releases nothing the new claim needs (token-checked release).                                                                                           |
| S4  | Participant leaves during `validate`        | `dk:leave` on the **same** connection waits behind the link in the FIFO, now at most `validateTimeoutMs`. From another context (row deleted): re-check fails, no commit.                                                                                                                                              |
| S5  | Same id after a timeout                     | Not ledgered → re-executes; the orphan may still run; at most one commit; `validate` may have run twice (§4.4).                                                                                                                                                                                                       |
| S6  | Hibernation                                 | Validate deadline: object cannot hibernate while the timer or the pending `validate` is alive; eviction drops the request (client retries). Idle: recomputed from `seenAt` + auto-response timestamp (G1).                                                                                                            |
| S7  | Alarm runs while another alarm is scheduled | `#alarmChain` serializes recomputation; the run clears `#alarmWritten` and recomputes at the end; per-row fences make a duplicate or early run a no-op.                                                                                                                                                               |
| S8  | Many simultaneous timeouts                  | Validate deadlines are independent timers per link. Idle sweep: one transaction per row; a failing row is reported and repaired later; others continue. Revision 5: a per-sweep cap is decided (P0); leftovers go to the next alarm after a continuation delay, never immediately (SLICE_4_2B_DESIGN_REVIEW.md §4.4). |
| S9  | Room close vs. timeout                      | `closeRoom` closes sockets 4410 and sets `closed`; the sweep only runs for open rooms; a pending `validate` gets `ROOM_CLOSED` at the re-check or `REQUEST_TIMEOUT` if the deadline wins. No commit either way.                                                                                                       |
| S10 | Grace period with missing heartbeats        | A disconnected-in-grace participant has no socket: idle does not apply; expiry unchanged. A connected participant that stops heartbeating becomes disconnected at the idle sweep; the seat is released after `idle + grace` at the latest.                                                                            |

---

## 8. Concurrency safety summary

| Invariant                                     | Holds because                                                                                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| V1: a timed-out request never commits         | Single continuation after the race (§4.1). Mutation check: call `#mutate` from the orphan's continuation → test VT2 must fail.               |
| V2: I4 unchanged                              | No new `await` between `validate` resuming and the in-transaction `#checkActive`. Existing T11/T12 keep guarding it.                         |
| V3: one response attempt per accepted request | Timeout path responds once and returns; late settlement sends nothing.                                                                       |
| V4: admission records returned exactly once   | Ownership moves from the link to the orphan only on timeout. Mutation check: release in both places → accounting test fails.                 |
| V5: idle transition exactly once              | D22 fence (`connection_id`, `status`) inside the transaction; races with `webSocketClose`, reconciliation and a second alarm run are no-ops. |
| V6: no false idle after hibernation           | `seenAt` is durable; the auto-response timestamp is used only if G1 confirms it.                                                             |

---

## 9. Test plan (to be written in the implementation step; nothing written or run yet)

Conventions: deterministic gates and event order (`fixture/gates.ts`); deadlines made due by rewriting attachments/rows and calling `runDurableObjectAlarm`; timeouts in tests are safety nets only. Validate deadlines use a fixture room with a small `validateTimeoutMs` (for example 100 ms) and a gate that is **never released before** the assertion, so the outcome does not depend on timing.

| ID   | Purpose                               | Input                                                 | Expected order / response                                                                                  | State             | Ledger  | Lifecycle                  | Kind                |
| ---- | ------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------- | ------- | -------------------------- | ------------------- |
| VT1  | Timeout answers                       | `gate:inc` on a held gate                             | `validate-start` → response `REQUEST_TIMEOUT` (`validate-timeout`) while no `validate-end`                 | unchanged         | none    | connection stays active    | room                |
| VT2  | Late resolve never commits            | VT1, then release gate                                | `validate-end` recorded, no `handler` event                                                                | unchanged         | none    | —                          | room                |
| VT3  | Late reject is swallowed              | validate rejects after the deadline                   | no second frame; no crash                                                                                  | unchanged         | none    | —                          | room                |
| VT4  | Queue advances at the deadline        | X held, Y behind it                                   | Y answered before X's `validate-end`                                                                       | Y applied         | Y only  | —                          | room                |
| VT5  | Same id after timeout                 | X times out; resend X (open gate)                     | X ok, not replayed; total handler events = 1                                                               | applied once      | `["X"]` | —                          | room                |
| VT6  | Retry queued before deadline          | X held; resend X immediately                          | first `REQUEST_TIMEOUT`, then the retry runs                                                               | applied once      | `["X"]` | —                          | room                |
| VT7  | Orphan holds its record               | held gate, read accounting                            | after timeout `admitted − returned = 1`; after release `= 0`                                               | —                 | —       | —                          | room (hooks)        |
| VT8  | Orphans are bounded                   | 9 requests from one participant, all held             | 8 run `validate`; the 9th gets `RATE_LIMITED` `queue-full` without `validate-start`; release all → drained | —                 | —       | —                          | room (hooks)        |
| VT9  | Option validation                     | invalid `validateTimeoutMs`                           | `TypeError` at `defineRoom`                                                                                | —                 | —       | —                          | unit                |
| VT10 | Replacement + deadline                | held original, replace, deadline                      | new connection's retry ok; original never commits                                                          | applied once      | `["X"]` | old socket 4001            | room                |
| IT1  | Idle closes a silent socket           | `seenAt` rewritten to 0, run alarm                    | close 4408 `IDLE_TIMEOUT`; `onDisconnect({cause:"idle"})` (grace mandatory, Revision 5)                    | hook effects only | —       | row disconnected / removed | room                |
| IT2  | Activity keeps it open                | frame, then alarm before deadline                     | no close; next alarm at `seenAt + idle`                                                                    | —                 | —       | active                     | room                |
| IT3  | Half-open: no `webSocketClose` needed | client never answers close                            | row transitioned anyway                                                                                    | —                 | —       | disconnected               | room (FakeSocket)   |
| IT4  | Fence vs. close race                  | idle sweep and `webSocketClose` for the same socket   | exactly one hook call                                                                                      | —                 | —       | once                       | room                |
| IT5  | Resume after idle                     | grace > 0, idle close, reconnect with token           | `resumed: true`, seat kept                                                                                 | kept              | kept    | connected                  | room                |
| IT6  | Hibernation keeps `seenAt`            | `evictDurableObject`, run alarm                       | deadline from the attachment, not wake time                                                                | —                 | —       | —                          | room                |
| IT7  | Alarm interplay                       | idle + grace expiry + handshake deadlines             | slot = earliest; one run handles all; rerun no-op                                                          | —                 | —       | —                          | room                |
| IT8  | Close vs. idle                        | `closeRoom` then alarm                                | 4410 only; no idle hook                                                                                    | —                 | —       | room closed                | room                |
| IT9  | Off by default                        | `idleTimeoutMs` unset                                 | no idle term in `#wantedAlarm`; no `seenAt` writes                                                         | —                 | —       | —                          | room                |
| HB1  | Exact ping answered                   | send `PING_FRAME`                                     | `dk:pong`; no `webSocketMessage` (event log)                                                               | —                 | —       | —                          | room                |
| HB2  | Ping while evicted                    | evict, ping                                           | pong without constructor run                                                                               | —                 | —       | —                          | room                |
| HB3  | **Gate G1**: timestamp after eviction | ping, evict, read `getWebSocketAutoResponseTimestamp` | recorded result decides §5.4 / §6.4                                                                        | —                 | —       | —                          | room                |
| HB4  | Non-exact ping                        | `{ "type":"dk:ping","v":1 }`                          | `INVALID_MESSAGE` `heartbeat-not-canonical`, no pong (Q-C2); token taken; `seenAt` refreshed               | unchanged         | none    | unchanged                  | room                |
| HB5  | Ping before welcome                   | exact / non-exact on a pending socket                 | exact: pong; non-exact: 1008                                                                               | —                 | —       | pending rules              | room                |
| HB6  | Heartbeat counts as activity          | pings only, alarm past `seenAt + idle`                | not closed (if G1 passes)                                                                                  | —                 | —       | active                     | room                |
| X1   | Hooks-disabled project still passes   | existing suite                                        | unchanged                                                                                                  | —                 | —       | —                          | room-hooks-disabled |

Revision 2 additions:

| ID      | Purpose                                               | Input                                                                                                                                         | Expected order / response                                                                    | State     | Ledger | Lifecycle              | Kind              |
| ------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------- | ------ | ---------------------- | ----------------- |
| OR1     | Participant limit counts running validates            | 8 held validates on one connection's successive requests (each times out), 9th request                                                        | 9th: `queue-full` before `validate-start`                                                    | unchanged | none   | active                 | room (hooks)      |
| OR2     | Replacement does not reset the limit                  | OR1 state, replace connection, new request                                                                                                    | `queue-full` on the new connection                                                           | unchanged | none   | old 4001               | room              |
| OR3     | Settling frees capacity                               | OR1, release one gate                                                                                                                         | next request runs `validate`; counters −1                                                    | applied   | id     | —                      | room (hooks)      |
| OR4     | Room limit counts running and orphaned shared records | fixture with N large enough that frames miss the allowance; 256 held validates in the shared pool (running, not yet timed out), then one more | `room-overloaded` before `validate-start`; the 256 then time out and the limit stays reached | unchanged | none   | —                      | room (hooks)      |
| OR5     | Room au limit and the empty clause                    | one held frame with `c > S / 4` (worst-case large `M`), then a second                                                                         | first admitted (no shared validate held); second `room-overloaded`                           | —         | —      | —                      | room (hooks)      |
| OR6     | Same-id retries cannot exceed the limit               | retry the same id after each timeout 9 times                                                                                                  | 9th retry `queue-full`; handler events 0                                                     | unchanged | none   | —                      | room              |
| OR7     | Not a violation                                       | OR1 repeated                                                                                                                                  | violation counter unchanged (hooks `limiter()`)                                              | —         | —      | no 4429                | room (hooks)      |
| OR8     | Messages without `validate` unaffected                | OR1 state, send a no-validate message and `dk:sync`                                                                                           | both answered normally                                                                       | applied   | id     | —                      | room              |
| OR9     | Eviction resets counters with orphans                 | OR1, `evictDurableObject`, new request                                                                                                        | runs `validate` (counters empty in the new instance)                                         | —         | —      | 1006 old sockets       | room              |
| G1a–G1g | Gate G1 (§6.5)                                        | as listed in §6.5                                                                                                                             | as listed                                                                                    | —         | —      | —                      | room              |
| HB7     | Exact ping bypasses the SDK                           | exhaust ingress tokens, send exact ping                                                                                                       | pong still arrives; violation counter unchanged                                              | unchanged | none   | unchanged              | room (hooks)      |
| HB8     | SDK fallback for exact ping                           | remove the pair in-test, send exact ping                                                                                                      | SDK pong; token taken; no queue entry (accounting unchanged)                                 | unchanged | none   | unchanged              | room (hooks)      |
| HB9     | Heartbeats change nothing                             | many pings (both paths)                                                                                                                       | `stateVersion` unchanged; no hook events; ledger empty                                       | unchanged | none   | unchanged              | room              |
| HB10    | `dk:pong` from client                                 | send `{"v":1,"type":"dk:pong"}`                                                                                                               | `INVALID_MESSAGE`                                                                            | —         | —      | —                      | room              |
| IA1     | Margin `W` prevents early close                       | `seenAt = now − idle` (lagging by < `W`), run alarm                                                                                           | not closed; slot at `seenAt + idle + W`                                                      | —         | —      | active                 | room              |
| IA2     | `autoAt` extends activity                             | G1 passed; `seenAt` old, exact ping recent, run alarm                                                                                         | not closed                                                                                   | —         | —      | active                 | room              |
| IA3     | `autoAt` ignored if skewed                            | stub timestamp far in the future (hooks)                                                                                                      | ignored; reported once                                                                       | —         | —      | —                      | room (hooks)      |
| IA4     | Old socket without `seenAt`                           | attachment without `seenAt`, run alarm                                                                                                        | `seenAt` written, not closed                                                                 | —         | —      | active                 | room              |
| IA5     | Replaced and in-grace rows excluded                   | replaced socket and disconnected row with old `seenAt`                                                                                        | no idle transition for either                                                                | —         | —      | unchanged              | room              |
| IA6     | Closing (4429) half-open socket                       | closing attachment, row still bound, old `seenAt`, run alarm                                                                                  | idle transition happens                                                                      | —         | —      | disconnected / removed | room (FakeSocket) |
| IA7     | Frame during the alarm                                | frame queued while `#runAlarm` awaits `#alarmChain`                                                                                           | `memSeenAt` updated; next slot moves                                                         | —         | —      | active                 | room              |
| IA8     | Throttled writes                                      | 100 frames within `W`                                                                                                                         | exactly one attachment write (hooks counter)                                                 | —         | —      | —                      | room (hooks)      |
| IA9     | Grace required (if Q-B4 = require)                    | `idleTimeoutMs > 0`, `reconnectGraceMs: 0`                                                                                                    | `TypeError` at `defineRoom`                                                                  | —         | —      | —                      | unit              |

Existing suites must stay green unchanged (idempotency, rate-limit, alarm, handshake, session). Mutation checks: V1, V4, fence removal in IT4, deadline started before the queue wait (VT4 timing would break only under load; documented), `seenAt` written on every frame (IT2 write-count assertion).

---

## 10. Local versus Cloudflare verification

| Item                                        | Local workerd / miniflare          | Needs Cloudflare (approval required; nothing claimed)                |
| ------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------- |
| Validate deadline, late discard, accounting | Yes (deterministic)                | CPU-bound `validate` and the CPU limit (V-A1)                        |
| Idle sweep, fences, hooks                   | Yes (forced deadlines)             | Real alarm timing and wake latency (V-I1)                            |
| Attachment `seenAt` across eviction         | Yes (`evictDurableObject`)         | Real idle hibernation (V-I2)                                         |
| Auto-response answered while evicted        | Yes (spike F6)                     | Same in production; billing of auto-responses (V-H1, V-H4)           |
| Auto-response timestamp across hibernation  | Local check G1                     | Production behaviour (V-H2)                                          |
| Half-open sockets / real network loss       | Simulated only (FakeSocket, abort) | Whether and when `webSocketClose`/1006 arrives in production (V-I3)  |
| Edge idle disconnects of WebSockets         | Not observable                     | Whether Cloudflare closes idle sockets on its own (V-I4, CF9 silent) |
| Mobile background behaviour                 | Not observable                     | Browser/OS throttling against the recommended intervals (V-M1)       |
| Deploy disconnects                          | Not observable                     | Reconnect + resume after a deploy (V-D1)                             |

---

## 11. Public beta priorities

| Feature                                    | Priority               | Why before beta                                                                              | Risk if missing                                                | Recommended scope                                                                                                                 |
| ------------------------------------------ | ---------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Validate deadline with late-result discard | **P0**                 | A single stuck `validate` stalls a player's connection and retries indefinitely (C6, T8, X6) | Stuck players, leaked records, support load                    | §4 with Q3 accounting, `REQUEST_TIMEOUT`, `validateTimeoutMs`                                                                     |
| Outstanding-validate limits (§4.8)         | **P0**                 | Without them, never-settling orphans can lock a participant out or exhaust the shared pool   | `queue-full` forever for a player; room-wide `room-overloaded` | §4.8.4: orphan owner transfer, room limit over shared records of outstanding validates, participant count limit; existing reasons |
| `dk:ping` / `dk:pong` + auto-response      | **P0**                 | Cheap; lets clients detect dead connections and reconnect; prerequisite for idle             | Clients hang on dead sockets                                   | §6.2 constants + constructor call; docs                                                                                           |
| Idle timeout (opt-in, default off)         | **P0** (small, opt-in) | Closes X7 for rooms that need seat accuracy                                                  | Half-open sockets hold seats and block grace expiry            | §5 behind `idleTimeoutMs`; gated by G1                                                                                            |
| `ValidateContext.signal`                   | P1                     | Shortens orphan lifetime                                                                     | More concurrent orphans                                        | AbortSignal aborted at the deadline                                                                                               |
| Auto-response ownership self-check         | P1                     | Detects apps overriding the pair                                                             | Silent loss of heartbeat-based idle                            | Report once from the alarm                                                                                                        |
| Per-run cap of the idle sweep              | **P0** (Revision 5)    | Very large rooms only                                                                        | One long alarm run                                             | 256 rows then reschedule                                                                                                          |
| Idle on by default                         | P2                     | Needs field data on mobile                                                                   | False disconnects                                              | Decide after beta metrics                                                                                                         |
| Per-type `validateTimeoutMs`               | P2                     | Q-E                                                                                          | Coarse tuning                                                  | Add if requested                                                                                                                  |
| Client heartbeat helper package            | P2                     | No client SDK exists yet                                                                     | Each app writes its own loop                                   | Later client package                                                                                                              |
| Server-initiated heartbeats                | P2                     | Not needed for detection                                                                     | —                                                              | —                                                                                                                                 |

---

## 12. Conflicts with existing ADRs (none is invalidated here)

| ADR                       | Effect                                                                                                                              | Needed                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| ADR-0014 (pipeline, FIFO) | `validate` of the next request may overlap an orphaned `validate` of the same connection (§4.5); commits and responses stay ordered | Amendment in ADR-0026                                                 |
| ADR-0025 / SLICE_4_1 §5.7 | Record ownership moves to the orphan on timeout                                                                                     | Amendment in ADR-0026                                                 |
| ADR-0015                  | New code `REQUEST_TIMEOUT`; new close code 4408                                                                                     | Allowed pre-release (amendment 2026-12-02); recorded in ADR-0026/0027 |
| ADR-0022                  | New `cause` value `"idle"` (decided, review Q-3)                                                                                    | ADR-0027                                                              |
| ADR-0012 (5)              | Idle transition without `webSocketClose` follows it                                                                                 | —                                                                     |
| ADR-0013                  | `validateTimeoutMs`, `idleTimeoutMs` options; optional `signal`                                                                     | ADR-0026/0027 (public API)                                            |

Proposed: **ADR-0026** Validate deadline; **ADR-0027** Heartbeat and idle timeout. Both to be written in the implementation step after approval.

---

## 13. Decisions for the maintainer

| ID    | Question                                                          | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q-A1  | Default `validateTimeoutMs`                                       | 10 000 ms (range 100 – 60 000, no disable)                                                                                                                                                                                                                                                                                                                                                                      |
| Q-A2  | Orphan accounting                                                 | Q3: keep the admission record until the orphan settles                                                                                                                                                                                                                                                                                                                                                          |
| Q-A3  | Timeout error                                                     | New `REQUEST_TIMEOUT` (504, no close code), `details.reason: "validate-timeout"`                                                                                                                                                                                                                                                                                                                                |
| Q-A4  | `ValidateContext.signal` in 4.2                                   | P1 (after beta) unless cheap during implementation                                                                                                                                                                                                                                                                                                                                                              |
| Q-B1  | Idle default                                                      | Off (0), opt-in, range 30 s – 1 h                                                                                                                                                                                                                                                                                                                                                                               |
| Q-B2  | Lifecycle value                                                   | New `"idle"` for `cause` and `reason`                                                                                                                                                                                                                                                                                                                                                                           |
| Q-B3  | Idle close                                                        | 4408 `IDLE_TIMEOUT` (`CLOSE_CODES`)                                                                                                                                                                                                                                                                                                                                                                             |
| Q-C1  | SDK owns the auto-response pair in every room                     | Yes, always on                                                                                                                                                                                                                                                                                                                                                                                                  |
| Q-C2  | Non-exact `dk:ping` (**revised in revision 2**)                   | `INVALID_MESSAGE` (`heartbeat-not-canonical`), no pong; charged one ingress token; counts as activity. Previous recommendation: answer with a pong                                                                                                                                                                                                                                                              |
| Q-C3  | If Gate G1 fails                                                  | Plan B (woken heartbeats), applied by the mechanical trigger in §6.5                                                                                                                                                                                                                                                                                                                                            |
| Q-D1  | Implementation order and split                                    | 4.2a → 4.2b → 4.2c (§14), each reviewed separately                                                                                                                                                                                                                                                                                                                                                              |
| Q-A5  | Outstanding-validate limits needed (rev. 2)                       | Yes, at participant and room level (§4.8)                                                                                                                                                                                                                                                                                                                                                                       |
| Q-A6  | Size of the limits (**revised in revision 3**)                    | Participant 8 outstanding validates (count only; `V_p_cost` dropped). Room: shared-pool records of running + orphaned validates ≤ 256 links and ≤ floor(`S` / 4) au, or none held. Alternative: ½                                                                                                                                                                                                               |
| Q-A7  | Error for the limits                                              | Existing `RATE_LIMITED` reasons `queue-full` / `room-overloaded`. Alternative: new reason `validate-backlog`                                                                                                                                                                                                                                                                                                    |
| Q-A8  | Orphan accounting split (**revision 4, §4.8.12**)                 | Owner transfer to `orphan(p)` (not O6 unchanged); `allowanceOf` + `allowanceReleased`; `orphan()` returns `p`'s allowance at the deadline, `release()` returns the pool at settle; plus `VRA` ≤ 256 links / 1 048 576 au (empty exception) to bound the resulting loss of allowance isolation. Alternative: Revision 3 (allowance returned at settle). P0                                                       |
| Q-A9  | Room limit (**final gate, §4.8.9**; tests extended in revision 4) | `VS.links ≤ 256`, `VS.au ≤ floor(S/4)` over running + orphaned shared-pool validates, empty exception when `VS.links = 0`; checked and counted synchronously at `validate` start; no 75 % claim; tests FG13–FG18; P0                                                                                                                                                                                            |
| Q-A10 | `ValidateContext` memory (**revision 4, §4.8.13**)                | P0: frozen state shared per `stateVersion` in a reference-counted table (never evicted while referenced) **and** a pinned-snapshot budget `Σ jsonBytes ≤ 2 · maxStateBytes` (or no pin held), refusing with `room-overloaded`. Decide the factor (recommended 2; 1 is stricter but blocks validates after each commit for large states). Byte figures are JSON text, not heap; Cloudflare measurement before GA |
| Q-A11 | Participant-list copies per `validate` (**new in revision 4**)    | Arithmetic bound ≈ 3.9 MiB JSON text per copy at `N` = 1 000, ≈ 1.95 GiB at 512 outstanding validates; not covered by the state budget. Recommended: move the shared read-only participant list (§4.8.10, `DeepReadonly` participant type) from P1 to P0, with an ADR note. Alternative: keep per-call copies and document the risk for the beta                                                                |
| Q-B4  | Idle in grace-0 rooms                                             | Require `reconnectGraceMs > 0` when `idleTimeoutMs > 0` (`TypeError` otherwise)                                                                                                                                                                                                                                                                                                                                 |
| Q-B5  | Idle margin                                                       | `W = idleTimeoutMs / 4` (close between 1.0× and 1.25× the timeout)                                                                                                                                                                                                                                                                                                                                              |
| Q-C4  | Exact ping reaching `webSocketMessage`                            | SDK fallback: pong, ingress token, activity (§6.2)                                                                                                                                                                                                                                                                                                                                                              |
| Q-C5  | Application overriding the auto-response pair                     | Documented as forbidden; P1 self-check reports, never overwrites                                                                                                                                                                                                                                                                                                                                                |

**Revision 5 status (maintainer, 2026-12-04; numbering of the 4.2b review in brackets):** Q-B1 → decided as review Q-6 (off by default, 30 s – 1 h). Q-B2 → decided as Q-3 (`"idle"` in `DisconnectContext.cause`; `LeaveContext.reason` unchanged because grace is mandatory). Q-B3 → decided as Q-4 (4408 `IDLE_TIMEOUT`). Q-B4 → grace mandatory decided (Q-6); enforcement `TypeError` (Q-7). Q-B5 → decided as Q-5 (`W = idleTimeoutMs / 4`). Q-C1, Q-C3, Q-C5 → moved to 4.2c. Q-C2 → decided as Q-9 (`INVALID_MESSAGE`, not activity). Q-C4 → decided through Q-1 (the SDK handles every `dk:ping` in 4.2b). New and decided: Q-1 (slice split), Q-2 (liveness, not AFK), Q-10 (lazy sweep), Q-11 (pending ping → 1008), Q-12 (per-sweep cap). Final approval: Q-8 (only frames past authentication, validation, ingress and admission count), Q-13 (4429 sockets evaluated; close reason kept), Q-14 (V-I1, V-I2, V-D1, V-M1 before public beta; V-I3, V-I4 before GA; V-H*, V-C1 before 4.2c). No open question remains.

---

## 14. Implementation order and scope (after approval)

| Step                                           | Content                                                                                                                                                                                                                                                                                                                                               | Files (expected)                                                                                                                                                                                                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4.2a Validate deadline                         | Option, error code, race in `#execute`, orphan record handover, outstanding-validate limits (§4.8), report, tests VT1–VT10, OR1–OR9, FG1 and FG3–FG27 (FG2 superseded), `VRA` limit, reference-counted frozen state with the pinned-snapshot budget, participant-list sharing if Q-A11 is approved, ADR-0026, PROTOCOL / ERROR_CODES / ROOM_LIFECYCLE | `room-object.ts`, `admission.ts` (`allowanceOf`, `allowanceReleased`, `orphan()`), `internal-test-hooks.ts` (snapshot fields), `define-room.ts`, `types.ts`, `error-codes.ts`, `docs/*`, `tests/room/validate-timeout.test.ts`, fixture room with small timeout |
| 4.2b Idle timeout + SDK heartbeat (Revision 5) | Option (grace mandatory), `seenAt` (constructor stamp, `closingAttachment()` copy), shared `eligible()`, one deadline formula, capped sweep in `#runAlarm` and lazily, commit-then-close 4408, `"idle"` cause, SDK-handled `PING_FRAME` / `PONG_FRAME` without auto-response, ADR-0027; tests per SLICE_4_2B_DESIGN_REVIEW.md §9                      | `room-object.ts`, `define-room.ts`, `types.ts`, `error-codes.ts`, `envelope.ts`, `protocol/index.ts`, `internal-test-hooks.ts`, docs, `tests/room/idle.test.ts`, `tests/room/heartbeat.test.ts`                                                                 |
| 4.2c Auto-response (Revision 5)                | `setWebSocketAutoResponse` pair, G1a–G1g, timestamp as an extra liveness source only after G1 and V-H2, plan B, ownership self-check (Q-C5), HB1–HB3, HB7, IA2, IA3                                                                                                                                                                                   | `room-object.ts`, docs, `tests/room/heartbeat.test.ts`                                                                                                                                                                                                          |

No schema migration is needed (attachments and memory only). No dependency change.

---

## 15. Open risks

| #   | Risk                                                                                                                                                          | Mitigation / status                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1  | Auto-response timestamp may not survive hibernation (CF4 silent)                                                                                              | Gate G1 locally; V-H2 on Cloudflare; plan B                                                                                                                        |
| R2  | A never-settling `validate` permanently holds one record until restart                                                                                        | Revision 4: its participant allowance is returned at the deadline (§4.8.12); its pool usage stays, bounded by `VS` / `VRA` (each ≤ ¼ of its pool); P1 `signal`     |
| R12 | A participant whose dependency hangs is limited to 8 outstanding validates until they settle or the instance restarts                                         | Intended (§4.8); visible as `queue-full`; messages without `validate` keep working                                                                                 |
| R13 | Non-canonical pings now get `INVALID_MESSAGE` instead of a pong (Q-C2 revised)                                                                                | Clients using `PING_FRAME` are unaffected; documented                                                                                                              |
| R14 | Memory of `ValidateContext` (state copy + participant list) is not in au; outstanding validates can multiply it                                               | §4.8.13: state pinned per version under a `2 · maxStateBytes` JSON-text budget; participant lists see R16; heap bytes unmeasured; Cloudflare measurement before GA |
| R15 | Applications that mutate `ctx.state` in `validate` (a type error today) will get `INTERNAL_ERROR` once the state is frozen                                    | ADR-0026 note, changelog; matches the `DeepReadonly` contract                                                                                                      |
| R16 | Participant-list copies per `validate` are not bounded by the state budget (≈ 1.95 GiB JSON text by arithmetic at `N` = 1 000 with 512 outstanding validates) | Q-A11: shared read-only list (recommended P0) or documented beta risk                                                                                              |
| R17 | Allowance isolation is weakened once allowances are returned at the deadline (§4.8.12)                                                                        | Bounded by `VRA` (≤ 256 links / 1 048 576 au of the allowance pool); displaced frames fall through to the shared pool; no new rejection reason                     |
| R18 | Orphans that never settle can pin old state versions; with large states, validates on new versions are refused until the instance resets                      | Deliberate trade against an out-of-memory reset (§4.8.13); visible as `room-overloaded`; factor 2 keeps one old max-size version from blocking                     |
| R3  | `validate` side effects repeat after a timeout                                                                                                                | Documented contract; already true for rejected retries                                                                                                             |
| R4  | CPU-bound `validate` is not covered                                                                                                                           | CPU limit only; documented                                                                                                                                         |
| R5  | False idle on backgrounded mobile clients                                                                                                                     | Opt-in, minimum 30 s, grace + resume guidance                                                                                                                      |
| R6  | Idle-enabled rooms wake about once per idle period                                                                                                            | Documented cost; opt-in                                                                                                                                            |
| R7  | Applications overriding the auto-response pair                                                                                                                | Documented; P1 self-check                                                                                                                                          |
| R8  | Runtime cost/abuse of exact pings bypassing the rate limiter                                                                                                  | Not documented by Cloudflare (V-H4)                                                                                                                                |
| R9  | Rollback to 4.1 code with `seenAt` attachments                                                                                                                | Safe: v2 parser ignores extra fields (verify with a test)                                                                                                          |
| R10 | Production alarm timing, edge idle closes, real network loss                                                                                                  | Cloudflare verification needed (§10); nothing claimed                                                                                                              |
| R11 | 4429-closed half-open sockets still wait for `webSocketClose` (SLICE_4_1 V7)                                                                                  | Idle sweep covers them when idle is enabled; otherwise unchanged                                                                                                   |
