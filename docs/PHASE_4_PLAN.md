# Phase 4 Plan — Production Guardrails

- Status: **Draft for review** (2026-12-03). Nothing here is approved or implemented. Each slice below needs its own design review and approval before code changes.
- Inputs: [IMPLEMENTATION_PLAN.md › Phase 4](IMPLEMENTATION_PLAN.md), [PHASE_3_DESIGN.md §9](PHASE_3_DESIGN.md) (T1–T12), [SLICE_3_3_DESIGN.md §11–12](SLICE_3_3_DESIGN.md) (X1–X18), [ACCEPTANCE_CRITERIA.md](ACCEPTANCE_CRITERIA.md), ADR-0013 – ADR-0024 in [DECISIONS.md](DECISIONS.md), and an audit of the working tree on 2026-12-03.
- Wording rule: "confirmed" means observed in the code, in the docs or by a command that was run. "Potential" means a risk not shown to occur. Nothing is claimed as verified on Cloudflare.

---

## 1. Phase 3 summary

| Slice | Scope                                                                                                                       | State (2026-12-03)                                     |
| ----- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 3.0   | Pipeline hardening: one response per request, isolated queue links (ADR-0020)                                               | Implemented, committed (`cb8b4d9`)                     |
| 3.1   | Idempotency v2: fingerprinted ledger, replay, conflict, tombstones, schema v2 (ADR-0019)                                    | Implemented, committed (`cb8b4d9`)                     |
| 3.2   | Authoritative state sync through per-participant views, `dk:sync`, `dk:sync-error` (ADR-0021, ADR-0023)                     | Implemented, committed (`cb8b4d9`)                     |
| 3.3   | Sessions: reconnect grace, `dk:hello` handshake, resume tokens, `dk:leave`, SDK-owned alarm, schema v3 (ADR-0022, ADR-0024) | Implemented, **uncommitted**; local workerd tests only |

- Local evidence: `npm run check` passes (format, lint, typecheck, 305 tests in 20 files, build).
- Phase 3 exit criteria in IMPLEMENTATION_PLAN.md are met locally. The resume-token items originally planned for Phase 4 were moved into 3.3 (PHASE_3_DESIGN Q1), and they are met locally too.
- Not done in Phase 3:
  - production verification (SLICE_3_3_DESIGN §11, PHASE_3_DESIGN T1);
  - general rate limiting, queue caps, `validate` timeouts, idle timeouts, an Origin hook, closed-room cleanup.

### 1.1 Status by area

Legend:

- **T**: implemented and tested locally.
- **G**: implemented, with a known test gap.
- **L**: local only (workerd through `@cloudflare/vitest-plugin`).
- **CF**: needs real-Cloudflare verification.
- **D**: known limit or technical debt.

| Area                                 | Status   | Notes                                                                                                                                                                                   |
| ------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Durable Object + SQLite storage      | T, L     | `_dk_` tables, versioned migrations (ADR-0016). Write/commit-failure semantics of `transactionSync` are undocumented (X4) → CF §11.1.                                                   |
| WebSocket Hibernation                | T, L, CF | Attachments survive hibernation in tests. Idle hibernation, deploy disconnects and close auto-reply are unverified (T1). Pending sockets keep the object resident for up to 10 s (X10). |
| Room creation / connection lifecycle | T, L     | create / join / replace / close / reconcile. `webSocketClose` may never arrive (X7). No heartbeat or idle timeout (**D**).                                                              |
| Protocol and errors                  | T        | Stable code set pinned by `tests/unit/protocol.test.ts`. Close codes documented.                                                                                                        |
| Idempotency and replay               | T        | Mutation-checked. Ledger pruned only when a new row is recorded (**D**, §3).                                                                                                            |
| State sync and views                 | T, D     | Fan-out budget 8 MiB, 100-participant cap. Cost is O(participants × view) per change (T4); state is parsed and serialised for every message (T5). No load measurement yet.              |
| Session recovery / resume tokens     | T, L     | Hash-only storage, rotation, single use. Tested with A1–A7, W1–W9 and H13.                                                                                                              |
| Pending handshake / reconnect grace  | T, L, CF | 64 pending per room, 10 s deadline. Hibernation **during** a handshake cannot be reproduced locally (P7; §11.8).                                                                        |
| Alarm scheduling / expiry            | G, L, CF | AL9 (6 full `setAlarm` retries) not exercised; AL3/AL11 covered indirectly. Own-property `alarm` dispatch is unverified (§11.4); the overdue self-check is heuristic (60 s).            |
| Storage failure handling             | T, L, CF | Fault injection by patching `sql.exec` (F-1 – F-9). Real failure modes are unknown (§11.1–2).                                                                                           |
| Migration (v1 → v2 → v3)             | T        | MG1–MG5, M-series. Non-destructive.                                                                                                                                                     |
| Public API / exports                 | T, D     | Export lists pinned by `tests/unit/runtime.test.ts`. No API report or semver policy beyond ADR-0013 "pre-alpha". `durablekit` re-exports all of `durablekit/protocol`.                  |
| Security / resource limits           | G, D     | Frame, JSON, depth, ledger, state, sync and pending limits exist. No general message rate limit, no per-connection queue cap, no Origin hook (§3).                                      |

---

## 2. Architecture and public API boundary

- **Trust boundary (ADR-0017):**
  - The application's Worker authenticates and calls `connectToRoom` with a participant identity.
  - The room trusts that identity and never sees credentials.
  - A resume token proves session continuity, not identity (D25).
- **Package entry points:**
  - **`durablekit`:** `defineRoom`, `RoomError`, the Worker helpers (`createRoom`, `connectToRoom`, `getRoomInfo`, `closeRoom`), the public types, and everything from `durablekit/protocol`.
  - **`durablekit/protocol`:** browser-safe constants, types and pure helpers (`encodeHello`, `encodeLeave`, `readResumeInfo`), plus `ERROR_CODES` and `CLOSE_CODES`.
- **Internal, not exported:**
  - `RoomStore`, the `_dk_` schema, attachments, the in-memory maps (`#inFlight`, `#chains`, `#deciding`, `#handshakeTimers`, the sync buckets);
  - internal limits such as `MAX_PENDING_CONNECTIONS`.
- **Stability:**
  - ADR-0013 marks the API pre-alpha.
  - Error codes are stable from the first published release (ADR-0015).
  - Protocol v1 has had only additive changes so far.
- **Phase 4 API decisions:** any new option (rate limits, timeouts, an Origin hook, retention) is a public API decision, and each needs an ADR before implementation (CLAUDE.md).

---

## 3. Findings

### 3.1 Confirmed (observed in code, docs or command output)

| #   | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Evidence                                                               |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| C1  | Slice 3.3 (source, tests, design and ADR text) exists only in the working tree. `HEAD` (`cb8b4d9`) contains 3.0–3.2, although its message describes Phase 2.                                                                                                                                                                                                                                                                                              | `git status`, `git show --stat HEAD`                                   |
| C2  | **GHSA-37g9-w4hg-h9qr** (`ws` `>=8.0.0 <8.23.0`, memory exhaustion through unbounded automatic pong responses; **first patched version 8.23.0**) is present. Path: `wrangler` / `@cloudflare/vitest-plugin` → `miniflare@5.20261127.1-beta` → `ws@8.21.0`. `npm audit` reports 4 high findings, all in this one chain.                                                                                                                                    | `npm audit --json`, `npm ls ws`                                        |
| C3  | Upstream has no fix yet. The newest `miniflare` beta (`5.20261129.0-beta`, used by `wrangler@4.170.0` and `@cloudflare/vitest-plugin@1.10.2`) still pins `ws@8.21.0`. The fix is `ws@8.23.0`, which adds `maxPendingAutoPongs` (default 60; the connection is terminated beyond it). `ws@8.23.1` is the latest release and also tightens handshake validation. `npm audit`'s suggested fix is a downgrade to `wrangler@3.107.3`, which is not acceptable. | `npm view` on 2026-12-03                                               |
| C4  | Apart from `dk:sync`, no message type has a rate limit. A participant can send requests at the inbound frame rate.                                                                                                                                                                                                                                                                                                                                        | ARCHITECTURE.md › Message pipeline; `sync-rate.ts` is the only limiter |
| C5  | The per-connection FIFO (`#chains`) has no depth cap. While a `validate` is slow, later frames from that connection wait in memory. Each frame is bounded by `maxMessageBytes`, but the number of queued frames is not.                                                                                                                                                                                                                                   | `room-object.ts` `#enqueue` / `#chains`                                |
| C6  | There is no general `validate` / handler timeout. A slow `validate` on a current connection delays that connection's queue (T8, X6).                                                                                                                                                                                                                                                                                                                      | PHASE_3_DESIGN T8; SLICE_3_3 X6                                        |
| C7  | There is no heartbeat or idle timeout. No auto-response is configured (no `setWebSocketAutoResponse` in `src/`). A half-open socket holds its seat until close is detected (X7).                                                                                                                                                                                                                                                                          | `grep` in `src/`                                                       |
| C8  | A closed room keeps its room row, state and `_dk_requests` rows indefinitely. `closeRoom` only updates the status and deletes participants. Ledger rows are pruned only inside `recordRequest`, so an idle or closed room never prunes.                                                                                                                                                                                                                   | `room-store.ts` `closeRoom`, `recordRequest`                           |
| C9  | There is no Origin policy hook. This is a listed Phase 4 task.                                                                                                                                                                                                                                                                                                                                                                                            | IMPLEMENTATION_PLAN Phase 4; SECURITY.md                               |
| C10 | Observability is `onError` (defaults to one `console.error` line) plus `sync.onMetrics`. There are no structured lifecycle events, counters or correlation ids. If `onError` throws, failures are invisible (X14).                                                                                                                                                                                                                                        | `define-room.ts`, `types.ts`                                           |
| C11 | ACCEPTANCE_CRITERIA.md has stale entries. The Security item on cross-room replay still says "Resume-credential replay is out of MVP scope (Q9)". Resume-credential items are unchecked although 3.3 implements them. _(Not stale: the Quality and release items stay unchecked on purpose. The file's preamble says passing checks must be re-verified for the release candidate, so they are ticked only then.)_                                         | ACCEPTANCE_CRITERIA.md › Security, Quality                             |

### 3.2 Potential risks (not shown to occur)

| #   | Risk                                                                                                                                                                                                                                                         | Source            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| R1  | Real failure semantics of `sql.exec` / `transactionSync` and uncaught exceptions in close handlers may differ from the local model. For example, an object reset could follow a sent response that refers to a lost write.                                   | §11.1–2, X4       |
| R2  | Alarm delay or duplicates, `setAlarm` inside `alarm()`, and own-property dispatch of `alarm` may behave differently in production.                                                                                                                           | §11.3–4, X12, X13 |
| R3  | Pending and rejected sockets may pin the instance, increasing duration billing.                                                                                                                                                                              | T10, X10, §11.7   |
| R4  | Memory pressure from many queued frames (C5) or a flood of requests (C4) by one authenticated participant. Bounded per frame, unbounded in count.                                                                                                            | C4, C5            |
| R5  | Sync cost for large rooms: 100 participants × large views per change, up to the 8 MiB fan-out budget per change. CPU-time limits have not been measured.                                                                                                     | T4, T5            |
| R6  | Storage growth: up to about 4 MiB of ledger per participant (T3), plus closed rooms that are never cleaned (C8). Cost grows with the number of rooms.                                                                                                        | T3, C8            |
| R7  | Seat squatting during grace (X3). Slow-loris holders of pending sockets are bounded by the 64-socket limit but not prevented (X10).                                                                                                                          | X3, X10           |
| R8  | The `ws` advisory affects only local development and test tooling (Miniflare's WebSocket server). It is not part of the published package (`files: ["dist"]`, no runtime `ws` import). The impact is limited to a local dev server reachable by an attacker. | C2                |

### 3.3 Security and resource checks done in this audit

- **Input validation:**
  - Envelope parser: type and id patterns, depth limit 64.
  - Size limits: `maxMessageBytes` (default 16 KiB, at most 1 MiB, close 1009 above it), hello 1 KiB, identity and metadata JSON 4 KiB.
  - Room and participant id patterns are checked in `connectToRoom` and again in the object.
- **Authorization:** every queued request passes `#checkActive` three times: at the head of the queue, before the claim, and inside the transaction. The current connection and `status = 'connected'` are both required.
- **Resume tokens:** 32 random bytes; only a SHA-256 hash is stored; compared with `timingSafeEqual`; rotated on every admission; bound to the participant. Never in URLs, headers or logs (H13).
- **SQL:** every `RoomStore` statement binds its values, and there is no string-built SQL with input. Lifecycle transitions are fenced inside `transactionSync`.
- **Limits that exist:**
  - Ledger: 256 stored results and 4 096 live rows per participant; stored results up to 16 KiB.
  - State and frames: state at most 4 MiB, response frames 1 MiB, sync frames 1 MiB, sync fan-out 8 MiB.
  - Participants: at most 1 000, or 100 with sync.
  - Connections: 64 pending sockets per room; `dk:sync` bucket of 3 plus 1 per second.
- **Events** are not persisted. They live in a per-transaction outbox and are delivered best-effort. Nothing needs cleanup there.
- **Gaps:** C4–C10 above.

---

## 4. Phase 4 candidate tasks

Priority:

- **P0:** must land before anyone runs DurableKit in production.
- **P1:** needed for the Phase 4 exit criteria.
- **P2:** useful; can slip.

### 4.A Baseline and dependency hygiene

| Item          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | C1: Phase 3.3 is uncommitted. C2/C3: a high-severity `ws` advisory in dev tooling. C11: stale acceptance entries.                                                                                                                                                                                                                                                                                                                                                                                                     |
| Evidence      | `git status`; `npm audit`; ACCEPTANCE_CRITERIA.md                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Priority      | **P0**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Direction     | (1) Owner commits Phase 3.3. (2) The owner picks a `ws` remedy (§8, Q-A): (a) an npm `overrides` entry pinning `ws` to 8.23.0 for `miniflare` only (the first patched version; a dependency change; needs approval and a full test run), (b) wait for an upstream Miniflare release, or (c) record it as an accepted dev-only risk with a release-blocking note. (3) Correct the stale acceptance entries. Leave the Quality and release items unchecked until release-candidate re-verification (the file's policy). |
| Scope         | `package.json` / `package-lock.json` (option a only), `docs/ACCEPTANCE_CRITERIA.md`, `docs/SECURITY.md` (dev-dependency note). No API impact.                                                                                                                                                                                                                                                                                                                                                                         |
| Verification  | `npm audit` clean (option a) or documented exception; `npm run check`; `npm ls ws`.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Prerequisites | None. It goes first, so that every later slice starts from a committed baseline.                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### 4.B Inbound flow control: message rate limit and queue cap

| Item          | Description                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | C4, C5, R4: one authenticated participant can flood requests. Ledger rows are capped, but CPU and queued memory are not. T9.                                                                                                                                                                                                                                                                            |
| Evidence      | ARCHITECTURE.md › Message pipeline; `sync-rate.ts`; `#enqueue`; PHASE_3_DESIGN T9                                                                                                                                                                                                                                                                                                                       |
| Priority      | **P0**                                                                                                                                                                                                                                                                                                                                                                                                  |
| Direction     | Generalise the `dk:sync` bucket into a per-participant message bucket, kept in memory with a documented reset on eviction (the same trade-off as 3.2). Add a hard per-connection queue depth cap that answers `RATE_LIMITED` (new `details.reason`) without queueing, and closes the socket with 4429 on sustained abuse. Defaults are conservative; the options are opt-out, not opt-in. Needs an ADR. |
| Scope         | `room-object.ts` (arrival path), `sync-rate.ts` (generalise), `define-room.ts` / `types.ts` (new `RoomOptions.rateLimit`), PROTOCOL.md, ERROR_CODES.md (`details.reason` values only; no new code). Additive API.                                                                                                                                                                                       |
| Verification  | Flood tests: N frames faster than the rate → bounded responses, no crash, other participants unaffected; queue cap with a blocked `validate`; bucket independence per participant; `idempotent: false` types counted; replay and conflict still exact; mutation checks on the cap comparison.                                                                                                           |
| Prerequisites | 4.A                                                                                                                                                                                                                                                                                                                                                                                                     |

### 4.C Timeouts: `validate`, idle connections and heartbeat

| Item          | Description                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | C6 (T8 / X6): a slow `validate` stalls its queue. C7 (X7): half-open sockets hold seats; there is no idle policy.                                                                                                                                                                                                                                                                                                                       |
| Evidence      | PHASE_3_DESIGN T8; SLICE_3_3 X6, X7                                                                                                                                                                                                                                                                                                                                                                                                     |
| Priority      | **P1**                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Direction     | (1) A `validate` deadline (option, default for example 5 s): a timed-out request answers a new or existing error and its late result is discarded. The transaction is never entered after the deadline. (2) Optional idle timeout per connection. (3) Evaluate the Durable Object WebSocket auto-response API for ping/pong without waking the object. **Verify the current Cloudflare API against official docs first.** Needs an ADR. |
| Scope         | `room-object.ts` (`#execute`, timers), `types.ts` / `define-room.ts` (options), PROTOCOL.md (close reason for idle), ROOM_LIFECYCLE.md. Additive.                                                                                                                                                                                                                                                                                       |
| Verification  | Slow `validate` → timeout response and no commit; later frames proceed; an idle socket closes at the deadline and the grace path follows; timers do not leak (counts return to 0); interaction with hibernation documented and tested where local tests allow.                                                                                                                                                                          |
| Prerequisites | 4.B: the queue cap and the timeout both change the arrival and queue path; doing them in order avoids two rewrites.                                                                                                                                                                                                                                                                                                                     |

### 4.D Storage retention and cleanup

| Item          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | C8, R6: closed rooms and idle ledgers are never pruned.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Evidence      | `room-store.ts` `closeRoom` / `recordRequest`; PHASE_3_DESIGN T3; ROOM_LIFECYCLE "Phase 4: alarm-based cleanup of closed rooms"                                                                                                                                                                                                                                                                                                                          |
| Priority      | **P1**                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Direction     | (1) Ledger pruning on the existing alarm, as a new deadline kind computed in `#wantedAlarm` (earliest `created_at + retention`). (2) Closed-room retention: after a configurable delay, delete the SDK's `_dk_` rows, or the whole object storage, with `deleteAll`. **That is destructive and irreversible, so it needs an ADR and explicit owner approval of the default** (Q-C). The `ROOM_CLOSED` answer must survive the cleanup (a tombstone row). |
| Scope         | `room-store.ts`, `room-object.ts` (alarm recompute), `define-room.ts` (retention option), ROOM_LIFECYCLE.md, ARCHITECTURE.md. Possibly schema v4 (an approval gate).                                                                                                                                                                                                                                                                                     |
| Verification  | The alarm prunes expired ledger rows in an idle room; replay inside retention is unaffected (the 3.1 suite); a closed room is cleaned after the delay and still answers `ROOM_CLOSED`; `createRoom` after cleanup follows the documented rule; the alarm fault tests (F-series) are extended.                                                                                                                                                            |
| Prerequisites | 4.A. Independent of 4.B and 4.C, but it touches alarm code: do not run it in parallel with 4.F.                                                                                                                                                                                                                                                                                                                                                          |

### 4.E Origin policy hook and threat model

| Item          | Description                                                                                                                                                                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | C9; the Security acceptance items "Threat model documented" and "Origin policy configurable" are open.                                                                                                                                                                                                           |
| Evidence      | IMPLEMENTATION_PLAN Phase 4; ACCEPTANCE_CRITERIA › Security; SECURITY.md                                                                                                                                                                                                                                         |
| Priority      | **P1**                                                                                                                                                                                                                                                                                                           |
| Direction     | An optional `allowedOrigins` / `checkOrigin(request)` on `connectToRoom` (Worker side, before the DO is contacted), answering 403 before the upgrade. Documented as CSRF-style hardening, **not** authentication. Write `docs/THREAT_MODEL.md` (assets, actors, trust boundaries, abuse cases mapped to limits). |
| Scope         | `src/worker/room-client.ts`, `types.ts`, SECURITY.md, new THREAT_MODEL.md. Additive.                                                                                                                                                                                                                             |
| Verification  | Allowed, denied and missing-Origin cases; no DO call on denial; docs reviewed against the limits in §3.3.                                                                                                                                                                                                        |
| Prerequisites | None (Worker-side only). It can run in parallel with 4.B.                                                                                                                                                                                                                                                        |

### 4.F Alarm and storage-failure hardening

| Item          | Description                                                                                                                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Problem       | G-rated gaps: AL9 retry exhaustion untested; AL3/AL11 only indirect; X12–X14 heuristics; R1/R2.                                                                                                                                                                                                                                                  |
| Evidence      | SLICE_3_3 §10 notes, X12–X14                                                                                                                                                                                                                                                                                                                     |
| Priority      | **P1** for tests. Behaviour changes only if verification (4.H) shows a need.                                                                                                                                                                                                                                                                     |
| Direction     | (1) Make the retry schedule injectable for tests (internal only), then test AL9 in under a second. (2) Add a direct AL3 test using a controllable `alarm()` start. (3) A fallback for a throwing `onError` (for example a guarded `console.error`), so failures are never fully invisible (X14). (4) Revisit the 60 s self-check after 4.H data. |
| Scope         | `room-object.ts` (internal seams only), `tests/room/alarm.test.ts`, `storage-failure.test.ts`. No public API change.                                                                                                                                                                                                                             |
| Verification  | New tests plus mutation checks (remove the retry bound; skip the fallback).                                                                                                                                                                                                                                                                      |
| Prerequisites | 4.A. Serialise with 4.D (shared alarm code).                                                                                                                                                                                                                                                                                                     |

### 4.G Observability and diagnostics

| Item          | Description                                                                                                                                                                                                                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | C10: operators cannot see lifecycle transitions, limit hits or alarm health without writing their own hooks.                                                                                                                                                                                                                                   |
| Evidence      | `types.ts` (`onError`, `SyncMetrics`); IMPLEMENTATION_PLAN Phase 4 "observability hooks without leaking personal data"                                                                                                                                                                                                                         |
| Priority      | **P1**                                                                                                                                                                                                                                                                                                                                         |
| Direction     | One optional `onEvent(event)` hook with a closed, versioned union of structured events (`join`, `disconnect`, `expire`, `rate-limited`, `queue-full`, `alarm-retry`, `storage-error`, …). Events carry ids and counts, never payloads, `participant.data` or tokens. Keep `onError` as is. Needs an ADR (the event schema becomes public API). |
| Scope         | `types.ts`, `define-room.ts`, `room-object.ts` (emit points), a new `docs/OBSERVABILITY.md`. Additive.                                                                                                                                                                                                                                         |
| Verification  | Each event is emitted exactly once per transition; a redaction test (no token, payload or data in any event, as in H13); a hook that throws does not break the room.                                                                                                                                                                           |
| Prerequisites | After 4.B and 4.C, so that their limit events are part of the first schema.                                                                                                                                                                                                                                                                    |

### 4.H Cloudflare real-environment verification

| Item          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Problem       | T1 and SLICE_3_3 §11.1–11.10 are unverified; R1–R3. Several guarantees are "local only".                                                                                                                                                                                                                                                                                                                                                                                       |
| Evidence      | SLICE_3_3 §11; PHASE_3_DESIGN T1, T6, T10; ACCEPTANCE "Production verification …" unchecked                                                                                                                                                                                                                                                                                                                                                                                    |
| Priority      | **P0** before any production claim. Execution is **gated on owner approval** (deploy, account, possible cost).                                                                                                                                                                                                                                                                                                                                                                 |
| Direction     | Step 1, no approval needed: write `docs/PLATFORM_VERIFICATION.md`, a checklist that maps each §11 item to a probe, its expected result and how to read the result. Add a separate verification Worker under `verification/` (not part of the package or CI) with probe endpoints. Step 2, needs approval: deploy to a free-tier account on `workers.dev`, run the probes manually, record raw results with dates, and tear down. No credentials in the repo; CI never deploys. |
| Scope         | New `verification/` directory, a new doc. No `src/` change unless findings require one (then a separate slice).                                                                                                                                                                                                                                                                                                                                                                |
| Verification  | Each §11 item recorded as observed / not observed / inconclusive, with date, compatibility date and Wrangler version.                                                                                                                                                                                                                                                                                                                                                          |
| Prerequisites | Step 1 after 4.A. Step 2 after owner approval. Results may reprioritise 4.F.                                                                                                                                                                                                                                                                                                                                                                                                   |

### 4.I Large-room sync performance

| Item          | Description                                                                                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | R5 (T4, T5): no data on CPU time per change at 100 participants or large views.                                                                                                                                                             |
| Evidence      | PHASE_3_DESIGN T4, T5; `MAX_SYNC_FANOUT_BYTES`; `sync.onMetrics`                                                                                                                                                                            |
| Priority      | **P2**                                                                                                                                                                                                                                      |
| Direction     | Measure first: a local benchmark with fixed sizes, labelled as local-only, plus `onMetrics` data in 4.H. Optimise (a parsed-state cache keyed by `stateVersion`, view memoisation) only with evidence. Patches and diffs stay out of scope. |
| Scope         | Benchmark script (dev only); possibly `room-object.ts` internals. No API change.                                                                                                                                                            |
| Verification  | Benchmark numbers recorded with environment; the full sync suite unchanged.                                                                                                                                                                 |
| Prerequisites | 4.H for production numbers; otherwise independent.                                                                                                                                                                                          |

### 4.J Public API stability and versioning

| Item          | Description                                                                                                                                                                                                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Problem       | There is no documented semver policy for pre-1.0 releases, no API report, and no marking of experimental features (sessions are "experimental" only in prose). Phase 4 adds several options.                                                                                                                |
| Evidence      | ADR-0013, ADR-0015; `tests/unit/runtime.test.ts`; `src/index.ts`                                                                                                                                                                                                                                            |
| Priority      | **P2** in Phase 4; it becomes P0 in Phase 6 (release).                                                                                                                                                                                                                                                      |
| Direction     | An ADR on versioning (0.x minor = breaking allowed with a changelog note; protocol version rules; error-code stability already fixed). Tag experimental APIs with `@experimental` TSDoc. Optionally a committed declaration snapshot test, using existing tooling only: no new dependency without approval. |
| Scope         | DECISIONS.md, `src/**` TSDoc only, tests (snapshot).                                                                                                                                                                                                                                                        |
| Verification  | Snapshot test fails on any export or signature change.                                                                                                                                                                                                                                                      |
| Prerequisites | Best done after 4.B–4.G define their options, but the ADR can be written first.                                                                                                                                                                                                                             |

---

## 5. Recommended order

```text
4.0 Baseline (4.A) ──┬─▶ 4.1 Flow control (4.B) ──▶ 4.2 Timeouts (4.C) ──▶ 4.5 Observability (4.G)
                     ├─▶ 4.3 Origin hook + threat model (4.E)      (parallel-safe: Worker side only)
                     ├─▶ 4.4 Verification plan + harness (4.H step 1) ──(owner approval)──▶ 4.4b production run
                     └─▶ 4.6 Retention/cleanup (4.D) ──▶ 4.7 Alarm/failure hardening (4.F)   (serial: shared alarm code)
4.8 API stability ADR (4.J) — any time; finalise after 4.5
4.9 Sync performance measurement (4.I) — after 4.4b data, P2
```

Rationale:

- **Baseline first:** commit, decide the advisory remedy, and fix the doc drift.
- **Then the abuse bounds** (4.1): they are P0 and change the arrival path, which 4.2 and 4.5 build on.
- **Verification step 1** (4.4) needs no approval and can tell us early whether 4.7 must change behaviour, not just add tests.
- **Retention** (4.6) touches the alarm, so it is serialised with 4.7.

---

## 6. Slices and completion criteria

Each slice gets its own design doc (`SLICE_4_x_DESIGN.md`) and owner approval, then its own implementation and report.

| Slice | Goal                                              | Done when                                                                                                                                                                                                            |
| ----- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4.0   | Clean, committed baseline                         | Phase 3.3 committed by the owner. `ws` remedy decided and applied or documented. ACCEPTANCE_CRITERIA corrected. `npm run check` green.                                                                               |
| 4.1   | Bounded inbound work per participant / connection | Rate limit and queue cap with ADR. Flood and oversize tests show bounded responses, no crash and other participants unaffected (Phase 4 exit criterion). All prior tests pass unchanged, or each change is reported. |
| 4.2   | No unbounded waits                                | `validate` deadline and idle policy with ADR. Tests for timeout, no late commit, no timer leaks. T8 / X6 / X7 closed or narrowed with documented residue.                                                            |
| 4.3   | Origin policy and threat model                    | `connectToRoom` Origin option; THREAT_MODEL.md reviewed; Security acceptance items updated.                                                                                                                          |
| 4.4   | Verification plan and harness (local)             | PLATFORM_VERIFICATION.md maps every §11 item and T1/T6/T10 to a probe. The harness builds locally. Nothing deployed.                                                                                                 |
| 4.4b  | Production observations (approval-gated)          | Probes run on a free-tier account with owner approval. Results recorded verbatim with dates. Resources torn down. Docs updated to say "verified on Cloudflare (date)" only for observed items.                       |
| 4.5   | Structured observability                          | `onEvent` schema ADR. Every lifecycle and limit transition emits exactly once. Redaction test proves no secrets or payloads. A throwing hook is isolated.                                                            |
| 4.6   | Bounded storage over time                         | Idle-ledger pruning on the alarm. Closed-room cleanup with an owner-approved default. `ROOM_CLOSED` preserved. Migration (if any) non-destructive and tested.                                                        |
| 4.7   | Alarm and failure paths fully tested              | AL9 / AL3 direct tests. `onError` failure fallback. Mutation checks recorded.                                                                                                                                        |
| 4.8   | API stability policy                              | Versioning ADR accepted; experimental tags; export/signature snapshot.                                                                                                                                               |
| 4.9   | Sync performance data (P2)                        | Benchmark results recorded with environment; optimisation only if justified.                                                                                                                                         |

Phase 4 exit criteria (IMPLEMENTATION_PLAN.md) map as follows:

| Exit criterion                       | Slices                                              |
| ------------------------------------ | --------------------------------------------------- |
| Reconnect restores the session       | 3.3 (locally); production in 4.4b                   |
| Bad resume credentials rejected      | 3.3 (locally); production in 4.4b                   |
| Flood / oversize bounded             | 4.1                                                 |
| No secrets or stack traces in output | 4.5, plus the existing H13 and INTERNAL_ERROR tests |
| Threat model reviewed                | 4.3                                                 |

---

## 7. Test and Cloudflare verification strategy

- **Local (every slice):**
  - `npm run check` (format, lint, typecheck, workerd tests through `@cloudflare/vitest-plugin`, build).
  - Fault injection through `sql.exec` patching, as in `storage-failure.test.ts`.
  - Mutation checks for every new guard, recorded in the slice doc.
  - Existing tests must pass unchanged. Any change is reported for approval, never loosened.
- **Flood tests:** bounded by count and time so CI stays deterministic. Assert on the responses and the room's health, not on wall-clock throughput.
- **Local is not production:** local results are labelled "local workerd". Items that depend on eviction timing, real network loss, deploys or billing are listed for 4.4b and never marked verified locally.
- **Production verification (4.4b):**
  - A separate Worker on a free-tier account, deployed manually with owner approval.
  - Probes are idempotent and time-boxed. No real user data. The account id and tokens stay outside the repo.
  - Results are recorded in PLATFORM_VERIFICATION.md with date, compatibility date and versions.
  - Resources are deleted afterwards; the deletion is also approval-gated.
- **CI:** stays credential-free (Phase 5 exit criterion "No test depends on production Cloudflare credentials").

---

## 8. Open questions for the owner

| #   | Question                                                                                                                                     | Recommendation                                                                                                                                                                                              |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q-A | `ws` advisory remedy: npm `overrides` to `ws` 8.23.0 (first patched version), wait for upstream, or accept it as a documented dev-only risk? | A scoped override (`"overrides": { "miniflare": { "ws": "8.23.0" } }`) plus a full test run, if approved; a separate task. Otherwise a documented exception that blocks release until upstream ships a fix. |
| Q-B | Should rate limits default **on** (with conservative values) or be opt-in?                                                                   | On by default; abuse protection should not depend on configuration.                                                                                                                                         |
| Q-C | Closed-room cleanup: delete `_dk_` rows only, or `deleteAll()`? What default delay?                                                          | `_dk_` rows only, keeping a `ROOM_CLOSED` tombstone; the delay configurable, default to be decided in the slice design.                                                                                     |
| Q-D | Approve a free-tier Cloudflare account and deploy for 4.4b?                                                                                  | Yes, after 4.4 step 1 is reviewed.                                                                                                                                                                          |
| Q-E | Must the `validate` timeout be configurable per message type, or per room only?                                                              | Per room first; per type only if needed.                                                                                                                                                                    |

---

## 9. Out of scope for Phase 4

- A client SDK (`durablekit/client`), reconnect loops and token storage helpers (D29 keeps option B).
- Application-defined alarms or alarm multiplexing for user code (T7).
- Replay of missed events after recovery.
- State patches or diffs.
- Device or channel binding of resume tokens.
- Guest identities that bypass the Worker (D25).
- Durable (SQLite-backed) rate-limit buckets: in-memory with a documented reset, unless 4.4b shows a need.
- Any deploy, publish or Cloudflare resource change without explicit approval.

## 10. Deferred to Phase 5 and later

- **Phase 5:** test toolkit (multi-client helpers), browser example, load-test harness with stated limits, README quick start from a clean checkout. Large-room optimisation if 4.9 shows a need.
- **Phase 6:** release engineering:
  - license, notices, changelog;
  - CI with dependency and security review;
  - release dry-run;
  - final export review;
  - the "no high/critical vulnerabilities" release gate (C2 must be closed or explicitly waived by then).
- **Later:** a multi-region or sharded room strategy, persistence of the rate-limiter state, an admin or inspection API.
