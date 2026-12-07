# DurableKit

TypeScript toolkit for real-time multiplayer applications on **Cloudflare Workers** and **SQLite-backed Durable Objects**.

> **Status: pre-alpha. Phase 4 (production guardrails) is in progress.** The features below are verified locally only, under workerd and SQLite with `@cloudflare/vitest-plugin`. **Nothing has been verified on real Cloudflare yet**, including hibernation, alarms, close-event timing and behaviour during deploys. The API is experimental, the package is not published, and **the repository has no license yet** (see [License](#license)). Do not use it in production.

## What exists today

Each room runs on one Durable Object. These features are implemented and covered by local tests:

- **Room lifecycle and messages:** create, join, leave and close; typed message handlers with `parse` / `validate` / handler steps and stable error codes.
- **Hibernatable WebSockets:** connection metadata lives in socket attachments, not in memory.
- **Idempotent requests:** a fingerprinted request ledger replays stored results and rejects a reused id with a different payload.
- **Authoritative state sync:** per-participant views, with `dk:sync-error` when a snapshot fails.
- **Session recovery (opt-in):** a reconnect grace period, a `dk:hello` handshake and single-use resume tokens, with expiry driven by an SDK-owned alarm.
- **Guardrails:** per-participant message rate limits, queue and admission budgets, a per-frame value-count limit, a `validate` timeout and an opt-in idle timeout with an SDK-handled heartbeat.

## Not done yet

- Verification on real Cloudflare. A staging verification Worker and plan exist in [`verify/`](verify/) and [docs/CLOUDFLARE_VERIFICATION_PLAN.md](docs/CLOUDFLARE_VERIFICATION_PLAN.md); it has not been deployed.
- Load, latency and cost measurements.
- Origin policy hook, structured observability, cleanup of closed rooms.
- A multi-client testing toolkit, examples, a license and an npm release.

See [docs/PHASE_4_PLAN.md](docs/PHASE_4_PLAN.md) and [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md).

DurableKit does **not** authenticate users. Your application stays responsible for authentication and game-specific authorization. See [docs/SECURITY.md](docs/SECURITY.md).

## Requirements

- Runtime: Cloudflare Workers only. Node.js, Bun and Deno servers are out of scope.
- Development: Node.js ≥ 22.13 (`.nvmrc` pins 24) and npm.

## Running the tests

```bash
npm ci
npm test
```

All tests run inside workerd with SQLite-backed Durable Objects. Passing them does not show that the same behaviour holds on Cloudflare's production platform.

## Documentation

- [Product specification](docs/PRODUCT_SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Architecture decision records](docs/DECISIONS.md)
- [Cloudflare platform notes](docs/PLATFORM_NOTES.md) and [platform spike](docs/PLATFORM_SPIKE.md)
- [Wire protocol](docs/PROTOCOL.md), [error codes](docs/ERROR_CODES.md), [room lifecycle](docs/ROOM_LIFECYCLE.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md) and [acceptance criteria](docs/ACCEPTANCE_CRITERIA.md)
- [Cloudflare verification plan](docs/CLOUDFLARE_VERIFICATION_PLAN.md)
- [Technical report](docs/SUBMISSION_REPORT.md) (Korean) and [evidence](docs/SUBMISSION_EVIDENCE.md)
- [Development guide](docs/DEVELOPMENT.md)
- [Security policy and threat model](docs/SECURITY.md)

## License

**None yet.** There is no `LICENSE` file, so no open-source license grants you rights to use, copy, modify or redistribute this code. A license will be chosen and added before the first release; see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#open-decisions).
