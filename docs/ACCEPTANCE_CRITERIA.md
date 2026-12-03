# Acceptance Criteria

This is the release gate checklist. Mark an item complete only with test/log/document evidence.
Items still in progress carry a note on what is done and what is missing. Quality items such as passing checks and clean installs must be re-verified for the release candidate, so they stay unchecked until then.

## Developer experience

- [ ] Clean clone + documented install works.
- [ ] Quick start takes a developer from zero to a working local room.
- [ ] TypeScript inference works for client messages, server messages, and room state. — _Phase 2: server-side inference of payload, validate result, state and participant data is type-tested (`tests/unit/define-room.test.ts`). Typed client-side message contracts are not built yet (Phase 5 client)._
- [x] Errors are actionable and stable. — _`docs/ERROR_CODES.md`; the code set is pinned by `tests/unit/protocol.test.ts`. Since Slice 3.0 every request gets exactly one response, even after unexpected errors (B1b). Note: Slice 3.1 will deliberately change the set (Q2: `DUPLICATE_REQUEST` removed, `IDEMPOTENCY_CONFLICT` and `REQUEST_RESULT_UNAVAILABLE` added)._
- [ ] Examples do not require paid Cloudflare resources or production credentials for local tests.

## Runtime and lifecycle

- [x] Uses SQLite-backed Durable Object class migration for new namespaces. — _`exports` with `storage: "sqlite"` (ADR-0008); a KV-backed class is detected at startup (`STORAGE_UNAVAILABLE` test)._
- [x] Uses Hibernatable WebSocket API correctly. — _Verified locally only (PLATFORM_SPIKE.md, `tests/room` hibernation tests). Production verification is pending owner approval._
- [x] Handles constructor re-entry/object eviction without losing required durable state. — _`tests/room/lifecycle.test.ts` › hibernation and recovery; startup check idempotency._
- [ ] Handles normal close, abrupt close, duplicate lifecycle events, and reconnect. — _Phase 2: normal close, abrupt close (reconciliation, `stale`), duplicate create/close and connection replacement are tested. Resume/grace-period reconnect is Phase 4._
- [x] Multi-client room isolation is tested. — _`tests/room/concurrency.test.ts` › room isolation; spike broadcast isolation._
- [ ] Deployment/update behavior and WebSocket caveats are documented.

## Protocol and state correctness

- [x] Wire envelope is versioned. — _`docs/PROTOCOL.md`; `UNSUPPORTED_PROTOCOL_VERSION` tests._
- [x] All inbound client payloads are runtime validated. — _Envelope parser plus a required per-type `payload` parser._
- [ ] Payload size and message rate are bounded. — _Size: yes (`maxMessageBytes`, 1009). Rate: not yet (Phase 4)._
- [ ] Clients cannot directly mutate authoritative state. — _Phase 2: by construction, state only changes in server handlers. Phase 3 still owes explicit server-owned state-update APIs and tests._
- [x] Idempotency scope, retention, and conflict behavior are explicit. — _Slice 3.1: scope is (participant, request id) per room; retention is 10 min; 256 replayable results and 4 096 live ids per participant; replay, `IDEMPOTENCY_CONFLICT` and `REQUEST_RESULT_UNAVAILABLE` (docs/PROTOCOL.md › Idempotency, ADR-0019). Tested in `tests/room/idempotency.test.ts` and `migration.test.ts`; mutation-checked._
- [x] Persistence writes use transactional semantics where needed. — _Every transition is one `transactionSync`; rollback is tested for handler and join failures. Since Slice 3.0 the response frame is also encoded inside the transaction, so an unencodable or oversized result rolls back (B1, `tests/room/failure-handling.test.ts`)._
- [x] Delivery guarantees are accurately documented (no false exactly-once claim). — _`docs/PROTOCOL.md` › Ordering and delivery._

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
