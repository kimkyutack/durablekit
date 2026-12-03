# DurableKit

TypeScript toolkit for real-time multiplayer applications on **Cloudflare Workers** and **SQLite-backed Durable Objects**.

> **Status: pre-alpha. Phase 3 is complete in local tests only:** room lifecycle and message handlers, idempotent requests, authoritative state sync, and opt-in session recovery with resume tokens. These were tested under workerd and SQLite with `@cloudflare/vitest-plugin`. **Nothing has been verified on real Cloudflare yet**, including hibernation, alarms and close-event timing. Phase 4 (production guardrails) is in planning; see [docs/PHASE_4_PLAN.md](docs/PHASE_4_PLAN.md). The API is experimental and the package is not published. Do not use it in production.

## What it will provide

DurableKit targets developers who build authoritative, room-based real-time experiences, such as co-op or party games, lobbies and collaborative sessions. Each room runs on one Durable Object. The planned v0.1 scope:

- Room lifecycle: create, join, leave and close.
- Hibernatable WebSocket connection management.
- Server-authoritative room state with typed, runtime-validated messages.
- Session identity, reconnect and resume with expiring opaque tokens.
- Idempotent command handling with documented retention.
- Payload, capacity and rate limits with safe, stable error codes.
- A test toolkit for multi-client scenarios.

DurableKit does **not** authenticate users. Your application stays responsible for authentication and game-specific authorization. See [docs/SECURITY.md](docs/SECURITY.md).

## Requirements

- Runtime: Cloudflare Workers only. Node.js, Bun and Deno servers are out of scope.
- Development: Node.js ≥ 22.13 (`.nvmrc` pins 24) and npm.

## Documentation

- [Product specification](docs/PRODUCT_SPEC.md)
- [Architecture](docs/ARCHITECTURE.md)
- [Architecture decision records](docs/DECISIONS.md)
- [Cloudflare platform notes](docs/PLATFORM_NOTES.md) and [platform spike](docs/PLATFORM_SPIKE.md)
- [Wire protocol](docs/PROTOCOL.md), [error codes](docs/ERROR_CODES.md), [room lifecycle](docs/ROOM_LIFECYCLE.md)
- [Implementation plan](docs/IMPLEMENTATION_PLAN.md) and [acceptance criteria](docs/ACCEPTANCE_CRITERIA.md)
- [Development guide](docs/DEVELOPMENT.md)
- [Security policy and threat model](docs/SECURITY.md)

## License

Not yet decided. A license will be added before the first release; see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#open-decisions).
