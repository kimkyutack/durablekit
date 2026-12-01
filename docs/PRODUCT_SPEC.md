# DurableKit Product Specification

## 1. Product statement

DurableKit is a TypeScript SDK that helps developers build authoritative real-time multiplayer rooms on Cloudflare Workers and Durable Objects without rebuilding connection lifecycle, message protocol, persistence, reconnection, and test infrastructure for every game or collaborative app.

## 2. Target users

- Indie game developers building real-time co-op or party games.
- Small teams building collaborative rooms, lobbies, chat-like presence, or session-based experiences.
- TypeScript developers who want Cloudflare-native stateful coordination with documented lifecycle semantics.

## 3. Primary use case

A developer defines a room type, validates client commands, updates server-owned state, and broadcasts safe state updates to connected clients. DurableKit manages room membership, connection lifecycle, reconnect handling, protocol envelopes, persistence hooks, and test utilities.

## 4. Product principles

1. Server authority: clients submit intent; server validates and decides state.
2. Explicit lifecycle: room and session transitions are observable and testable.
3. Durable correctness: hibernation, eviction, and deployments must not silently lose durable state.
4. Secure by default: bounded inputs, validation, rate limiting, safe errors.
5. Small surface area: no unnecessary game engine, auth provider, matchmaking SaaS, or hosted control plane.
6. Honest guarantees: no exactly-once or zero-downtime claims unless technically proven.
7. Developer experience: excellent TypeScript inference, runnable examples, actionable errors, reliable tests.

## 5. v0.1 release scope

- Type-safe protocol envelope and message validation.
- A single room Durable Object implementation with configurable room options.
- Join, leave, broadcast, server-side state update, and close lifecycle.
- Connection/session metadata that survives hibernation where supported.
- Basic reconnect/resume with expiring opaque tokens and documented semantics.
- Idempotent command helper with bounded retention.
- Message size, room capacity, and per-connection rate-limit controls.
- Vitest-based unit and Cloudflare runtime integration test setup.
- Minimal browser/client example and server example.
- README, quick start, API docs, security policy, contribution guide, changelog, license.

Do not promise production readiness merely because v0.1 ships. Mark the release experimental until operational behavior and user feedback justify stability.

## 6. Non-goals

- Node.js or generic server adapter.
- Cross-region matchmaking or room migration.
- Built-in user identity, OAuth, payments, analytics, moderation dashboard.
- Game simulation loop, physics, authoritative anti-cheat engine.
- Persistence of arbitrary game state without application-defined schema/migration.
- Guaranteed message delivery after a client disconnects.
- Unlimited room size or unlimited message throughput.

## 7. Core concepts

- **Room**: logical multiplayer session with one Durable Object coordinator.
- **Connection**: live WebSocket connection to a room.
- **Session**: logical participant identity that may outlive a connection.
- **Command**: client-originated intent validated and processed by server logic.
- **Event**: server-originated notification/state update.
- **Room state**: authoritative state owned and changed by server handlers.
- **Resume token**: short-lived opaque credential used to reconnect a session; not a replacement for application authentication.

## 8. Proposed public API direction

This is a design target, not a final API. Claude must validate ergonomics and platform constraints with a runnable spike and ADR before freezing it.

```ts
type RoomOptions<State, ClientMessage, ServerMessage> = {
  maxConnections: number;
  maxMessageBytes: number;
  validateClientMessage: (value: unknown) => ClientMessage;
  createInitialState: () => State;
  onMessage: (context: RoomContext<State>, message: ClientMessage) => Promise<void> | void;
};

class MultiplayerRoom<State, ClientMessage, ServerMessage> {
  // Cloudflare Durable Object implementation; exact constructor/binding
  // and exported class shape must follow current Workers requirements.
}
```

The actual public API must not expose a misleading generic abstraction that hides Cloudflare lifecycle requirements. Prefer a clear Cloudflare-first API with typed hooks.

## 9. Security and trust model

- Client is untrusted, even after a successful WebSocket upgrade.
- Application authenticates users before or during room join using its own trusted integration.
- DurableKit provides hooks for authorization but does not claim to authenticate users itself.
- Room identifiers are routing identifiers, not secrets.
- Resume tokens are bearer credentials and must be protected, scoped, expiring, and redacted from logs.
- Origin checks reduce browser cross-site abuse but are not authentication.
- Every inbound payload is size-bounded, parsed safely, schema-validated, and rate-limited.
- Application code is responsible for game-specific authorization and anti-cheat rules.

## 10. Success measures

Track real evidence, never invented metrics:

- successful clean-checkout quick start;
- example apps run locally;
- external users open actionable issues;
- external contributors submit reviewed PRs;
- npm downloads and GitHub usage, when available;
- issue response and release cadence;
- zero known unresolved critical/high vulnerabilities at release.

Do not optimize for GitHub stars alone.
