# DurableKit

TypeScript toolkit for real-time multiplayer applications on **Cloudflare Workers** and **SQLite-backed Durable Objects**.

> **Status: pre-alpha. Phase 4 (production guardrails) is in progress.** The features below are verified locally only, under workerd and SQLite with `@cloudflare/vitest-plugin`. **Nothing has been verified on real Cloudflare yet**, including hibernation, alarms, close-event timing and behaviour during deploys. The API is experimental and the package is not published. Do not use it in production. DurableKit is licensed under [Apache-2.0](#license).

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
- A multi-client testing toolkit, examples and an npm release.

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

DurableKit's own code and documentation are licensed under the [Apache License, Version 2.0](LICENSE) (SPDX: `Apache-2.0`). The official text is at <https://www.apache.org/licenses/LICENSE-2.0>.

In short, and without replacing the license text:

- You may use, modify and redistribute DurableKit, including for commercial purposes.
- When you redistribute it, include a copy of the license, keep the copyright, patent, trademark and attribution notices, and mark files you changed.
- Each contributor grants a patent license for their contributions. That patent license ends for anyone who files a patent lawsuit claiming that DurableKit, or a contribution to it, infringes a patent.
- The license grants no trademark rights, and the software is provided "AS IS", without warranties.

Third-party dependencies (for example Wrangler, Miniflare and the Cloudflare Workers types) are not covered by this license; each is distributed under its own license.
