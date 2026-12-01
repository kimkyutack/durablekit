# Phase 1 — Cloudflare Platform Spike

Date: 2026-12-01. Scope: verify, against the real Workers runtime (workerd), the platform behaviour DurableKit depends on, before any public API is designed. The spike code is **not** SDK API (ADR-0010).

## Environment

| Component                   | Version                                            |
| --------------------------- | -------------------------------------------------- |
| Wrangler                    | 4.169.1                                            |
| workerd                     | 1.20261127.1 (bundled Miniflare 5.20261127.1-beta) |
| `@cloudflare/vitest-plugin` | 1.10.1 (Vitest 5.1.2)                              |
| `@cloudflare/workers-types` | 5.20261129.1                                       |
| Compatibility date          | 2026-11-27 (no compatibility flags)                |
| Host                        | macOS arm64, Node.js 22.14.0                       |

## What was built

```text
spike/wrangler.jsonc          Worker + SQLite-backed DO declared with `exports`
spike/src/index.ts            Worker entry: validates /rooms/:room/(ws|ws-standard), routes via getByName()
spike/src/spike-room.ts       SpikeRoom Durable Object (SQLite, migrations, RPC, both WebSocket models)
spike/src/env.d.ts            Binding types (Cloudflare.Env / GlobalProps augmentation)
tests/integration/ws-client.ts            Test WebSocket client (buffered inbox, timeouts)
tests/integration/sqlite-storage.test.ts  Storage, transactions, concurrency, eviction (10 tests)
tests/integration/websocket-hibernation.test.ts  Upgrade, messaging, close (12 tests)
tests/integration/lifecycle.test.ts       Re-instantiation with open sockets (7 tests)
```

## Cloudflare APIs exercised

| Area                    | API                                                                                                                                                                                                                                                                                                              | Official documentation                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DO class & config       | `DurableObject` from `cloudflare:workers`, `exports` (`type: "durable-object"`, `storage: "sqlite"`), `durable_objects.bindings`, `DurableObjectNamespace.getByName()`, RPC methods                                                                                                                              | [Base class](https://developers.cloudflare.com/durable-objects/api/base/), [Class exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)       |
| SQLite storage          | `ctx.storage.sql.exec()` with `?` bindings, cursor `toArray()`/`one()`, `ctx.storage.transactionSync()`, `sql.databaseSize`, `STRICT` tables, `PRAGMA table_list`                                                                                                                                                | [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)                                                                                           |
| WebSocket (hibernation) | `WebSocketPair`, `ctx.acceptWebSocket(ws, tags)`, `webSocketMessage`/`webSocketClose`/`webSocketError`, `ws.serializeAttachment`/`deserializeAttachment`, `ctx.getWebSockets(tag)`, `ctx.getTags(ws)`, `ctx.setWebSocketAutoResponse(WebSocketRequestResponsePair)`, `ctx.getWebSocketAutoResponseTimestamp(ws)` | [WebSockets best practices](https://developers.cloudflare.com/durable-objects/best-practices/websockets/), [State API](https://developers.cloudflare.com/durable-objects/api/state/)      |
| WebSocket (standard)    | `ws.accept()` + `addEventListener` (comparison only)                                                                                                                                                                                                                                                             | [WebSockets best practices](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)                                                                                 |
| Timers                  | `scheduler.wait()`                                                                                                                                                                                                                                                                                               | [Workers runtime APIs](https://developers.cloudflare.com/workers/runtime-apis/)                                                                                                           |
| Test harness            | `cloudflareTest()`, `env`/`exports` from `cloudflare:workers`, `runInDurableObject`, `evictDurableObject` (`webSockets: "hibernate" \| "close"`), `abortAllDurableObjects`                                                                                                                                       | [Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/), [Test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/) |
| Limits                  | Reference only                                                                                                                                                                                                                                                                                                   | [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)                                                                                              |

## Required scenarios

| #   | Scenario                                 | Covered by                                                                                                  | Result                            |
| --- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 1   | Store data in a Durable Object           | `sqlite-storage` › stores data in one request…                                                              | Pass                              |
| 2   | Read it back with a new request          | same test (new stub, separate RPC request)                                                                  | Pass                              |
| 3   | Create a WebSocket connection            | `websocket-hibernation` › accepts a connection… (through the Worker `fetch` → DO `fetch` → 101)             | Pass                              |
| 4   | Client sends a message                   | same                                                                                                        | Pass                              |
| 5   | DO receives it and replies               | same; plus whoami, broadcast, malformed/binary/oversize cases                                               | Pass                              |
| 6   | Hibernation behaviour                    | `lifecycle` › keeps the connection… / auto-response while evicted / standard-socket comparison              | Pass (local stand-in; see limits) |
| 7   | Restore attachment metadata              | `lifecycle` › restores attachment metadata in a new instance; › restores an attachment updated after accept | Pass                              |
| 8   | Required state survives re-instantiation | `sqlite-storage` › keeps durable data but drops in-memory state…; `lifecycle` › rebuilds room membership…   | Pass                              |

## Findings

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Evidence                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| F1  | The local runtime honours the storage backend declared in config. `exports` `storage: "sqlite"` and `migrations` `new_sqlite_classes` both enable SQL; `storage: "legacy-kv"` and `new_classes` fail on first SQL access with _"SQL is not enabled for this Durable Object class…"_.                                                                                                                                                                             | Manual config swap (4 runs), `sqlite-storage` › runs on the SQLite backend                                       |
| F2  | DO SQLite is sandboxed: `PRAGMA user_version` (read or write) → `SQLITE_AUTH`; `sqlite_version()` → "not authorized to use function". `STRICT` tables and `PRAGMA table_list` work. Schema versioning therefore needs its own table.                                                                                                                                                                                                                             | `sqlite-storage` › restricts SQLite features                                                                     |
| F3  | **No automatic close reply was observed.** With compatibility date 2026-11-27 (after the documented 2026-04-07 default for `web_socket_auto_reply_to_close`), and also with that flag set explicitly, a client-initiated close left the client in `CLOSING` (readyState 2) with no `close` event, both in the Vitest harness and over real TCP against `wrangler dev`. Calling `ws.close(code, reason)` inside `webSocketClose` completes the handshake cleanly. | Probes (harness + `wrangler dev` + Node.js `WebSocket` client); `websocket-hibernation` › client-initiated close |
| F4  | Fully synchronous read-modify-write is safe under concurrency (50 concurrent RPC increments → 50). Inserting one non-storage `await` (`scheduler.wait(5)`) between read and write loses updates (20 concurrent calls → final value **1**).                                                                                                                                                                                                                       | `sqlite-storage` › concurrency tests                                                                             |
| F5  | `transactionSync` rolls back all writes when the closure throws.                                                                                                                                                                                                                                                                                                                                                                                                 | `sqlite-storage` › rolls back every write…                                                                       |
| F6  | Hibernatable sockets survive `evictDurableObject` (default `hibernate`): the constructor runs again (new instance id, durable construction counter +1, in-memory counter reset), and the same socket's attachment and tags are returned; `getWebSockets()` lists pre-eviction sockets, so broadcasts still reach them. The auto-response (`ping`→`pong`) is answered while evicted, without calling `webSocketMessage`.                                          | `lifecycle` tests                                                                                                |
| F7  | Errors: (a) an exception thrown by a DO RPC method rejects the caller **and** is reported by the runtime as an uncaught exception (Vitest flags it as an unhandled error); (b) an exception thrown in `webSocketMessage` is logged as uncaught, but the socket stays open and the instance is **not** reset (locally) — the client simply gets no reply.                                                                                                         | Initial test run (unhandled error); `websocket-hibernation` › keeps the socket and the instance alive…           |
| F8  | A standard `ws.accept()` socket pins the instance: graceful eviction waits ~30 s and rejects with "it still has active references". The in-memory socket set therefore never needs rebuilding — but such an object can never hibernate.                                                                                                                                                                                                                          | `lifecycle` › standard sockets cannot survive…                                                                   |
| F9  | Eviction with `webSockets: "close"` and `abortAllDurableObjects()` drop sockets with **1006, not clean**, and `webSocketClose` is **not** invoked. Durable data written earlier remains.                                                                                                                                                                                                                                                                         | `lifecycle` › disconnects hibernatable sockets with 1006…; › are dropped with 1006…                              |
| F10 | Tags are fixed at `acceptWebSocket` time; `serializeAttachment` after accept persists the new value across eviction.                                                                                                                                                                                                                                                                                                                                             | `lifecycle` › restores an attachment updated after accept                                                        |
| F11 | `getWebSockets()` stops returning a socket once its close completes; closed sockets do not linger in the count.                                                                                                                                                                                                                                                                                                                                                  | `websocket-hibernation` › removes closed sockets…                                                                |
| F12 | Synchronous SQL in the constructor (schema migration + a write) works without `blockConcurrencyWhile`, consistent with the docs' guidance, and is idempotent across repeated evictions.                                                                                                                                                                                                                                                                          | `sqlite-storage` › re-runs the constructor…                                                                      |
| F13 | The `exports` field first appears in Wrangler's config schema in **4.107.0** (published 2026-07-02); 4.106.0 lacks it. `wrangler deploy --dry-run` validated the spike config and produced a 11.95 KiB bundle without uploading.                                                                                                                                                                                                                                 | unpkg schema comparison; local dry run                                                                           |

### Hibernation API vs. standard WebSockets (observed)

| Aspect                                    | Hibernation API (`ctx.acceptWebSocket`)                           | Standard (`ws.accept()` + listeners)                      |
| ----------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- |
| Instance can be torn down while connected | Yes — socket stays open, handlers invoked on a new instance (F6)  | No — instance is pinned; graceful eviction times out (F8) |
| Event delivery                            | Class methods `webSocketMessage/Close/Error`                      | Closures registered on the socket instance                |
| Connection metadata                       | `serializeAttachment` (≤ 16 KiB) + tags, survive re-instantiation | Only in memory                                            |
| Finding connected sockets                 | `ctx.getWebSockets(tag?)`                                         | Must track in an in-memory set                            |
| Auto-response without waking              | Yes (`setWebSocketAutoResponse`)                                  | No                                                        |
| Hard abort / crash                        | Dropped with 1006, no `webSocketClose` (F9)                       | Dropped with 1006                                         |

## Test results

Commands: `npm test` (both Vitest projects), plus `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run build`.

- 4 test files / **33 tests passed** (unit 4, integration 29), exit code 0. The suite takes ~34 s, of which ~30 s is the deliberate standard-socket eviction timeout (F8).
- Flakiness check: three more consecutive full runs, all 33/33 passing. The timing-sensitive assertions (lost updates `< 20`, and the 300 ms "outsider receives nothing" timeout) were stable.
- The log line `uncaught exception … deliberate failure inside webSocketMessage` is expected: it is produced by the F7(b) test.

## What local tests cannot prove

The tests run the real workerd runtime, real SQLite storage and real WebSocket objects — no mocks. They still differ from Cloudflare's network in ways that matter:

1. **Hibernation trigger.** Locally, `evictDurableObject()` forces the teardown. In production the runtime decides when an idle object hibernates; the timing, and the guarantee that a hibernated object is woken on the next message, are not exercised here.
2. **Close auto-reply (F3).** The documented compatibility-date behaviour was not observed locally. Production behaviour is unverified. DurableKit's explicit reply (ADR-0012) is safe in both cases, according to the docs.
3. **Deployments.** Code updates disconnect hibernatable sockets in production; this cannot be reproduced locally. Clients must reconnect — the Phase 4 resume design must assume it.
4. **Network path.** Tests use in-process WebSocket pairs through the Worker `fetch` handler. Only the close-handshake probe used a real TCP connection (`wrangler dev`). Proxies, idle timeouts, TLS and client libraries were not tested.
5. **Exception semantics (F7).** Whether production resets the object after an exception in `webSocketMessage` was not verified.
6. **Limits and scale.** CPU limits, the ~1,000 req/s per-object soft limit, 32 MiB message cap, 32,768 sockets, storage quotas, alarm failover and multi-location latency were not exercised.
7. **Plans and billing.** Free vs. paid plan behaviour and duration billing during hibernation are not observable locally.

### Requires approval: verification on Cloudflare

These items need a real Cloudflare account. They were **not** attempted. Each needs explicit owner approval (deploy plus resource creation; the Free plan supports SQLite-backed Durable Objects):

- Deploy the spike Worker to a non-production account and verify F3 (close auto-reply) in production.
- Observe a real idle hibernation: connect, stay idle past the hibernation window, send a message, confirm a new instance (construction counter) with the attachment restored.
- Observe socket behaviour across a code deployment.
- Confirm F7(b): object state after an exception in `webSocketMessage`.
- Delete the deployed Worker and its Durable Object namespace afterwards (this is a destructive remote operation, so it also needs approval).

## Impact on SDK design

- **Configuration:** document `exports` (Wrangler ≥ 4.107.0) as the default and `migrations` as the alternative. Detect missing SQL at construction and raise an actionable error (ADR-0008).
- **State transitions:** authoritative updates must be synchronous critical sections; async application hooks run before them (ADR-0011). This shapes the Phase 2/3 handler API.
- **Schema:** internal tables are versioned in a table, migrated synchronously in the constructor, `STRICT`, with parameterised SQL (ADR-0011).
- **Connections:** hibernatable sockets only. Versioned and validated attachments hold connection and session identity, and membership is rebuilt from `getWebSockets()` (ADR-0012).
- **Close and cleanup:** always reciprocate close. Never rely on `webSocketClose` for durable cleanup, because abrupt drops skip it; use expiry instead (ADR-0012, Phase 4).
- **Errors:** handlers catch errors and send stable error codes. RPC methods return failures as values instead of throwing (F7).
- **Liveness:** `setWebSocketAutoResponse` can answer heartbeat pings without waking the object. This is a candidate for the Phase 4 keepalive design.
- **Testing toolkit (Phase 5):** `evictDurableObject` / `abortAllDurableObjects` are the primitives for reconnect and recovery tests. The buffered test client in `tests/integration/ws-client.ts` is a starting point; its timed-out waiters must be removed (a bug found and fixed during the spike).
