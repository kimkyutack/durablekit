# Slice 4.1 — Message Rate Limits and Queue Budgets: Design

- **Status:** Revision 8 (2026-12-04). **The ten maintainer decisions in §18.3 were approved as recommended on 2026-12-04** (§18.4). Designer decisions are recorded in §18.5. Design only: no source, test or configuration change has been made. Writing tests and implementing still need a separate approval (§19).
- **Revision 8 changes** (final pre-implementation review; everything not listed here is unchanged from rev 7):
  - **Duplicate keys and the post-parse check (§5.9.1, §5.9.4, §5.9.6):** a walk of the `JSON.parse` result cannot recover duplicate keys, so the post-parse check does not fully back up the scanner. Rev 7's "backstop against scanner defects" is narrowed. Scanner exactness must be verified against independent text-level reference counters; a `JSON.parse` reviver is excluded as a reference. A criterion for switching to the O(depth) tokenizer is added.
  - **16 KiB wording (§5.9.2):** 8 192 is the theoretical upper bound, reached only by texts that are not request frames. The largest count in an envelope-valid request frame is **8 177** (calculated).
  - **Basis of "+ 16" (§5.9.7):** not derived from the schema. The fixed envelope has 4 values outside `payload`; 16 is a design margin. Alternatives are listed for the maintainer.
  - **Q-14 (§7.6):** options A, B and C compared on seven criteria; the security limitation of A is recorded.
  - **Attachment recovery (§7.6):** fail-open / fail-closed table over ten conditions; the single fail-open path is named.
  - **Participant queue quota (§5.7.1):** re-checked against the design.
  - **Ten maintainer decisions (§18.3)** with recommendation, pros, cons, status and Cloudflare dependency.
  - **Readiness (§19)** split into five groups. Rev 8 is not implementation approval.
  - Tests T1, T3, T5 and T6 corrected (§12.3).
- **Revision 7 changes** (final design audit; everything not listed here is unchanged from rev 6):
  - **Scanner (§5.9.3):** kept stack-free with O(1) memory. Its exactness on valid JSON is now **proved** from the ECMA-404 grammar (FOLLOW sets for key versus value, escape boundaries, scalar runs), with a case table. Fallbacks (an O(depth) tokenizer, a conservative upper bound) are documented.
  - **Scan trigger** corrected to the exact `U ≥ 2·LIMIT + 1` (32 801), stated as a trigger, not a rejection rule.
  - **Definition (§5.9.1):** a normative counting table, worked counts, duplicate-key semantics (occurrences versus parsed), and the role of the post-parse backstop.
  - **Exact bounds (§5.9.2):**
    - minimum-size lemma U ≥ 2n − 1;
    - default maximum corrected to **8 192** (rev 5/6 said 8 193);
    - **a nested 128 × 128 grid is rejected (16 517 > 16 400)**; only a flat 16 384-element array passes. Rev 6's wording is corrected.
  - **Memory accounting (§5.12):** components, lifetimes and the basis of each constant. au are not bytes; the room budget does not guarantee the Cloudflare heap limit. Raw-string release options R1–R3, with R2 unverified (V9).
  - **Closing and rate-limit state (§7.6):** storage, lifecycle and fail-safe tables. The closing state is encoded as attachment **v3** so rollback fails closed. A durable-counter comparison is given (Q-14 still with the maintainer).
  - **4429 boundaries (§7.4.1):** state wording "`validate` is not cancelled; its result is discarded and transaction entry is prevented"; conditions C1–C4 for the synchronous critical section.
  - **Terminology (§5.7.1):** "seat reserve" is replaced by participant queue quota, per-participant queue allowance and allowance pool. Nothing is reserved at join.
  - **Mandatory tests T1–T13 (§12.3)**, planned only.
  - **Implementation readiness (§19).**
- **Revision 6 changes** (final design additions; everything not listed here is unchanged from rev 5):
  - **Q-13 adopted as the recommendation:**
    - value-count limit, K = 16 384 as the initial candidate (unvalidated);
    - `INVALID_MESSAGE` without a new reason;
    - the M policy (§5.9, §5.10).
  - **Changed from rev 5, with reason and impact recorded in §5.9.1:**
    - the count now covers the **whole frame** (LIMIT = K + 16), not only `payload`;
    - the cost bound is recomputed;
    - pre-scan rejections answer `id: null`.
  - **Pre-parse scanner specified** as a value-start state machine with a correctness argument and a verification plan, replacing rev 5's structural-character count (§5.9.3–5.9.5). Pre-scan and post-parse roles are separated (§5.9.4).
  - **Limit responsibilities** table (§5.11).
  - **4429 boundaries:**
    - seven request states;
    - invariants I1–I5;
    - race analysis (§7.4.1).
    - Change from rev 5: the close mark is also written into the socket attachment (I1).
  - **B1b contract and the proposed ADR-0020 wording**, with a before/after comparison. An existing no-response case is documented (frames before the welcome on a failed handshake) (§7.4.2).
  - Final Q-13 / Q-15 table (§18.2).
- **Revision 5 changes** (pre-approval additions):
  - **Payload node cap (Q-13):** a comparison of byte-only, byte + depth, and byte + depth + node limits. Candidate values are derived from game message shapes, minimum JSON token sizes, CPU and memory. The exceed behaviour and the stage where frames are blocked are specified (§5.9). No value is fixed.
  - **`maxMessageBytes` policy:** the technical upper bound, the recommended initial bound and the range that may be raised after V5 are separated (§5.10). Wording now keeps au figures distinct from heap bytes and Cloudflare limits (§5.5).
  - **4429 and B1b:** behaviour for queued, running, post-close and committed-but-unanswered requests, and reconnect behaviour for idempotent and non-idempotent types (§7.4). A "closing by limit" mark is added to `#checkActive`.
  - **Per-participant queue allowance: operating contract:** when reservations are returned, and what a new participant actually gets while old reservations are outstanding (§5.7.1).
  - Decision table updated (§18).
- **Revision 4 changes** (final design review):
  - **Units and budget arithmetic recomputed from scratch** (§5.0, §5.5):
    - The rev-3 worst-case bound `F(U) = 34·U + 8 KiB` was **wrong**. Repeated nesting chains reach about 44 au per byte. The bound is now `F(U) = 48·U + 512` au, with a direct proof (§5.2).
    - All tables were recomputed from that bound.
    - Sustained reservation and transient parse cost are now reported separately.
  - **Pool ownership** (§5.7):
    - Every reservation has exactly one owner, a participant or a socket.
    - Rev 3's proof for the pool then called the "seat reserve" (now the allowance pool, rev 7) assumed only current seat holders hold charges in it. Departed participants' reservations broke that assumption, so a pool-wide cap is added.
  - **Test purposes**: the three verification concerns are separated, and a concurrency test is added (§12.2).
  - **Escalation**: the threshold formula with examples, steady-state behaviour, and the handling when the error frame or the close fails (§7.3, §7.4).
  - **Security limits** of memory-only state, and reset-inducing attacks, without stating unverified runtime behaviour as fact (§7.5).
  - **Full retry contract** per `details.reason`, plus a compatibility policy (§10).
  - **Decision table** split into maintainer, designer and Cloudflare-verification columns. Q-12 and Q-13 were re-evaluated (§18).
- **Builds on:**
  - [PHASE_4_PLAN.md §4.B](PHASE_4_PLAN.md) (C4, C5, R4);
  - ADR-0014 (per-connection FIFO), ADR-0019 (idempotency v2), ADR-0020 (B1b, exactly one response);
  - ADR-0021 / SLICE_3_2 D10 (the `dk:sync` bucket);
  - ADR-0022 / ADR-0024 (sessions, D11).
- **Wording rule:**
  - **Confirmed** means observed in this repository's code or tests, or stated in Cloudflare docs read on 2026-12-03.
  - **Local** means observed only under workerd with `@cloudflare/vitest-plugin`.
  - **Unverified** means a platform or engine behaviour that has not been observed.
  - **Estimate** means an engineering assumption with no measurement.
  - Nothing here is claimed as verified on real Cloudflare.

---

## 1. Current structure (confirmed in code)

### 1.1 From arrival to response

```text
webSocketMessage(ws, message)                                  room-object.ts:939
  store missing → STORAGE_UNAVAILABLE + close; attachment missing → close 1011
  pending attachment → #onPendingFrame (§1.4)
  #prepare (synchronous, on arrival)                           room-object.ts:965
    binary            → INVALID_MESSAGE (id null), not queued
    > maxMessageBytes → close 1009
    JSON/envelope parse (+ depth walk) failure → INVALID_MESSAGE …, not queued   ← no limit
    dk:sync in a sync room → SyncRateLimiter.take(participantId); empty → RATE_LIMITED
  await #enqueue(connectionId, task)                           room-object.ts:1015
  task = #runRequest → exactly one response (B1b)
```

A malformed frame is answered before any limiter runs.

### 1.2 The SDK queue

- `#chains: Map<connectionId, Promise<void>>` keeps one tail promise per connection, with no count or byte limit.
- A queued frame keeps alive:
  - the parsed request (in the task closure);
  - the promise;
  - the suspended `webSocketMessage` frame, which still references the raw `message`.
- A slow head holds every later frame. A slow head can be a `validate` await, a D11 wait, or the fingerprint digest.
- Replaced or closed connections keep their links until those run and fail `#checkActive`. Under grace 0 every reconnect is a replacement, so one participant can leave several draining queues behind.

### 1.3 The `dk:sync` token bucket (SLICE_3_2 D10)

One bucket per participant: capacity 3, refill 1/s, in memory, checked after parsing and before queueing.

### 1.4 Pending sockets and the handshake (grace > 0 only)

- At upgrade the socket gets a pending attachment holding the **Worker-authenticated** `participantId` and `dataJson`, plus `connectionId` and `helloDeadline` (room-object.ts:597–605). At most 64 pending sockets per room.
- `parseHello` (envelope.ts:185) accepts any object payload and returns only `resumeToken`. The decision link captures only that string.

| Step | What happens                                                                              | Sync/async             |
| ---- | ----------------------------------------------------------------------------------------- | ---------------------- |
| H1   | `dk:hello`: deadline, ≤ 1 KiB, parse; `#deciding.add`; decision enqueued                  | sync                   |
| H2   | Hash the presented and the new resume token (`crypto.subtle`)                             | **async (only await)** |
| H3   | Socket still open and pending? Room checks, reconcile, expiry, token comparison, capacity | sync                   |
| H4   | `#join`: one transaction; attachment becomes `active`                                     | sync                   |
| H5   | `dk:welcome` and queued events sent                                                       | sync (inside `#join`)  |

- Frames can only arrive during H2. They are queued **unparsed** with no limit (room-object.ts:815–823).
- The participant id is known before H4, **but the session is not**: the handshake can still fail (`RESUME_REJECTED`, `ROOM_FULL`, `ROOM_CLOSED`, an `onJoin` error).
- Grace-0 rooms have no pending phase: admission and the welcome are synchronous inside the upgrade.

### 1.5 Existing `RATE_LIMITED` uses

| `details.reason`          | Delivery                                                 | Since |
| ------------------------- | -------------------------------------------------------- | ----- |
| `idempotency-ledger-full` | Response from inside the queue                           | 3.1   |
| `sync-rate-limited`       | Response on arrival, with `retryAfterMs`                 | 3.2   |
| `handshake-pending-limit` | Error frame (`id: null`) at upgrade, then close **4429** | 3.3   |

### 1.6 Idempotency and replacement

- `#checkActive` runs at the queue head, at claim time and in the transaction.
- D11: a claim held by a non-current connection is taken over; one held by the current connection is waited for.
- Rejected requests are not recorded (ADR-0019).

### 1.7 Instance lifetime (Cloudflare docs, 2026-12-03)

- Hibernation happens after about 10 s with no event being processed, no pending `setTimeout`/`setInterval` and no I/O; memory is dropped.
- Eviction, reset and deployment also drop memory.
- Any frame from any participant is an event.

---

## 2. Problem

| #   | Problem                                                                                             | Status                                      |
| --- | --------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| P1  | Application requests are not rate-limited.                                                          | Confirmed                                   |
| P2  | SDK queues are unbounded per connection and per participant; each frame holds raw plus parsed data. | Confirmed (structure); heap size unverified |
| P3  | Malformed frames bypass every limiter.                                                              | Confirmed                                   |
| P4  | Frames during a hello decision are unbounded.                                                       | Confirmed                                   |
| P5  | Many participants flooding together.                                                                | **Not addressed in 4.1** (§8)               |
| P6  | Frames received by the runtime but not yet delivered are outside SDK control.                       | Unverified (V1–V3)                          |

---

## 3. Limit unit

- **Rate:** per participant.
- **Queue accounting:** per participant, covering current and draining connections, plus room pools.
- **Pending sockets:** per socket until the session commits.

---

## 4. Ingress order and exceptions

### 4.1 Active connection: charge before parse

```text
0  store / attachment checks                                        (unchanged)
1  U = UTF-8 length (string) or byteLength (binary)
   U > maxMessageBytes → close 1009                                 (unchanged; no token)
2  connection closed by the SDK (escalation, §7.4)? → discard silently
3  INGRESS TOKEN: ingress.take(participantId)   ← before any full parse
   ├─ token → 4
   └─ none  → rejection path (4.2)
4  binary → INVALID_MESSAGE (id null)
   U ≥ 2·LIMIT + 1 → scanExceeds(text, LIMIT) → INVALID_MESSAGE (id null), no parse (§5.9.3)
   parse envelope + walk (whole frame: values > LIMIT → INVALID_MESSAGE; payload depth; counts L, B) → failure → INVALID_MESSAGE
   dk:leave eligible (4.4) → refund the token, go to leave admission
5  dk:sync (sync room) → sync.take(participantId); empty → RATE_LIMITED sync-rate-limited
6  cost = admissionCost(U, L, B)                                    (§5.2)
   admit (§5.6) → queue-full | room-overloaded
7  drop the local raw reference; enqueue; release in the link's finally
```

Steps 1–7 are synchronous: no `await` between check and reservation.

### 4.2 Rejection path (no token)

- **Frame ≤ min(4 KiB, M):**
  - `JSON.parse` it to read `id` and `type` only.
  - An eligible `dk:leave` goes to §4.4.
  - Otherwise answer `RATE_LIMITED { reason: "message-rate-limited", retryAfterMs }` with the id, if it matches `REQUEST_ID_PATTERN`, or `null`.
- **Larger, binary or unparsable:** the same answer with `id: null`.
- Each answer is one violation (§7.3).
- The parsed value is discarded immediately and never queued.

### 4.3 Handshake: frames during H2

| Frame                                       | Rule                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dk:hello` (H1)                             | Existing bounds unchanged. **Not** charged to the ingress bucket. The decision link reserves one **hello slot**, owned by the socket (§5.7).                                                                                                                                   |
| Frames during H2                            | Socket-scoped **provisional** limit: `HANDSHAKE_BACKLOG_LINKS` = 4 and cost ≤ F(M) per socket. Frames stay unparsed and are charged F(U), the parse-free upper bound. The charge goes to the shared pool with a capacity check; the owner is the **socket**. No ingress token. |
| Overflow (socket limit or shared pool full) | Error frame `{ id: null, RATE_LIMITED, reason: "handshake-backlog" }`, then close 4429. H3 sees the socket closed and stops: no welcome, no row.                                                                                                                               |
| Commit (H4, synchronous)                    | Ownership transfer, exactly once (§5.7 rule O6).                                                                                                                                                                                                                               |
| Backlog link runs after H5                  | Ingress token taken now. No token → `message-rate-limited` from inside the queue (a violation). With a token: parse, then the normal path from §4.1 step 4. It is not re-admitted.                                                                                             |
| Handshake fails                             | Links run, see the socket is not active, and return. They release from the socket owner. The participant is charged nothing.                                                                                                                                                   |

### 4.4 `dk:leave`

- **Eligible** when all three hold:
  - the frame is a string of ≤ 1 KiB;
  - it parses to `type: "dk:leave"`;
  - its admission cost is ≤ `LEAVE_SLOT` = 2 048 au.

  Note: cost ≤ 2 048 au means U ≲ 350 B in practice. An SDK-built leave with a 128-character id is about 172 B, costing 4·172 + 24·3 + 64 + 512 = 1 336 au.

- **Exempt from the ingress bucket only**: the token is refunded if one was taken, and it is never a violation.
- **Admission order**, all capacity-checked:
  1. the participant's leave slot (§5.7 O5);
  2. the participant's queue allowance (allowance pool);
  3. the shared pool.

  If all are full: `RATE_LIMITED room-overloaded` with the leave's id.

- A leave that is not eligible takes the normal path. A leave sent while the participant's slot is occupied is also not eligible.
- **FIFO:** the leave is queued behind earlier frames. 4.2 bounds the wait.
- **Alternatives** (rev 3 §4.4):
  - Rev 2's uncharged exemption: rejected, because it is unbounded.
  - An out-of-band leave: rejected, because it breaks FIFO.
  - No exemption: acceptable but unfriendly.
  - A reserved token: equivalent, with more state.

### 4.5 `dk:sync` is charged twice, on purpose

- It costs one ingress token and one sync token.
- `sync.test.ts` 50: frames 41–51 get `message-rate-limited` instead of `sync-rate-limited`. The test asserts only the code, the count and the order, so it still passes. 11 violations stay below every T ≥ 16.

---

## 5. Admission accounting and bounds

### 5.0 Units and conventions

| Item                | Definition                                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U, M                | **Bytes.** U is the UTF-8 length of a string frame (or `byteLength` of a binary frame). M = `maxMessageBytes`, in bytes.                                                                                                         |
| KiB, MiB            | **Binary:** 1 KiB = 1 024 B, 1 MiB = 1 048 576 B. In formulas, "16 KiB" means M = 16 384.                                                                                                                                        |
| au (admission unit) | Abstract accounting unit, **designed to approximate one heap byte**, but not a measured byte (§5.1). F(·), pool capacities and reservations are all in au. Where au are shown as KiB or MiB, the same 1 024-based factors apply. |
| Arithmetic          | All formulas are evaluated in **exact integers** (au). `floor` applies only where written (per-participant allowance). Implementation uses integer au throughout.                                                                |
| Display rounding    | MiB values are au / 1 048 576, rounded half-up to 2 decimals. KiB values are au / 1 024, rounded half-up to 1 decimal. Exact au are given alongside.                                                                             |

### 5.1 What is and is not bounded

- **Bounded:** the sum of au reserved by queued SDK links. Every queued link holds exactly one reservation in exactly one pool, with exactly one owner.
- **Not a heap bound.** au is conservative **admission accounting**. Real heap use depends on the engine and is unverified (V5). Documents must not call it a memory limit.
- **Outside the sustained accounting** (reported separately in §5.5):
  - **Transient parse:** at most one frame is parsed at a time (synchronously), before admission, so it is not yet reserved. ≤ F(M) au.
  - **Transient rejection parse:** ≤ F(min(4 KiB, M)) au. It never overlaps another parse.
  - The runtime receive buffer (§6), application allocations in running handlers, and limiter records (§13).

### 5.2 Cost model and worst-case bound

Let L = the number of non-root JSON values (every child of a container, including envelope fields) and B = the number of containers (objects and arrays, including the envelope).

```text
admissionCost(U, L, B) = 2·U  (raw string retained, two-byte worst case)
                       + 2·U  (parsed string data, two-byte worst case)
                       + 24·L (per value: slot + header)
                       + 64·B (per container: header + backing store)
                       + 512  (per link: closure, promise, async frame)       [au]
```

The per-type rationale is the same as rev 3: integers, booleans and null are overestimated, and dictionary-mode objects may be underestimated (V5).

**Counting CPU:**

- `exceedsDepth` (envelope.ts:314) already visits every container and enumerates its children.
- Counting adds `B += 1` and `L += children.length` per container: O(B) extra work, no extra pass or allocation.
- Only frames that took a token are walked.

**Worst-case bound (proof, replacing rev 3):**

- Give each value its own token bytes in the JSON text:
  - a container owns at least its two brackets (≥ 2 bytes);
  - a scalar owns at least 1 byte.
  - These byte sets are disjoint.
- Charges per value:
  - a non-root container is charged 24 + 64 = 88 au ≤ 44 × 2;
  - a non-root scalar is charged 24 ≤ 44 × 1;
  - the root container is charged 64 ≤ 44 × 2.
- Therefore `24·L + 64·B ≤ 44·U`, and

```text
admissionCost ≤ 4·U + 44·U + 512 = 48·U + 512 =: F(U)   [au, U in bytes]
```

**The bound is nearly tight.** A payload of repeated nesting chains, each `[[[…]]]` 63 levels deep and separated by commas, uses 127 bytes per chain for 63 × 88 = 5 544 au, so 43.65 au per byte. Rev 3's `34·U + 8 KiB` assumed every nested container needed a comma. That holds only for one chain, so the rev-3 bound under-counted by up to about 30 %.

| Frame (M = 16 KiB)                       | U (B)   | Cost (au)     | Derivation                                 |
| ---------------------------------------- | ------- | ------------- | ------------------------------------------ |
| Small request, payload `{"x":12,"y":34}` | ~60     | ~1 032        | 240 + 24·6 + 64·2 + 512                    |
| SDK `dk:leave` (128-char id)             | 172     | 1 336         | 688 + 72 + 64 + 512                        |
| `dk:hello` link (≤ 1 KiB)                | ≤ 1 024 | ≤ 4 608       | raw 2·1 024 + token string ≤ 2·1 024 + 512 |
| 16 KiB of `[0,0,…]`                      | 16 384  | ~262 656      | 4U + 24·(U/2) + 512                        |
| 16 KiB, worst case                       | 16 384  | ≤ F = 786 944 | 48·16 384 + 512                            |

### 5.3 Participant quota

- `P_links` = 32.
- `P_cost(M)` = max(262 144, F(M)) au, i.e. max(256 KiB, F(M)).
- One legal frame always fits an empty quota, so no frame is unadmissible forever.
- Exceeding the quota → `queue-full`, which is not a violation.

### 5.4 Room pools

N = the room's effective `maxParticipants`. Capacities are fixed at room start.

| Pool           | Capacity (au)                                                                          | Capacity (links)                                                            | Owner of reservations       |
| -------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------- |
| Allowance pool | Pool total `RES` = 4 194 304 (4 MiB); per seated participant `r_cost = floor(RES / N)` | Pool total 1 024; per seated participant `r_links = floor(1 024 / N)` (≥ 1) | Participant                 |
| Leave          | N × 2 048                                                                              | N                                                                           | Participant (one slot each) |
| Hello          | 64 × 6 144 = 393 216 (384 KiB)                                                         | 64                                                                          | Socket                      |
| Shared         | `S(M) = max(4 194 304, F(M))`                                                          | 1 024                                                                       | Participant or socket       |

Both the per-participant allowance **and** the allowance-pool total are enforced (§5.7 O1). The hello slot of 6 144 ≥ 4 608 au covers the worst hello link.

### 5.5 Recomputed budgets

```text
F(M)              = 48·M + 512                                                  [au]
B_sustained(N, M) = RES + N·2 048 + 393 216 + max(4 194 304, F(M))             [au]
Links(N)          = 1 024 + N + 64 + 1 024
Transient(M)      = F(M)   (one synchronous parse, never overlapping; not part of B_sustained)
Peak(N, M)        = B_sustained + Transient
```

**Case 1: N = 16, M = 16 KiB (16 384 B)**

| Term           | Computation                       | au            | Display      |
| -------------- | --------------------------------- | ------------- | ------------ |
| F(M)           | 48 × 16 384 + 512 = 786 432 + 512 | 786 944       | 768.5 KiB    |
| Allowance pool | 4 MiB                             | 4 194 304     | 4.00 MiB     |
| Leave          | 16 × 2 048                        | 32 768        | 32.0 KiB     |
| Hello          | 64 × 6 144                        | 393 216       | 384.0 KiB    |
| Shared         | max(4 194 304, 786 944)           | 4 194 304     | 4.00 MiB     |
| **Sustained**  | sum                               | **8 814 592** | **8.41 MiB** |
| Links          | 1 024 + 16 + 64 + 1 024           | **2 128**     | —            |
| Transient      | F(M)                              | 786 944       | 768.5 KiB    |
| Peak           | 8 814 592 + 786 944               | 9 601 536     | 9.16 MiB     |

- Per-participant allowance: `r_cost` = floor(4 194 304 / 16) = 262 144 au (256.0 KiB); `r_links` = floor(1 024 / 16) = 64.
- `P_cost` = max(262 144, 786 944) = 786 944 au.

**Case 2: N = 1 000, M = 16 KiB**

| Term           | Computation                | au             | Display       |
| -------------- | -------------------------- | -------------- | ------------- |
| F(M)           | as above                   | 786 944        | 768.5 KiB     |
| Allowance pool | 4 MiB                      | 4 194 304      | 4.00 MiB      |
| Leave          | 1 000 × 2 048              | 2 048 000      | 1.95 MiB      |
| Hello          | 64 × 6 144                 | 393 216        | 384.0 KiB     |
| Shared         | max(4 194 304, 786 944)    | 4 194 304      | 4.00 MiB      |
| **Sustained**  | sum                        | **10 829 824** | **10.33 MiB** |
| Links          | 1 024 + 1 000 + 64 + 1 024 | **3 112**      | —             |
| Transient      | F(M)                       | 786 944        | 768.5 KiB     |
| Peak           | 10 829 824 + 786 944       | 11 616 768     | 11.08 MiB     |

- Per-participant allowance: `r_cost` = floor(4 194 304 / 1 000) = 4 194 au (4.1 KiB, about 4 small requests); `r_links` = 1.

**Case 3: N = 1 000, M = 1 MiB (1 048 576 B)**

| Term           | Computation                             | au             | Display       |
| -------------- | --------------------------------------- | -------------- | ------------- |
| F(M)           | 48 × 1 048 576 + 512 = 50 331 648 + 512 | 50 332 160     | 48.00 MiB     |
| Allowance pool | 4 MiB                                   | 4 194 304      | 4.00 MiB      |
| Leave          | 1 000 × 2 048                           | 2 048 000      | 1.95 MiB      |
| Hello          | 64 × 6 144                              | 393 216        | 384.0 KiB     |
| Shared         | max(4 194 304, 50 332 160)              | 50 332 160     | 48.00 MiB     |
| **Sustained**  | sum                                     | **56 967 680** | **54.33 MiB** |
| Links          | as case 2                               | **3 112**      | —             |
| Transient      | F(M)                                    | 50 332 160     | 48.00 MiB     |
| Peak           | 56 967 680 + 50 332 160                 | 107 299 840    | 102.33 MiB    |

- `P_cost` = 50 332 160 au.

**Corrections versus rev 3:**

| Case                  | Rev 3 sustained | Rev 4 sustained | Cause                                     |
| --------------------- | --------------- | --------------- | ----------------------------------------- |
| N = 16, M = 16 KiB    | 8.4 MiB         | 8.41 MiB        | Same: the shared pool is 4 MiB either way |
| N = 1 000, M = 16 KiB | 10.3 MiB        | 10.33 MiB       | Same                                      |
| N = 1 000, M = 1 MiB  | ~40.3 MiB       | **54.33 MiB**   | F(M) rose from ~34 MiB to 48 MiB          |

Rev 3 also omitted the transient term from the table total; it is now shown separately.

**How to read these figures.**

- 54.33 MiB au (sustained) and 102.33 MiB au (peak) at M = 1 MiB are **accounting totals**. They are **not** measured heap use, and they are **not** comparable one-to-one with any Cloudflare memory limit.
  - au over-count some shapes (integers, booleans, ASCII strings, a raw string that may already be freed) and may under-count others (dictionary-mode objects).
  - The isolate memory limit itself is unconfirmed (V5).
- What the figures do show is that, under this accounting, M = 1 MiB permits per-frame admission costs about 64 times those at M = 16 KiB, and that F(M) dominates the room budget. This drives Q-13 (§5.9) and the message-size policy (§5.10).

### 5.6 Admission order (ordinary frame of cost c, participant p)

1. Participant quota (§5.3), else `queue-full`.
2. Allowance pool, if p currently holds a seat, p's allowance use fits, **and** the pool total fits.
3. The shared pool, else `room-overloaded`.

### 5.7 Ownership and transfer rules

Every reservation record is `{ owner, pool, cost }`, where `owner` is exactly one of `participant(p)` or `socket(connectionId)`. Counters exist per owner (`used[owner]`: links and au) and per pool (`total[pool]`). Admission adds to both counters; release, in the link's `finally`, subtracts **the record's current owner and pool**. A record has a single owner field, so it cannot be counted under two owners. All updates are synchronous.

| #   | Situation                                                                  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| O1  | Seated participant exhausts its per-participant allowance                  | The next frame tries the shared pool. Allowance-pool admission requires `seatUsed[p] + c ≤ r_cost`, `seatLinks[p] + 1 ≤ r_links` **and** `total[seat] + c ≤ RES`, `totalLinks[seat] + 1 ≤ 1 024`. The pool-total check is new in rev 4 (see O3).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| O2  | Participant without a seat                                                 | Uses the shared pool only. This covers a departed participant still sending on a draining connection, and a pending socket's backlog (owner socket).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| O3  | Participant loses its seat (leave, expiry, grace-0 disconnect, room close) | Its outstanding allowance-pool records **stay** in the allowance pool, owned by p, until each link releases. p cannot add new allowance-pool records. A new participant q that takes the seat gets its own per-participant allowance, but the pool total still applies, so the pool never exceeds `RES`. **Consequence:** q's allowance is guaranteed only once p's leftover records drain. That drain is bounded by the head wait, which 4.2 bounds. Rev 3's proof (`Σ ≤ seats × r`) ignored these leftover records; the pool-total check makes the bound hold regardless.                                                                                                                                                                                                                                        |
| O4  | Connection replacement                                                     | **No transfer is needed.** Reservations are owned by the participant, not the connection. Draining links keep their records; the new connection's frames charge the same participant counters and the same quota. Two connections of p therefore share one quota, one queue allowance and one leave slot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| O5  | Leave slot                                                                 | **Created** at arrival when the leave is eligible and `leaveSlot[p]` is empty: a record `{ participant(p), leave, cost }` is made and `leaveSlot[p] = 1`. It is **consumed** while the link is queued or running. It is **returned** in the link's `finally`, whatever the outcome (answered, failed `#checkActive` after replacement, `ROOM_CLOSED`). Then `leaveSlot[p] = 0`. A leave that falls back to seat or shared does not touch `leaveSlot[p]`.                                                                                                                                                                                                                                                                                                                                                           |
| O6  | Handshake provisional reservation                                          | Created at arrival during H2: `{ socket(c), shared, F(U) }`, plus the hello slot `{ socket(c), hello, 6 144 }`. **Transfer** happens inside `#join` in H4, synchronously, right after the attachment becomes active: each backlog record of c changes owner from `socket(c)` to `participant(p)`. `used[socket(c)]` decreases and `used[participant(p)]` increases by the same amounts; the pool is unchanged. It happens once, because the record list for c is cleared after the transfer. The hello slot is never transferred: it is released when the decision link ends. If the transfer pushes p over `P_links` (by ≤ 4) or `P_cost` (by ≤ F(M)), it is allowed, because no pool changes. New frames then see the quota as full. On failure (no H4), the records stay socket-owned and are released as such. |
| O7  | Duplicate use by the same participant                                      | Prevented by keying all participant counters by `participantId`, not by connection (O4). The leave slot is a single flag per participant. Socket-owned records cannot be charged to p until O6, and O6 changes the owner instead of adding a second charge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| O8  | Room close                                                                 | Links drain with `ROOM_CLOSED` and release normally. The maps are cleared once every counter is zero.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| O9  | Instance reset                                                             | All in-memory records, and the links themselves, are gone together. Nothing dangles.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

#### 5.7.1 Per-participant queue allowance: operating contract

This section states what the design actually does. It adds no guarantee beyond O1–O9.

**The per-participant queue allowance is not a reservation.** It is not allocated per seat at join. It is a per-participant cap (`r_cost`, `r_links`) inside a pool total (`RES`), checked when each frame is admitted. Participant admission (join, `dk:hello`, capacity, `ROOM_FULL`) **never** looks at the reserve.

| Event                                                  | When records are returned                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Leave (`dk:leave`), grace expiry, grace-0 disconnect   | The seat is released when the leave/disconnect transaction commits. The participant's records are **not** returned at that moment: each is returned in its own link's `finally`, when that link finishes (answered, failed `#checkActive`, or `ROOM_CLOSED`). From the commit on, the participant can add no new allowance-pool records (O3). |
| Grace disconnect (status `disconnected`, still seated) | Nothing changes; the participant keeps its seat and allowance. Its queued links on the lost connection fail `#checkActive` and return their records as they finish.                                                                                                                                                                           |
| Connection replacement                                 | **Nothing is returned or transferred** (O4). The draining connection's records stay participant-owned and are returned as each old link finishes. The new connection draws on the same allowance.                                                                                                                                             |
| Room close                                             | Each link returns its record when it drains with `ROOM_CLOSED` (O8).                                                                                                                                                                                                                                                                          |
| Reset                                                  | Everything is gone at once (O9).                                                                                                                                                                                                                                                                                                              |

**A new participant q takes a seat while a departed participant p's records are still outstanding.** Of the three options in the review, the design does the second:

| Option                              | What the design does                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Delay q's per-participant allowance | **Not done as a separate mechanism.** q's allowance-pool admissions simply fail the pool-total check (O1) while p's records fill the pool. They succeed again once records are returned. There is no queue or timer for "pending reserve". |
| Use the shared pool temporarily     | **Yes, implicitly.** Admission order (§5.6) falls through to the shared pool. If the shared pool is also full, q's frame gets `RATE_LIMITED room-overloaded` (not a violation).                                                            |
| Refuse q's admission                | **No.** Join and handshake never consult the allowance; capacity is decided by seats only.                                                                                                                                                 |

**What is guaranteed:**

- The pool never exceeds `RES` / 1 024 links.
- A seated participant's frame is admitted if its own per-participant allowance fits **and** the pool total fits, or else if the shared pool fits.

**What is not guaranteed:**

- That a newly seated participant can use its allowance immediately.
- How long leftover records take to drain. This depends on the head wait; 4.2 timeouts will bound it.

The pool-total check is also what makes this case safe: without it, leftover records plus a full set of new allowances could exceed `RES` (the rev-3 error).

**Terminology (rev 7):**

- Earlier revisions said "seat reserve". Nothing is reserved at join, so rev 7 uses:
  - **participant queue quota** for the per-participant cap (`P_links`, `P_cost`);
  - **per-participant queue allowance** for `r_cost` / `r_links`;
  - **allowance pool** for their shared total (`RES`).
- "Charge" or "record" means the accounting entry made when a **frame** is admitted. It is never made at join.

**The situations, restated:**

| Situation                                    | Behaviour                                                                                                                                                               |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| After a leave commits                        | The seat is free at once. The participant's existing charges are returned one by one, as each link's `finally` runs. No new allowance-pool charges are accepted for it. |
| Connection replacement                       | No return and no transfer. Charges stay with the participant; the new connection shares the same quota and allowance.                                                   |
| Room close                                   | Each link drains with `ROOM_CLOSED` and returns its charge in `finally`.                                                                                                |
| Draining connection                          | Its links keep their charges until each finishes, normally by failing `#checkActive`. Their charges count toward the participant's quota and the pools.                 |
| New participant joins                        | Join is never refused or delayed because of queue accounting. Its frames use its allowance if the pool total fits, else the shared pool.                                |
| Room budget full (allowance pool and shared) | A new frame is answered with `RATE_LIMITED room-overloaded` (not a violation). No minimum processing capacity is guaranteed to any participant at join or afterwards.   |

**Rev 8 re-check against the design:**

- **Nothing is reserved at join.** No memory is set aside and no minimum processing capacity is guaranteed. The quota and the allowance are caps checked when each frame is admitted.
- **When the allowance pool (and the shared pool) is full, join is not refused.** Join, `dk:hello`, capacity and `ROOM_FULL` never consult queue accounting. Only the **enqueue of a frame** is refused, with `RATE_LIMITED room-overloaded` (not a violation). `dk:leave` uses its own leave slot (§4.4), so leaving still works when the other pools are full.
- **Return timing** is as in the tables above: leave, connection replacement, room close and a draining connection return nothing at the event itself; each record returns in its own link's `finally`.
- **No double return:** each record carries exactly one owner and one pool (§5.7), and the only place a record is returned is its link's `finally`, which runs once. Leave, replacement, close and draining therefore cannot return a record a second time. A reset discards all records without a return step (O9).

### 5.8 Every path is bounded

Each queued link holds one record in one capacity-checked pool. The only overdraft is O6, which changes owner counters, not pools. So the sustained sum is at most the sum of pool capacities (§5.5).

| Path                                            | Pool                                  | Bound                                     |
| ----------------------------------------------- | ------------------------------------- | ----------------------------------------- |
| Ordinary frame (current or draining connection) | Allowance pool or shared              | Pool capacity                             |
| Frame from a participant without a seat         | Shared                                | Shared capacity                           |
| Eligible `dk:leave`                             | Leave → seat → shared                 | Leave pool ≤ N slots, one per participant |
| Non-eligible `dk:leave`                         | Ordinary                              | As ordinary                               |
| `dk:hello` link                                 | Hello                                 | 64 slots = the pending limit              |
| Handshake backlog                               | Shared (owner socket, ≤ 4 per socket) | Shared capacity                           |
| Backlog after commit                            | Unchanged (owner transfer only)       | —                                         |
| Any rejection                                   | None (not queued)                     | Transient only                            |

Reconnect churn with leaves stays bounded: one leave slot per participant, every leave capacity-checked. The churn's `onJoin`/`onLeave` work itself is not rate-limited in 4.1 (§8, §18.3).

### 5.9 Value-count limit (Q-13)

**Recommendation** (unchanged from rev 6, pending maintainer approval):

- Adopt a limit on JSON value occurrences per frame. `LIMIT = K + 16`; **K = 16 384 is an initial candidate, not validated by measurement** (V5), so LIMIT = 16 400.
- Exceeding it answers the existing `INVALID_MESSAGE`. No new `details.reason`.
- `maxMessageBytes`: default 16 KiB, technical bound 1 MiB, > 256 KiB not recommended before V5, 1 MiB operation decided after V5 (§5.10).
- This is a design; nothing is implemented.

#### 5.9.1 Definition (normative)

A frame is rejected if **its text contains more than LIMIT value occurrences**.

| JSON element                                                   | Counted                                                                                                         |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Root value (normally the envelope object; any top-level value) | **1**                                                                                                           |
| Object member **key** (the string before `:`)                  | **0** (its bytes are covered by U and `maxMessageBytes`)                                                        |
| Object member **value**                                        | 1 for the value, plus its own contents if it is a container                                                     |
| Array element                                                  | 1 for the element, plus its own contents if it is a container                                                   |
| Object or array at any depth                                   | 1 for the container itself                                                                                      |
| string, number, `true`, `false`, `null` (as a value)           | 1 each                                                                                                          |
| **Duplicate keys** `{"a":1,"a":2}`                             | Every occurrence counts: **3** occurrences. `JSON.parse` keeps the last, so the parsed result has **2** values. |
| Unknown top-level fields                                       | Counted like any member value                                                                                   |
| Whitespace, `,`, `:`                                           | 0                                                                                                               |

**Scanner count versus post-parse count:**

- The **scanner** counts value occurrences in the text. It is exact for every valid JSON text (§5.9.3).
- The **post-parse check** counts the values in the parsed result.
- **The two are equal for every valid JSON text without duplicate keys.** With duplicate keys, the post-parse count is lower by the overwritten member values and their contents.
- Because the normative rule is on occurrences, and every text with more than LIMIT occurrences is long enough to be scanned (§5.9.2), **only the scanner enforces the rule**. The post-parse check enforces the weaker "parsed values ≤ LIMIT". It catches a scanner defect only when the parsed count also exceeds LIMIT; it cannot catch a miss on a duplicate-key text whose parsed count is ≤ LIMIT (§5.9.6). Rev 7 called it "the mandatory backstop against scanner defects"; rev 8 narrows that claim.
- Why count occurrences rather than parsed values: `JSON.parse` materialises every occurrence before it overwrites a duplicate, so occurrences reflect the transient cost (estimate).
- Judging duplicate-key frames by the parsed count instead would need key tracking in the scanner. Kept as open item D-1 (§18.1).

**Worked counts:**

| Text                                                      | Count                 | Breakdown                                                                                                                        |
| --------------------------------------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `{"a":1}`                                                 | 2                     | root object, `1`                                                                                                                 |
| `["a"]`                                                   | 2                     | root array, `"a"`                                                                                                                |
| `{"a":{"b":[1,2]}}`                                       | 5                     | root, `{"b":…}`, `[1,2]`, `1`, `2`                                                                                               |
| `[0,0,…,0]` with m zeros                                  | m + 1                 | the text is 2m + 1 bytes                                                                                                         |
| `{"a":1,"a":2}`                                           | 3 (text) / 2 (parsed) | root, `1`, `2`; parsed keeps `2`                                                                                                 |
| `{"payload":1,"unknown":[1,2,3]}`                         | 6                     | root, `1`, `[…]`, `1`, `2`, `3`. Not a valid request: `v`/`type`/`id` are missing, so envelope validation fails after the count. |
| Minimal request `{"v":1,"type":"t","id":"i","payload":P}` | 4 + count(P)          | root, `v`, `type`, `id`, plus the subtree of P                                                                                   |

#### 5.9.2 Exact bounds

**Lemma (minimum size).** A JSON text with n ≥ 1 value occurrences has U ≥ 2n − 1 bytes.

_Proof:_

- Let S be the scalar and string values, C the containers, and E the non-empty containers (E ≤ C), with n = S + C.
- Each scalar takes ≥ 1 byte, each string ≥ 2 and each container ≥ 2 (its brackets).
- Every child except the first child of each non-empty container is preceded by a comma: (n − 1) − E commas. Object members also need a key (≥ 2 bytes) and `:`, which only adds bytes.
- So U ≥ S + 2C + (n − 1 − E) ≥ S + 2C + n − 1 − C = 2n − 1.
- The bound is reached by `[0,0,…]` and by `0`. ∎

Hence **n ≤ ⌊(U + 1) / 2⌋**.

**Consequences (LIMIT = 16 400):**

| Statement                                                              | Exact value                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Smallest frame that can exceed LIMIT                                   | n = 16 401 needs U ≥ 2 × 16 401 − 1 = **32 801 bytes**                                                                                                                                                                                                                                                                                                                                                                              |
| Scanner trigger (rev 7)                                                | **U ≥ 2·LIMIT + 1 = 32 801**. Rev 6 used 2·LIMIT − 1 = 32 799, which was also safe (it scanned two more lengths); rev 7 uses the exact form. **The trigger is not a rejection condition:** a 1 MiB frame carrying one large string has about 5–6 occurrences, passes the scan, and is limited only by `maxMessageBytes`.                                                                                                            |
| Theoretical upper bound at M = 16 384                                  | n ≤ ⌊16 385 / 2⌋ = **8 192**: any text of ≤ 16 384 bytes has **at most** 8 192 values. Only texts that are not request frames reach it (for example `[0,0,…]` of 16 383 bytes). Rev 5 and rev 6 wrote 8 193 (corrected in rev 7). Since 8 192 < 16 400, **the limit can never fire at M ≤ 32 800**.                                                                                                                                 |
| Largest count in an envelope-valid request frame at M = 16 384 (rev 8) | **8 177** (calculated, not measured). `{"v":1,"type":"t","id":"i","payload":P}` needs 38 bytes besides P. A payload with p values needs ≥ 2p − 1 bytes (lemma), so 38 + 2p − 1 ≤ 16 384 gives p ≤ 8 173, reached by `[0,…]` with 8 172 zeros; n = 4 + 8 173. Every other shape is longer per value: extra top-level fields need ≥ 6 bytes each (`,"":0`). The theoretical 8 192 is therefore **not** attainable by a request frame. |
| Realistic count at 16 KiB (approximate)                                | About 1 100–2 000 values at 8–15 bytes per value (estimate)                                                                                                                                                                                                                                                                                                                                                                         |

**128 × 128 numeric data (minimal envelope, 4 envelope values):**

| Payload                        | Payload count                                  | Frame count | Result at LIMIT 16 400   |
| ------------------------------ | ---------------------------------------------- | ----------- | ------------------------ |
| Flat array of 16 384 numbers   | 1 + 16 384 = 16 385                            | 16 389      | **Passes** (11 to spare) |
| Nested: 128 rows × 128 numbers | 1 + 128 + 16 384 = 16 513                      | 16 517      | **Rejected** (117 over)  |
| Largest flat numeric array     | 4 + 1 + m ≤ 16 400 → m ≤ **16 395**            | —           | —                        |
| Largest nested square r × r    | 4 + 1 + r + r² ≤ 16 400 → r ≤ **127** (16 261) | —           | —                        |

**Correction:** rev 6's statement "admits 128 × 128 numeric arrays" holds only for a **flat** array of 16 384 numbers. A nested 128 × 128 grid is rejected, and extra top-level fields reduce the margin. If nested 128 × 128 must pass, LIMIT must be ≥ 16 517. That is a maintainer option (§18.1); this design does not change K.

#### 5.9.3 Pre-parse scanner: final judgement

**Decision:** keep the stack-free O(1)-memory scanner. Its exactness on valid JSON is proved below from the JSON grammar alone. The two alternatives are kept as fallbacks.

```text
scanExceeds(text, LIMIT):                         // only called when U ≥ 2·LIMIT + 1
  count = 0; inString = false; escaped = false; inScalar = false; pending = false
  for i = 0 .. text.length − 1:
    c = text.charCodeAt(i)
    if inString:
      if escaped:            escaped = false
      else if c == '\\':     escaped = true
      else if c == '"':      inString = false; pending = true
      continue
    if c ∈ {0x20, 0x09, 0x0A, 0x0D}: inScalar = false; continue
    if pending:
      pending = false
      if c != ':': count += 1
    if c == '"':                     inString = true; inScalar = false
    else if c == '{' or c == '[':    count += 1; inScalar = false
    else if c ∈ {'}', ']', ',', ':'}: inScalar = false
    else if not inScalar:            count += 1; inScalar = true
    if count > LIMIT: return true
  if pending: count += 1
  return count > LIMIT
```

**Grammar** (ECMA-404, which ECMA-262 `JSON.parse` follows; JSON whitespace is exactly tab, LF, CR and space):

```text
JSON-text = element                element  = ws value ws
value     = object | array | string | number | "true" | "false" | "null"
object    = '{' ws '}' | '{' members '}'      members  = member *( ',' member )
member    = ws string ws ':' element
array     = '[' ws ']' | '[' elements ']'     elements = element *( ',' element )
```

**Proof that count = value occurrences for every valid JSON text:**

- **(A) String boundaries are found exactly.**
  - Inside a JSON string, `\` always begins an escape. Its second code unit is one of `" \ / b f n r t u`; after `u` come four hex digits, which are never `"` or `\`.
  - Skipping exactly one unit after an unescaped `\` therefore keeps `inString` equal to the true in-string state at every position.
  - An unescaped `"` closes the string. Structural characters inside strings are never examined.
- **(B) Key or value is decided by the next significant character (FOLLOW sets).**
  - A string that is a member name is followed by `ws ':'` (rule `member`).
  - A string that is a value is the `value` of an `element`. After that element's trailing `ws` comes one of: `,` or `]` (in `elements`), `,` or `}` (end of a `member` inside `members`), or the end of the text (`JSON-text`). **None of these is `:`.**
  - So "the next non-whitespace character is `:`" holds **if and only if** the string is a key. The test is local; no enclosing context, and hence no stack, is needed.
- **(C) Scalars.**
  - Numbers and literals use only `- + . 0–9 e E` and lower-case letters: none is structural, a quote or whitespace.
  - In valid JSON every scalar token is followed by whitespace, `,`, `]`, `}` or the end. So each token is exactly one maximal run, and outside strings no other runs exist.
- **(D) Containers.** Each `{` or `[` outside a string opens exactly one container value.
- **Conclusion.** count = containers + string values + scalar tokens = value occurrences. Depth never enters (A)–(D), so the O(1)-memory claim stands. ∎

**Case analysis:**

| Input                                          | Scanner behaviour                                                                      | Count              |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------ |
| `{"k":"v"}` key in an object                   | `"k"` → next `:` → not counted; `"v"` → next `}` → counted                             | 2                  |
| `["k"]` string in an array                     | `"k"` → next `]` → counted                                                             | 2                  |
| `{"k" : 1}` whitespace before the colon        | `pending` skips whitespace, then sees `:`                                              | 2                  |
| `{"a":["b",{"c":"d"}]}` nesting                | root, `[`, `"b"`, `{`, `"d"`                                                           | 5                  |
| `{"a":"x:y"}` colon inside a string            | The inner `:` is ignored (in string); `"x:y"` → next `}` → counted                     | 2                  |
| `["a\"b"]` escaped quote                       | `\` sets `escaped`, so the `"` after it is consumed; the string ends at the last quote | 2                  |
| `["a\\"]` escaped backslash                    | `\\` is one complete escape; the next `"` closes                                       | 2                  |
| `["a\\\"b"]` backslashes then an escaped quote | `\\` complete, then `\"` consumed; the string continues to the final quote             | 2                  |
| `["\u0022"]` unicode escape of a quote         | `\` + `u` consumed; `0022` is plain text; the final quote closes                       | 2                  |
| `["😀"]` surrogate pair (two code units)       | Code units ≥ 0xD800 are ignored inside strings                                         | 2                  |
| Invalid `{"a":1`                               | Counts 2; `JSON.parse` rejects                                                         | (not a valid text) |
| Invalid `"a":"b"`                              | The first string is not counted, the second is; `JSON.parse` rejects                   | (not a valid text) |
| Invalid `[1 2 3]`                              | Counts 4; `JSON.parse` rejects                                                         | (not a valid text) |

**Invalid JSON:**

- No property is required of the scanner here.
- If its count exceeds LIMIT, the answer is `INVALID_MESSAGE` (`id: null`). Otherwise `JSON.parse` rejects the text: `INVALID_MESSAGE` from the existing path.
- The scanner never needs to judge validity. **For valid JSON it never misses an over-limit frame**, by the proof above.

**Fallbacks** (only if a reviewer rejects the proof):

| Alternative                                                         | Memory                                                                                           | Relation to the definition                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O(depth) tokenizer with a container stack and an "expect key" state | O(depth); depth is unbounded in unknown fields, so a stack cap is needed (exceeding it = reject) | Same count as the scanner                                                                                                                                                                                 |
| Conservative upper bound: `commas + opens + 1` outside strings      | O(1)                                                                                             | ≥ occurrences for valid JSON (a non-empty container with c commas has c + 1 children). **Over-counts empty containers**, so frames dense in `[]` / `{}` near LIMIT could be rejected although they comply |

**Cost:** one pass over n ≤ U code units, stopping early on exceed. Five scalar variables, no allocation, no regex, no substrings. It runs only for U ≥ 32 801.

#### 5.9.4 Role split and behaviour on exceed

|           | Pre-parse scan                                                                                                                                    | Post-parse check (mandatory)                                                                                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When      | Before `JSON.parse`, only when U ≥ 2·LIMIT + 1                                                                                                    | After every successful parse                                                                                                                                                                                               |
| Counts    | Value occurrences in the text                                                                                                                     | Values in the parsed frame: iterative walk with an explicit stack, early exit at LIMIT + 1. The same walk does the payload depth check (unchanged) and yields L and B                                                      |
| Role      | Early blocking, so the transient parse cost is avoided. **The only enforcement of the occurrence rule** for duplicate-key frames (§5.9.1, §5.9.6) | Backstop for the **parsed** count only: no frame whose parsed result exceeds LIMIT is admitted, even with a scanner defect. It cannot detect a scanner miss on a duplicate-key text whose parsed count is ≤ LIMIT (§5.9.6) |
| On exceed | `INVALID_MESSAGE`, **`id: null`** (nothing parsed)                                                                                                | `INVALID_MESSAGE` with the frame's id                                                                                                                                                                                      |
| Memory    | O(1)                                                                                                                                              | Stack ≤ LIMIT + 1 entries                                                                                                                                                                                                  |

- **Common to both:**
  - not recorded in the ledger;
  - not a violation (the ingress token was spent);
  - **not retryable as-is**: the same frame fails again, with any id. The client must restructure it (split, or encode bulk data as a string).
- Pre-scan rejections add to the `id: null` cases in §10.3.
- Handshake backlog frames are charged `F_K(U)` and are scanned and checked when their link runs.

#### 5.9.5 Cost figures with the limit

```text
F_K(U) = 4·U + min(44·U, 88·LIMIT) + 512      [au]   (LIMIT = K + 16)
```

The candidate table and worked example are unchanged from rev 6 (K = 16 384: F_K(1 MiB) = 5 638 016 au; N = 1 000, M = 1 MiB sustained 12 273 536 au, peak 17 911 552 au). The row for K = 4 096 should read "up to **8 192** values" (corrected). These are **accounting figures** (§5.12).

| K                    | Effect at M = 16 KiB                                  | F_K(16 KiB)         | F_K(256 KiB)           | F_K(1 MiB)             | Sustained / peak at M = 1 MiB (N = 1 000)         |
| -------------------- | ----------------------------------------------------- | ------------------- | ---------------------- | ---------------------- | ------------------------------------------------- |
| 4 096                | Rejects some legal 16 KiB frames (up to 8 192 values) | 427 904 (417.9 KiB) | 1 410 944 (1.35 MiB)   | 4 556 672 (4.35 MiB)   | 11 192 192 (10.67 MiB) / 15 748 864 (15.02 MiB)   |
| **16 384 (initial)** | None (cannot fire below 32 801 B)                     | 786 944 (768.5 KiB) | 2 492 288 (2.38 MiB)   | 5 638 016 (5.38 MiB)   | 12 273 536 (11.70 MiB) / 17 911 552 (17.08 MiB)   |
| 65 536               | None                                                  | 786 944             | 6 817 664 (6.50 MiB)   | 9 963 392 (9.50 MiB)   | 16 598 912 (15.83 MiB) / 26 562 304 (25.33 MiB)   |
| No limit             | —                                                     | 786 944             | 12 583 424 (12.00 MiB) | 50 332 160 (48.00 MiB) | 56 967 680 (54.33 MiB) / 107 299 840 (102.33 MiB) |

#### 5.9.6 Duplicate keys, the limit of the post-parse check, and independent verification (rev 8)

**Example** (not a valid request, since `v`, `type` and `id` are missing; it only illustrates the counting):

```json
{ "payload": { "a": 1, "a": 2 } }
```

| Counter                                   | Count | Values seen                     |
| ----------------------------------------- | ----- | ------------------------------- |
| Text occurrences (normative; the scanner) | **4** | root, `{"a":1,"a":2}`, `1`, `2` |
| Walk of the `JSON.parse` result           | **3** | root, the payload object, `2`   |

**Normative statements for the implementation:**

1. The pre-parse scanner counts **every value occurrence in the text**, duplicate keys included.
2. A walk of the `JSON.parse` result **cannot recover duplicate keys**: for a repeated member name the parsed object keeps only the last value, so the overwritten values and their subtrees are not in the result.
3. Therefore **the post-parse check does not fully compensate for a scanner miss.** If the scanner under-counted a duplicate-key text whose text count exceeds LIMIT while its parsed count is ≤ LIMIT, the frame would be admitted and no later check would notice. The only defence against that case is the scanner's correctness. (Rev 7 called the post-parse check "the mandatory backstop against scanner defects"; that was overstated and is narrowed here and in §5.9.1 and §5.9.4.)
4. The scanner's exactness must therefore be **verified independently over all valid JSON, duplicate keys included** (T1, T3).
5. **`JSON.parse(text, reviver)` is not a text-level reference counter.** The reviver runs over the parsed result, after duplicates have been merged; in the example it is called 3 times, not 4. Rev 7's T1 proposed it as a cross-check; that is withdrawn.

**Impact of a scanner miss, if one existed (reasoning, not measured):** the parsed graph that stays queued still has ≤ LIMIT values, so the queued charge `F_K(U)` stays correct for it. What is lost is the bound on the **transient** cost while `JSON.parse` materialises the overwritten values; for that frame it falls back to the no-limit bound `F(U) = 48·U + 512` (§5.2), which `maxMessageBytes` still caps.

**Independent reference counters** (proposal for the implementation phase; none is written):

| Oracle                                          | How it counts                                                                                                                                                                                                                                                                                                       | Why it is independent of the scanner                                                                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-A. Grammar-driven recogniser (test code only) | Implements the ECMA-404 productions (`value`, `object`, `member`, `array`, `string`, `number`, literals) as recursive-descent functions over code units. It adds 1 each time `value` is recognised, validates every escape (including the four hex digits of `\u`), and returns "invalid" with a position otherwise | It knows key versus value **from the production it is in**, not from look-ahead to `:`. It has no scalar-run rule. It validates. It shares no code with the scanner and lives in a separate file under `tests/` |
| R-B. Generator model count                      | The test generator builds a tree whose objects are **lists of (key, value) pairs**, so duplicate keys exist in the model. Its own serialiser writes the text with random whitespace and randomly escaped characters. The expected count is the node count of the tree                                               | The expected value comes from the model, not from reading the text                                                                                                                                              |
| R-C. `JSON.parse` agreement (validity only)     | For every input, R-A's valid/invalid verdict must equal whether `JSON.parse` throws                                                                                                                                                                                                                                 | Checks R-A itself. Never used as a count                                                                                                                                                                        |

- **Property:** for every valid text t, `scanner(t) = R-A(t)`, and `= R-B(t)` when t was generated.
- **No copying:** R-A must not use the scanner's "next significant character is `:`" rule or its scalar-run rule. Code review of the test checks this.

**Mandatory cases** (explicit fixtures, plus generated variants of each):

| Case                                | Example                                                | Text count                                                                        |
| ----------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Duplicate key                       | `{"a":1,"a":2}`                                        | 3                                                                                 |
| Duplicate key with container values | `{"a":[1,2],"a":{}}`                                   | 5                                                                                 |
| Nested objects and arrays           | `{"a":[{"b":[[]]}]}`                                   | 5                                                                                 |
| Escaped quote                       | `["a\"b"]`                                             | 2                                                                                 |
| Runs of backslashes                 | `["\\"]`, `["\\\\"]`, `["\\\""]`                       | 2 each                                                                            |
| Unicode escape                      | `["\u0022"]`, `["\u005c"]`, `{"\u003a":1}`             | 2 each                                                                            |
| Surrogate pair                      | `["😀"]` (literal), `["\ud83d\ude00"]` (escaped)       | 2 each                                                                            |
| Colon inside a key                  | `{"a:b":1}`                                            | 2                                                                                 |
| Colon inside a string value         | `{"a":"x:y"}`, `["x:y"]`                               | 2 each                                                                            |
| Unknown top-level fields            | `{"v":1,"type":"t","id":"i","x":[1,2],"y":{"z":null}}` | 9                                                                                 |
| Whitespace everywhere               | `{ "a" : [ 1 , 2 ] }`                                  | 4                                                                                 |
| Invalid JSON                        | `{"a":1`, `[1 2]`, `{"a" 1}`, `[1,]`, `["\x"]`, `:`    | Scanner: any count, must terminate without throwing. R-A and `JSON.parse`: reject |

**Responsibilities kept apart:**

| Input        | The scanner's obligation                                                        | Who rejects                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Valid JSON   | Count **exactly** the value occurrences, so it never misses an over-limit frame | The value limit, when count > LIMIT                                                                                                                         |
| Invalid JSON | None, beyond terminating without throwing                                       | The final parser (`JSON.parse`, the existing `INVALID_MESSAGE`). If the scanner's count happens to exceed LIMIT first, the answer is also `INVALID_MESSAGE` |

**When to switch to the O(depth) tokenizer** (designer decision at implementation time; nothing is implemented now):

- Switch if T1 or T3 finds a valid text where the scanner and R-A disagree and the cause is not a defect in the test, or if review does not accept the proof in §5.9.3.
- The tokenizer keeps one bit per open container (object or array) plus an "expecting a key" state, and counts a string as a value unless it is in key position.
- Its stack needs no separate cap: every open container is itself a counted value, so with early exit at LIMIT + 1 the stack holds at most LIMIT + 1 bits (about 2 KiB as a bit array).
- It is verified against the same oracles R-A and R-B.

#### 5.9.7 The "+ 16" in LIMIT = K + 16 (rev 8)

**What the request envelope contains** (`ClientRequest` and `parseClientRequest`, src/protocol/envelope.ts):

| Part                         | Values                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------ |
| Root object                  | 1                                                                                          |
| `v` (must equal 1)           | 1                                                                                          |
| `type` (1–64 characters)     | 1                                                                                          |
| `id` (1–128 printable ASCII) | 1                                                                                          |
| `payload` (optional)         | Its subtree; this is what K is sized for                                                   |
| Unknown top-level fields     | Ignored by the parser but counted. **No fixed maximum**: bounded only by `maxMessageBytes` |

So the fixed envelope outside `payload` has **4** values. (`dk:hello` has root, `v`, `type` and `payload`, and is ≤ 1 KiB.)

**The four readings of "16":**

| Reading                                                | Does it hold?                                                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| 1. The number of fixed-envelope values                 | **No.** That number is 4                                                                                   |
| 2. A safety margin for future envelope fields          | Partly: 12 values remain after the 4. No future field is planned, and the 12 was not derived from any plan |
| 3. The maximum envelope values in the current protocol | **No.** Unknown top-level fields make it unbounded; the known maximum is 4                                 |
| 4. A conservative allowance                            | **Yes, this is its actual status.** Rev 6 introduced it as an "envelope allowance" without a calculation   |

**Wording adopted by this document (proposal):** K = 16 384 is the initial candidate scale. The limit applied to the **whole frame, including everything outside `payload`**, is LIMIT = K + 16. The 16 is a design margin for the envelope (4 values today) and for possible future envelope fields. **It has no measured or derived basis.**

**Alternatives** (maintainer decision; nothing is changed by this document):

| Option                           | LIMIT           | Flat 16 384-number payload (16 389 values) | Nested 128 × 128 (16 517) | Remark                                                                             |
| -------------------------------- | --------------- | ------------------------------------------ | ------------------------- | ---------------------------------------------------------------------------------- |
| a. Keep (current recommendation) | K + 16 = 16 400 | Passes (11 spare)                          | Rejected                  | Margin documented as unfounded                                                     |
| b. Exact fixed envelope          | K + 4 = 16 388  | **Rejected** (1 over)                      | Rejected                  | The `payload` array is itself a value; removing the margin breaks the flat example |
| c. Envelope plus payload root    | K + 5 = 16 389  | Passes (0 spare)                           | Rejected                  | Any extra top-level field rejects the flat example                                 |
| d. Round whole-frame number      | 16 384          | Rejected                                   | Rejected                  | Simplest to document; the largest flat payload is 16 379 numbers                   |
| e. Nested-grid support           | ≥ 16 517        | Passes                                     | Passes                    | Needed only if nested 128 × 128 must pass                                          |

Between these options `F_K` changes by 88 au per value of LIMIT: at most 11 704 au (options d versus e), under 0.5 % of `F_K(256 KiB)` and nothing at M = 16 KiB. The cost tables in §5.9.5 do not change materially. Whatever LIMIT is approved, T5 uses it for its boundaries.

### 5.10 `maxMessageBytes` policy

| Level                                   | Value                                                                                                                                                                                                         | Basis                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Technical upper bound** (enforced)    | **1 MiB** (`MAX_MESSAGE_BYTES_LIMIT`), unchanged; lowering it would be breaking. Cloudflare's inbound limit is 32 MiB (docs).                                                                                 | Existing API                              |
| **Default**                             | **16 KiB**, unchanged                                                                                                                                                                                         | Existing API                              |
| **Recommended for the initial version** | **≤ 256 KiB**. Larger values are accepted but documented as **not recommended before V5**.                                                                                                                    | au cannot yet be translated into heap use |
| **May be raised after V5**              | Up to 1 MiB, if V5 measurements for worst-case shapes at that M (with the adopted K) show a clear margin under the measured isolate limit. The margin threshold is a maintainer decision; 50 % is an example. | Dated V5 results                          |

au figures are always called "admission accounting". They are never called memory use, and never compared directly with a Cloudflare limit.

### 5.11 What each limit is responsible for

| Limit                             | Purpose                                                                                                                         | Does **not** cover                                                                                                                                                                      | Where enforced                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `maxMessageBytes` (M)             | Bounds every per-frame term linear in size: raw string, string contents (4·U), parse and scan time O(U)                         | How many values fit in M; accumulation across frames; frames the runtime buffered before the SDK closed with 1009                                                                       | On delivery (close 1009)                  |
| Payload depth 64                  | Bounds nesting: protects recursive application code and helpers, and the depth part of chain-shaped payloads                    | Breadth (number of values); unknown top-level fields (not depth-checked, unchanged)                                                                                                     | Post-parse walk (`INVALID_MESSAGE`)       |
| Value count (LIMIT = K + 16)      | Bounds per-frame **structural** cost (headers and slots of objects, arrays, scalars): `24·L + 64·B ≤ 88·LIMIT`; bounds walk CPU | **The memory of large strings**: a 1 MiB string is one value, and its cost (≈ 4·U) is bounded only by M. The number of frames. Exact heap per value                                     | Pre-scan (when large) and post-parse walk |
| Room queue budgets (au and links) | Bounds the **sustained** accounting of frames admitted and queued, across participants, connections and the handshake           | The transient parse (§5.5); the runtime buffer (§6); application allocations in handlers; **actual isolate heap**. au are conservative accounting, calibrated by V5, not measured bytes | Admission (§5.6), release in `finally`    |

### 5.12 What the admission accounting does and does not describe

**au is a design accounting unit, not a byte count.**

- The budgets (8 MiB-class room pools, and 10.33 / 11.70 / 17.08 MiB au in the tables) bound **au**, not heap.
- **The room budget does not guarantee that the isolate stays under Cloudflare's memory limit.** That limit is not stated in the docs read (V5).
- The constants 2·U, 2·U, 24, 64 and 512 are **engineering estimates with no measurement behind them**.

| Component                           | What it is                                                                                                            | Lifetime in the current code                                                                                                                                 | Treatment in 4.1                                                                                             | Basis                                                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| SDK admission accounting            | au charged per queued link (§5.2)                                                                                     | From admission until the link's `finally`                                                                                                                    | Bounded by the pools (§5.4)                                                                                  | Design                                                                                                                                   |
| Raw frame string                    | The `message` argument of `webSocketMessage`                                                                          | Referenced by `webSocketMessage`, which awaits `#enqueue`, so until the link settles (room-object.ts:939–963). Whether the runtime also holds it is unknown. | 2·U                                                                                                          | Retention by the SDK: **confirmed** (code structure). Representation (one- or two-byte): **estimate**. Runtime retention: **unverified** |
| UTF-8 length computation            | `utf8Length` encodes the whole string with `TextEncoder` (room-object.ts:196–197): a U-byte `Uint8Array`              | Transient, garbage at once                                                                                                                                   | Not accounted (transient). Counting UTF-8 length without allocating is an implementation option, not decided | **Confirmed** (code)                                                                                                                     |
| Parsed object graph                 | The `JSON.parse` result (`ClientRequest` and `payload`)                                                               | Held by the link closure until the link settles                                                                                                              | 2·U (strings) + 24 per value + 64 per container                                                              | Constants: **estimate**                                                                                                                  |
| Object, array and property overhead | V8 headers, slots, backing stores; dictionary-mode objects                                                            | As the parsed graph                                                                                                                                          | Inside the 24 and 64                                                                                         | **Estimate**; dictionary mode may exceed it (V5)                                                                                         |
| String storage and copies           | `JSON.parse` allocates new strings (keys may be internalised); the application payload parser may allocate more       | Parsed strings: with the closure. Payload-parser output: during `#execute` only                                                                              | Parsed strings in the second 2·U; payload-parser output not accounted (application)                          | **Estimate**                                                                                                                             |
| Per-request processing transients   | `JSON.parse(room.stateJson)` for the `validate` and handler contexts (room-object.ts:1205, 1827); fingerprint; outbox | While that link runs; at most one running link per connection                                                                                                | Not accounted (bounded by the state-size limit, not by 4.1)                                                  | **Confirmed** (code)                                                                                                                     |
| Raw and parsed alive together       | Both of the above                                                                                                     | From parse until the link settles, for **every** queued frame                                                                                                | Both terms charged                                                                                           | **Confirmed** (structure)                                                                                                                |
| Release                             | The SDK drops its references when the link settles and `webSocketMessage` returns                                     | Garbage-collection timing is engine-controlled                                                                                                               | Accounting released in `finally` (before GC)                                                                 | GC timing: **unverified**                                                                                                                |
| Isolate heap and its limit          | The real V8 heap, shared with the runtime and the application                                                         | —                                                                                                                                                            | **Not measured; limit not stated in the docs read**                                                          | V5                                                                                                                                       |

**Can the raw string be released after parsing?** Not established; no option is claimed feasible.

| Option                                                                                      | Effect                                                | Unknowns                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1. Keep awaiting the link in `webSocketMessage` (current)                                  | Raw string held by the SDK until the link settles     | None. **4.1 assumes R1** and charges 2·U.                                                                                                                                                                                             |
| R2. Return from `webSocketMessage` after enqueueing, leaving the link as a detached promise | The SDK keeps no reference to `message` after parsing | Whether the runtime keeps the argument alive anyway; whether eviction or hibernation can happen while detached work is pending; how errors are surfaced. Not documented in the pages read. **Unverified (V9)**; not proposed for 4.1. |
| R3. Copy, then drop                                                                         | —                                                     | Impossible: the SDK cannot release the caller's argument.                                                                                                                                                                             |

---

## 6. Runtime receive buffer versus SDK queue

| Layer                                             | Controlled by                                | Bounded by 4.1?                     |
| ------------------------------------------------- | -------------------------------------------- | ----------------------------------- |
| Frames buffered by the runtime, not yet delivered | Cloudflare runtime                           | **No**                              |
| Inbound frame size                                | Runtime 32 MiB (docs); SDK `maxMessageBytes` | SDK closes 1009 only after delivery |
| Delivered frames in `#chains`                     | SDK                                          | **Yes**, in au (§5)                 |

- The SDK's only lever on the runtime side is closing the socket.
- Not stated in the docs: event concurrency (V1), buffering or backpressure (V2), whether frames count toward the soft limit of about 1 000 req/s (V3).
- **Verification method** (needs approval):
  - Deploy a probe DO whose handler awaits `crypto.subtle.digest` and a 100 ms `scheduler.wait`. Per frame it records the receive time, the handler-entry time and the number of concurrent handlers.
  - Flood it with 10 000 small frames from one client and record, with dated raw results:
    - the maximum number of concurrent handlers (V1);
    - the send-to-entry delay over time (V2);
    - `wrangler tail` errors (V2, V3, V5);
    - whether a 4429 sent mid-flood stops delivery (V7).

---

## 7. Overload response

### 7.1 Policy

- Every rejection is a `RATE_LIMITED` response; the socket stays open.
- Close 4429 happens only on escalation (§7.3) or handshake backlog overflow (§4.3).
- No ban in 4.1.

### 7.2 Ids, ledger, FIFO

- Rejected frames never reach the claim or the ledger: **nothing is recorded** (ADR-0019).
- Arrival rejections can overtake queued responses; accepted requests keep FIFO order.
- The full retry contract is in §10.

### 7.3 Escalation threshold

- **General formula:** `T(burst) = max(16, 2 × burst)`. With the **default** `burst = 40`, T = 80. T is fixed when the room is defined; it is not a separate option.
- **Counter:** `v ← v · 2^(−Δt / 5 s) + 1` per violation. Only `message-rate-limited` counts (§10.1).
- **Steady state:** a client sending at a constant rate x above its limit R accrues about x − R violations per second. The counter settles at `v* = (x − R) · τ`, with τ = 5 s / ln 2 ≈ 7.21 s. It is closed if `v* > T`, i.e. if the **excess rate > T / 7.21**. Time to close from v = 0 is about `T / (x − R)` while the excess is large.

| `burst` | T      | Excess rate that is eventually closed | Example (R = burst / 2)                                                                             |
| ------- | ------ | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1–8     | 16     | > 2.2/s                               | R = 4: a client at 7/s settles near 21.6 → closed                                                   |
| 20      | 40     | > 5.5/s                               | R = 10: 15/s → v* ≈ 36 → not closed                                                                 |
| **40**  | **80** | **> 11.1/s**                          | R = 20: 25/s → `v*` ≈ 36 (not closed); 32/s → `v*` ≈ 87 (closed); 1 000/s flood → closed in ~0.08 s |
| 200     | 400    | > 55.5/s                              | R = 100                                                                                             |
| 1 000   | 2 000  | > 277/s                               | R = 500                                                                                             |

- `queue-full` and `room-overloaded` never count, so server overload never closes a compliant client.

### 7.4 The 4429 close sequence and its failure cases

```text
1  mark connection c as "closing by limit"         (in memory; frames on c are then discarded, §4.1 step 2)
2  try send error frame {id:null, RATE_LIMITED, reason}   — failure caught, not reported to onError as a bug
3  try ws.close(4429, "RATE_LIMITED")                     — failure caught (#safeClose pattern)
4  the violation counter is NOT reset
```

| Error frame | Close    | Result                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sent        | Succeeds | Normal case. The client sees the reason, then 4429. The runtime delivers `webSocketClose`, and the existing disconnect path runs (grace 0: removal and `onLeave "disconnected"`; grace: `disconnected`).                                                                                                                                                                                |
| Fails       | Succeeds | The client sees 4429 without a reason and treats it as `rate-limit-exceeded` (§10.2). The server side is the same as above.                                                                                                                                                                                                                                                             |
| Sent/fails  | Fails    | The socket is usually already closing or closed. Step 1 still makes the SDK discard further frames on c. If the socket is somehow still open, frames are discarded until the runtime reports the close, and the existing reconciliation (stale-socket repair) eventually removes it. Whether the runtime keeps delivering frames after a server-initiated close is **unverified (V7)**. |

#### 7.4.1 The close mark and the request path

**Facts from the code:**

- `#checkActive` runs at the queue head (room-object.ts:1087), in every iteration of the claim loop (:1105, after the fingerprint `await` and after each D11 wait), before `validate` (:1178), and as the **first statement inside the transaction** (:1227).
- After `await definition.validate(...)` (:1215) the code reaches `#mutate` with **no further `await`**.
- A failed check answers `FORBIDDEN` ("no longer an active participant").

**Invariants (rev 6):**

| #   | Invariant                                                                                                                                                                                                                                                                                                             |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | The closing state for connection c is set **synchronously, first**, in the event that decides the escalation, before the error frame and the close. It is held in an in-memory set **and** written into c's socket attachment (v3 `closing`, §7.6), so it survives hibernation if the close failed.                   |
| I2  | `#checkActive` fails for a marked connection, with the existing `FORBIDDEN` outcome.                                                                                                                                                                                                                                  |
| I3  | Every resumption after an `await` in the request path is followed by `#checkActive` before any state is read for a decision: after the fingerprint, after each D11 wait, and, for `validate`, the in-transaction check.                                                                                               |
| I4  | **No `await` between the last `#checkActive` and the commit.** The check that runs after `validate` resumes is the first statement of the synchronous transaction callback, in the same synchronous run as the resumption. A request that has not yet entered its transaction when the mark is set **cannot commit**. |
| I5  | The response to a committed request is sent synchronously after commit, in the same run, so the mark cannot fall between commit and send.                                                                                                                                                                             |

**The seven states:**

| #   | State when the mark is set                       | Outcome                                                                                                                                                                                                                                                                                                               | Executed            | Ledger                                      | Response                               |
| --- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------- | -------------------------------------- |
| 1   | Queued, not started                              | The head check (I2) fails when it starts                                                                                                                                                                                                                                                                              | No                  | No                                          | `FORBIDDEN` attempted; not deliverable |
| 2   | About to start (next head)                       | Same as 1: the check at :1087 is the first thing it does                                                                                                                                                                                                                                                              | No                  | No                                          | Same                                   |
| 3   | `validate` running (awaiting)                    | **`validate` is not cancelled; its result is discarded and transaction entry is prevented.** It is application code, and its external side effects are not undone. On resumption, the first statement inside the transaction (`#checkActive`, room-object.ts:1227) fails and the transaction aborts before any write. | No                  | No                                          | `FORBIDDEN` attempted; not deliverable |
| 4   | `validate` finished, transaction not yet entered | No observable window (I4): after `await definition.validate(…)` (:1215) the code reaches `#mutate` (:1224) and its in-transaction check (:1227) without yielding. If the closing state was set during the await, transaction entry is prevented as in 3.                                                              | No                  | No                                          | Same                                   |
| 5   | Inside the transaction                           | Impossible to interleave: the transaction is synchronous, and the mark can only be set by another event. The outcome is decided by the transaction alone: commit, or rollback with its error (ADR-0020).                                                                                                              | Per the transaction | Per commit (idempotent types)               | Sent in the same run (I5)              |
| 6   | Committed, response not yet sent                 | By I5 this window does not exist with respect to the mark. A response can still be lost to the socket or network state (an already-closing socket, a dropped network). The commit stands.                                                                                                                             | **Yes**             | Recorded (idempotent types, ADR-0019 rules) | Attempted; may be lost                 |
| 7   | New frame arrives after the mark                 | Discarded at §4.1 step 2: no token, no violation, no queue, no parse                                                                                                                                                                                                                                                  | No                  | No                                          | **None**                               |

**Why no event can interleave inside the transaction.** This holds while all of the following stay true:

- **C1.** `#mutate` runs the transition through `store.transaction`, which calls the synchronous `storage.transactionSync` (room-store.ts:220). The callback runs to completion without returning to the event loop.
- **C2.** Handlers and hooks must be synchronous. A thenable result throws `TypeError` and rolls back (room-object.ts:1847–1852), and payload parsers are checked the same way (:1187). No `await` can occur inside the transaction.
- **C3.** JavaScript in an isolate runs one task at a time. The runtime can start another `webSocketMessage` only when the current code yields (an `await` or a return). This is the language's execution model, not a Cloudflare-specific guarantee.
- **C4.** There is no `await` between the in-transaction `#checkActive` and the commit, and the response is sent synchronously after the commit (I4, I5).

If any condition were broken (for example an `await` added before `#mutate`, or an asynchronous handler accepted), the claim would no longer hold. The mutation test in T12 (§12.3) guards C4; C2 is guarded by the existing thenable checks.

**Where races could occur, and how they are prevented:**

| Race                                                                                        | Prevention                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The mark is set while a link is suspended at an `await` (fingerprint, D11 wait, `validate`) | I3: the next check after resumption fails.                                                                                                                                                       |
| The mark is set between the final check and the commit                                      | I4: impossible while no `await` exists there. Implementation guard: a code comment at the transaction call, plus a mutation test that inserts an `await` before `#mutate` and must fail test 27. |
| The mark is set between commit and send                                                     | I5.                                                                                                                                                                                              |
| The escalating frame itself                                                                 | It is the frame that crosses T. It is not queued, and the error frame `rate-limit-exceeded` (`id: null`) replaces its `message-rate-limited` answer.                                             |
| `webSocketClose` for c arrives while links are queued                                       | The row changes (grace 0: deleted; grace: `disconnected`), so `#checkActive` fails regardless of the mark.                                                                                       |
| The client reconnects and retries the same id while the old link still holds the claim      | D11: the new connection takes over the claim of a non-current holder. The old link fails its next check (I2/I3) and cannot commit. Exactly one copy runs.                                        |
| Hibernation with a marked, still-open socket (close failed)                                 | I1: the attachment flag restores the mark after wake-up.                                                                                                                                         |
| Room close at the same time                                                                 | `ROOM_CLOSED` from `#checkActive` takes precedence; same outcome (no commit).                                                                                                                    |

#### 7.4.2 B1b contract and the proposed ADR-0020 wording

**B1b as specified by this design:**

1. Every request frame the SDK **accepts** gets exactly one response **attempt**, even after unexpected errors. "Accepts" means received on an open connection that the SDK has not marked for closing. The attempt is either an arrival rejection (`INVALID_MESSAGE`, `RATE_LIMITED`, …) or the outcome of its queued processing.
2. Delivery is **not** guaranteed: a network failure or a closing connection can lose the response.
3. **Idempotent** requests recover by resending the same id with the same payload: replay if committed, otherwise one execution (with D11 takeover).
4. **Non-idempotent** requests are not resent automatically. The client determines the outcome from state (`dk:welcome` snapshot, `stateVersion`, an application query).
5. Frames arriving after a 4429 decision (I1) are **not processed, not answered and not recorded**.

**Existing behaviour found while checking (not new):** frames queued behind `dk:hello` on a handshake that then **fails** are dropped without a response (room-object.ts:815–823: `if (current === null || ws.readyState !== WebSocket.OPEN) return;`). That is already a no-response case. The revised wording covers it.

**ADR-0020 wording:**

| Version                    | Text                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Current (DECISIONS.md:304) | "A top-level guard gives every request exactly one response."                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Proposed**               | "A top-level guard gives every request the SDK accepts exactly one response attempt, even after unexpected errors. A request is accepted when it arrives on an open, admitted connection that the SDK has not decided to close. Delivery is not guaranteed if the connection closes or the network fails. Frames that arrive after the SDK has decided to close the connection (close 4429, Slice 4.1), or that were queued before `dk:welcome` on a handshake that failed, are not processed, not answered and not recorded." |

**Meaning before and after:**

| Aspect                                          | Current wording                           | Proposed wording                    | Behaviour change?                                                                                        |
| ----------------------------------------------- | ----------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Open connection, any error                      | One response                              | One response attempt                | **No.** On an open socket the attempt is the response.                                                   |
| Connection lost during processing               | Implied "a response" (impossible to keep) | Attempt; delivery not guaranteed    | **No.** This is already the case, and PROTOCOL.md:104 already says "unless the connection closes first". |
| Frames after a 4429 decision                    | Not addressed (4429 escalation is new)    | Not processed, answered or recorded | **New, with Slice 4.1**                                                                                  |
| Frames before the welcome on a failed handshake | Contradicted by the code since Slice 3.3  | Explicitly excluded                 | **No** (documents existing behaviour)                                                                    |

**Impact on existing users:**

- No API, type or error-code change.
- Clients written to PROTOCOL.md already handle unanswered requests on close.
- The new obligation applies only to clients that are closed with `rate-limit-exceeded`: after receiving that error frame, they must stop sending on that socket and treat unanswered requests per points 3 and 4 above.
- **Documents to update when implementing** (not changed now):
  - DECISIONS.md ADR-0020, through a superseding note in ADR-0025;
  - PROTOCOL.md:104;
  - ACCEPTANCE_CRITERIA.md:11;
  - the code comment at room-object.ts:1027.

### 7.5 State lifetime and security limits

| Event                              | Ingress bucket                                                                       | Violation counter | Queue records              |
| ---------------------------------- | ------------------------------------------------------------------------------------ | ----------------- | -------------------------- |
| Connection replacement             | Kept                                                                                 | Kept              | Shared by participant (O4) |
| Reconnect after leave or expiry    | Kept until pruned                                                                    | Kept until pruned | Leftover records kept (O3) |
| Hibernation                        | **Lost** (full)                                                                      | **Lost** (0)      | Empty (no in-flight work)  |
| Reset, eviction, crash, deployment | **Lost**                                                                             | **Lost**          | Lost (O9)                  |
| Room close                         | Cleared (O8)                                                                         | Cleared           | Drained                    |
| Re-creation                        | n/a: a closed room is terminal; a new room id is a new object with independent state |                   |                            |

Pruning happens only when the bucket is full **and** `v < 0.5` **and** the participant owns no records.

**Security limitations (to be stated in SECURITY.md):**

1. **Hibernation** requires about 10 s with no event in the whole room and no pending timers. In that time the bucket is full anyway (`burst / rate ≤ 10 s`) and v has decayed to ≤ T / 4. Resetting therefore gains at most T / 4 (20 by default) extra cheap rejections per 10 s of total room silence. This is a small, bounded weakening, not a bypass.
2. **Reset or deployment** restores a full burst and v = 0. All sockets are dropped too, so every client must reconnect.
3. **Can an attacker cause a reset?** Candidate vectors, none verified:
   - exceeding the isolate memory limit (§5 aims to prevent this; V5);
   - exceeding a CPU limit in one event (the SDK's own paths are short, but application handlers are not under SDK control);
   - an uncaught exception escaping an entry point (the SDK's entry points are designed not to throw; ROOM_LIFECYCLE.md).

   **Whether any of these resets the object, or how quickly it comes back, is not stated in the docs read and is not assumed here.** If resets can be induced, the limiter state loss is a lesser problem than the reset itself, which drops every connection in the room.

4. Persisting a `penalty_until` timestamp on 4429 (schema v4) would survive resets. It is not the default (Q-14).

### 7.6 Closing and rate-limit state: storage, lifecycle and fail-safe

The closing flag (per **connection**, lives until the close is processed) and the violation counter (per **participant**, decays over time) have different lifetimes, so they are stored separately.

**Storage:**

| State                      | Stored in                                                                                                                                                     | Key         | Restored                                                                                        | If storing or restoring fails                                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Closing flag (memory)      | In-memory `Set<connectionId>`                                                                                                                                 | Connection  | Never restored. Rebuilt lazily from the attachment the next time a frame arrives on that socket | Lost with memory; the attachment is the backup                                                                                       |
| Closing state (attachment) | The socket attachment, written as `{ v: 3, phase: "closing", roomId, participantId, connectionId, reason: "rate-limit" }` (proposed encoding; §7.6 fail-safe) | Socket      | Read on every frame (`webSocketMessage` already deserialises the attachment)                    | If `serializeAttachment` throws: the memory flag is still set and the close is still attempted; the failure is reported to `onError` |
| Violation counter          | In-memory `Map<participantId, …>`                                                                                                                             | Participant | Not restored                                                                                    | Lost → 0                                                                                                                             |
| Ingress token bucket       | In-memory `Map<participantId, …>`                                                                                                                             | Participant | Not restored                                                                                    | Lost → full                                                                                                                          |

**Lifecycle:**

| Event                         | Closing flag (memory)                                                              | Closing state (attachment)                                                                                                                             | Violation counter                                                      | Token bucket        |
| ----------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------- |
| Frames on the same connection | Checked at §4.1 step 2 and in `#checkActive`                                       | Read with the attachment on each frame                                                                                                                 | Incremented per violation; decays                                      | One token per frame |
| Connection replacement        | The old connection keeps its flag; the new one (new `connectionId`) has none       | The old socket keeps it; the new socket is written as v2 active                                                                                        | **Kept** (participant)                                                 | **Kept**            |
| Hibernation and wake          | Lost                                                                               | **Kept** with the socket. On the next frame the flag is re-derived, the frame is discarded, and the error frame and close 4429 are attempted once more | Lost (0)                                                               | Lost (full)         |
| Eviction or reset             | Lost                                                                               | A reset drops sockets (ROOM_LIFECYCLE, F9), so nothing remains. A socket that survives as a hibernated socket behaves as in the wake row               | Lost                                                                   | Lost                |
| Room re-creation              | n/a: a closed room is terminal; a new room id is a new object with no shared state | n/a                                                                                                                                                    | n/a                                                                    | n/a                 |
| Participant leave or expiry   | Removed once the connection's close is processed and its links have drained        | Gone with the socket                                                                                                                                   | Kept until pruned (idle rule §7.5); a rejoin within the decay keeps it | Kept until pruned   |

**Attachment recovery: fail-open or fail-closed** (rev 8; based on `parseAttachment`, room-object.ts:166–186):

**Principle:** a failed recovery is **never** treated as an active connection. Only three attachment forms are accepted: a well-formed v1/v2 active attachment, a well-formed v2 pending attachment (handshake path, unchanged), and a well-formed v3 closing attachment. Everything else gives `null` and close 1011.

| Condition                                                                                                                     | Current code                                                                                         | Rev 8 rule                                                                                                                                       | Mode                                                                                          | Verified?                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal v3 closing (`phase: "closing"`, `reason: "rate-limit"`, ids well-formed)                                               | n/a (new)                                                                                            | Closing: the frame is discarded (no token, no parse, no answer); the error frame and close 4429 are attempted again                              | **Fail closed**                                                                               | Design only; T9 planned                                                                                                                      |
| No attachment                                                                                                                 | Close 1011 "missing connection metadata" (room-object.ts:946–949)                                    | Unchanged                                                                                                                                        | **Fail closed**                                                                               | Code                                                                                                                                         |
| Damaged: not an object, fields missing or of the wrong type, or `deserializeAttachment` throws                                | `null` → close 1011 (a throw from `deserializeAttachment` is not separately examined in this design) | Unchanged. The implementation must catch a throw from `deserializeAttachment` and treat it as `null` (T9)                                        | **Fail closed**                                                                               | Code for `null`; the throw case is a requirement, not verified                                                                               |
| Unknown version (`v` not 1, 2 or 3)                                                                                           | `null` → close 1011                                                                                  | Unchanged                                                                                                                                        | **Fail closed**                                                                               | Code                                                                                                                                         |
| Earlier version, v1 or v2 active                                                                                              | Active connection                                                                                    | Active, **unless** the in-memory closing set holds its `connectionId` (memory wins)                                                              | Correct when no close was decided; see the next row                                           | Code (active path)                                                                                                                           |
| v2 active **because the v3 write failed**, and the memory flag is lost (hibernation or reset), and the close did not complete | n/a                                                                                                  | Processed as active. The violation counter and bucket are also reset (memory), so the participant must cross T again before the next 4429        | **Fail open: the only such path.** It needs three failures at once; recorded as a known limit | Unverified (V4, V7)                                                                                                                          |
| v3 with another `reason` value or another `phase`                                                                             | n/a                                                                                                  | `null` → close 1011. A future reason needs code that knows it; older code fails closed                                                           | **Fail closed**                                                                               | Design only; T9 planned                                                                                                                      |
| Rollback to code from before 4.1                                                                                              | The old `parseAttachment` does not know `v: 3` → `null` → close 1011                                 | Same. This is why a version bump is preferred over an optional field in v2, which the old code would ignore (fail open)                          | **Fail closed**                                                                               | Code (old parser); T9 simulates it                                                                                                           |
| Connection replacement                                                                                                        | The old socket keeps its attachment; the new socket is written v2 active                             | The old socket stays closing (v3). The new socket (new `connectionId`) is active. The participant's counter and bucket are kept in memory (§7.5) | Old: **fail closed**. New: normal                                                             | Design only                                                                                                                                  |
| Recovery after hibernation                                                                                                    | The attachment is read on every frame                                                                | The memory set is empty after wake; the next frame reads v3 and re-derives the flag                                                              | **Fail closed**                                                                               | Cloudflare docs state that attachments survive hibernation; **not observed on Cloudflare** (V4). Locally only with the eviction helper (T10) |

The encoding (v3 versus an optional field) is a designer decision; v3 is recommended for the fail-closed rollback property.

**Q-14: should the violation counter be durable?** (rev 8 comparison; **Q-14 stays with the maintainer**)

The closing state (per connection, until the close is processed) and the violation counter (per participant, decaying) keep **different lifecycles** under every option below. The options concern only the counter.

| Criterion                         | A. Memory only                                                                                                                                                                   | B. Write on every violation                                                                                                                            | C. Write `penalty_until` only on 4429                                                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU and storage cost              | A Map update per violation; no storage                                                                                                                                           | One SQLite write per rejected frame: write amplification exactly while the object is under attack (billable rows written; CPU per write; not measured) | One write per 4429 (rare) and one read when that participant is admitted or says hello (can be cached); schema v4                                                                     |
| After hibernation                 | **Reset**: counter 0, bucket full. Gain ≤ T / 4 per ≥ 10 s of room-wide silence (§7.5)                                                                                           | Kept                                                                                                                                                   | Penalty kept; the counter itself is 0                                                                                                                                                 |
| After eviction or reset           | **Reset**                                                                                                                                                                        | Kept                                                                                                                                                   | Penalty kept                                                                                                                                                                          |
| After reconnect                   | Kept (participant-keyed), unless hibernation or a reset happened in between                                                                                                      | Kept                                                                                                                                                   | Kept. Refusing the reconnect until `penalty_until` would be a temporary ban, which **conflicts with Q-4** (no ban)                                                                    |
| If an attacker can induce a reset | Limiter restarts at a full burst and v = 0. A reset also drops every socket in the room, which is the larger harm (§7.5 item 3; whether resets can be induced is unverified, V8) | No effect on the counter, but the per-violation writes make storage part of the attack surface                                                         | The penalty survives; the counter does not                                                                                                                                            |
| Implementation complexity         | Low                                                                                                                                                                              | Medium to high: schema v4, migration, writes outside request transactions, pruning                                                                     | Medium: schema v4, one table or column, expiry, a read path                                                                                                                           |
| Storage failure handling          | Not applicable                                                                                                                                                                   | Must choose: ignore write errors (behaves like A) or close on error (a storage outage then closes every violating client)                              | A failed write on 4429 does not stop the close (memory and attachment); the penalty is simply not recorded (like A). A failed read must be defined as admit (open) or refuse (closed) |
| Recommendation                    | **Recommended for the initial release**                                                                                                                                          | Not recommended                                                                                                                                        | Follow-up candidate; requires revisiting Q-4                                                                                                                                          |

**Security limitation of A (to be stated in SECURITY.md when implemented):** limiter state is memory-only. Hibernation, eviction or a reset sets the violation counter to 0 and refills the bucket. If an attacker can induce resets, each reset restores a full burst and a fresh escalation threshold. This is a known limitation of the initial release, not a bypass of the per-frame bounds (queue budgets, value limit and `maxMessageBytes` do not depend on this state).

## 8. Room-wide throughput: out of scope for 4.1

- 4.1 implements the per-participant bucket and the room pools. **No room frames-per-second cap** is implemented: whether WebSocket messages count toward the per-object soft limit is unverified (V3), and the decision follows V3.
- **Residual risk:**
  - The accepted rate can reach `N × messagesPerSecond`, up to 20 000/s at N = 1 000 with defaults.
  - Memory stays bounded by §5.
  - CPU and latency are unbounded. Compliant floods are never closed, because pool rejections are not violations.
  - Mitigation in 4.1 is documentation only.

---

## 9. Public API

```ts
defineRoom({
  rateLimit?: { messagesPerSecond?: number; burst?: number };
});
```

| Field               | Default | Min | Max   | Validation                                                       |
| ------------------- | ------- | --- | ----- | ---------------------------------------------------------------- |
| `messagesPerSecond` | 20      | 1   | 1 000 | finite                                                           |
| `burst`             | 40      | 1   | 1 000 | integer; `burst / messagesPerSecond ≤ 10`; unknown keys rejected |

- Exported constants: `DEFAULT_MESSAGES_PER_SECOND`, `DEFAULT_MESSAGE_BURST`.
- Everything else is internal.
- No disable switch.

---

## 10. Protocol contract

No new error code, close code or frame type.

### 10.1 `RATE_LIMITED` reasons: retry contract

"Ledger" means the idempotency ledger (ADR-0019). "Same id" means resending the same request with the same id; "new id" means sending it as a different request.

| `details.reason`          | Condition                                                                               | Ledger                                                                                                            | Same-id retry                                                                | New-id retry                            | `idempotent: false` duplication risk                                                                                                                                                         | Recommended client action                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `idempotency-ledger-full` | Participant already has 4 096 live ledger rows; checked in the queue, before executing  | Not recorded                                                                                                      | Fails again until rows expire; an id that was already recorded still replays | Fails until rows expire                 | None: `idempotent: false` types do not use the ledger and are not affected                                                                                                                   | Stop issuing new ids; wait for retention; surface the error                                                                |
| `sync-rate-limited`       | `dk:sync` above 3 burst / 1 per s                                                       | Not recorded (`dk:sync` never is)                                                                                 | Yes, after `retryAfterMs`                                                    | Yes, after `retryAfterMs`               | None (read-only)                                                                                                                                                                             | Wait `retryAfterMs`                                                                                                        |
| `handshake-pending-limit` | Upgrade while 64 sockets are pending                                                    | n/a (no request)                                                                                                  | n/a                                                                          | n/a                                     | n/a                                                                                                                                                                                          | Reconnect with jittered backoff                                                                                            |
| `message-rate-limited`    | Ingress bucket empty                                                                    | Not recorded; **not executed**                                                                                    | Yes, after `retryAfterMs` (if the response carries the id)                   | Yes, after `retryAfterMs`               | With an id: none for this copy (it did not run). If **another** copy with the same id was sent earlier and ran, a resend runs again, because there is no ledger. With `id: null`: see §10.3. | Wait `retryAfterMs`, resend, slow down                                                                                     |
| `queue-full`              | Participant quota full (`P_links` or `P_cost`)                                          | Not recorded; not executed                                                                                        | Yes, once some outstanding responses arrive                                  | Yes, same timing                        | None for this copy                                                                                                                                                                           | Limit outstanding requests (≤ 32); resend after responses arrive                                                           |
| `room-overloaded`         | Room pools full                                                                         | Not recorded; not executed                                                                                        | Yes, after backoff                                                           | Yes, after backoff                      | None for this copy                                                                                                                                                                           | Jittered backoff (≥ 250 ms suggested), then resend                                                                         |
| `handshake-backlog`       | Frames sent before `dk:welcome` overflowed 4 frames / F(M), or the shared pool was full | Not recorded; **none of the frames sent on that socket before the welcome ran** (the handshake was aborted at H3) | Yes, on a new connection after the welcome                                   | Yes                                     | None: nothing on that socket executed                                                                                                                                                        | Reconnect; send nothing before `dk:welcome`; then resend unanswered requests                                               |
| `rate-limit-exceeded`     | Violation counter > T; connection closed 4429                                           | Rejected frames not recorded. A request **running** at close time may have committed and been recorded            | Yes, on reconnect: replays if it committed, runs if not                      | Only for requests known not to have run | **Yes**: a request without a response may have committed (same as any disconnect)                                                                                                            | Back off ≥ 10 s; reconnect; resend unanswered idempotent requests with the same id; do not auto-resend `idempotent: false` |

### 10.2 Close 4429 causes

- The close code is always 4429 and the close reason always the string `RATE_LIMITED`. The cause is the `details.reason` of the preceding error frame.
- `handshake-pending-limit` happens at upgrade on a socket that never joined the session, because of room-wide pending sockets.
- `handshake-backlog` is this client's handshake.
- `rate-limit-exceeded` is this participant's sustained violation on an admitted connection.
- Without the error frame (§7.4), clients treat 4429 as `rate-limit-exceeded`.

### 10.3 `id: null`

- **An `id: null` response cannot be matched to any specific request.** The client must not assume which request it refers to.
- **When it happens:** only `message-rate-limited` for a frame > 4 KiB, binary or unparsable sent while out of tokens. That frame was not executed.
- **Client rule:**
  - Slow down.
  - A request that receives no id-bearing response by its timeout may be the rejected one, or may have run and had its response lost (for example by a disconnect).
  - Resend it with the **same id**. That is safe for idempotent types (replay, or a wait under D11).
  - For `idempotent: false` types, an automatic resend can execute twice. Apps must not auto-resend them, which is the existing timeout guidance.
- Keep frames ≤ 4 KiB when exact correlation matters.

### 10.4 Resending requests the ledger did not record

- A rejected copy leaves no trace. A later frame with the same id is handled as new, unless another copy with that id already committed (replay) or is running on the current connection (wait).
- **Changing the payload when resending an unrecorded id does not produce `IDEMPOTENCY_CONFLICT`**, because nothing was recorded. Clients should resend the identical payload.
- `idempotent: false` types have no ledger at all. Their duplicate safety is the application's responsibility.

### 10.5 Compatibility policy for `details.reason`

- Reason strings are **public protocol contract** for protocol `v: 1`.
- Removing, renaming or changing the meaning of a reason requires a protocol version bump. Adding a reason is non-breaking.
- Whether a reason carries `retryAfterMs`, and whether it counts as a violation, is part of the contract. Changes to either are announced in the changelog as behavioural changes.
- Clients must treat an unknown reason as a generic `RATE_LIMITED` and back off.
- New detail fields may be added; clients must ignore unknown fields.

### 10.6 What 1 000/s means

The 1 000/s `rateLimit` maximum is an **SDK configuration bound**, **not** a throughput Cloudflare guarantees. Real throughput depends on handler cost, the per-object soft limit (V3), CPU limits and the runtime buffer.

### 10.7 Behavioural change with defaults on

- More than 40 frames at once, or more than 20/s sustained, now get `RATE_LIMITED`.
- More than 32 outstanding frames per participant get `queue-full`.

---

## 11. Concurrency

- Admission is synchronous. Release happens in `finally`, exactly once, to the record's owner and pool (§5.7).
- Boundaries are written as `n + 1 ≤ cap` and checked by mutation tests.

---

## 12. Test plan

### 12.1 New tests (planned as `tests/room/rate-limit.test.ts`; implemented in `tests/room/rate-limit-state.test.ts` and related files)

Tests 1–21 from rev 3 are kept, with these additions and changes:

| #   | Scenario                                                                                                                                                                     | Prevents                                            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 5   | Cost: a chain-of-nesting frame is charged within F(U) and above `34·U + 8 KiB`; an F(M) frame fits an empty quota                                                            | The rev-3 bound error; legal frame never admissible |
| 22  | O3: p leaves with allowance-pool records outstanding; q takes the seat; the allowance pool total never exceeds `RES`; q's allowance becomes available once p's records drain | Rev-3 reserve over-commit                           |
| 23  | O6: the transfer happens exactly once; owner counters are conserved (`Σ socket + Σ participant` unchanged across H4)                                                         | Double counting                                     |
| 24  | §7.4: after an escalation close, further frames on that connection get no response, no token, no queue; the counter keeps its value across reconnect                         | Work after close; counter reset                     |
| 25  | Escalation thresholds for burst ∈ {4, 40, 200}: close at v > T(burst); steady excess below T / 7.21 is never closed                                                          | Wrong T formula                                     |

**Rev 5 additions:**

| #   | Scenario                                                                                                                                                                                                                                                                                                                                                                                                 | Prevents                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 26  | Value-count limit: exactly LIMIT values accepted; LIMIT + 1 → `INVALID_MESSAGE`, not executed, not recorded, not a violation; for U ≥ 2·LIMIT + 1 rejected **without** `JSON.parse` (parse spy) with `id: null`; strings containing `,[{:` and escaped quotes (`\"`, `\\`, `\u0022`) do not change the count; unknown top-level fields are counted; plus the §5.9.5 property, fuzz and exhaustive suites | Missed over-limit frames; false counts from string content; parse before rejection |
| 27  | 4429 around a running request: a request awaiting `validate` when the escalation fires never commits; one queued behind it never runs; one committed just before is replayed on reconnect with the same id                                                                                                                                                                                               | Execution after close; lost commits                                                |
| 28  | Seat reuse: p leaves with records outstanding; q joins immediately (never refused or delayed); q's frames go to the shared pool until p's records drain, and then to q's allowance                                                                                                                                                                                                                       | Join gated on the reserve; reserve over-commit                                     |

Unit tests and mutation checks are as in rev 3. Added mutations: a missing allowance-pool total check (O1), a transfer that adds without subtracting (O6), and `T = 2 × burst` without the floor of 16.

### 12.2 Preserving the purpose of existing tests (Q-1). No test file is changed in this design step.

**What the two tests do (read against the code):**

| Test                                                         | Purpose (what it asserts)                                                                                                                                                                                                                                                                                       | Characteristics that are incidental                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `idempotency.test.ts` "keeps exactly 256 replayable results" | Stored-result cap: 256 rows `stored` and the oldest still replays at the boundary; the 257th (`c-extra`, sent **after** awaiting) evicts `c0` into a tombstone that answers `REQUEST_RESULT_UNAVAILABLE {reason: "evicted"}` and conflicts on a different payload; `c1` and `c-extra` replay; `counter = n + 1` | All 256 are sent before any response is awaited. **Not asserted:** response order, that each response is `ok`, concurrency. Ids are all distinct (no duplicates). One connection (no replacement). The per-connection queue is serial, so the ledger sees the same insertion order whether frames are pipelined or not. |
| `migration.test.ts` M2                                       | Legacy v1 rows are exempt from the result cap: after 260 new rows (> 256) the legacy id still answers `legacy`; with short retention it expires by time and the id runs                                                                                                                                         | Same: 260 distinct ids, one connection, fire-all for speed                                                                                                                                                                                                                                                              |

**Do the tests exercise concurrency?** Only incidentally:

- A pipeline of 256 links on one connection is exercised.
- Claims (`#claims`) are taken at the head of the queue only, so at most one claim is active per connection: no claim contention.
- No duplicate ids, no D11 takeover, no replacement and no order assertion are involved.

So a ≤ 32-outstanding sliding window loses **only**:

- (a) a pipeline deeper than 32 on one connection. Under 4.1 that is illegal by design, and the `queue-full` boundary test (rev 3 test 4) covers it.
- (b) the throughput aspect of fire-all. That is not a correctness property.

Nothing about the cap or migration semantics is lost, because the ledger insertion order is identical.

**Three separate verification concerns:**

| Concern                                                     | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Room configuration       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 1. Default rate-limit behaviour                             | `rate-limit.test.ts` tests 1–3, 7, 13, 16 against **`GAME_ROOM` with defaults** (no override), plus small-limit fixtures for speed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Defaults                 |
| 2. Result cap and migration at high rate                    | The 256 and 260 tests, unchanged assertions, using a new fixture **`BULK_GAME_ROOM`** (the `GAME_ROOM` definition plus `rateLimit: { messagesPerSecond: 1 000, burst: 1 000 }`), sent through a sliding window of ≤ 32 outstanding. Strengthened: every response asserted `ok`. `v1Room` already takes a namespace argument (migration.test.ts), so M2 can target the bulk fixture.                                                                                                                                                                                                                                             | High rate, default quota |
| 3. Concurrent idempotency, duplicates, FIFO and replacement | Existing tests stay **unchanged** and already run within defaults (≤ 15 frames): `concurrency.test.ts` §3 (duplicate ids, including one sent while the original validates), §4, §6, §7 (send order under uneven `validate` delays); `idempotency.test.ts` D11 cases (:242, :294); `session.test.ts` D11 (:406). **New test C1** (in `concurrency.test.ts`, default `GAME_ROOM`): a full 32-deep pipeline mixing distinct ids and duplicates of in-flight ids, with a connection replacement half-way through. It asserts FIFO response order on each connection, exactly-once execution per id, and replay or takeover per D11. | Defaults (32 ≤ burst 40) |

- C1 recreates, at the maximum legal depth, the only property the old fire-all tests implied (a deep pipeline), and adds the ordering and duplicate assertions they never had.
- `GAME_ROOM` and `SHORT_RETENTION_ROOM` keep their defaults, so the rest of the suite keeps showing that normal traffic passes under default limits.
- Rejected alternatives:
  - raising only `rateLimit`: insufficient, because the 32-link quota still applies;
  - configurable or test-only queue caps: adds API surface just to keep a test's shape;
  - applying a high `rateLimit` to `GAME_ROOM`: would remove default coverage from the whole suite.
- **Planned changes (only after Q-1 approval):**
  - a new fixture class and binding (test configuration);
  - window and `ok` assertions in the two tests;
  - new test C1;
  - nothing weakened or deleted.

---

### 12.3 Mandatory tests for the implementation phase (planned; none has been written or run)

| #   | Test                                                                                                                                                                                                                                                                                                               | Covers              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| T1  | Property test: the scanner against the independent reference counters R-A (grammar-driven recogniser) and R-B (generator model with duplicate keys) on generated valid JSON with random whitespace and escapes; R-A's validity verdict matches `JSON.parse` (R-C). **No reviver-based counter** (§5.9.6)           | §5.9.3, §5.9.6      |
| T2  | Escapes: `\"`, runs of 1–8 backslashes before a quote, `\u0022`, `\u005c`, every short escape, surrogate pairs, lone surrogates, U+2028                                                                                                                                                                            | (A) in the proof    |
| T3  | Duplicate keys: the scanner's count equals R-A and R-B; the post-parse count is lower. A duplicate-key text with text count LIMIT + 1 and parsed count ≤ LIMIT is rejected by the scanner (the post-parse check alone would admit it). Unknown top-level fields are counted. All fixtures in the §5.9.6 case table | §5.9.1, §5.9.6      |
| T4  | One long string (for example 1 MiB in a 1 MiB room) is **not** rejected by the value limit; only `maxMessageBytes` applies                                                                                                                                                                                         | Trigger ≠ rejection |
| T5  | Boundaries LIMIT − 1, LIMIT and LIMIT + 1 (accepted, accepted, rejected), for both the scan path (U ≥ 2·LIMIT + 1) and the post-parse path, using the LIMIT the maintainer approves (§5.9.7)                                                                                                                       | §5.9.2              |
| T6  | Default room (M = 16 KiB): the densest envelope-valid frame (8 177 values) is admitted without the value limit firing; a 16 383-byte `[0,…]` text (8 192 values, the theoretical bound) is rejected by envelope validation, not by the value limit; no frame ≤ 32 800 bytes runs the scan                          | §5.9.2              |
| T7  | Pre-scan rejection: `JSON.parse` is **not** called (spy), and the answer is `INVALID_MESSAGE` with `id: null`; not recorded, not a violation                                                                                                                                                                       | §5.9.4              |
| T8  | Post-parse backstop: with the scanner stubbed to "never exceeds", an over-limit frame is still rejected after parsing, with its id                                                                                                                                                                                 | §5.9.4              |
| T9  | Attachment: missing, malformed, unknown version, v3 closing valid or malformed, and a simulated old parser (→ `null`)                                                                                                                                                                                              | §7.6 fail-safe      |
| T10 | Hibernation (local eviction helper): a marked socket stays closing after wake; violation counter and bucket are reset, as documented                                                                                                                                                                               | §7.6 lifecycle      |
| T11 | A 4429 during `validate`: the request never enters its transaction (no state change, no ledger row); `validate` completes but its result is discarded                                                                                                                                                              | §7.4.1 states 3–4   |
| T12 | Invariant I4: a mutation that inserts an `await` between `validate` and `#mutate` makes T11 fail. A 4429 decided by a frame event cannot interleave inside a transaction (asserted by ordering probes in the handler)                                                                                              | §7.4.1              |
| T13 | Room close and draining queues: every allowance-pool, shared, leave and hello charge returns to 0; the participant queue quota returns to 0                                                                                                                                                                        | §5.7, §5.7.1        |

Unit property and fuzz suites (§5.9.5 in rev 6: differential, mutation fuzzing, exhaustive inputs up to length 6) are part of T1 and T2. **None of these tests exists yet, and no result is claimed.**

## 13. Performance and security

- **Per accepted frame:** a token check, the existing parse and walk plus O(B) counting, and O(1) pool arithmetic.
- **Per rejected frame:** a ≤ 4 KiB parse and a send.
- **Per participant:** about 100 B of records, pruned when idle.
- **Not bounded:**
  - the runtime buffer;
  - room-wide CPU (§8);
  - reconnect and handshake churn;
  - unauthenticated traffic;
  - slow handlers (4.2).

## 14. To verify on real Cloudflare (needs approval; nothing claimed)

| #   | Question                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | Concurrent `webSocketMessage` delivery while a handler awaits                                                                                                                                             |
| V2  | Runtime buffering, backpressure or drops under a flood                                                                                                                                                    |
| V3  | Do WebSocket messages count toward the soft limit of about 1 000 req/s, and what happens beyond it?                                                                                                       |
| V4  | Hibernation timing and loss of in-memory state                                                                                                                                                            |
| V5  | Heap per frame by shape (raw retained? dictionary objects?); isolate memory limit; au calibration; M = 1 MiB peak                                                                                         |
| V6  | CPU of the rejection path                                                                                                                                                                                 |
| V7  | Does a 4429 reach a flooding client, and does delivery stop after a server-initiated close?                                                                                                               |
| V8  | Can CPU-limit overruns or memory exhaustion reset an object, and how quickly does it recover? (security limit §7.5)                                                                                       |
| V9  | Does the runtime keep the `webSocketMessage` argument alive until the handler settles, and can a detached promise (option R2, §5.12) safely outlive the handler with respect to eviction and hibernation? |

## 15. Expected implementation files

The list is unchanged from rev 3:

- `src/durable-object/ingress.ts` (new), `sync-rate.ts`, `room-object.ts`;
- `src/protocol/envelope.ts`, `src/room/define-room.ts`, `src/index.ts`, `src/protocol/error-codes.ts`;
- the tests in §12;
- fixtures and the test configuration;
- the docs (PROTOCOL, ERROR_CODES, ARCHITECTURE, SECURITY, ROOM_LIFECYCLE, ACCEPTANCE_CRITERIA, PHASE_4_PLAN, DECISIONS).

No dependency or schema change, unless Q-14 chooses persistence.

## 16. Completion criteria

- §12 passes locally. Existing tests are changed only as approved under Q-1, never weakened. Mutation checks are recorded.
- The docs are updated with local evidence only.
- `npm run check` and `pack:check` are green.
- Nothing is described as verified on Cloudflare.

## 17. ADR candidates

- **ADR-0025:** ingress flow control, including the au definition, the ownership rules O1–O9, and the security limits in §7.5.
- **ADR-0026:** the `rateLimit` option.

## 18. Decision table

**Columns:**

- **Maintainer** = product policy or public contract.
- **Designer** = internal implementation policy.
- **CF** = depends on Cloudflare real-environment verification.

| #    | Topic                                              | Recommendation (rev 4; Q-13 and Q-15 updated in rev 5)                                                                                                                                                                                                                                                                                       | Changed from rev 3? Why                                                                                                                                                | Maintainer | Designer | CF     |
| ---- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | -------- | ------ |
| Q-1  | Default on; test plan §12.2                        | Yes: `BULK_GAME_ROOM` + window ≤ 32 + `ok` assertions + new C1                                                                                                                                                                                                                                                                               | Refined: C1 added to cover the deep-pipeline property                                                                                                                  | ✓          |          |        |
| Q-2  | Default 20/s, burst 40                             | Keep                                                                                                                                                                                                                                                                                                                                         | No                                                                                                                                                                     | ✓          |          |        |
| Q-3  | No disable switch                                  | Keep                                                                                                                                                                                                                                                                                                                                         | No                                                                                                                                                                     | ✓          |          |        |
| Q-4  | No ban in 4.1                                      | Keep                                                                                                                                                                                                                                                                                                                                         | No                                                                                                                                                                     | ✓          |          |        |
| Q-5  | Pool and quota sizes (internal)                    | Keep the structure; add the allowance-pool total check (O1/O3)                                                                                                                                                                                                                                                                               | Yes: a correctness fix                                                                                                                                                 |            | ✓        | V5     |
| Q-6  | Malformed frames charged before parsing            | Resolved                                                                                                                                                                                                                                                                                                                                     | No                                                                                                                                                                     |            | ✓        | V6     |
| Q-7  | Escalation `T = max(16, 2 × burst)`, half-life 5 s | Keep; the steady-state rule is documented (excess > T / 7.21 is eventually closed)                                                                                                                                                                                                                                                           | Clarified only                                                                                                                                                         |            | ✓        | V7     |
| Q-8  | Overtaking rejections; `id: null` rule             | Keep, with the §10.3 / §10.4 contract                                                                                                                                                                                                                                                                                                        | Extended contract                                                                                                                                                      | ✓          |          |        |
| Q-9  | No room throughput cap in 4.1                      | Keep                                                                                                                                                                                                                                                                                                                                         | No                                                                                                                                                                     | ✓          |          | **V3** |
| Q-10 | Five new reasons; compatibility policy             | Keep, with §10.5                                                                                                                                                                                                                                                                                                                             | Policy added                                                                                                                                                           | ✓          |          |        |
| Q-11 | `dk:leave` rules                                   | Resolved; slot lifecycle O5                                                                                                                                                                                                                                                                                                                  | Clarified                                                                                                                                                              |            | ✓        |        |
| Q-12 | Cost constants and F                               | `F(U) = 48·U + 512` (was `34·U + 8 KiB`)                                                                                                                                                                                                                                                                                                     | **Yes:** the rev-3 bound was wrong (nesting chains)                                                                                                                    |            | ✓        | V5     |
| Q-13 | Value-count limit and message-size policy          | **Rev 6:** adopt the value-count limit over the whole frame (LIMIT = K + 16), **K = 16 384 as the initial, unvalidated candidate**; `INVALID_MESSAGE`, no new reason; pre-scan plus authoritative post-parse count (§5.9). M: default 16 KiB, technical bound 1 MiB, > 256 KiB allowed but not recommended, 1 MiB operation after V5 (§5.10) | **Yes:** the counting scope widened to the whole frame (§5.9.1). With K = 16 384, M = 1 MiB drops from 54.33 / 102.33 to 11.70 / 17.08 MiB au. Accounting figures only | ✓          |          | **V5** |
| Q-14 | Memory-only limiter state                          | Keep memory-only; security limits documented (§7.5)                                                                                                                                                                                                                                                                                          | Limits made explicit                                                                                                                                                   | ✓          |          | V4, V8 |
| Q-15 | B1b contract and the ADR-0020 wording              | Adopt the five-point B1b contract and the proposed ADR-0020 wording (§7.4.2); invariants I1–I5, the close mark in memory and in the attachment (§7.4.1)                                                                                                                                                                                      | **Yes:** the mark is now also in the attachment (survives hibernation); the existing handshake no-response case is included                                            | ✓          | I1–I5    | V7     |

### 18.2 Q-13 and Q-15: final recommendations and open items

| #    | Final recommendation                                                                                                                                                                                                                                                                                                                                                                                       | Basis                                                                                                                                                            | Open items                                                                                                                                                                                                                                                                                 | Decided by                                                                                                  |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Q-13 | Value-occurrence limit over the whole frame text, LIMIT = K + 16 = 16 400, with K = 16 384 (initial candidate, **not measured**). `INVALID_MESSAGE`, no new reason. Pre-scan for U ≥ 2·LIMIT + 1 (exact; a trigger, not a rejection), answering `id: null`; mandatory post-parse backstop. M: default 16 KiB, technical bound 1 MiB, > 256 KiB not recommended before V5, 1 MiB operation decided after V5 | Cannot fire at M ≤ 32 800 (exact lemma); scanner exactness proved (§5.9.3), to be checked against independent reference counters (§5.9.6); no new public reasons | Final K and the "+ 16" margin (§5.9.7; a nested 128 × 128 grid needs LIMIT ≥ 16 517). V5 margin threshold. Development-time warning. Acceptance of `id: null` for pre-scan rejections. Whole-frame scope. D-1: duplicate-key frames judged by occurrences (recommended) or by parsed count | Maintainer: K, margin, warning, `id: null`, scope. Designer: D-1, allowance 16, fallback choice. CF: V5, V6 |
| Q-15 | B1b = exactly one response **attempt** per accepted request; delivery not guaranteed; idempotent → same id and same payload; non-idempotent → no automatic resend; frames after the 4429 decision are neither processed, answered nor recorded. The ADR-0020 rewording stays a **proposal in this document** (DECISIONS.md is unchanged). I1–I5 and C1–C4; closing state in memory and in attachment v3    | Matches PROTOCOL.md:104; I4 and C1–C2 confirmed in code                                                                                                          | Approval of the wording. Attachment encoding (v3 recommended). V7                                                                                                                                                                                                                          | Maintainer: wording. Designer: encoding. CF: V7                                                             |

### 18.1 Still open (not decided here)

_Update 2026-12-04: the maintainer items below (Q-13 K and scope, nested 128 × 128, `id: null`, Q-14) were settled by the approval in §18.4, and D-1 and the attachment encoding by §18.5. The V5 margin threshold and the development-time warning stay open._

- **Rev 7 additions:**
  - D-1, duplicate-key semantics (designer; occurrences recommended);
  - nested 128 × 128 support (maintainer; LIMIT ≥ 16 517 if wanted);
  - the attachment v3 encoding (designer);
  - raw-string release option R2 (V9; not proposed for 4.1);
  - Q-14, the durable counter (maintainer; memory-only recommended).

- Q-13: whether to adopt a node cap at all, the value of K (16 384 is the leading candidate), and whether `INVALID_MESSAGE` for it should carry a `details.reason`. These are maintainer decisions, because the cap rejects JSON that is legal today in rooms with M ≥ 2·K.
- §5.10: the V5 margin threshold for raising the recommended `maxMessageBytes` above 256 KiB (50 % is an example, not a decision), and whether a development-time warning is wanted.
- Whether the 2·U raw-string term can be dropped (V5).
- The room throughput policy after V3.
- An admission-rate limit for reconnect and hello churn: a separate slice.
- Whether frames after a server-initiated close are still delivered (V7). If they are not, §7.4 step 1 is only defensive.

### 18.3 The ten maintainer decisions (rev 8; **approved as recommended on 2026-12-04**, §18.4)

Recommendations are unchanged from rev 7. The maintainer approved all ten as recommended; the Status column records that.

| #    | Current recommendation                                                                                                                                                                  | Pros                                                                                 | Cons                                                                                                                                   | Status                    | Depends on Cloudflare verification? |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------------------------- |
| Q-1  | Rate limiting on by default; existing tests adapted per §12.2 without weakening them                                                                                                    | Every room is protected without configuration                                        | Behaviour change for existing apps (§10.7); test adaptations need review                                                               | **Approved** (2026-12-04) | No                                  |
| Q-2  | 20 messages/s, burst 40                                                                                                                                                                 | Covers typical turn-based and casual real-time input; the burst absorbs short spikes | High-frequency games (for example 60 Hz input) must raise it; the value is not measured against real games                             | **Approved** (2026-12-04) | Partly: V6 (rejection-path CPU)     |
| Q-3  | No disable switch; configurable up to 1 000/s and burst 1 000                                                                                                                           | Ingress and queue bounds always hold                                                 | Apps needing more than 1 000/s per participant cannot use the SDK limiter; 1 000/s is an SDK bound, not a Cloudflare guarantee (§10.6) | **Approved** (2026-12-04) | Partly: V3                          |
| Q-4  | No temporary ban; close 4429 only, reconnect allowed                                                                                                                                    | No durable state, no false-positive lockout                                          | A persistent abuser is slowed, not excluded                                                                                            | **Approved** (2026-12-04) | Partly: V8                          |
| Q-8  | Immediate rejections are allowed and may arrive before earlier FIFO responses; the `id: null` contract (§10.3)                                                                          | Rejections need no queue slot and stay cheap                                         | Clients cannot assume response order equals send order; `id: null` responses cannot be correlated                                      | **Approved** (2026-12-04) | No                                  |
| Q-9  | No room-wide soft cap in 4.1                                                                                                                                                            | Smaller scope                                                                        | Room-wide CPU is not bounded by 4.1 (§8)                                                                                               | **Approved** (2026-12-04) | **Yes: V3**                         |
| Q-10 | Keep the reason distinction: the new `details.reason` values, and the 4429 cause given by the preceding error frame (§10.1, §10.2)                                                      | Clients can react to each cause                                                      | Every reason becomes public contract (§10.5)                                                                                           | **Approved** (2026-12-04) | No                                  |
| Q-13 | K = 16 384 as the candidate; LIMIT = 16 400 to be confirmed after the "+ 16" check (§5.9.7); `INVALID_MESSAGE`, no new reason; `id: null` for pre-scan rejections; the M policy (§5.10) | Bounds per-frame structural cost; cannot fire at the default M                       | Rejects some legal JSON when M ≥ 32 801; nested 128 × 128 rejected at 16 400; K and the margin are unmeasured                          | **Approved** (2026-12-04) | **Yes: V5**; V6                     |
| Q-14 | Memory-only counter, with the reset limitation stated (§7.6)                                                                                                                            | No storage cost; simple                                                              | Hibernation, eviction or reset resets the limiter (security limitation)                                                                | **Approved** (2026-12-04) | Partly: V4, V8                      |
| Q-15 | Approve the "one response attempt" contract and the ADR-0020 wording proposal (§7.4.2)                                                                                                  | Matches actual behaviour and PROTOCOL.md:104                                         | Requires updates to DECISIONS.md, PROTOCOL.md and ACCEPTANCE_CRITERIA.md; clients closed with 4429 must handle unanswered requests     | **Approved** (2026-12-04) | Partly: V7                          |

### 18.4 maintainer approval record (2026-12-04)

- **Approved as recommended:** Q-1, Q-2, Q-3, Q-4, Q-8, Q-9, Q-10, Q-13, Q-14, Q-15, as stated in §18.3.
- **What Q-13 fixes:** K = 16 384 and **LIMIT = K + 16 = 16 400** (option a in §5.9.7, with the 16 documented as a design margin without a derived basis); a nested 128 × 128 grid is rejected; `INVALID_MESSAGE` with no new reason; `id: null` for pre-scan rejections; M default 16 KiB, technical bound 1 MiB, > 256 KiB not recommended before V5.
- **Still open inside Q-13** (not needed to start implementation): the V5 margin threshold for recommending M above 256 KiB (50 % remains an example) and whether a development-time warning is added. Both are decided after V5.
- **What Q-14 fixes:** the violation counter and the ingress bucket are memory-only; the reset limitation in §7.6 is accepted and is to be stated in SECURITY.md.
- **What Q-15 fixes:** the five-point B1b contract (§7.4.2). The ADR-0020 rewording is approved as wording; DECISIONS.md, PROTOCOL.md and ACCEPTANCE_CRITERIA.md are changed in the implementation phase, not now.
- **Not approved by this record:** writing tests, implementing Slice 4.1, test-configuration changes and any dependency change. Each needs its own approval (§19.2).

### 18.5 Designer decisions (recorded 2026-12-04)

These are internal implementation policy, separate from the maintainer decisions. They can be revised by a later design note.

| #   | Decision                                                                                                                                                                                                                                                     | Basis          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| D-1 | Count value **occurrences in the text**, duplicate keys included                                                                                                                                                                                             | §5.9.1, §5.9.6 |
| D-2 | Attachment encoding: closing state as `{ v: 3, phase: "closing", roomId, participantId, connectionId, reason: "rate-limit" }`. Unknown version, unknown `phase` or `reason`, malformed fields, or a throw from `deserializeAttachment` → `null` → close 1011 | §7.6           |
| D-3 | Keep the stack-free value-start scanner. Switch to the O(depth) tokenizer if T1 or T3 finds a valid text where the scanner and R-A disagree and the cause is not a test defect, or if review does not accept the proof in §5.9.3                             | §5.9.3, §5.9.6 |

## 19. Implementation readiness (rev 8)

**Writing rev 8 does not approve implementation.** This revision is the final design review before the maintainer decides.

### 19.1 Resolved in this document

| Item                                                                                                                                    | Where          |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Scanner algorithm and its proof for valid JSON                                                                                          | §5.9.3         |
| Duplicate keys: occurrence counting; the post-parse check limited to the parsed count; independent reference counters; switch criterion | §5.9.1, §5.9.6 |
| Theoretical bound (8 192) versus the envelope-valid maximum (8 177) at 16 KiB                                                           | §5.9.2         |
| Status of "+ 16": a design margin with no derived basis; alternatives                                                                   | §5.9.7         |
| Memory accounting wording (au are not bytes)                                                                                            | §5.12          |
| Closing state, counter and bucket lifecycles; attachment fail-open / fail-closed table; Q-14 comparison                                 | §7.6           |
| 4429 and the `validate` / transaction boundary                                                                                          | §7.4.1         |
| Participant queue quota: terminology, behaviour, exactly-once return                                                                    | §5.7.1         |

### 19.2 Decisions and approvals

- **Maintainer decisions:** all ten approved as recommended on 2026-12-04 (§18.4). Open sub-items of Q-13 (V5 margin threshold, development-time warning) wait for V5 and do not block implementation.
- **Designer decisions:** D-1, D-2, D-3 recorded (§18.5).
- **Test-preparation items: approved as recommended on 2026-12-04:**
  - test-configuration changes: new fixture classes and bindings in `tests/room/fixture/wrangler.jsonc` (a small-limit room, a large-M room with M ≥ 32 801, `BULK_GAME_ROOM`). They can only be added once `rateLimit` exists in the source, so they come with the implementation;
  - the property-test generator: a hand-written seeded generator, **no new dependency**;
  - an internal, non-exported way for tests to read the admission accounting (T10, T13);
  - edits to the two existing tests in §12.2, done only in the test-writing step, never weakening them.
- **Order of work after this approval:**
  1. Test-only reference code that needs no source change: R-A (recogniser), R-B (generator) and their self-tests against `JSON.parse` (R-C). This also checks the numbers in §5.9.2 and §5.9.6.
  2. T1–T13 themselves need the scanner, the ingress module and the new fixtures, i.e. source changes. They are written together with the implementation, which still needs its own approval.
- **Existing test noted after rev 8:** `sync.test.ts` test 50 sends 51 frames. Under the defaults 11 of its 47 rejections would come from the ingress bucket instead of the `dk:sync` bucket (predicted, not run). The test is expected to keep passing; it is left unchanged, and a new test asserts the reasons separately.

### 19.3 Tests to write in the implementation phase

T1–T13 (§12.3), plus §12.1 and §12.2. **None exists; no result is claimed.**

### 19.4 Cloudflare real-environment verification

V1–V9 (§14). They are not prerequisites for local implementation. They are prerequisites for any statement that behaviour is verified on Cloudflare, and for recommending `maxMessageBytes` above 256 KiB.

### 19.5 To verify after implementation

- §12 passes locally, and the mutation check of T12 is recorded.
- Scanner versus R-A and R-B: zero divergences on the fixtures and the fuzz corpus (T1, T3).
- `npm run check` and `pack:check` are green.
- The documentation updates listed in §7.4.2 and §15 are made with local evidence only.
- V-items are run only with approval.

**Implementation approval: granted (2026-12-04).** The maintainer decisions (§18.4) and the test-preparation items (§19.2) were approved earlier.

### 19.6 Implementation status (2026-12-04)

Implemented locally, not committed, not verified on Cloudflare:

- `src/durable-object/ingress.ts` (scanner §5.9.3, `admissionCost`, `F_K`), `ingress-limiter.ts` (§7.3, §7.5), `admission.ts` (§5.3–§5.8), `protocol/envelope.ts` (`parseClientFrame`: post-parse count of the whole frame), `room-object.ts` (§4.1–§4.4, §7.4, §7.6 attachment v3), `defineRoom({ rateLimit })` with `DEFAULT_MESSAGES_PER_SECOND` and `DEFAULT_MESSAGE_BURST` (§9), internal test hooks enabled only by a test binding.
- T1–T10, T13 (close, replacement) and the sync-reason test pass. The scanner agrees with R-A on every T1–T3 input, so the D-3 fallback was not needed.

Deviations and open items (reported, not silently changed):

- **Test corrections (approved 2026-12-04, production code unchanged):**
  - **T11** now runs on a FakeSocket that shares the participant's connection id, so no real close and no disconnect happen; a gate (`tests/room/fixture/gates.ts`) orders "validate started → 4429 decided → validate finished" without sleeping. It asserts no handler, unchanged state and version, no ledger row, unchanged membership and no `onLeave`. The former real-socket scenario is kept as T11b, where the disconnect transition is allowed explicitly.
  - **T12:** with T11 passing unmutated, M1 (delete the closing-mark check in `#checkActive`, I2) and M2 (delete the in-transaction re-check, the I4 boundary) each make T11 fail (the handler runs). An `await` between that re-check and the commit cannot be written (synchronous `transactionSync`, C1/C2); the former "`await` before `#mutate`" mutation does not cross the boundary and is withdrawn.
  - **T13 leave slot** uses LARGE_FRAME_ROOM and fills the allowance pool (8 × 524 288 au) and the shared pool (5 638 016 au) exactly; a further request gets `room-overloaded`, the leave takes the leave slot, and every record returns once.
  - The D11 "during" test is ordered by the gate instead of `elapsed < 250 ms`; a `room-hooks-disabled` project checks that the hooks are absent without the test binding.
- Re-derived v3 closing frames attempt the close again but do not resend the error frame (T9 rows 1 and 10 assert no send; §7.6 said "error frame and close").
- A frame from the handshake backlog that is larger than M closes 1009 on arrival; binary frames above M now close 1009 (size check first, §4.1 step 1) instead of `INVALID_MESSAGE`.
- `rateLimit: { messagesPerSecond: 1 }` without `burst` is rejected (default burst 40 > 10 s of rate); the design did not say whether the default should be clamped.
- If all 64 hello slots are taken (possible only briefly, when deciding sockets close), the frame gets `RATE_LIMITED handshake-pending-limit` and close 4429.
