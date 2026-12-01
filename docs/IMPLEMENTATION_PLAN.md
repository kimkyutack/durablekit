# DurableKit Implementation Plan

Claude Code should execute one phase at a time. A phase is complete only when its exit criteria pass.

## Phase 0 — Repository and environment audit

Tasks:

- Inspect git status, existing files, package manager, Node.js version, available tooling, and repository remote.
- Do not overwrite existing files. Identify whether the repo is empty, partially initialized, or contains prior implementation.
- Verify current Cloudflare Workers, Durable Objects, Wrangler, WebSocket Hibernation, SQLite storage, and Vitest Cloudflare test documentation.
- Choose a package manager and pin runtime/package manager versions based on current supported stable versions.
- Create the minimal project skeleton, scripts, strict TypeScript config, formatting/linting, CI baseline, `.gitignore`, and initial docs.
- Add an ADR for runtime scope, storage backend, WebSocket model, and packaging strategy.

Exit criteria:

- Clean install succeeds from lockfile.
- `typecheck`, `lint`, `format:check`, and test scripts exist and pass.
- CI workflow runs on pull requests.
- No secrets or environment-specific credentials committed.
- Product boundaries and architecture decisions documented.

## Phase 1 — Cloudflare platform spike

Tasks:

- Implement the smallest SQLite-backed Durable Object with a Wrangler binding/migration.
- Prove local execution using current supported Cloudflare test tooling.
- Establish Hibernatable WebSocket acceptance, message, close, and error handling.
- Prove behavior across hibernation/restart or test harness lifecycle where feasible.
- Record API caveats and limitations in ADRs.

Exit criteria:

- Integration test creates a room object and exercises WebSocket upgrade.
- A client sends a valid message and receives a server response.
- Invalid upgrade/message paths return safe errors.
- Tests demonstrate durable data survives object re-instantiation.
- No unsupported or deprecated Durable Object storage path is used.

## Phase 2 — Protocol and room lifecycle

Tasks:

- Define versioned message envelope and stable error codes.
- Implement room lifecycle: create/initialize, join, leave, close.
- Add typed server-side message handler and runtime validation adapter.
- Add connection metadata and participant/session identity model.
- Add room capacity and payload limits.

Exit criteria:

- Unit tests cover all lifecycle transitions and invalid transitions.
- Integration tests cover at least two clients in one room.
- One room cannot observe or mutate another room's state.
- Duplicate join/leave and abrupt disconnect behavior is defined and tested.
- Public examples compile.

## Phase 3 — Authoritative state and idempotency

Tasks:

- Define server-owned state update APIs and broadcast semantics.
- Prevent clients from writing arbitrary authoritative state.
- Add command IDs/idempotency helper with documented scope and retention.
- Make persistence transactional where multiple durable writes must succeed together.
- Define behavior for duplicate command IDs with same/different payloads.

Exit criteria:

- Client cannot directly overwrite server state.
- Duplicate command replay does not apply the same side effect twice within the documented retention window.
- Conflicting reuse of an idempotency key returns a stable error.
- Persistence and broadcast ordering are documented and tested.
- Failure injection tests cover interrupted writes and retries.

## Phase 4 — Session recovery and production guardrails

Tasks:

- Implement expiring resume tokens or an equivalent opaque resume credential.
- Bind session credentials to room/session and rotate or invalidate according to documented policy.
- Add per-connection rate limiting, max frame size, origin policy hook, timeouts, and safe close codes.
- Ensure metadata survives WebSocket hibernation using supported attachment mechanisms where appropriate.
- Add observability hooks without leaking personal data or credentials.

Exit criteria:

- Reconnect after transient disconnect restores the same logical session within documented conditions.
- Expired, invalid, replayed, or cross-room resume credentials are rejected.
- Flood/oversize tests are bounded and do not crash the room.
- Logs and client errors do not contain secrets or stack traces.
- Security threat model is reviewed.

## Phase 5 — Testing toolkit and examples

Tasks:

- Provide test client/multi-client utilities and deterministic helpers.
- Build minimal browser example and server configuration example.
- Add integration and regression test recipes.
- Add a small load-test harness only if it runs reliably and its limits are clearly stated.
- Validate README quick start from a clean checkout.

Exit criteria:

- Examples build and run locally using documented commands.
- Tests cover normal, boundary, reconnect, malformed input, and concurrent client cases.
- No test depends on production Cloudflare credentials.
- Documentation steps are reproducible.

## Phase 6 — Release engineering and OSS readiness

Tasks:

- Finalize public exports and generated declarations.
- Add package metadata, license, third-party notices, changelog, contribution guide, security policy, issue/PR templates.
- Configure CI for tests, typecheck, lint, build, and dependency/security review.
- Add release workflow in dry-run/manual approval mode; do not publish automatically without owner approval.
- Prepare npm package contents and verify with package inspection tools.

Exit criteria:

- Clean install, full CI, example build, package build, and package contents audit pass.
- No accidental tests, secrets, source maps with private paths, or development-only files in package.
- License and dependency licenses reviewed.
- Release notes and migration policy complete.
- Owner explicitly approves any actual publish/tag/deploy action.

## Phase 7 — Adoption and maintenance

Tasks:

- Publish only after explicit approval.
- Add a minimal demo deployment guide; do not deploy to the owner's account.
- Triage incoming issues, label good first issues, review external PRs, and maintain a public roadmap.
- Track real usage evidence and respond to contributors.
- Use Codex only as an optional secondary reviewer if its free-plan limits permit; do not make project workflows depend on it.

Exit criteria:

- At least one external user can follow the docs without private help.
- Issues/PRs are handled transparently.
- Release and security maintenance process is documented.
- Adoption claims in any funding/application materials are supported by verifiable data.
