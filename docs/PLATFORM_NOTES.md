# Cloudflare Platform Notes

Facts from official Cloudflare documentation that shape DurableKit's design. Each section lists its sources. Verified **2026-12-01**. Re-verify before relying on an item in a later phase, because platform behaviour changes with compatibility dates.

## Durable Object class and configuration

Sources: <https://developers.cloudflare.com/durable-objects/api/base/>, <https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/>

- `import { DurableObject } from "cloudflare:workers"`. The constructor is `(ctx: DurableObjectState, env: Env)`. RPC methods are supported (compatibility date ≥ 2024-04-03).
- `ctx.blockConcurrencyWhile(fn)` has a 30 s timeout and resets the object if `fn` throws. It is meant for constructor initialisation. Synchronous SQLite calls need no wrapper.
- The constructor runs again after every eviction or hibernation wake-up. In-memory state is a cache only.
- Class declaration: a new declarative `exports` field (`{ "type": "durable-object", "storage": "sqlite" }`) replaces the `migrations` array (`new_sqlite_classes`). The two are mutually exclusive, and the change is one-way once deployed. See ADR-0008, which is still open.
- The storage backend is immutable per namespace. New KV-backed namespaces are not allowed.

## SQLite storage API

Source: <https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/>

- `ctx.storage.sql.exec(query, ...bindings)` returns a cursor with `toArray()`, `one()`, `raw()`, `next()`, `columnNames`, `rowsRead` and `rowsWritten`. Bindings use `?` placeholders. Always parameterise.
- **Consume cursors before any `await`.** A cursor held across an `await` has no snapshot isolation.
- `exec()` cannot run `BEGIN`/`SAVEPOINT`. Use `ctx.storage.transactionSync(fn)`: `fn` must be synchronous, and throwing rolls back.
- `ctx.storage.sql.databaseSize` is a property, not a method. A synchronous KV API (`ctx.storage.kv`) also exists on SQLite-backed objects.
- Alarms: `setAlarm`, `getAlarm`, `deleteAlarm`. Delivery is at-least-once, retried with backoff. From compatibility date 2026-02-24, `deleteAll()` also deletes the alarm.
- Limits: 100 columns per table, 8 MB per string/BLOB/row, 100 KB per SQL statement, **100 bound parameters per query**. JS numeric precision is 52 bits.

## WebSocket Hibernation API

Sources: <https://developers.cloudflare.com/durable-objects/best-practices/websockets/>, <https://developers.cloudflare.com/durable-objects/api/state/>

- Accept with `ctx.acceptWebSocket(ws, tags?)`. There can be up to 10 tags per socket, each up to 256 characters. **Never** call `ws.accept()` or `addEventListener` on hibernatable sockets.
- Handlers on the class:
  - `webSocketMessage(ws, message: string | ArrayBuffer)`
  - `webSocketClose(ws, code, reason, wasClean)`
  - `webSocketError(ws, error: unknown)`
- Closing a socket:
  - From compatibility date **2026-04-07** (`web_socket_auto_reply_to_close`), the runtime replies to a Close frame before `webSocketClose` runs.
  - On earlier dates, the handler must call `ws.close(code, reason)`, otherwise clients see code 1006.
  - **Phase 1 observation:** no automatic reply was seen locally, even with compatibility date 2026-11-27 or the flag set explicitly. DurableKit always reciprocates (see [PLATFORM_SPIKE.md](PLATFORM_SPIKE.md) F3 and ADR-0012).
- Attachments:
  - `ws.serializeAttachment(value)` and `ws.deserializeAttachment()` store structured-clone data.
  - Each attachment is limited to **16,384 bytes** once serialised.
  - Attachments are lost once the socket closes.
- `ctx.getWebSockets(tag?)` may return sockets in the `CLOSING` state.
- Hibernation-related APIs:
  - `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(req, res))` answers matching messages without waking the object. Each side of the pair is at most 2,048 characters.
  - `ctx.setHibernatableWebSocketEventTimeout(ms)` sets an event timeout of up to 7 days.
  - Alarms, in-flight requests and timers prevent hibernation.
- Limits:
  - 32,768 concurrent WebSockets per object. CPU and memory usually limit capacity first.
  - Inbound messages are limited to 32 MiB. DurableKit's default limit will be far lower.
- A forced code deployment disconnects hibernated sockets. Clients must reconnect, which is why resume semantics exist.

## Platform limits relevant to rooms

Source: <https://developers.cloudflare.com/durable-objects/platform/limits/>

- CPU: 30 s per invocation by default, configurable up to 5 min. Each request or WebSocket message resets the budget.
- Soft limit of about 1,000 requests per second per object. When exceeded, the object returns "overloaded" errors.
- Storage: up to 10 GB per object (Workers Paid). When storage is full, writes fail with `SQLITE_FULL`. Reads and deletes still work.

## Local testing

Source: <https://developers.cloudflare.com/workers/testing/vitest-integration/>

- `@cloudflare/vitest-plugin` provides `cloudflareTest({ wrangler: { configPath } })`, or Miniflare options directly.
- Types: add `"@cloudflare/vitest-plugin/types"` to `compilerOptions.types`.
- Helpers from `cloudflare:test`:
  - `runInDurableObject`
  - `evictDurableObject(stub, { webSockets: "hibernate" | "close" })`
  - `runDurableObjectAlarm`
  - `listDurableObjectIds`
  - `reset()`
- Use `env` and `exports` from `cloudflare:workers`. `SELF` is deprecated.
- Storage is isolated per test file.
