# Security Policy and Threat Model

## Reporting

Do not open public issues for exploitable vulnerabilities. Until a private reporting channel is configured, direct reporters to contact the repository owner through a verified private channel listed in the GitHub repository profile. Add a GitHub Security Advisories private reporting link when enabled.

## Assets

- Room state and persisted session metadata.
- Resume credentials and application identity context.
- Availability and integrity of each room.
- Cloudflare account credentials and deployment configuration.

## Threat actors and assumptions

- Malicious or buggy clients.
- Cross-site browser requests.
- Replayed, malformed, oversized, or high-frequency messages.
- Room-ID guessing and cross-room access attempts.
- Malicious issue/PR content or compromised dependencies.
- Accidental leakage through logs, test fixtures, or examples.

## Required controls

- Runtime schema validation for every inbound message.
- Strict maximum payload sizes and message rates.
- Room capacity and connection-attempt limits.
- Configurable origin allowlist; Origin is not authentication.
- Explicit application authentication/authorization hooks.
- Opaque, scoped, expiring resume credentials.
- SQL parameterization and transaction boundaries.
- Safe error responses and credential redaction.
- Dependency review and automated security checks.
- Least-privilege CI tokens; untrusted fork PR workflows must not receive secrets or write permissions.

## Trust boundaries implemented in Phase 2

- **Identity hand-off (ADR-0017):**
  - `connectToRoom` always overwrites the internal `x-durablekit-participant` header, so a client-supplied value is discarded (tested).
  - The room trusts that header because Durable Objects are reachable only by code holding the binding. Never forward a raw client request to a room stub. A missing header closes the socket with 4401, and a malformed one with 4400.
- **Input bounds:**
  - Frames larger than `maxMessageBytes` (default 16 KiB) close the socket with 1009.
  - Every frame is parsed defensively, and every payload goes through the handler's runtime parser.
  - Participant data and room metadata are each capped at 4 KiB.
- **Error hygiene:** non-`RoomError` exceptions become a generic `INTERNAL_ERROR`. Messages, stacks and payloads go only to the server-side `onError` hook; a test checks that a "secret" detail is not leaked.
- **SQL:** every value is bound as a parameter. SDK tables use the `_dk_` prefix.
- **Room isolation:** one room is one Durable Object. A room-id mismatch between the Worker's routing and the stored room is rejected with `INVALID_REQUEST`.
- **Idempotency ledger bounds (Slice 3.1):** at most 256 stored results and 4 096 remembered ids per participant, each bounded by retention. A participant at the limit gets `RATE_LIMITED` before anything executes. Stored results are capped at 16 KiB. Fingerprints are SHA-256 over canonical JSON and are never sent to clients.
- **Not yet implemented:** general rate limiting (Phase 4) and an Origin policy hook (Phase 4). Resume tokens arrived in Slice 3.3 (below).

## State sync (Slice 3.2)

- **Views are your access control for state.** The SDK sends no raw state; each participant receives only what `sync.view` returns for it, and frames built for one participant are never sent to another. A view that returns a secret leaks it, and the SDK cannot detect that. Never write `view: (state) => state`.
- **Application events are not filtered by views.** `ctx.broadcast` and `ctx.sendTo` send exactly what the handler gives them. Keep secrets in state and expose them only through views.
- Clients cannot write state through sync: `dk:sync` is read-only, client-sent `dk:state` is rejected, and view output never flows back.
- View inputs (state, `participant`, `participant.data`) are deep-frozen, so one view cannot alter what another participant's view sees. A mutation attempt is **not** guaranteed to throw: in sloppy-mode code it is silently ignored, and the SDK reports nothing. Write views in strict mode (ES modules always are). Views must still not read time, randomness or globals, or perform I/O; this contract cannot be enforced.
- A replaced connection cannot obtain a snapshot through `dk:sync`. Its late frames can still consume the participant's rate-limit tokens before being refused.
- Resource bounds: `maxStateBytes`, 1 MiB per sync frame, 100 participants per sync room, an 8 MiB per-commit fan-out budget and an in-memory `dk:sync` rate limit. The CPU of a single view is **not** bounded by the SDK; a slow synchronous view blocks the whole room.

## Sessions and resume tokens (Slice 3.3, experimental)

Opt-in with `reconnectGraceMs > 0`. Verified in local workerd tests only; nothing here is claimed for Cloudflare production.

- **The token proves continuity, not identity.** The participant is always the one your Worker authenticated.
  - A resume token is compared only against that participant's own stored hash; there is no lookup by token.
  - Someone who can authenticate as `P` at your Worker can still take over `P`'s seat **without** a token: `onJoin` sees `rejoin: true, resumed: false`. To forbid that, throw in `onJoin` when `rejoin && !resumed`.
- **Transport.** The token travels only inside the TLS-protected WebSocket stream: the first frame (`dk:hello`) and `dk:welcome.resume`. It never travels in URLs, headers, cookies or close reasons.
- **Storage and exposure.**
  - The room stores only `SHA-256(token)`, 32 bytes.
  - The plaintext is sent once, to the admitted socket only.
  - It never appears in `onError`, `onMetrics`, `RoomInfo`, other participants' frames or logs (tested).
- **Lifetime.**
  - A token is single-use: every admission rotates it.
  - It is revoked by `dk:leave`, expiry, supersede and room close.
  - It is valid only while the session is connected, or disconnected with `expires_at > now`.
  - Every rejection uses the same `RESUME_REJECTED` frame and close 4401, so a rejection does not reveal its cause.
- **Pre-authentication limits.**
  - A pending socket writes nothing and runs no application code.
  - It must send a `dk:hello` of at most 1 024 bytes within 10 s.
  - At most 64 sockets may be pending per room.
  - Pending sockets keep the object out of hibernation until their deadline (accepted cost).
- **Old connections.** Messages, `dk:sync`, `dk:leave` and close events of a replaced or disconnected connection cannot change the session. Every transition is fenced on the connection id and status.

## Scope boundary

DurableKit does not provide a complete identity system, anti-cheat engine, or application-specific authorization policy. Integrators must authenticate users and authorize game actions. This limitation must be prominent in docs.
