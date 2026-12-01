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
