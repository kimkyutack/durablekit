# Acceptance Criteria

This is the release gate checklist. Mark an item complete only with test/log/document evidence.
Items still in progress carry a note on what is done and what is missing. Quality items such as passing checks and clean installs must be re-verified for the release candidate, so they stay unchecked until then.

## Developer experience

- [ ] Clean clone + documented install works.
- [ ] Quick start takes a developer from zero to a working local room.
- [ ] TypeScript inference works for client messages, server messages, and room state. — _Phase 2: server-side inference of payload, validate result, state and participant data is type-tested (`tests/unit/define-room.test.ts`). Typed client-side message contracts are not built yet (Phase 5 client)._
- [x] Errors are actionable and stable. — _`docs/ERROR_CODES.md`; the code set is pinned by `tests/unit/protocol.test.ts`. Since Slice 3.0 every request gets exactly one response, even after unexpected errors (B1b); Slice 4.1 (ADR-0025) restates this as one response **attempt** per accepted request, and frames after a 4429 decision are not answered. Note: Slice 3.1 will deliberately change the set (Q2: `DUPLICATE_REQUEST` removed, `IDEMPOTENCY_CONFLICT` and `REQUEST_RESULT_UNAVAILABLE` added)._
- [ ] Examples do not require paid Cloudflare resources or production credentials for local tests.

## Runtime and lifecycle

- [x] Uses SQLite-backed Durable Object class migration for new namespaces. — _`exports` with `storage: "sqlite"` (ADR-0008); a KV-backed class is detected at startup (`STORAGE_UNAVAILABLE` test)._
- [x] Uses Hibernatable WebSocket API correctly. — _Verified locally only (PLATFORM_SPIKE.md, `tests/room` hibernation tests). Production verification is pending owner approval._
- [x] Handles constructor re-entry/object eviction without losing required durable state. — _`tests/room/lifecycle.test.ts` › hibernation and recovery; startup check idempotency. Verified locally only (eviction is simulated in workerd); not verified on Cloudflare._
- [ ] Handles normal close, abrupt close, duplicate lifecycle events, and reconnect. — _Phase 2: normal close, abrupt close (reconciliation, `stale`), duplicate create/close and connection replacement are tested. Resume/grace-period reconnect is Phase 4._
- [x] Multi-client room isolation is tested. — _`tests/room/concurrency.test.ts` › room isolation; spike broadcast isolation._
- [ ] Deployment/update behavior and WebSocket caveats are documented.

## Protocol and state correctness

- [x] Wire envelope is versioned. — _`docs/PROTOCOL.md`; `UNSUPPORTED_PROTOCOL_VERSION` tests._
- [x] All inbound client payloads are runtime validated. — _Envelope parser plus a required per-type `payload` parser._
- [ ] Payload size and message rate are bounded. — _Size: yes (`maxMessageBytes`, 1009) plus a value-count limit of 16 400 per frame (Slice 4.1, T1–T8). Rate: Slice 4.1 implements the per-participant ingress bucket, queue budgets and 4429 escalation (ADR-0025), locally tested. T1–T13 pass locally; the T12 mutation check (M1, M2) fails T11 as required. **Not checked:** nothing is verified on Cloudflare (V1–V8). Room-wide throughput is not capped (design §8)._
- [ ] Clients cannot directly mutate authoritative state. — _Phase 2: by construction, state only changes in server handlers. Slice 3.2: `dk:sync` is read-only (tests 28, 49 show state, version and ledger unchanged), client-sent `dk:` types other than `dk:sync` get `UNKNOWN_MESSAGE_TYPE`, and view output never flows back. Kept open until the Phase 3 review signs off the server-owned state APIs._
- [x] Idempotency scope, retention, and conflict behavior are explicit. — _Slice 3.1: scope is (participant, request id) per room; retention is 10 min; 256 replayable results and 4 096 live ids per participant; replay, `IDEMPOTENCY_CONFLICT` and `REQUEST_RESULT_UNAVAILABLE` (docs/PROTOCOL.md › Idempotency, ADR-0019). Slice 3.3 D11 changes the rules on connection replacement: committed → replay or conflict; uncommitted → the new connection takes the id over; a late request from the old connection is blocked (PROTOCOL.md › Connection replacement). Tested in `tests/room/idempotency.test.ts` and `migration.test.ts`; mutation-checked._
- [x] Persistence writes use transactional semantics where needed. — _Every transition is one `transactionSync`; rollback is tested for handler and join failures. Since Slice 3.0 the response frame is also encoded inside the transaction, so an unencodable or oversized result rolls back (B1, `tests/room/failure-handling.test.ts`)._
- [x] Delivery guarantees are accurately documented (no false exactly-once claim). — _`docs/PROTOCOL.md` › Ordering and delivery._

## State synchronization (Slice 3.2)

Evidence is local only (workerd + SQLite under Vitest, `tests/room/sync.test.ts`, `tests/unit/sync-internals.test.ts`, `tests/unit/define-room.test.ts`). None of it is verified on Cloudflare production. Test numbers refer to SLICE_3_2_DESIGN.md §11.1. Mutation checks M-a…M-q each fail their target test.

- [x] Sync is opt-in, and raw state is never sent. — _Without `sync`: no `dk:state`, `dk:sync` gets `UNKNOWN_MESSAGE_TYPE`, and the welcome has `stateVersion` only (test 5). With `sync`: only view output is sent._
- [x] Per-participant view isolation for SDK sync frames. — _Byte-level: another participant's secret never appears in any welcome, `dk:state`, `dk:sync-error` or `dk:sync` frame, across join, rejoin, transitions, view failure, budget skip, leave and close (test 1). The welcome is the joiner's own view (test 2). `dk:sync` returns only the requester's view (test 22). Mutation M-b (one view sent to everyone) fails test 1. **Not covered:** application events, which views do not filter; test 1b demonstrates this documented boundary._
- [x] View inputs are frozen. — _State (tests 3, 39) and `participant` / `participant.data` (tests 4, 38) are deep-frozen. In these strict-mode tests a mutation attempt fails only that participant's view, and the next recipient sees unmodified inputs. Stored state and data are unchanged. **Limitation:** in sloppy-mode views a mutation attempt is silently ignored and not reported, and some operations (e.g. `Reflect.set`) never throw. Only "inputs do not change" is guaranteed, not "every mutation throws". Strict mode is the recommended development environment (ARCHITECTURE.md › Frozen view inputs)._
- [x] Snapshot delivery requirements. — _Every state-changing commit sends each connected participant exactly one sync-status frame (`dk:state` or `dk:sync-error`) at the response's `stateVersion`; the sender is included and the joiner gets the welcome instead (tests 6, 8, 9). Versions are gap-free and strictly increasing per connection, also under concurrency and with alternating view failures (tests 13, 13b, 14). Order is response → sync-status → events → close (tests 11, 12). Replays, rejected requests and rollbacks send no snapshot (tests 7, 10, 15, 17). Welcome, `dk:state` and `dk:sync` carry byte-identical views for a deterministic view (test 36). After eviction, snapshots come from SQLite (test 34)._
- [x] `dk:sync-error` delivery requirements. — _A view that throws, is not JSON, returns a thenable or exceeds 1 MiB gives that participant `dk:sync-error { stateVersion, code: "INTERNAL_ERROR", reason: "view-failed" }`, followed by its events. Others are unaffected, and the commit stands (tests 29–31, 42). A throwing `onError` or `ws.send` does not stop other recipients (tests 40, 41). A failing joiner view rejects the join with 4500 and rolls it back (test 21)._
- [x] At most 100 participants in sync-enabled rooms. — _`defineRoom` rejects `maxParticipants: 101` with `sync`, accepts 100, and keeps 1000 without `sync` (unit test 44). A sync room admits 100 participants and rejects the 101st with `ROOM_FULL` / 4409; `createRoom` with 101 gets `INVALID_REQUEST` (room test 44)._
- [x] At most 8 MiB of snapshot frames per state-changing commit. — _Frames are measured after serialization. Exactly 8 MiB is delivered (two boundary tests). The frame that overflows is computed and discarded, and later views are not called (test 45 and the boundary tests, by view-call counter). Skipped participants get `dk:sync-error` (`fanout-budget`) and still get their events. No rollback, and one `onError` per commit (test 45). The order is fixed, sender first, so the same participants are skipped on every commit (test 46, documented starvation risk). A skipped participant can fetch its snapshot with `dk:sync` (test 47)._
- [x] `maxStateBytes` is enforced. — _At the limit commits; one byte over rolls back from a handler, `onJoin` (join rejected), `onLeave` (participant still removed) and `initialState` (`createRoom` fails) (test 32)._
- [x] `dk:sync` rate limit (interim, until Phase 4). — _Covered by tests:_
  - _Burst of 3, then `RATE_LIMITED` with `sync-rate-limited` and `retryAfterMs`, and refill after about 1 s (test 48)._
  - _Rejected on arrival: no SQL call, no view call, no change to state or ledger (test 49). Rejections overtake a blocked queue and are never queued (test 50)._
  - _The bucket survives connection replacement and leave/rejoin (test 51). Participants are independent (test 52). Eviction resets the buckets (a test pins this documented limitation)._
  - _A late `dk:sync` from a replaced connection, while a token is left, spends that token and gets `FORBIDDEN` without running a view (test 51, through an injected socket). The rate-limit check runs **before** connection authorization, so with an empty bucket the same frame gets `RATE_LIMITED` instead. That path follows from the code order and is not tested separately._
  - _**What test 53 proves:** in a room without `sync`, 10 rapid `dk:sync` requests all get `UNKNOWN_MESSAGE_TYPE` and none gets `RATE_LIMITED`. It does **not** directly verify that no internal bucket entry is created, because the bucket map is private. That follows from the code: the arrival check requires `sync` to be configured._
  - _**Limitations:** buckets are in memory (reset on eviction or restart), a replaced connection's late frames may consume tokens, `RATE_LIMITED` can overtake queued responses, and other message types have no rate limit yet._

## Session recovery (Slice 3.3)

Evidence is local only: workerd + SQLite under Vitest. The tests are:

- `tests/room/handshake.test.ts`, `session.test.ts`, `alarm.test.ts`, `storage-failure.test.ts`;
- `migration.test.ts` › MG;
- `tests/unit/protocol-handshake.test.ts`.

Nothing here is verified on Cloudflare (SLICE_3_3_DESIGN.md §11).

- [x] Opt-in and backward compatible. — _`reconnectGraceMs` defaults to 0, which keeps single-step admission with the handshake disabled. All other pre-existing tests pass. Two Slice 3.1 tests were updated (maintainer-approved) to the D11 claim takeover. D11 applies in every room, grace 0 included, so grace 0 is **not** identical to pre-3.3 behaviour on connection replacement. Now a retry on the new connection does not wait for a replaced connection's uncommitted request, and a different payload takes over the id instead of getting `IDEMPOTENCY_CONFLICT`. "Applied at most once" is still asserted (`tests/room/idempotency.test.ts` › connection replacement)._
- [x] Handshake: pending sockets write nothing, run no hooks and are bounded. — _H1–H9, H12, P1, P2, P8–P12; deadline judged on arrival._
- [x] Resume tokens are single-use, hashed, participant-bound and never leaked. — _A1–A7, H13._
- [x] Token loss never loses the seat or state within grace. — _T2–T5, W1, W4, W7–W9._
- [x] Disconnect, expiry and leave are exactly-once and fenced against old connections. — _C1–C3, E1–E3, S, L1–L8._
- [x] Lifecycle storage failures never throw into the runtime and are repaired. — _F-1 – F-5, AL7, AL14._
- [x] One alarm slot, recomputed and owned by the SDK. — _AL1, AL2, AL4, AL6–AL10, AL12, AL13, AL15._
- [x] Schema v2 → v3 migration is non-destructive and transactional. — _MG1–MG5._
- [ ] Production verification of alarms, hibernation with pending sockets and close-event timing. — _Needs owner approval (SLICE_3_3_DESIGN.md §11)._

## Security

- [ ] Threat model and trust boundaries documented.
- [ ] Origin policy is configurable and not represented as authentication.
- [x] Authentication/authorization integration boundary is explicit. — _ADR-0017, `docs/SECURITY.md`, `connectToRoom` docs._
- [ ] Resume credentials are opaque, scoped, expiring, and redacted from logs.
- [ ] Cross-room access and replay attempts are tested. — _Cross-room isolation, duplicate and replayed request ids, and retries across connection replacement are tested (Slice 3.1). Resume-credential replay is out of MVP scope (Q9)._
- [x] SQL is parameterized. — _All `RoomStore` statements bind values; the spike has an injection test._
- [ ] No secrets in repository, package, logs, or examples.
- [ ] High/critical known vulnerabilities resolved or explicitly block release.

## Quality and release

- [ ] Strict TypeScript checks pass.
- [ ] Formatter and lint checks pass.
- [ ] Unit and Cloudflare runtime integration tests pass.
- [ ] Build and generated declaration checks pass.
- [ ] README and examples verified from clean checkout.
- [ ] License, third-party notices, changelog, contribution, and security docs exist.
- [ ] Package contents reviewed before publication.
- [ ] No publish/deploy occurs without explicit owner approval.
