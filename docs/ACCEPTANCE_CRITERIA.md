# Acceptance Criteria

This is the release gate checklist. Mark an item complete only with test/log/document evidence.

## Developer experience

- [ ] Clean clone + documented install works.
- [ ] Quick start takes a developer from zero to a working local room.
- [ ] TypeScript inference works for client messages, server messages, and room state.
- [ ] Errors are actionable and stable.
- [ ] Examples do not require paid Cloudflare resources or production credentials for local tests.

## Runtime and lifecycle

- [ ] Uses SQLite-backed Durable Object class migration for new namespaces.
- [ ] Uses Hibernatable WebSocket API correctly.
- [ ] Handles constructor re-entry/object eviction without losing required durable state.
- [ ] Handles normal close, abrupt close, duplicate lifecycle events, and reconnect.
- [ ] Multi-client room isolation is tested.
- [ ] Deployment/update behavior and WebSocket caveats are documented.

## Protocol and state correctness

- [ ] Wire envelope is versioned.
- [ ] All inbound client payloads are runtime validated.
- [ ] Payload size and message rate are bounded.
- [ ] Clients cannot directly mutate authoritative state.
- [ ] Idempotency scope, retention, and conflict behavior are explicit.
- [ ] Persistence writes use transactional semantics where needed.
- [ ] Delivery guarantees are accurately documented (no false exactly-once claim).

## Security

- [ ] Threat model and trust boundaries documented.
- [ ] Origin policy is configurable and not represented as authentication.
- [ ] Authentication/authorization integration boundary is explicit.
- [ ] Resume credentials are opaque, scoped, expiring, and redacted from logs.
- [ ] Cross-room access and replay attempts are tested.
- [ ] SQL is parameterized.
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
