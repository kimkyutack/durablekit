# Architecture Decision Records

Create one numbered ADR per material decision. Do not silently change accepted decisions.

## ADR-0001: Cloudflare-only runtime for initial releases

- Status: Accepted
- Decision: Support Cloudflare Workers and Durable Objects only.
- Reason: A focused runtime permits correct use of hibernation, storage, bindings, and testing instead of a lowest-common-denominator abstraction.
- Consequence: Do not claim Node.js compatibility.

## ADR-0002: SQLite-backed Durable Objects

- Status: Accepted
- Decision: Use SQLite-backed Durable Object classes for new namespaces.
- Reason: Cloudflare recommends SQLite-backed classes for new namespaces and exposes SQL/transaction capabilities.
- Consequence: Wrangler migration config and local tests must explicitly use SQLite-backed classes.

## ADR-0003: Hibernatable WebSockets

- Status: Accepted
- Decision: Use the Hibernation API as the default.
- Reason: It permits idle Durable Objects to hibernate while connections remain open, subject to platform semantics.
- Consequence: Implement Durable Object WebSocket handlers and persist/reconstruct required metadata. Do not call `ws.accept()` separately.

## ADR-0004: Single package before monorepo

- Status: Accepted
- Decision: Start with one publishable package and internal modules.
- Reason: Public API and module boundaries are not yet validated; premature packages increase release and dependency overhead.
- Consequence: Use explicit exports and internal boundaries. Revisit only with evidence.

## ADR-0005: Claude Code primary agent

- Status: Accepted
- Decision: Claude Code is the primary coding agent. AGENTS.md is the canonical cross-agent policy; CLAUDE.md is the Claude entrypoint.
- Reason: The current Codex plan is free and development must not depend on paid Codex capabilities.
- Consequence: No required OpenAI API key, Codex CLI, or Codex workflow in CI.

## ADR-0006: Development toolchain and version pinning

- Status: Accepted (Phase 0, 2026-12-01)
- Context: Versions below were checked against the npm registry and the Node.js release schedule on 2026-12-01. Node.js 26 is Active LTS, 24 and 22 are Maintenance LTS (22 reaches end-of-life 2027-04-30). The newest TypeScript is 7.0.2, but `typescript-eslint` 8.74.0 declares `typescript >=4.8.4 <6.1.0`. On the maintainer's machine the corepack `pnpm` shim does not start, while `npm` ships with Node.js.
- Decision:
  - Package manager: **npm** with a committed `package-lock.json`. Clean installs use `npm ci`. `packageManager` is set to `npm@10.9.2`.
  - Node.js (tooling host only): `.nvmrc` pins **24**. `engines.node` is `>=22.13.0`, the highest minimum among the tools (ESLint 10 needs `^22.13.0`, Vitest 5 and Wrangler need `>=22.12.0`). CI runs the tests on Node 22, 24 and 26.
  - TypeScript **6.0.3**, not 7.x, so that type-aware linting stays supported. Revisit when `typescript-eslint` supports TypeScript 7.
  - Dev dependencies are pinned to exact versions and updated through Dependabot pull requests.
- Alternatives considered: pnpm (stricter dependency isolation and faster installs, but it needs corepack or a global install, and this repository is a single package that does not need workspaces); TypeScript 7 (faster native compiler, but no typed linting yet).
- Consequence: Contributors need only Node.js ≥ 22.13. Moving the `.nvmrc` pin to 26 is a routine follow-up once it has been verified locally. The SDK itself runs on workerd; the Node.js version affects only tooling.

## ADR-0007: Test toolchain — `@cloudflare/vitest-plugin`, all tests run in workerd

- Status: Accepted (Phase 0, 2026-12-01)
- Context: Cloudflare's Vitest integration now ships as `@cloudflare/vitest-plugin` (a Vite plugin, `cloudflareTest()`, supporting Vitest `^4.1.0 || ^5.0.0`). It replaces `@cloudflare/vitest-pool-workers`, whose latest release (0.23.0) only supports Vitest 4. In the plugin, `env`/`SELF` from `cloudflare:test` are deprecated in favour of `env`/`exports` from `cloudflare:workers`. It also provides `runInDurableObject`, `evictDurableObject` (with the option to hibernate or close WebSockets), `runDurableObjectAlarm` and `listDurableObjectIds`, which Phases 1–4 need. Source: <https://developers.cloudflare.com/workers/testing/vitest-integration/>.
- Decision: Use Vitest 5 with `@cloudflare/vitest-plugin`. All tests, including pure unit tests, run inside workerd so that Node-only APIs cannot leak into library code. Unit tests live in `tests/unit/`. Integration tests against a real Durable Object live in `tests/integration/` (from Phase 1).
- Alternatives considered: running unit tests in Node.js for speed. Rejected because the runtime difference is the main risk for this SDK, and workerd startup costs about 2 seconds.
- Consequence: Phase 0 configures the runtime through Miniflare options in `vitest.config.ts`. From Phase 1 the Worker and Durable Object configuration come from `wrangler.jsonc`.

## ADR-0008: Declaring SQLite-backed Durable Object classes (`exports` vs `migrations`)

- Status: **Accepted** (Phase 1, 2026-12-01). Proposed in Phase 0; decided with evidence from the platform spike.
- Context: ADR-0002 says to use SQLite-backed classes through Wrangler migrations (`new_sqlite_classes`). The current Cloudflare page <https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/> now documents a declarative top-level `exports` field (`"MyObject": { "type": "durable-object", "storage": "sqlite" }`) that "replaces the imperative `migrations` array". A Worker may use only one of the two, and once it has been deployed with `exports` it cannot go back to `migrations`. The WebSocket best-practices page still shows `migrations` with `new_sqlite_classes`.
- Evidence (docs/PLATFORM_SPIKE.md, findings F1 and F13):
  - `exports` first appears in the Wrangler config schema in **4.107.0** (2026-07-02); 4.106.0 does not have it.
  - The local runtime (Wrangler 4.169.1, `@cloudflare/vitest-plugin` 1.10.1, workerd 1.20261127.1) honours both forms:
    - `exports` with `storage: "sqlite"` and `migrations` with `new_sqlite_classes` both enable SQL.
    - `storage: "legacy-kv"` and `new_classes` both fail on first SQL access with "SQL is not enabled for this Durable Object class".
  - `wrangler deploy --dry-run` accepts the `exports` configuration (validated locally, nothing uploaded).
- Decision:
  1. DurableKit's spike, examples and quick start use the declarative **`exports`** form, and document that it requires Wrangler ≥ 4.107.0.
  2. The docs also show the equivalent `migrations` / `new_sqlite_classes` form for Workers that already use `migrations`. Mixing the two forms is not allowed, and leaving `migrations` is one-way, so the SDK never tells integrators to convert an existing deployed Worker.
  3. The SDK does not own the integrator's Wrangler config. From Phase 2 on, the room Durable Object should check at construction that SQL storage is available and fail with an actionable, stable error that names both configuration forms.
- Consequence: ADR-0002 is unchanged. The Wrangler configuration format is `wrangler.jsonc`.

## ADR-0009: Build and packaging — `tsc`-emitted ESM, private until release

- Status: Accepted (Phase 0, 2026-12-01)
- Decision:
  - Build with plain `tsc -p tsconfig.build.json`. It emits ES module `.js` files and `.d.ts` declarations into `dist/`. There is no bundler and no CommonJS output: Workers are ES modules, and integrators' Wrangler/esbuild builds bundle the library.
  - `module`/`moduleResolution` are `NodeNext`, so emitted import specifiers carry explicit extensions and resolve under any bundler or Node-style resolver. `cloudflare:*` imports are left as-is for the runtime.
  - Explicit `exports` map, `sideEffects: false`, `files: ["dist"]`. Subpath exports (e.g. `durablekit/testing`) are added only when there is a public API behind them.
  - `package.json` has `"private": true`, so an accidental `npm publish` fails. Removing it is part of the Phase 6 release work and requires owner approval.
  - Library code is typed against `@cloudflare/workers-types` v5. Cloudflare still recommends this package for libraries; `wrangler types` is for applications. Source: <https://developers.cloudflare.com/workers/languages/typescript/>.
- Alternatives considered: tsdown or tsup. Each adds a dependency for a single entry point, and tsdown 0.23 requires Node `^22.18.0`. Reconsider if bundled declarations or multiple formats become necessary.
- Consequence: Package contents are checked with `npm pack --dry-run` in CI.

## ADR-0010: Phase 1 spike harness is isolated from the library

- Status: Accepted (Phase 1, 2026-12-01)
- Decision:
  - The platform spike lives in `spike/`, with its own `wrangler.jsonc`, Worker entry point and `SpikeRoom` Durable Object.
  - It is type-checked, linted and tested, but excluded from `tsconfig.build.json` and the npm package (`files: ["dist"]`). Nothing in `spike/` is public API.
  - Vitest runs two projects:
    - `unit`: Miniflare options only, no Worker.
    - `integration`: loads `spike/wrangler.jsonc`, so tests exercise the same configuration that `wrangler dev` uses.
  - Binding types for the spike are hand-written in `spike/src/env.d.ts` (`Cloudflare.Env` and `Cloudflare.GlobalProps` augmentation) instead of generated with `wrangler types`. This avoids a second, generated runtime-types file that would conflict with `@cloudflare/workers-types` (ADR-0009).
- Consequence: When the real room Durable Object exists (Phase 2), integration tests move to a test Worker that uses the library through its public entry point. The spike can then be removed or kept as a regression harness for platform behaviour.

## ADR-0011: Durable state and concurrency rules for room objects

- Status: Accepted (Phase 1, 2026-12-01)
- Context: The spike measured the concurrency model in workerd (findings F2, F4 and F5):
  - With fully synchronous SQL, 50 concurrent increments produce exactly 50.
  - The same read-modify-write with a single `await scheduler.wait(5)` between read and write loses updates: 20 concurrent calls produced a final value of 1.
  - `transactionSync` rolls back every write when its closure throws.
  - `PRAGMA user_version` and `sqlite_version()` are rejected with `SQLITE_AUTH`. `STRICT` tables and `PRAGMA table_list` are allowed.
- Decision:
  1. Critical sections that read and write authoritative room state run **synchronously**: SQL plus pure computation, and no `await` between the read and the write. Related writes go in one `ctx.storage.transactionSync()`.
  2. Application hooks that may be asynchronous (validation, authorization, external calls) run **before** the critical section and must not hold state they read earlier. Phase 3 must design the command pipeline around this rule.
  3. SQL cursors are consumed immediately (`toArray()` / `one()`). Every value is bound with `?` parameters.
  4. The internal schema is versioned in a dedicated table, not `PRAGMA user_version`. Migrations run synchronously in the constructor, one `transactionSync` per version step, and are idempotent across re-instantiation (verified across repeated evictions).
  5. In-memory fields are caches only. Anything needed after eviction is either stored in SQLite or derived from `ctx.getWebSockets()` and socket attachments.
  6. Durable Object methods called over RPC report expected failures as return values, not thrown exceptions. A thrown exception reaches the caller and is also reported as an uncaught exception (F7).
- Consequence: The public handler API (Phase 2/3) must make the synchronous state-transition step explicit. A naive `async onMessage(state)` that awaits mid-transition would lose updates.

## ADR-0012: WebSocket model — hibernatable only, explicit close reply, attachment-based metadata

- Status: Accepted (Phase 1, 2026-12-01)
- Context: Spike findings F3, F6 and F8–F10:
  - Hibernatable sockets stay connected when the instance is evicted. The new instance sees the same attachment and tags and finds the sockets through `ctx.getWebSockets()`.
  - A standard `ws.accept()` socket pins the instance: graceful eviction times out after about 30 s with "active references".
  - Eviction with `webSockets: "close"` and `abortAllDurableObjects()` drop sockets with code 1006, and `webSocketClose` is **not** invoked.
  - With compatibility date 2026-11-27, no automatic close reply was observed. This held in the test harness and over real TCP with `wrangler dev`, even with `web_socket_auto_reply_to_close` set explicitly. Without an explicit `ws.close()` in `webSocketClose`, the client never leaves `CLOSING`.
- Decision:
  1. DurableKit accepts room sockets only through `ctx.acceptWebSocket()` and never uses `ws.accept()` or `addEventListener` on server sockets.
  2. `webSocketClose` always reciprocates:
     - `ws.close(code, reason)` for codes 1000–4999, except the reserved codes 1004–1006 and 1015;
     - `ws.close()` otherwise.
       Cloudflare's docs say a repeated close is ignored when the auto-reply is active, so this is safe in both cases.
  3. Per-connection metadata lives in a versioned attachment (`{ v: 1, ... }`), limited to 16 KiB, and is validated with a runtime parser on every read. A socket with a missing or invalid attachment is closed with 1011.
  4. Tags are fixed at accept time and are used only for immutable facts such as room membership class. Mutable data goes in the attachment.
  5. Session cleanup must not depend on `webSocketClose` running, because abrupt disconnects can skip it. Phase 4 needs expiry-based cleanup, such as alarms or lazy expiry on access.
  6. Handlers catch application errors and answer with stable error codes. Thrown errors do not close the socket or reset the instance locally (F7), so they would leave the client without a reply.
- Consequence: The production auto-reply behaviour and real idle hibernation still need verification in a Cloudflare environment. That is an approval-gated item listed in docs/PLATFORM_SPIKE.md.

## ADR-0013: Public room API — `defineRoom` builder, `onMessage` with parse / validate / handler

- Status: Accepted, **experimental** (Phase 2, 2026-12-01). The package is unpublished (`private: true`) and pre-0.1, so this contract can still change without a semver break. The maintainer should review it before the first publish (Phase 6).
- Context:
  - The requested shape was `room.onMessage(type, { validate, handler })`.
  - ADR-0011 requires async checks to run before a synchronous state transition.
  - AGENTS.md requires runtime validation of every client payload.
  - Workers require Durable Object classes to be exported classes that are named in `wrangler.jsonc`.
- Decision:
  - Usage:
    ```ts
    const game = defineRoom<GameState, PlayerData, Env>({
      initialState: () => ({ players: {} }),
      maxParticipants: 4,
      onJoin: (ctx) => { /* sync */ },
      onLeave: (ctx) => { /* sync */ },
    });
    game.onMessage("player:move", {
      payload: parseMove,                        // (input: unknown) => Move   — required, sync
      validate: async (ctx, move) => { ... },    // optional, may await; returns a value passed on
      handler: (ctx, move, checked) => { ... },  // required, synchronous, mutates ctx.state
    });
    export class GameRoom extends game.DurableObject {}
    ```
  - Differences from the requested example, and why:
    1. **`payload` parser is required.** TypeScript types are not runtime validation. A plain function keeps the SDK dependency-free; zod/valibot users pass `(v) => schema.parse(v)`. Standard Schema support can be added later without breaking anything.
    2. **`validate` may return a value** (for example data fetched from another service). The value reaches `handler` as its third argument, with full type inference. Everything else `validate` sees is a read-only **snapshot** that may be stale by the time `handler` runs.
    3. **`handler` must be synchronous.** Its declared return type is `Result | undefined`, so an `async` handler is a compile error. A returned thenable is also rejected at runtime: the state is rolled back and the client receives `INTERNAL_ERROR`. The handler always receives the **latest** state, inside a storage transaction. It must re-check every precondition there, and can reject with `throw new RoomError(code)`.
    4. Handlers are registered once at module load. Registering after the first instance exists, registering the same type twice, or using the reserved `dk:` prefix throws immediately.
  - The Durable Object class comes from `game.DurableObject`, and users declare `export class X extends game.DurableObject {}` so that Wrangler sees a named class.
  - Room administration uses Worker-side helpers (`createRoom`, `getRoomInfo`, `closeRoom`, `connectToRoom`). They return `RoomResult<T>` values (`{ ok: true, value } | { ok: false, error }`) instead of throwing, per ADR-0011 (6).
  - Client-safe protocol types and constants are also exported from a `durablekit/protocol` subpath that does not import `cloudflare:workers`, so browser bundles can use them.
- Alternatives rejected:
  - A static `messages: { … }` map: weaker per-handler inference of the parse and validate types.
  - An `async handler`: this is the lost-update hazard measured in F4.
  - A required schema library: adds a dependency.

## ADR-0014: Message pipeline and race-condition strategy

- Status: Accepted (Phase 2, 2026-12-01)
- Decision: every inbound message runs through this fixed pipeline:
  1. Frame checks (synchronous). Binary frames and malformed JSON get `INVALID_MESSAGE`. A frame larger than `maxMessageBytes` closes the socket with 1009.
  2. Envelope checks (synchronous). A missing `v` gets `INVALID_MESSAGE`. A `v` other than 1 gets `UNSUPPORTED_PROTOCOL_VERSION` with the supported versions. Invalid `type` or `id` values get `INVALID_MESSAGE`.
  3. **Per-connection FIFO.** Messages from one connection are processed strictly in arrival order through an in-memory promise chain. Different connections proceed concurrently.
  4. Pre-checks (synchronous):
     - the room is open (`ROOM_CLOSED`);
     - a handler exists for the type (`UNKNOWN_MESSAGE_TYPE`);
     - the request id has not already been committed (`DUPLICATE_REQUEST`);
     - the id is not currently in flight (`DUPLICATE_REQUEST`);
     - the payload parses (`INVALID_MESSAGE`).
  5. `validate` (asynchronous, optional), against a read-only snapshot.
  6. **Critical section** (synchronous, a single `transactionSync`). It re-checks room status, the sender's membership and the request-id ledger against current storage, then:
     - runs `handler` on a cloned draft of the latest state;
     - persists the new state and increments `stateVersion`;
     - records the request id.
       Everything commits together or rolls back together.
  7. **Outbox.** `broadcast` and `sendTo` calls made inside `handler` are queued and sent only after the commit, followed by the response. Nothing is sent after a rollback.
- Why this prevents races:
  - Two critical sections cannot interleave, because nothing in them awaits (ADR-0011, F4).
  - Anything decided during `validate` is re-checked against committed state.
  - A request id is ledgered in the same transaction as its side effects.
  - The in-memory in-flight set rejects a concurrent duplicate before its `validate` runs.
  - Per-connection FIFO keeps one client's messages in order, even when an earlier message has a slower `validate`.
- Retention: a request id is remembered per participant (so it survives reconnects) for `requestIdRetentionMs`, 10 minutes by default. Expired ids are pruned lazily during writes. Only requests whose handler **committed** are recorded; rejected requests may be retried with the same id. Phase 3 extends this (replaying the stored result, and conflict detection when an id is reused with a different payload).
- Errors:
  - `RoomError` thrown from `payload`, `validate`, `handler`, `onJoin` or `onLeave` becomes an error response with that code and message.
  - Any other exception becomes `INTERNAL_ERROR` with a generic message. Details go only to the `onError` hook, which defaults to a one-line `console.error` without the payload.
  - Exceptions never propagate out of Durable Object handlers or RPC methods (F7).

## ADR-0015: Protocol v1 envelope, stable error codes, HTTP and close-code mapping

- Status: Accepted (Phase 2, 2026-12-01)
- Decision:
  - The wire protocol has its own version: `PROTOCOL_VERSION = 1`, independent of the package version. Every frame carries `v`.
  - Message shapes:
    - client → server: `{ v, type, id, payload? }`;
    - server → client: `{ v, kind: "response", id, ok, result | error }` or `{ v, kind: "event", type, payload }`.
  - Full specification: `docs/PROTOCOL.md`.
  - Error codes form a closed, documented set (`docs/ERROR_CODES.md`), each with a fixed HTTP status and WebSocket close code. Applications may add their own codes matching `^[A-Z][A-Z0-9_]{1,63}$` through `RoomError`.
  - **Admission errors are sent as WebSocket close codes, not HTTP statuses.** Browsers cannot read the status of a failed WebSocket upgrade. The room therefore accepts the socket, closes it immediately with `4000 + HTTP status` (for example 4409 `ROOM_FULL`), and uses the error code as the close reason. The only HTTP error is 426 `UPGRADE_REQUIRED` for non-WebSocket requests.
  - Relationship to Phase 1 codes:
    - 1009 (frame too large) and 1011 (missing metadata) are unchanged.
    - The spike's `BINARY_NOT_SUPPORTED` becomes `INVALID_MESSAGE` in the SDK.
    - The spike keeps its own codes, because it is not SDK API.
  - `RATE_LIMITED` is reserved now but not emitted until Phase 4.

## ADR-0016: Internal storage schema and startup check

- Status: Accepted (Phase 2, 2026-12-01)
- Decision:
  - SDK tables use the `_dk_` prefix, which leaves the namespace free for application tables, and are `STRICT`:
    - `_dk_schema(version)`
    - `_dk_room` (one row)
    - `_dk_participants`
    - `_dk_requests`
  - The constructor runs a synchronous startup check:
    1. Access `ctx.storage.sql`. If it throws (a KV-backed class), record `STORAGE_UNAVAILABLE` and log an actionable message that names both configuration forms (ADR-0008).
    2. Run the versioned migrations, one `transactionSync` per step.
    3. If the stored version is **newer** than the code supports (a rollback after an upgrade) or the schema table is malformed, record `STORAGE_UNAVAILABLE` and never touch the data.
  - Constructors never throw. Every entry point (fetch, RPC, WebSocket handlers) checks the recorded startup error and answers with the stable error.
  - Migrations are idempotent, because the version table plus `CREATE TABLE` per step means re-instantiation does no work.
  - Room creation is guarded: a second `createRoom` gets `ROOM_ALREADY_EXISTS`, and `createRoom` on a closed room gets `ROOM_CLOSED`.

## ADR-0017: Participant identity hand-off and connection model

- Status: Accepted (Phase 2, 2026-12-01)
- Decision:
  - Authentication stays in the application's Worker. `connectToRoom(namespace, roomId, request, { id, data })` builds a **new** upgrade request whose internal identity header (`x-durablekit-participant`) is always set by the helper, overwriting any client-supplied value.
  - Trust boundary: the room Durable Object trusts this header because a Durable Object is reachable only through code holding its binding. Applications must never forward a raw client request to a room stub. This is documented prominently.
  - A participant (logical identity) has at most **one** live connection. A second connection with the same participant id replaces the first: the old socket closes with 4001 `SESSION_REPLACED`, and `onJoin` runs with `rejoin: true`. Capacity counts participants, not sockets.
  - Leaving:
    - a clean client close runs `onLeave` from `webSocketClose`;
    - abrupt drops can skip `webSocketClose` (F9), so each new instance, and each admission, reconciles `_dk_participants` against live sockets (`ctx.getWebSockets()`) and runs `onLeave` for stale participants.
  - Connection metadata is a versioned attachment (`{ v: 1, roomId, participantId, connectionId }`, ADR-0012).
  - Resume tokens and grace periods are Phase 4.

## ADR-0018: Values crossing the RPC boundary are flat JSON

- Status: Accepted (Phase 2, 2026-12-01). Amends ADR-0013.
- Context: room RPC methods return `RoomResult<RoomInfo>`. In `@cloudflare/workers-types`, a stub method's type is `Rpc.Result<T>`, which distributes over unions and maps non-serializable branches to `never`. While implementing Phase 2:
  - `metadata: unknown` and `details: unknown` turned the whole stub result into `never`, or silently dropped the success branch. The Worker helpers' structural types still type-checked, because `never` is assignable to anything.
  - Typing these fields as a recursive `JsonValue` instead made the compiler fail with TS2589 ("excessively deep"), because RPC pipelining types expand recursive types without limit.
- Decision:
  - Room `metadata` (`createRoom` and `RoomInfo`) and error `details` (`RoomError` and `ErrorBody`) are `FlatJsonObject`: a flat record of JSON scalars or scalar arrays, at most 4 KiB.
  - The room validates this at runtime: nested metadata gets `INVALID_REQUEST`.
  - A type-level test asserts that both `RoomResult` branches survive the RPC mapping on generated stubs. A mutation check confirmed the test fails when a field regresses to `unknown`.
- Consequence:
  - Nested room configuration belongs in the room state (`initialState`), not in metadata.
  - Handler results and event payloads never cross RPC, so they are unaffected and may be any JSON.

## ADR-0015 amendment (2026-12-02): error-code stability starts at the first published release

- Status: Accepted (maintainer decision Q2/S8, Slice 3.1)
- Change: ADR-0015's rule "codes are never removed, renamed or reused" applies **from the first published npm release**. Before that, the experimental, unpublished code set may change through an ADR.
- Applied: `DUPLICATE_REQUEST` was removed. `IDEMPOTENCY_CONFLICT` and `REQUEST_RESULT_UNAVAILABLE` were added (ADR-0019). `RATE_LIMITED` is now emitted for one condition (ADR-0019) instead of being only reserved.
- ADR-0014's pipeline description of `DUPLICATE_REQUEST` (in-flight set, committed-id check) is superseded by ADR-0019. The rest of ADR-0014 still holds.

## ADR-0019: Idempotency v2 — fingerprinted ledger with stored results (Option B)

- Status: Accepted (maintainer approval of S1–S8, 2026-12-02; implemented in Slice 3.1). Design: `docs/SLICE_3_1_DESIGN.md`.
- Decision:
  - The idempotency key is `(participantId, requestId)` per room. The fingerprint is SHA-256 of the canonical JSON of `["dk-fp-1", type, raw payload]`.
  - The ledger `_dk_requests` (schema v2) stores the fingerprint, the encoded result, `result_status` (`stored` / `evicted` / `too-large`), `state_version` and a per-participant `seq`, written in the same transaction as the state change.
  - Same fingerprint → replay (`replayed: true`, original `stateVersion`, no events). Different fingerprint → `IDEMPOTENCY_CONFLICT`. In-flight duplicate → wait, then decide from SQLite. Rejections are not recorded. _(Amended by ADR-0022 / D11: these in-flight rules apply only to a claim held by the participant's current connection. A claim held by a replaced connection is taken over, not waited for or conflicted with.)_
  - Claims are taken only by the running head of a connection queue, and a claim holder never waits, so the waits cannot deadlock. A replaced connection's in-flight request aborts at the in-transaction re-check (Q8).
  - **Option B:**
    - Retention is 10 min (`requestIdRetentionMs`).
    - The 256 most recent results per participant are replayable. Older ones become tombstones answering `REQUEST_RESULT_UNAVAILABLE` (`evicted`), never re-executed.
    - At most 4 096 live rows per participant. At that limit `RATE_LIMITED` (`idempotency-ledger-full`) is returned before execution.
    - Results over 16 KiB commit and are delivered, but are recorded `too-large`.
    - The three limits are internal constants.
  - `onMessage(type, { idempotent: false })` opts a type out: not recorded, duplicates re-execute.
  - Success responses always carry `stateVersion`.
  - Payloads may nest at most 64 levels.
  - Migration v1 → v2 is in-place and non-destructive (D10). Legacy rows (no fingerprint) answer `REQUEST_RESULT_UNAVAILABLE` (`legacy`), are never re-executed, are exempt from the cap, and expire by time.
- Consequences:
  - B2, B3 and B4 are fixed.
  - The worst-case ledger size is about 5.2 MiB per participant.
  - `REQUEST_RESULT_UNAVAILABLE` is a permanent code.
  - A waiting retry holds its connection's queue until the original settles. There is no timeout until Phase 4.

## ADR-0020: Pipeline hardening — result encoding inside the transaction, isolated queue links

- Status: Accepted (implemented in Slice 3.0; the maintainer recorded Slice 3.0 as complete on 2026-12-02).
- Decision:
  - Handler results are strictly JSON-encoded and size-checked (1 MiB frame) inside the transaction. A failure rolls back state, the ledger row and events, and answers `INTERNAL_ERROR`.
  - Each per-connection queue link waits for its predecessor to settle, never to succeed.
  - A top-level guard gives every request exactly one response. _(Superseded by ADR-0025: one response **attempt** per accepted request.)_
- Consequence: B1 and B1b are fixed. Slice 3.1 keeps both guarantees; its regression tests still pass.

## ADR-0021: Authoritative state sync through per-participant views (Slice 3.2)

- Status: Accepted (2026-12-02, implemented 2026-12-03; design: [SLICE_3_2_DESIGN.md](SLICE_3_2_DESIGN.md), decisions D1–D10)
- Decision:
  - Opt-in `sync: { view(state, { id, data }), onMetrics? }`. Raw state is never sent; each participant gets only its own view. Inputs are deep-frozen at runtime; the view must be synchronous, pure and deterministic (documented, not enforceable).
  - Full snapshots only: `dk:state { stateVersion, state }` after each state-changing commit, `dk:welcome.stateVersion` (always) and `state` (with sync), and the `dk:sync` request. No patches, no replay log, nothing tracked in memory.
  - Views run after commit, each recipient in its own `try/catch`; a failure costs that recipient its snapshot, never the state. The joiner's welcome view runs inside the join transaction and rejects the join on failure.
  - Order per connection: response → `dk:state` / `dk:sync-error` → events → close. Replays send no snapshot.
  - Limits: `maxStateBytes` (default 1 MiB, max 4 MiB, rollback), 1 MiB per sync frame, at most 100 participants in sync rooms, and an 8 MiB per-commit fan-out budget measured after serialization (sender first, then `participantId` ascending; no rollback).
  - `dk:sync` is rate-limited per participant in memory (capacity 3, refill 1/s), checked on arrival before queueing. Phase 4 replaces it.
- Consequences: no storage schema change (v2) and no new error codes. Views are the application's access control for state; application events are not filtered. Large views × many participants are outside the supported scale until Phase 5 measurements. Nothing here is verified on Cloudflare production.

## ADR-0022: Session model — participant-bound sessions with an opt-in reconnect grace period (Slice 3.3)

- Status: Accepted (2026-12-03; design: [SLICE_3_3_DESIGN.md](SLICE_3_3_DESIGN.md), decisions D1–D31). Supersedes the draft in PHASE_3_DESIGN.md.
- Decision:
  - A session is the participant row (D1). Schema v3 adds `status` (`connected` / `disconnected`), `disconnected_at`, `expires_at` and `resume_token_hash` with a non-destructive migration in one transaction (D5, D24).
  - `reconnectGraceMs` defaults to **0**, which keeps the previous admission behaviour (D6): single-step admission with no `dk:hello` handshake and no session hold. It does not exempt grace-0 rooms from D11, which changes how a replacement interacts with an in-flight request id. With a grace period, a dropped connection marks the participant disconnected (`onDisconnect`), keeps its seat, and expires after the grace period (`onLeave("expired")`) through an SDK-owned alarm plus lazy expiry (D7).
  - `dk:leave` is the only explicit leave (`onLeave("left")`, close 1000) (D8).
  - Every lifecycle transition is fenced inside its transaction on `(connection_id, status)` or `expires_at`, so close, error, reconciliation and alarm commit a disconnect exactly once (D22, D23).
  - Storage failures on lifecycle paths never escape a handler: admission answers 4500, disconnects are repaired by reconciliation derived from SQLite and live sockets (D2, D3, D28).
  - The alarm is recomputed from durable deadlines and serialized; nobody owns "their" alarm time (D20). The SDK's `alarm()` is an own, non-writable property of the instance; subclass overrides are ignored and reported (D21).
  - A new connection never waits for an in-flight request of a connection that is no longer current (D11). This applies to **every** room, including `reconnectGraceMs: 0`.
    - If the old request committed first, the ledger replays it, or answers `IDEMPOTENCY_CONFLICT` for a different payload.
    - If it did not commit, the new connection takes the id over, even with a different payload.
    - The replaced request is blocked by the current-connection check (Q8) and never commits.
    - This amends ADR-0019's "in-flight duplicate → wait" and "in-flight different fingerprint → conflict" for claims held by a replaced connection.
- Amendment to PHASE_3_DESIGN Q9 (D25): "The Worker authenticates every connection. A resume token is an additional proof of session continuity, issued and verified by the room, never a substitute for Worker authentication. Guest identities remain out of scope."
- Consequences: rooms that enable a grace period hold seats for disconnected participants, and their clients must perform the `dk:hello` handshake (ADR-0024). Nothing here is verified on Cloudflare production.

## ADR-0023: `dk:sync-error` instead of silence or disconnect for failed snapshots

- Status: Accepted (2026-12-02, Slice 3.2 D3)
- Decision: when a recipient's snapshot for version N cannot be built (`view-failed`) or is skipped by the fan-out budget (`fanout-budget`), that recipient gets `dk:sync-error { stateVersion: N, code: "INTERNAL_ERROR", reason }` in the `dk:state` slot, followed by its events. The payload never carries error text or state; details go to `onError` (`phase: "sync"`).
- Consequences: every recipient gets exactly one sync-status frame per state-changing commit, so versions stay gap-free. Silence would hide a stale client; closing the socket would turn a view bug into a reconnect storm.

## ADR-0024: Resume tokens in an in-band handshake (Slice 3.3)

- Status: Accepted (2026-12-03; design: [SLICE_3_3_DESIGN.md](SLICE_3_3_DESIGN.md) §3.5–§3.8, D15–D19, D26–D31)
- Decision:
  - In rooms with `reconnectGraceMs > 0`, an upgrade is accepted into a **pending** state recorded in the socket attachment. Nothing is written to SQLite until the first frame, `dk:hello { resumeToken? }`, is decided (D26). Pending sockets hold no seat; only `dk:hello` is accepted before authentication; a 10 s deadline and a limit of 64 pending sockets per room apply.
  - The resume token is 32 random bytes (base64url), sent once in `dk:welcome.resume`, stored only as SHA-256 in the participant's own row, and rotated by every deciding transaction (strict single use, D15, D17).
  - Outcomes: valid token → recovery (`resumed: true`); no token → new join, or supersede of the existing session for the Worker-authenticated participant (`rejoin: true, resumed: false`, no `onLeave`, state and seat kept); invalid, reused, foreign or expired token → `RESUME_REJECTED` (401 / 4401), nothing changes (D16, D19, D27).
  - The token never travels in URLs, headers, subprotocols or cookies (D18). The application's client sends `dk:hello`; DurableKit ships browser-safe helpers in `durablekit/protocol` and no client SDK (D29). `connectToRoom` is unchanged.
- Consequences: one extra round trip in grace-enabled rooms; enabling grace is a coordinated client change. The token proves continuity, not identity: anyone the Worker authenticates as a participant can supersede that participant's session, as replacement already allowed. Nothing here is verified on Cloudflare production.

## ADR-0025: Message rate limits, queue budgets and the value-count limit (Slice 4.1)

- Status: Accepted (design approved 2026-12-04; implemented 2026-12-04, not verified on Cloudflare production; design: [SLICE_4_1_DESIGN.md](SLICE_4_1_DESIGN.md))
- Decision:
  - Per-participant ingress token bucket (`rateLimit`, default 20/s, burst 40, max 1 000, no disable switch), charged before any full parse. Rejections answer `RATE_LIMITED` with `message-rate-limited`, `queue-full` or `room-overloaded`; only `message-rate-limited` is a violation. A decaying violation counter (half-life 5 s) above `max(16, 2 × burst)` closes the connection with 4429 (`rate-limit-exceeded`). No ban. Limiter state is memory only (Q-14 option A).
  - Admission accounting in abstract units (au, not a heap measurement): participant queue quota (32 links), per-participant allowance inside an allowance pool, a shared pool, one leave slot per participant, socket-owned hello slots and handshake backlog with a one-time owner transfer. Join is never refused because of the accounting.
  - Value-count limit of 16 400 occurrences per frame: a stack-free pre-parse scanner for frames of at least 32 801 bytes, plus a post-parse count of the whole frame.
  - The closing decision is stored in memory and as socket attachment v3 (`phase: "closing"`); unknown attachments fail closed (1011).
- **Supersedes ADR-0020's third bullet** ("A top-level guard gives every request exactly one response") with: "A top-level guard gives every request the SDK accepts exactly one response attempt, even after unexpected errors. A request is accepted when it arrives on an open, admitted connection that the SDK has not decided to close. Delivery is not guaranteed if the connection closes or the network fails. Frames that arrive after the SDK has decided to close the connection (close 4429, Slice 4.1), or that were queued before `dk:welcome` on a handshake that failed, are not processed, not answered and not recorded."
- Consequences: clients sending more than 40 frames at once or more than 20/s sustained now get `RATE_LIMITED`; more than 32 outstanding frames per participant get `queue-full`. Throughput across a room is not capped (§8). Real hibernation, buffering, eviction, CPU and memory behaviour are not verified on Cloudflare (V1–V8).

## ADR-0026: Validate deadline, orphan accounting and shared validate snapshots (Slice 4.2a)

- Status: Accepted (design approved 2026-12-04 as SLICE_4_2_DESIGN.md Revision 4 with maintainer decisions Q-A8–Q-A11; 4.2a implemented 2026-12-04, not verified on Cloudflare production)
- Decision:
  - `defineRoom({ validateTimeoutMs })`, default 10 000 ms, integer 100 – 60 000, no switch to disable. The `validate` promise races a timer; only the race's single continuation can reach the commit, so a late result is never applied (I4 unchanged: no `await` between the race and the in-transaction `#checkActive`). At the deadline the request gets the new stable code `REQUEST_TIMEOUT` (504, no close code, `details.reason: "validate-timeout"`), is not recorded, and `onError` receives one `ValidateTimeoutError` (phase `validate`). Late settlements are ignored and not reported.
  - The link's admission record is handed to the orphan: its owner becomes `orphan(p)` (the participant quota is freed) and `p`'s own allowance is returned at once; the pool usage is returned when the orphan settles. Records carry `allowanceOf` and `allowanceReleased`, so allowance and pool are each returned exactly once. 4.1 call sites are unchanged.
  - Outstanding validates (running + orphaned) are limited: 8 per participant (`queue-full`), and per pool room-wide 256 links and a quarter of the pool's au, any one validate allowed while none holds that pool (`room-overloaded`). Checks and counter updates are one synchronous step.
  - `validate` contexts are shared and deep-frozen: one state object per state version and one participant list per participant revision, reference-counted, never dropped while referenced and deleted at zero references. Budgets on what outstanding validates pin: state JSON ≤ 2 · `maxStateBytes`; participant lists ≤ 2 · `maxParticipants` · (4 096 + 256) bytes (data JSON plus a fixed 256 per row). A new version beyond the budget is refused with `room-overloaded` before `validate` runs; while nothing is pinned, one is always allowed.
- **Amends ADR-0014 point 3:** after a `REQUEST_TIMEOUT` the next message of the connection starts while the timed-out `validate` may still run. Commits and responses stay in arrival order.
- **Amends SLICE_4_1 §5.7:** the record is returned once, in the link's `finally` or, for a timed-out `validate`, when it settles.
- Consequences: a `validate` that never settles no longer stalls its connection or holds the participant's quota or allowance; its pool usage, hold and snapshots stay until the instance resets. Writing to `ctx.state`, `ctx.participants`, a participant's `data` or `ctx.sender` inside `validate` (already a type error for `state`) now throws, and the request fails with `INTERNAL_ERROR`. Returning a seated participant's allowance early weakens allowance isolation: other participants' frames may fall through to the shared pool, bounded by the allowance-pool validate limit. The budgets bound JSON-text sizes, not isolate heap memory; real memory use on Cloudflare is not measured. No public type changed (`Participant.data` is still typed `Data`).

## ADR-0027: Idle timeout as connection liveness, SDK-handled heartbeat (Slice 4.2b)

- Status: Accepted (maintainer decisions 2026-12-04 on SLICE_4_2B_DESIGN_REVIEW.md: Q-1 – Q-14; SLICE_4_2_DESIGN.md Revision 5). Implemented locally; not verified on Cloudflare (V-I1, V-I2, V-D1, V-M1 before public beta; V-I3, V-I4 before GA).
- Context: a half-open socket keeps its participant `connected` and its seat taken indefinitely, because `webSocketClose` is not guaranteed on abrupt network loss (PHASE_4_PLAN C7, X7). Protocol pings are not observable from Worker code or browsers, and the auto-response timestamp's behaviour across hibernation is not documented.
- Decision:
  - `defineRoom({ idleTimeoutMs })`: `0` (default, off) or an integer 30 000 – 3 600 000. A positive value requires `reconnectGraceMs > 0`; otherwise `defineRoom` throws `TypeError`. With `0` nothing changes: no idle deadline, no attachment writes, no lazy sweep.
  - Idle timeout measures **connection liveness**, not player engagement (AFK). Activity is recorded only for frames that passed authentication, protocol validation, the ingress token and admission (admitted application requests and `dk:sync`) and for the canonical heartbeat after its ingress token. Malformed, non-canonical, oversized, rate-limited and admission-rejected frames, frames on 4429-closing sockets and frames on pending sockets do not count. Heartbeats never reach hooks, state, the ledger or the violation counter.
  - Heartbeat: the client sends the exact text `{"v":1,"type":"dk:ping"}`; the SDK answers `{"v":1,"type":"dk:pong"}` on any active socket (all rooms). It takes one ingress token and is never queued. A non-canonical `dk:ping` or a client `dk:pong` gets `INVALID_MESSAGE` (`details.reason: "heartbeat-not-canonical"`). Before `dk:welcome` a ping is a handshake violation (1008, D26 unchanged). No auto-response pair is installed in 4.2b; the frames are internal constants, documented in PROTOCOL.md and not exported.
  - Activity time per socket: `seenAt` in the attachment (written at admission and, throttled, when `now − seenAt ≥ W`), plus an in-memory value. `W = floor(idleTimeoutMs / 4)`. A socket is idle when `now ≥ max(seenAt, memory) + idleTimeoutMs + W` — one formula for scheduling and for the sweep.
  - One predicate `eligible()` (idle on, grace > 0, room open, attachment `active` and no closing mark — see the 2026-12-04 amendment below — participant row bound to that connection and `connected`) is used by the alarm computation, the alarm sweep and the lazy sweep.
  - Transition: `markDisconnected` (D22 fence) and `onDisconnect({ cause: "idle" })` commit first; then the outbox is flushed; then the socket is closed with **4408 `IDLE_TIMEOUT`** (`CLOSE_CODES.IDLE_TIMEOUT`). ~~A 4429-closing socket is transitioned the same way but its rate-limit close is re-attempted instead.~~ Superseded by the amendment below: closing sockets are never idle-transitioned. A fence miss closes nothing; a failed transition keeps the socket open for a retry after the back-off.
  - Sweep: at most 256 sockets per sweep, earliest deadline first; leftovers are scheduled 1 s later. It runs in the SDK alarm (between handshake timeouts and grace expiry) and lazily — gated by an in-memory "next due" time — on `dk:hello`, `getRoomInfo` and active-socket frames, so an alarm that cannot be written does not leave due sockets unprocessed while events arrive.
  - Sockets without a usable `seenAt` (older attachments, or idle newly enabled) are stamped by the constructor and are never closed by idle before a full period after the stamp. `closingAttachment()` carries `seenAt`.
- **Amends ADR-0022 / SLICE_3_3 D10:** `DisconnectContext.cause` gains `"idle"` (`"closed" | "error" | "stale" | "idle"`). `"stale"` is not reused: it means "found without a live socket", while an idle socket is still listed. `LeaveContext.reason` is unchanged, because grace is mandatory with idle and the seat is released only by the existing expiry (`"expired"`). Resume tokens, supersede and expiry (D15 – D17, D23, D27, D31) are unchanged.
- Compatibility: union widening is a pre-release type change (ADR-0015 amendment). Exhaustive `switch` statements over `cause` with a `never` check must add a case; at runtime the value occurs only in rooms that set `idleTimeoutMs`. The 4408 close code follows the `4000 + HTTP` pattern; no error code may be mapped to HTTP 408. Attachments keep their version numbers, and older parsers ignore `seenAt`, so a rollback to 4.2a code keeps connections working.
- **Amendment 2026-12-04 — closing sockets (maintainer Q-R1 – Q-R4, after the Slice 4.2b reconcile / closing-socket review).** Reconciliation and the idle sweep share **one classification** of `connected` rows (`#classifyConnections`), in this priority order:
  1. no live admitted socket for the row's connection → `stale`;
  2. the socket is closing — v3 attachment **or** the in-memory closing mark → `stale`, settled by reconciliation, then the existing 4429 close is re-attempted (reason `RATE_LIMITED` kept); never idle, never 4408;
  3. an authoritative active socket past its idle deadline → `idle` + 4408 (idle sweep);
  4. any other active socket → kept.
  - Closing has priority over the idle deadline: the 4429 decision is terminal and earlier. Q-13's guarantees still hold (no reversion to `active`, close reason kept, `seenAt` kept in the v3 attachment, one transition, rate-limit close flow intact); idle simply no longer transitions closing sockets. The cause stays `"stale"` (no `"rate-limit"` cause; no public API change).
  - Attachment write failure at the 4429 decision (Q-R4): the closing mark would be memory-only and an eviction would restore the socket as `active`. `#escalate` therefore settles such a row at once (`stale`, fenced), so a restored socket finds no connected row: never idle-eligible, its frames get `FORBIDDEN`. If that transition also fails, the memory mark and a repair keep settling it while the instance lives; only a double storage failure followed by an eviction remains fail-open (the existing Slice 4.1 §7.6 limitation).
  - Every 4429 decision requests a repair (1 s), so a close event that never arrives (half-open) cannot leave the row `connected`. If the close event arrives first, the cause is `"closed"` as before.
  - D22 fencing and one transaction per row are unchanged. A failed transition leaves the socket open; a failing 4429 re-attempt keeps the committed transition.
- **Repair-alarm audit follow-up (maintainer 2026-12-04).** The single-slot scheduler is kept; `#requestRepair` never writes the slot itself. F1: `#runAlarm` skips the idle sweep while `now < #idleNotBefore`, so an earlier handshake, expiry or repair alarm cannot advance or repeat an idle continuation (Q-12 as decided; handshakes, repair and expiry still run). F2 (setAlarm retries exhausted with no event) stays the D28 policy and is documented as a known limitation. F3/F4 (one extra alarm run per 4429 decision; a repair hint not cleared by a non-alarm reconcile) are accepted.
- Consequences: heartbeats wake the object (cost grows with connected clients ÷ ping interval in idle-enabled rooms) until the auto-response optimization of Slice 4.2c, which needs V-H1 – V-H4 and V-C1 first. A false idle on a backgrounded client costs a reconnect and a resume, not the seat. A dead client's queued `dk:leave` cannot shorten the grace once idle has disconnected it. Close happens between 1.0× and 1.25× `idleTimeoutMs` after the last counted frame, plus alarm latency (unverified on Cloudflare).
