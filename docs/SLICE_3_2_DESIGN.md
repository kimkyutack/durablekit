# Slice 3.2 — State Synchronization (design, awaiting final approval)

- Status: **Revision 3: design approved (D1–D10). Implemented 2026-12-03, awaiting the maintainer's review.** Verified locally (workerd + SQLite under Vitest) only, not on Cloudflare.
  - Revision 2 added §2.2 determinism, §2.5 runtime immutability, §4.5 execution isolation and instrumentation, §8.5 fan-out policy, §6.5 `dk:sync` rate limit, and test-scope corrections in §11.
  - Revision 3 separated the roles of the D9 limits (view-call cap vs. byte budget, size checked after serialization), documented the starvation risk, and defined D10's on-arrival check and bucket lifecycle.
  - No source, test or config file has changed for this slice.
- Date: 2026-12-02 (revision 2 the same day)
- Builds on: [PHASE_3_DESIGN.md §B–C](PHASE_3_DESIGN.md) (ADR-0021 draft), Slice 3.0 (B1/B1b) and Slice 3.1 (idempotency v2).
- Scope: authoritative full-snapshot sync through a per-participant `sync.view`. **Out of scope:** patches/diffs, replay or event logs, client prediction, throttling, session recovery (3.3).

Required conditions from the maintainer, and where each is met:

| #   | Condition                                                    | Where                     |
| --- | ------------------------------------------------------------ | ------------------------- |
| C1  | A different view per participant                             | §2, §3                    |
| C2  | Clients cannot modify the authoritative state                | §3.4                      |
| C3  | Replayed idempotent responses never re-send events           | §4.3                      |
| C4  | Full snapshots only, absolute values; no patch or replay log | §2.4                      |
| C5  | Every sync message carries `stateVersion`                    | §4, §5, §6 (table in §10) |
| C6  | A sync failure never damages the authoritative state         | §9                        |

---

## 1. Current state and `stateVersion` management (what exists today)

| Aspect                | Today (after Slice 3.1)                                                                                                                                                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage               | One row in `_dk_room`: `state TEXT` (JSON) and `state_version INTEGER NOT NULL`. Written only by `RoomStore.writeState(json, version)`.                                                                                                                          |
| Writers               | Only `#mutate` (handler, `onJoin`, `onLeave`), plus `createRoom` (version 0). No protocol message writes state.                                                                                                                                                  |
| Transition            | `transactionSync`: `before` guards → parse `state` into a private draft → hook mutates the draft → `JSON.stringify(draft)` → if the text differs, `version + 1` and `writeState` → `finish` (encode response, write ledger) → commit. Throw anywhere = rollback. |
| Version semantics     | Increments by exactly 1 per commit whose state **JSON text** changed. A transition that changes only participants or the ledger does not bump it.                                                                                                                |
| Where it is exposed   | `RoomInfo.stateVersion` (RPC), handler/validate `ctx.stateVersion`, every success response `stateVersion` (3.1), replays carry the **original** `stateVersion`.                                                                                                  |
| Delivery after commit | Response (sender) → outbox events (`#flush`), synchronously in the same JS turn as the commit, so no other transition can interleave.                                                                                                                            |
| What clients can see  | Only what handlers put in results and events. The SDK never sends raw state.                                                                                                                                                                                     |
| Size                  | No state size limit. The only bound is SQLite's 8 MB per row (Cloudflare DO limits page). A state above that fails at `writeState` and rolls back as `INTERNAL_ERROR`.                                                                                           |

Two facts drive this design:

1. **Commit and flush happen in one synchronous turn.** Anything computed right after commit, before the next `await`, sees exactly the committed state and is sent before any later transition's frames. Per-connection ordering therefore needs no locks.
2. **Nothing about sync can live in memory.** Hibernation and eviction drop memory (ROOM_LIFECYCLE.md), so "what each client last saw" cannot be tracked. Absolute snapshots need no such tracking.

**No schema change is needed for 3.2.** State and version are already stored. The storage schema stays at v2.

---

## 2. `sync.view(state, participant)` API

### 2.1 Shape

```ts
const game = defineRoom<GameState, PlayerData, Env, GameView>({
  initialState: () => ({ board: [], hands: {}, deck: [] }),
  sync: {
    view: (state, participant) => ({
      board: state.board,
      myHand: state.hands[participant.id] ?? [],
      handSizes: Object.fromEntries(
        Object.entries(state.hands).map(([id, hand]) => [id, hand.length]),
      ),
    }),
  },
});
```

```ts
/** Identity passed to `sync.view`: only what is stable for a participant. */
export interface SyncParticipant<Data = unknown> {
  readonly id: string;
  readonly data: DeepReadonly<Data>;
}

export interface SyncOptions<State, Data, View> {
  /**
   * Builds what one participant may see of the authoritative state. Synchronous, pure,
   * JSON-returning. Called after each state-changing commit, once per connected participant;
   * on join (for `dk:welcome`); and on `dk:sync`.
   */
  readonly view: (state: DeepReadonly<State>, participant: SyncParticipant<Data>) => View;
  /** Optional, experimental: cost counters after each fan-out (§4.5). Never receives data. */
  readonly onMetrics?: (metrics: SyncMetrics) => void;
}

// RoomOptions gains:  readonly sync?: SyncOptions<State, Data, View>;
// defineRoom gains a 4th type parameter: View = unknown (inferred when not written out).
```

### 2.2 Contract for `view`: deterministic, pure, synchronous, cheap

**Determinism contract (normative).** For the same `(state, participant.id, participant.data)`, `view` **must always return the same value**, compared by its encoded JSON. The SDK relies on this:

- A snapshot is sent only when `stateVersion` changes.
- `dk:welcome`, `dk:state` and `dk:sync` for the same version and participant must agree.
- A view that breaks the contract can produce **different snapshots for the same `stateVersion`**. A client that applies "newer version wins" would then keep one of them arbitrarily, and two of the same participant's clients could disagree permanently with no version change to correct them. **This is a correctness bug, not a harmless quirk.**

`view` **must not**:

| Forbidden                                   | Examples                                                                          | Why                                                                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Read time                                   | `Date.now()`, `new Date()`, `performance.now()`                                   | Two calls at the same version give different snapshots. Store the time in state from a handler (`ctx.now`) instead. |
| Use non-deterministic values                | `Math.random()`, `crypto.randomUUID()`, `crypto.getRandomValues()`                | Same reason. Generate in a handler and store in state.                                                              |
| Access the network, storage or databases    | `fetch`, `env.*` bindings, `ctx.storage`, KV, D1                                  | Not synchronous, not deterministic. `env` is deliberately not passed.                                               |
| Change anything outside its return value    | writing module-level variables or caches, mutating its inputs, logging secrets    | Views run once per recipient in an unspecified order; side effects make the result depend on order.                 |
| Do asynchronous work                        | `async view`, returning a Promise, scheduling timers or microtasks for its result | The snapshot must be complete when `view` returns.                                                                  |
| Do unbounded or excessive CPU work          | loops over unbounded data, re-sorting the whole state per recipient, cryptography | Views run synchronously and block the whole room (§4.5). Precompute in handlers and store in state.                 |
| Depend on anything except its two arguments | the participant list, other participants' `data`, globals                         | The participant list is not an input; put what the view needs into state (§2.3).                                    |

What the SDK enforces and what it cannot:

| Rule                                                                 | Enforcement                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inputs are only `(state, { id, data })`                              | Enforced: these are the only arguments. `env`, `ctx`, `now` and the participant list are not passed.                                                                                                                                                                                                                                                                                                                        |
| Synchronous                                                          | Enforced: a returned thenable is a view failure (§9), like handlers today.                                                                                                                                                                                                                                                                                                                                                  |
| Inputs are not mutated                                               | Enforced **at runtime** by deep-freezing both `state` and `participant` / `participant.data` (§2.5). `DeepReadonly` is only a compile-time hint and is not relied on.                                                                                                                                                                                                                                                       |
| Returns JSON                                                         | Enforced: `encodeStrictJson` (rejects BigInt, functions, symbols, NaN/Infinity, cycles). `undefined` encodes as `null`.                                                                                                                                                                                                                                                                                                     |
| Bounded output                                                       | Enforced: frame ≤ `MAX_SYNC_FRAME_BYTES`, plus the per-commit fan-out budget (§8.5).                                                                                                                                                                                                                                                                                                                                        |
| Deterministic, no time, randomness, I/O or side effects, bounded CPU | **Not enforceable** in JavaScript without a sandbox: a view can read globals or call `Math.random()`. This is documented as a normative contract (PROTOCOL.md, `SyncOptions` TSDoc, a "View rules" section in the guide). Tests verify that the **SDK** passes identical inputs everywhere (§11, tests 36–37), so any inconsistency can only come from the view. The instrumentation in §4.5 makes expensive views visible. |

Why `SyncParticipant` and not the full `Participant`: `connectionId` and `joinedAt` change or are irrelevant on reconnect. Excluding them keeps the view a function of stable identity only. It also means the participant **list** is not an input. If a view needs to show who is present, that information must live in the state (for example maintained by `onJoin`/`onLeave`), so it bumps the version and triggers a snapshot.

### 2.3 Opt-in

- **Without `sync`:** the Phase 2–3.1 behaviour is unchanged. No `dk:state` is sent, `dk:sync` answers `UNKNOWN_MESSAGE_TYPE`, and `dk:welcome` has no `state` field (it does gain `stateVersion`, §5).
- **With `sync`:** the SDK sends snapshots automatically. Applications can still send their own events.
- Raw state is **never** sent. There is no "sync everything" default, so a forgotten view cannot leak server-only fields (hidden hands, secrets, other players' data).

### 2.4 Full snapshots only (C4)

- Every `dk:state` carries the participant's **entire** view and its `stateVersion`. A client replaces its copy and does not merge.
- No patches, no diffs, no per-connection "last sent" bookkeeping, no event replay log.
- A missed or dropped snapshot is harmless: the next one fully corrects the client, and `dk:sync` fetches one on demand.
- Cost is O(connected participants × view size) per state-changing commit (risk T4). §8.5 bounds it with a hard policy; measuring it is Phase 5.

### 2.5 Runtime immutability of view inputs

TypeScript's `DeepReadonly` disappears at runtime, so the SDK freezes the actual objects:

| Input                          | Copy                                                                                                                                      | Frozen                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `state`                        | Parsed **once per commit** from the committed JSON text, shared by every recipient of that commit                                         | **Deep-frozen** before the first view call                                 |
| `participant` (`{ id, data }`) | Built **per recipient** from that participant's stored `data_json` (a fresh `JSON.parse` per call), so no two views share a `data` object | The wrapper object **and** `data` are **deep-frozen** before the view call |

- **Deep freeze** is iterative (no recursion, like the 3.1 canonicalizer). It freezes every object and array reachable from the root. Inputs come from `JSON.parse`, so there are no getters, prototypes with state, or cycles to worry about.
- **A mutation is a view failure for that participant only.**
  - In strict-mode code, assigning to a frozen property throws `TypeError`. ES modules are always strict, and Workers code is normally written as modules. The error becomes a view failure (§9): that participant gets `dk:sync-error`, and the remaining views run normally.
  - In sloppy-mode code the assignment is silently ignored. The object still does not change, so there is no corruption, but no failure is reported either. Some operations never throw even in strict mode (`Reflect.set` returns `false`).
  - So the guarantee is "inputs do not change", **not** "every mutation attempt throws". Strict mode is the recommended development environment, and no mutation-detection proxy is added.
- **What freezing protects:**
  - The next recipient's view always sees unmodified state, so one view cannot leak data into, or alter, another participant's snapshot.
  - `participant.data` cannot be altered by a view, so it cannot carry data from one call into the next.
  - The authoritative state is never reachable: it is the SQLite text, and views only ever see derived copies.
- **Cost:** one deep freeze of the state per commit (O(state size)), plus one freeze of each `data` (≤ 4 KiB each). It is included in the instrumentation (§4.5).

---

## 3. Per-participant filtering and data isolation

### 3.1 Isolation rules

1. A view frame is computed **for one participant** and sent **only** to that participant's current connection (`_dk_participants.connection_id`, captured inside the transaction as the outbox already does).
2. View frames are never broadcast, cached across participants, stored, logged or passed to `onError`.
3. On failure, `onError` gets the error and `{ phase: "sync", participantId, stateVersion }`, never the view or the state.
4. A replaced connection (Q8) receives nothing for its participant: it is not the current connection.
5. `dk:sync` returns **only the requester's own view**. The client cannot name another participant. The payload must be absent or `null` (§6).
6. A view result for participant A is never reused for B, even when the inputs look identical. Views are computed per recipient. Memoizing by `(version, id)` is possible later but adds nothing to correctness.

### 3.2 What the application is still responsible for

- What the view returns. The SDK cannot know that `state.deck` is secret. Docs will show the "hidden hands" pattern and warn against `view: (s) => s`.
- Application events (`ctx.broadcast`) are **not** filtered by views. Docs will say: put secrets in the state and expose them through views; do not broadcast them.

### 3.3 Leak tests (see §11): scope

`sync.view` filters only the frames the **SDK** builds from state. It does **not** filter application events: `ctx.broadcast` and `ctx.sendTo` send exactly what the handler gives them. The leak tests therefore separate two kinds of frame:

| Frame kind                                                                      | Built by        | Guarantee tested                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK sync frames: `dk:welcome`, `dk:state`, `dk:sync` responses, `dk:sync-error` | SDK + `view`    | **Byte-level:** B's secret marker never appears in any SDK sync frame A receives, across joins, rejoins, transitions, view failures, budget skips and room close.                                                                                                                         |
| Application events and results                                                  | the application | **Not** filtered by `view`. The test fixture's handlers never put secrets into broadcasts, and one test (test 1b) **demonstrates** that a secret broadcast by a handler is delivered as-is. This pins down the documented boundary instead of claiming a guarantee the SDK does not give. |

Application authors stay responsible for events (§3.2). SECURITY.md will say so explicitly.

### 3.4 Clients cannot modify authoritative state (C2)

| Path                                         | Why it cannot write state                                                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `dk:state` sent **by a client**              | `dk:` types are reserved. Only `dk:sync` is a recognised client type. Anything else gets `UNKNOWN_MESSAGE_TYPE`, unchanged.     |
| `dk:sync`                                    | Read-only. It runs no hook and no transaction write. It does not touch the ledger or `stateVersion`. The payload must be empty. |
| Client-sent `stateVersion` or `state` fields | Unknown fields are ignored (protocol rule). No code path reads them.                                                            |
| View output                                  | A one-way copy (JSON text). Nothing flows back. The frozen input is a derived copy, not the stored state.                       |
| Application messages                         | Unchanged: intents only, applied by server handlers on the latest state (ADR-0014).                                             |

---

## 4. Sending `dk:state` after a state change

### 4.1 Frame

```json
{
  "v": 1,
  "kind": "event",
  "type": "dk:state",
  "payload": { "stateVersion": 42, "state": { "board": [], "myHand": ["7♠"] } }
}
```

The field is named `stateVersion`, not `version`, to match responses, `RoomInfo` and `dk:welcome` (C5). This changes the PHASE_3_DESIGN draft, which used `version`.

### 4.2 When it is sent

| Transition                                                                                     | State JSON changed?   | `dk:state` goes to                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Request handler (`idempotent` true or false)                                                   | yes                   | Every connected participant, **including the sender**                                                                                         |
| Request handler                                                                                | no                    | Nobody                                                                                                                                        |
| Join / rejoin (`onJoin`)                                                                       | yes                   | Every other connected participant. The joiner gets the state inside `dk:welcome` (§5), not a separate `dk:state`.                             |
| Join / rejoin                                                                                  | no                    | Nobody else. The joiner still gets `dk:welcome.state`.                                                                                        |
| Leave / stale (`onLeave`)                                                                      | yes                   | The remaining connected participants. The leaver's socket is gone.                                                                            |
| Transition that also calls `ctx.closeRoom`                                                     | yes                   | Every connected participant, **before** the 4410 close, so clients see the final state. The order is: response → `dk:state` → events → close. |
| `closeRoom` RPC                                                                                | (never changes state) | Nobody; sockets close with 4410                                                                                                               |
| Rolled-back transition (any reason)                                                            | —                     | Nobody. Nothing is computed, because the outbox is discarded.                                                                                 |
| Idempotent **replay** / `IDEMPOTENCY_CONFLICT` / `REQUEST_RESULT_UNAVAILABLE` / `RATE_LIMITED` | —                     | Nobody (§4.3)                                                                                                                                 |

Recipients are the participants whose `(participantId, connectionId)` was current **inside** the transaction, the same capture the outbox already uses. A connection replaced during the transition receives nothing.

### 4.3 Replays never re-send (C3)

- A replay is answered from the ledger in the `before` step, without running the handler. It builds no outbox and calls no view, so no events and no `dk:state` are sent. Only the stored response frame (`replayed: true`, **original** `stateVersion`) is sent to the requester.
- Why no fresh snapshot is attached to a replay: if the original response was lost because the connection dropped, the client reconnected and `dk:welcome` already gave it the current state. If it was lost only in the client's own code, the client already received the `dk:state` for that commit on the same connection. Either way the client's snapshot is at least as new as the replayed `stateVersion`.
- Client rule (documented): a response's `stateVersion` says **when** the request was applied. It is not a state. Never roll a snapshot back to it.

### 4.4 Computation point

All of the following happen after `transactionSync` returns (commit), **synchronously**, in the same JS turn, before any `await`:

1. Parse the committed state JSON (`nextJson`, the exact text written to SQLite) **once**, then deep-freeze it.
2. Order the captured recipients deterministically: the **sender first** (if it is a recipient), then the others by `participantId` ascending.
3. For each recipient, in that order: if the fan-out budget is already exhausted, skip without calling `view` (§8.5). Otherwise build and freeze `{ id, data }` → call `view` → `encodeStrictJson` → build the frame → check the frame size, **then** the cumulative budget. On success, queue the frame for that recipient. On failure, follow §9.
4. Send, per §7.

Why views run **after** commit and not inside the transaction (C6): if a view ran inside the transaction, a buggy view for any single participant would roll back every transition. One participant's view bug would freeze the whole room, and an attacker could pick a `data` value that makes a view throw and so block everyone's progress. Running views after commit means a view **failure** can only cost the affected participant its snapshot (§9). The authoritative state, the ledger and the response are already committed.

This isolates **failures**, not **cost**. See §4.5.

The one exception is the joiner's own welcome view (§5.2).

### 4.5 Execution cost, failure isolation and instrumentation

**Views stay synchronous, and that has a cost that running after commit does not remove.** A Durable Object runs one JavaScript event at a time. While the post-commit loop runs N views, nothing else runs in the room:

- other connections' messages and joins;
- `validate` continuations;
- even the remaining recipients' sends.

One slow view delays every participant's snapshot and every queued request. Running after commit protects the state from view **failures**. It does **not** protect other participants from a view's **latency**. This is stated plainly in the docs, and the controls are:

| Concern                               | Control                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| View must stay synchronous            | Kept synchronous. An asynchronous view would let other transitions interleave between commit and snapshot, which breaks the ordering guarantee (§7). A thenable result is a view failure.                                                                                                                                                                                                  |
| One view's exception stops the others | **Each recipient's** view → encode → size check runs in its **own** `try/catch`. A failure records a `dk:sync-error` for that recipient and the loop **continues** with the next one. There is no shared state between iterations other than the frozen inputs.                                                                                                                            |
| `onError` itself throws               | All reporting goes through `#report`, which already wraps `onError` in `try/catch` (it is the existing path for every failure). An `onError` exception is swallowed and cannot interrupt the loop or the sends. A test pins this (test 40).                                                                                                                                                |
| `ws.send()` throws for one recipient  | Every send goes through `#safeSend` (checks `readyState`, then catches). A failed send to one socket does not stop sends to the others or the rest of that recipient's frames. A test pins this with an injected throwing `send` (test 41).                                                                                                                                                |
| Work and bytes per commit             | **View calls** are capped by the participant cap (≤ 100 per commit). **Serialized bytes** are capped by the 8 MiB fan-out budget, which is checked **after** each view is serialized (a frame's size is unknown before that). Neither limit bounds the CPU of an individual view; that is only governed by the documented contract (§2.2) and made visible by `onMetrics` (§8.5).          |
| Hard CPU limit of the platform        | If a commit's fan-out exceeds the Durable Object's CPU limit, the runtime resets the object, which affects **every** participant. The SDK cannot preempt synchronous code, so the only defence is bounded work (§8.5) plus visibility (below). Whether a write committed just before such a reset is durable, and what clients observe, is **not verified** on Cloudflare (risk list §13). |

**Instrumentation point (`sync.onMetrics`, optional, experimental).** After each fan-out (post-commit, welcome, `dk:sync`), the SDK calls the optional hook once with a flat, secret-free record:

```ts
interface SyncMetrics {
  readonly trigger: "commit" | "welcome" | "sync-request";
  readonly stateVersion: number;
  readonly stateBytes: number; // size of the committed state JSON
  readonly recipients: number; // captured recipients (1 for welcome / sync-request)
  readonly viewsComputed: number;
  readonly viewFailures: number;
  readonly skippedByBudget: number; // §8.5
  readonly frameBytesTotal: number; // sum of encoded sync frames built
  readonly frameBytesMax: number;
  readonly elapsedMs: number; // see the caveat below
}
```

- It is called **after** all frames are sent, so it can never delay or reorder them. It is wrapped in `try/catch`, and its exceptions are reported through `#report` (itself guarded).
- It receives counts and sizes only: no state, no views, no participant ids.
- **Caveat on `elapsedMs`:** Workers deliberately freeze the clock during synchronous execution (`Date.now()` / `performance.now()` advance only on I/O). In production `elapsedMs` will likely read 0 for a purely synchronous fan-out. **Byte counts and counts are the reliable cost signal.** Whether the local runtime (workerd under the Vitest pool) advances the clock is to be checked during implementation, and `elapsedMs` will not be documented as a CPU measurement either way. Real CPU is measured in Phase 5 (Cloudflare analytics / tail workers, with approval).
- Without the hook, the SDK reports to `onError` only when the budget is hit (§8.5) or a view fails. It never logs per commit.

---

## 5. `dk:welcome` for new and returning participants

### 5.1 Payload

```json
{
  "v": 1,
  "kind": "event",
  "type": "dk:welcome",
  "payload": {
    "protocolVersion": 1,
    "roomId": "lobby-42",
    "participantId": "user-123",
    "connectionId": "5b0f…",
    "rejoin": false,
    "stateVersion": 7,
    "state": { "board": [], "myHand": [] }
  }
}
```

- `stateVersion` is **always** present, with or without `sync` (additive, C5). It is the version **after** the join committed, including any `onJoin` change.
- `state` is present only when `sync` is configured. It is the joiner's view of that same version.
- New join and rejoin (`rejoin: true`, same participant on a new connection) are handled identically. A rejoin always gets a fresh full snapshot, which is how a reconnecting client resynchronises. There is no "resume from version N".

### 5.2 Joiner's view is computed inside the join transaction

Today the welcome frame is built **before** `onJoin` runs. In 3.2 it moves into the join transaction's `finish` step, after the state write, using the committed `nextJson`:

- If the joiner's view **fails** (throws, is not JSON, or is too large), the **join rolls back**: no participant row, no `onJoin` state change, no events. A rejoin keeps the previous connection as current. The socket closes with **4500 `INTERNAL_ERROR`**, and `onError` gets `phase: "sync"`.
- Why rolling back is right here but not in §4.4:
  - A joiner whose initial snapshot cannot be built would be admitted into a room it cannot display.
  - Rolling back affects only the joiner. No other participant's progress depends on this transaction succeeding.
  - Nothing about the joiner persists, so the next attempt runs cleanly.
- The other participants' `dk:state` frames for this join are computed after commit, per §4.4.

### 5.3 Order for the joiner

`dk:welcome` (with state) → events queued by `onJoin` for the joiner. The welcome is always the first frame on a new connection, unchanged from today. Before that, a replaced connection is closed with 4001.

---

## 6. Client `dk:sync` request and response

### 6.1 Request

```json
{ "v": 1, "type": "dk:sync", "id": "c0ffee…" }
```

- The payload must be absent or `null`. Anything else gets `INVALID_MESSAGE`. This keeps room for future options such as `{ ifNewerThan }` without changing meaning.
- `dk:sync` is the **only** client-sendable `dk:` type. `onMessage("dk:…")` stays forbidden for applications.

### 6.2 Response

```json
{
  "v": 1,
  "kind": "response",
  "id": "c0ffee…",
  "ok": true,
  "result": { "stateVersion": 42, "state": { "board": [], "myHand": ["7♠"] } },
  "stateVersion": 42
}
```

Both `stateVersion` fields are the version read. The duplication is intentional: `result` is self-contained, and the top-level field is still "every success response has `stateVersion`".

### 6.3 Processing

**On arrival** (in `webSocketMessage`, synchronously, before the request is queued):

1. Existing frame checks are unchanged: storage available, connection attachment, text frame, size, envelope parse.
2. If `type` is `dk:sync` **and** `sync` is configured, take one token from the participant's bucket (§6.5). Both checks use only in-memory data (the room definition and the bucket map).
   - **No token** → answer `RATE_LIMITED` immediately and **do not queue** the request. Nothing touches SQLite, the view, the ledger or the in-flight map.
   - **Token taken** → queue it like any other request.

**In the per-connection FIFO queue** (unchanged pipeline position):

3. Its snapshot reflects every earlier request from this connection that committed.
4. `#checkActive`: the room exists and is open, and this is the participant's current connection (Q8). Otherwise `ROOM_NOT_FOUND` / `ROOM_CLOSED` / `FORBIDDEN`. The token is **not** refunded.
5. `sync` not configured → `UNKNOWN_MESSAGE_TYPE` with the message "State sync is not enabled for this room." (Such a request never touched a bucket, step 2.)
6. Read `state` and `stateVersion` from SQLite **synchronously**, compute the requester's view, encode it and check its size. Nothing is written, and no transaction is needed (one point read).
7. On view failure → `INTERNAL_ERROR` response (generic message), and `onError` with `phase: "sync"`.

### 6.4 Not idempotent, no ledger

- `dk:sync` does not claim the in-flight map, compute a fingerprint, read or write `_dk_requests`, or count toward the 256 / 4,096 limits.
- Reusing a request id that was used by a ledgered request does **not** conflict: `dk:sync` never consults the ledger, so its id is only for correlating the response. Re-sending the same `dk:sync` id returns the **current** snapshot, which is correct for a read.
- It sends no `dk:state` and no events.

### 6.5 Interim rate limit (until Phase 4)

Each `dk:sync` costs a state read, a JSON parse, a deep freeze and one view. Without a bound, a client could loop `dk:sync` to burn the room's CPU, and every other participant waits while it runs (§4.5). 3.2 therefore adds a **per-participant token bucket** (approved as D10):

| Parameter      | Value                                                                                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Key            | `participantId`, never `connectionId`                                                                                                                                                                                         |
| Capacity       | **3**                                                                                                                                                                                                                         |
| Initial tokens | **3** (a new bucket starts full)                                                                                                                                                                                              |
| Refill         | **1 token per 1,000 ms**, continuous: `tokens = min(3, tokens + (now − updatedAt) / 1000)`                                                                                                                                    |
| Cost           | **1 token** per `dk:sync` request                                                                                                                                                                                             |
| Exceeded       | `RATE_LIMITED` (existing code, 429), `details: { reason: "sync-rate-limited", retryAfterMs }` where `retryAfterMs = ceil((1 − tokens) × 1000)`                                                                                |
| Configuration  | Internal constants `SYNC_RATE_CAPACITY = 3`, `SYNC_RATE_REFILL_MS = 1000`. Not exported and not an option: Phase 4's general rate limiter replaces them, and exposing them now would create public API we would have to keep. |

#### When the check happens: on arrival, before queueing

The check runs in `webSocketMessage`, **synchronously, before the request enters the per-connection FIFO queue** (§6.3 step 2).

- **The queue cannot grow without bound from `dk:sync`.** A rejected request is answered at once and never queued. The number of queued `dk:sync` requests a participant can create is at most 3 plus 1 per elapsed second, whatever rate it sends. If the check ran inside the queue instead, a flood would still allocate one queue link per frame and serialize behind slow `validate` work. The rejections would be cheap, but the queue itself would grow without bound.
- **A failed check touches nothing durable or expensive.** It uses only the in-memory definition (`sync` configured?) and the in-memory bucket map. No SQLite read, no `#checkActive`, no view, no ledger, no in-flight claim, no fingerprint. A test proves this by spying on the store, like the 3.1 R2 fault-injection test (§11 test 49).
- **Consistency with the existing FIFO rule.** Responses to accepted requests keep FIFO order. A `RATE_LIMITED` reply for `dk:sync` can arrive **before** the responses to earlier requests still queued on the same connection.
  - This matches the existing behaviour (implemented today, not yet spelled out in PROTOCOL.md) for envelope errors (`INVALID_MESSAGE`, `UNSUPPORTED_PROTOCOL_VERSION`), which are also answered on arrival without being queued.
  - Responses are correlated by `id`, so clients are unaffected.
  - PROTOCOL.md's ordering section will name both cases explicitly: "requests rejected on arrival are answered immediately".
- **Not counted:** `dk:sync` when `sync` is not configured (it becomes `UNKNOWN_MESSAGE_TYPE` in the queue, as today), welcome frames and post-commit `dk:state` (server-initiated, bounded by commits and D9).

#### Connection replacement and independence

- **Keyed by participant, so replacement does not reset it.** When a participant reconnects (rejoin, 4001 to the old socket), the new connection uses the **same** bucket. Reconnecting is not a way around the limit while the object stays in memory.
- **Leaving does not reset it either.** Buckets are **not** deleted on leave. An entry whose refilled value would be back at capacity is equivalent to no entry, so entries are pruned lazily: when the map exceeds 256 entries, a sweep removes every entry that has refilled to 3. Dropping a full bucket can never grant extra tokens, so pruning is invisible. Memory stays bounded by recently active participants.
- **Participants are independent.** Each participant has its own entry. One participant exhausting its bucket has no effect on another's.
- **A replaced connection's late frames:**
  - Frames already in flight from the old connection are checked against the same participant bucket on arrival. They may spend tokens, then fail `FORBIDDEN` in the queue at `#checkActive` (Q8 is unchanged), with no refund.
  - This is bounded by the same bucket and only affects that participant's own allowance.
  - Charging before `#checkActive` is deliberate: it keeps a rejected check free of SQLite.

#### Clock

- The clock is read as `Date.now()` once per `webSocketMessage` event.
- Workers advance the clock between events (on I/O) but not within synchronous execution, so refill works across messages.
- **How this behaves in production is not verified.**
- The tests use real waits with the 3.1 timing-test margins.

#### Limits of an in-memory bucket (documented)

- **Eviction, hibernation or reset clears every bucket.** After the object restarts, all participants start full again (3 tokens).
  - The effect is bounded: a bucket refills to full after 3 s of inactivity anyway. A reset therefore grants extra tokens only to a participant that was actively draining its bucket in the 3 s before the reset.
  - The SDK cannot force or prevent eviction. Crashes and deploys are not attacker-controlled through `dk:sync`, but this is **not verified** on Cloudflare.
- **The limit is per participant, not per room.** Up to 100 participants (D9) × 1/s means at most about 100 `dk:sync` views per second per room in steady state, plus initial bursts of 3 each.
- **Phase 4 replaces it** with the general, configurable rate limiter covering all message types. Until then, other message types still have no rate limit and their queue is still unbounded (pre-existing; T9).

---

## 7. Order guarantee: response → snapshot → events

Required order (resolves open question Q6 as response first). For **one committed transition**, each connection receives:

| Connection                        | Frames, in order                                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Sender                            | 1. response `{ ok: true, result, stateVersion: N }` → 2. `dk:state { stateVersion: N }` → 3. events for it |
| Every other connected participant | 1. `dk:state { stateVersion: N }` → 2. events for it                                                       |
| Joiner (join transition)          | 1. `dk:welcome { stateVersion: N, state }` → 2. events for it                                              |

How it is guaranteed:

- **Within one transition:** `#flush` becomes recipient-major. For each recipient socket it sends that recipient's `dk:state` first, then that recipient's events in the order the handler queued them. The response is sent before `#flush`, as today. WebSocket preserves order per connection, and ordering across different connections has no meaning.
- **Across transitions:** commit → views → send runs with no `await`, so transition N+1 cannot commit until N's frames are queued. Each connection therefore sees its **sync-status frames** (`dk:state` **or** `dk:sync-error`, exactly one per state-changing commit) with strictly increasing `stateVersion`.
- **`dk:sync` responses** read whatever is committed when they are processed, so their version is ≥ every snapshot already sent on that connection, and every later `dk:state` is greater. The client rule is simply: apply a snapshot only if `stateVersion` > last applied (≥ for `dk:sync` and welcome).
- **Room close in the same transition:** response → `dk:state` (or `dk:sync-error`) → events → close 4410.
- **View failure or budget skip for one recipient (§9, §8.5):** that recipient gets `dk:sync-error` **in the `dk:state` slot**, then its events. The order is otherwise unchanged.

### 7.3 What "no gaps" means

For every state-changing commit with version N, every recipient captured in that transaction receives **exactly one** sync-status frame for N, in the `dk:state` slot:

- `dk:state { stateVersion: N, state }` when its view succeeded; or
- `dk:sync-error { stateVersion: N, … }` when its view failed or was skipped by the budget.

So on one connection the sequence of sync-status versions is gap-free and strictly increasing, **but not every version carries a snapshot**. Tests check the version sequence over **both** frame types, and check snapshots only where the view is expected to succeed. A connection that is replaced or closed mid-sequence simply stops receiving; gaps are only checked while it stays current.

Client contract (PROTOCOL.md):

- The authoritative state is the latest snapshot by `stateVersion`.
- Events are notifications ("sword claimed!"), not a source of truth.
- Because the response arrives before its snapshot, UI code that reacts to the response must not assume the local state already reflects it. It should wait for `dk:state` with version ≥ the response's `stateVersion`. This is the trade-off of response-first; the alternative (snapshot first) was rejected by the maintainer's required order.

---

## 8. Large state and WebSocket size limits

### 8.1 Platform facts (Cloudflare docs, read 2026-12-02)

| Limit                              | Value                                                                                  | Source                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------- |
| SQLite string/BLOB/row             | 8 MB                                                                                   | Durable Objects › Platform › Limits      |
| WebSocket message received by a DO | 32 MiB                                                                                 | same page ("only for received messages") |
| WebSocket message **sent** by a DO | **Not documented** (also not on the Workers limits or WebSockets best-practices pages) | —                                        |
| `ws.send` buffering / backpressure | **Not documented**                                                                     | —                                        |

The SDK must therefore bound outbound frames itself. Production behaviour for large outbound frames is **not verified** (T6).

### 8.2 Limits

| Limit                                                                      | Default   | Configurable                                      | Enforced                                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------- | --------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxStateBytes`: stored state JSON (UTF-8)                                 | **1 MiB** | 1 KiB – 4 MiB                                     | Inside the transaction, before `writeState`. Larger → **rollback**, `INTERNAL_ERROR` to the sender, `onError` (phase of the hook). The authoritative state is untouched. Applies to handler, `onJoin`, `onLeave` and `initialState` (`createRoom` → `INTERNAL_ERROR`). |
| `MAX_SYNC_FRAME_BYTES`: one encoded `dk:state`, welcome or `dk:sync` frame | **1 MiB** | No (constant, same as `MAX_RESPONSE_FRAME_BYTES`) | After the view; larger = view failure (§9)                                                                                                                                                                                                                             |
| Inbound frame (`maxMessageBytes`)                                          | 16 KiB    | unchanged                                         | unchanged                                                                                                                                                                                                                                                              |

Why 1 MiB / 4 MiB:

- It stays far below SQLite's 8 MB row limit, which today would surface only as an opaque storage error.
- Every commit parses and stringifies the whole state (T5), and every sync parses it again. At 4 MiB that is already tens of milliseconds of CPU per message.
- A larger cap would invite designs that snapshot sync handles badly. The guidance is to keep large, rarely changing data in application tables, not in state.

### 8.3 Leave or bypass rules

- `onLeave` on a stale or disconnected participant that would exceed `maxStateBytes` is handled like any `onLeave` failure today: reported, and the participant is **still removed** (existing `#leave` fallback).
- **Existing rooms whose stored state already exceeds a new `maxStateBytes`:** `dk:sync` and welcome still work if the view fits. Any transition that leaves the state above the limit rolls back until the application shrinks it. Today no such data exists outside tests, and this is documented in the upgrade notes.

### 8.4 Cost guidance (docs)

- Per state-changing commit the SDK runs 1 parse + 1 deep-freeze + N × (data parse + freeze + view + stringify), where N = connected participants.
- Without a policy the theoretical worst case would be 1,000 × 1 MiB ≈ 1 GiB of outbound frames per commit. §8.5 removes that case by policy instead of leaving it to documentation.
- Docs will say:
  - keep views small;
  - do not put per-tick data (cursor positions) in synced state; send it as `idempotent: false` messages plus events.
- Measuring real CPU and bandwidth is Phase 5 (T4). Throttling, patches and memoization are deferred until there is data.

### 8.5 Fan-out policy (decided; all three measures apply)

All three options in the review are adopted. Each limit has **one** job, and none of them is claimed to do another's job:

| Limit                                | What it bounds                                                        | What it does **not** bound                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) ≤ 100 participants in sync rooms | The **number of `view` calls** per commit (at most 100)               | The CPU of any single view call                                                                                                                |
| (b) 8 MiB fan-out budget             | The **cumulative size of serialized snapshot frames** sent per commit | View CPU. A frame's size is only known **after** its view has run and been serialized, so the budget cannot predict or cap the cost of a view. |
| `MAX_SYNC_FRAME_BYTES` (1 MiB)       | The size of one serialized frame                                      | View CPU, for the same reason                                                                                                                  |
| (none: documented contract, §2.2)    | The CPU of one view call                                              | The SDK cannot preempt synchronous code; per-view CPU is bounded only by the "no excessive CPU" rule and made visible by `onMetrics`           |

**(a) Participant cap for sync-enabled rooms (until platform validation).**

- When `sync` is configured, `maxParticipants` defaults to 16 (unchanged) and its maximum is **100**, not 1,000.
- `defineRoom` throws `TypeError` if a sync room asks for more.
- Rooms without `sync` keep the 1,000 maximum.
- Role: an **upper bound on view calls per commit**: N ≤ 100. Total CPU per commit is at most 100 × (the cost of one view), and the SDK does not control that cost.
- This is also the "limit the supported scale until verified" measure. It is relaxed only with Phase 5 load-test data from a real environment, which needs approval.

**(b) Per-commit fan-out byte budget, `MAX_SYNC_FANOUT_BYTES = 8 MiB`** (internal constant).

Role: a hard ceiling on the **cumulative bytes of serialized `dk:state` frames** one commit sends. The algorithm, per commit:

1. Order the captured recipients: **the sender first** (when it is a recipient), then the rest by **`participantId` ascending** (JavaScript string comparison, i.e. UTF-16 code units). The order is fixed and does not rotate.
2. `used = 0`, `exhausted = false`.
3. For each recipient in that order:
   - If `exhausted`: **do not call `view`**. The recipient gets `dk:sync-error { stateVersion, code: "INTERNAL_ERROR", reason: "fanout-budget" }`.
   - Otherwise call `view` → serialize → build the frame. Its size is known only now.
     - If the view failed → `dk:sync-error` (`view-failed`, §9). No bytes are counted. The loop continues.
     - If `used + frameBytes ≤ 8 MiB` → queue the frame, `used += frameBytes`.
     - Otherwise → **discard this frame**, send `dk:sync-error` (`fanout-budget`) to this recipient, and set `exhausted = true`. From here on no view is called for anyone else in this commit.
4. The total sent therefore never exceeds 8 MiB. The view whose frame overflowed has already used its CPU; that one call is the only wasted work.

Further rules:

- **The commit is never rolled back.** The budget is applied after `transactionSync` has returned. State, ledger, response and `stateVersion` are already durable. Only snapshot delivery is affected. Skipped clients learn exactly which version they missed and may call `dk:sync` (subject to §6.5).
- **Events are not affected.** Budget-skipped recipients still get their application events, in the normal slot after `dk:sync-error` (§7).
- One `onError` report per commit that hits the budget (`phase: "sync"`, `stateVersion`, with counts in the message), never one per recipient.
- Typical numbers:
  - 100 participants × 80 KiB views fit;
  - 16 participants × 512 KiB fit;
  - 100 × 1 MiB do not: 8 frames fit, the 9th is computed and discarded, and the remaining 91 get `dk:sync-error` without their views being called.

**Starvation risk of the fixed order (accepted, documented).**

- Because the order never rotates, if views are consistently large enough to exhaust the budget, **the same participants, those with the highest `participantId`s, miss the snapshot on every commit**. They depend entirely on `dk:sync`, which §6.5 limits to about 1 per second.
- The fixed order was chosen on purpose: it is deterministic and testable, and the sender always sees the result of its own action.
- It is not fair. Mitigations in 3.2:
  - The skip is visible to the client (`dk:sync-error`) and to the operator (`onError`, `onMetrics.skippedByBudget`).
  - The docs state that a room which regularly hits the budget is outside the supported scale (c).
- Fairer orderings (for example rotating the start by `stateVersion`) are deferred to Phase 5, once there is data. The risk is listed in §13.

**(c) Documented supported scale for 3.2.**

| Supported in 3.2                                       | Not supported until Phase 5 verification                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Sync rooms with ≤ 100 participants                     | Sync rooms > 100 participants                                                       |
| Views that keep total fan-out ≤ 8 MiB per commit       | Large views × many participants (use small views, or events, or application tables) |
| State ≤ `maxStateBytes` (1 MiB default, 4 MiB maximum) | Larger states                                                                       |

Interaction with the welcome and `dk:sync`:

- Each is a single frame for one participant, bounded by `MAX_SYNC_FRAME_BYTES` (1 MiB) and by §6.5 for `dk:sync`. They do not use the fan-out budget.
- A joiner admitted while others are being budget-skipped still gets its full welcome (it is a different event).

---

## 9. Serialization failures and `view` exceptions (C6)

### 9.1 Failure kinds

1. `view` throws (including a mutation of frozen `state` or `participant.data`, a `TypeError`, or a `RoomError`; a `RoomError` gets no special meaning here).
2. `view` returns a thenable.
3. `encodeStrictJson` rejects the result (BigInt, function, symbol, non-finite number, cycle).
4. The encoded frame is larger than `MAX_SYNC_FRAME_BYTES`.

### 9.2 Handling by context

| Context                                                                 | Authoritative state                                           | Affected client gets                                                                                                      | Others                                 | `onError`                           |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------- |
| After a committed transition (§4.4), recipient P fails                  | **Committed, unchanged**; the response is already sent        | `dk:sync-error { stateVersion: N, code: "INTERNAL_ERROR", reason: "view-failed" }` instead of `dk:state`, then P's events | Unaffected                             | `phase: "sync"`, `participantId: P` |
| After a committed transition, P is skipped by the fan-out budget (§8.5) | **Committed, unchanged**                                      | `dk:sync-error { stateVersion: N, code: "INTERNAL_ERROR", reason: "fanout-budget" }`, then P's events                     | Recipients earlier in order unaffected | once per commit, `phase: "sync"`    |
| Joiner's welcome view (§5.2)                                            | **Join rolled back**, so no change                            | Close **4500 `INTERNAL_ERROR`** (error frame first, as for any rejected join)                                             | No `dk:state`, no events               | `phase: "sync"`                     |
| `dk:sync` request                                                       | Read-only, so no change                                       | Error response `INTERNAL_ERROR`                                                                                           | —                                      | `phase: "sync"`                     |
| State itself not JSON / larger than `maxStateBytes`                     | **Rolled back** (inside the transaction, before `writeState`) | The sender gets `INTERNAL_ERROR` (or a join is rejected with 4500)                                                        | Nothing sent                           | phase of the hook                   |

Why a `dk:sync-error` event (new, additive) and not silence or a disconnect:

- **Silence** leaves P unaware that its view is stale until the next successful snapshot. With a persistent view bug, that may never come.
- **Closing P's socket** makes a client loop of reconnect → welcome fails → reconnect, and turns a view bug into a disconnect storm.
- **`dk:sync-error`** tells the client exactly which version it is missing, so it can show a "out of sync" state or call `dk:sync` later. The payload never includes the error text or any state (§3.1). The code is always `INTERNAL_ERROR`: a view failure is a server bug, not a client mistake.
  - Payload: `{ stateVersion, code: "INTERNAL_ERROR", reason: "view-failed" | "fanout-budget" }`.
  - `reason` is a closed set; clients must tolerate unknown future values.

**No partial frames:** each recipient's frame is fully built (view → encode → size check) before anything is sent to that recipient. Recipients are independent, so failing for P does not stop Q's snapshot.

**Failure isolation in the loop (§4.5):**

- Each recipient has its own `try/catch`.
- `onError` is called through the guarded `#report`.
- Sends go through `#safeSend`.
- None of a view exception, an `onError` exception or a `send` exception can stop the remaining recipients' snapshots or events.

**The response is unaffected:** the sender's response was built and the ledger written inside the transaction (Slice 3.0/3.1). A sender whose own view fails still receives a normal success response, followed by `dk:sync-error`.

**Idempotency is unaffected:** a replayed response still does not re-send state (§4.3). After a sync failure the client should use `dk:sync`, not a retry, to get state.

---

## 10. Compatibility with the Phase 1–3.1 API

Every `stateVersion`-bearing message, for C5:

| Message                         | `stateVersion`                                        |
| ------------------------------- | ----------------------------------------------------- |
| Success response (incl. replay) | yes (since 3.1; a replay carries the original)        |
| `dk:state`                      | `payload.stateVersion`                                |
| `dk:welcome`                    | `payload.stateVersion` (always) + `state` (with sync) |
| `dk:sync` response              | `result.stateVersion` + top-level `stateVersion`      |
| `dk:sync-error`                 | `payload.stateVersion`                                |

Changes and their kind:

| Change                                                                                               | Kind                                                                                                                   | Needs approval   |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `RoomOptions.sync`, `SyncOptions`, `SyncParticipant` types                                           | additive                                                                                                               | yes (public API) |
| `sync.onMetrics` + `SyncMetrics` type (experimental)                                                 | additive                                                                                                               | yes              |
| Sync rooms: `maxParticipants` maximum 100 (§8.5)                                                     | additive restriction on a new option combination; no existing room uses `sync`                                         | yes              |
| `RATE_LIMITED` gains `details.reason: "sync-rate-limited"` (§6.5)                                    | additive (existing code, new reason)                                                                                   | yes              |
| `defineRoom` 4th type parameter `View = unknown`                                                     | additive; existing 1–3 explicit type arguments still compile                                                           | yes              |
| `RoomOptions.maxStateBytes` (default 1 MiB)                                                          | additive option, **behavioural change**: states between 1 MiB and 8 MB that used to commit now roll back. Pre-release. | yes              |
| `ErrorInfo.phase` gains `"sync"`; `ErrorInfo.stateVersion?`                                          | additive to a union (an exhaustive `switch` in application code would need a new case; acceptable pre-release)         | yes              |
| Protocol: `dk:state`, `dk:sync-error` events; `dk:sync` request; `dk:welcome.stateVersion` / `state` | additive within protocol v1 (the `dk:` namespace is reserved; clients must ignore unknown `dk:` events and fields)     | yes              |
| `dk:sync` changes from `UNKNOWN_MESSAGE_TYPE` to handled when `sync` is configured                   | additive (same error without `sync`)                                                                                   | —                |
| `MAX_SYNC_FRAME_BYTES` export from `durablekit/protocol`                                             | additive                                                                                                               | —                |
| Storage schema                                                                                       | **no change** (stays v2)                                                                                               | —                |
| Error codes                                                                                          | **no new code**: reuses `INTERNAL_ERROR`, `INVALID_MESSAGE`, `UNKNOWN_MESSAGE_TYPE`, `FORBIDDEN`, `ROOM_CLOSED`        | —                |
| Rooms without `sync`                                                                                 | Only visible difference: `dk:welcome` gains `stateVersion`, and `maxStateBytes` now applies                            | —                |

Kept unchanged and re-tested:

- B1: the response is encoded in the transaction.
- B1b: FIFO links are isolated, and there is a top-level guard.
- Q8: a replaced connection is inactive immediately.
- 3.1:
  - claims are made inside the queue;
  - waiters re-check after the original settles;
  - Option B limits apply;
  - `idempotent: false` works;
  - replays send no events.
- Capacity is race-free.
- Close always gets a reply.
- Reconciliation still runs.

---

## 11. Tests and expected changes

### 11.1 Tests (new file `tests/room/sync.test.ts` unless noted)

**Views and isolation**

1. Each participant's `dk:state` contains only its own hidden hand. Byte-level: B's secret marker never appears in any **SDK sync frame** A receives (`dk:welcome`, `dk:state`, `dk:sync` responses, `dk:sync-error`) over a whole scenario (join, rejoin, transitions, view failure, budget skip, leave, close). Application events are excluded from this assertion by design (§3.3).
   1b. Boundary demonstration: a fixture handler that `broadcast`s B's secret **does** deliver it to A unchanged. This documents that `view` does not filter application events; it is not a leak in the SDK.
2. `dk:welcome.state` is the joiner's own view, and the existing participants never see it.
3. A view receives a frozen state: a view that mutates it produces `dk:sync-error`, and the **next** recipient's view still sees the unmodified state (no cross-recipient contamination).
4. `view` gets `{ id, data }` only (no `connectionId`).
5. No `sync` configured: no `dk:state` ever sent; `dk:sync` → `UNKNOWN_MESSAGE_TYPE`; welcome has `stateVersion` and no `state`.

**When `dk:state` is sent**

6. A state-changing request → every connected participant, including the sender, gets exactly one `dk:state` with `stateVersion` = response `stateVersion`.
7. A request that does not change state → no `dk:state`, and `stateVersion` is unchanged.
8. `onJoin` that changes state → others get `dk:state`; the joiner gets only the welcome.
9. `onLeave` that changes state → the remaining participants get `dk:state`.
10. A rolled-back handler (throws / result unencodable / `maxStateBytes` exceeded) → no `dk:state`, no events, and the stored state and version are unchanged.
11. `ctx.closeRoom` in a state-changing handler → response → `dk:state` → events → 4410.

**Order**

12. Sender order: response → `dk:state` → events. Other participants: `dk:state` → events.
13. 20 concurrent requests from 3 connections → on every connection that stays current, the **sync-status frames** (`dk:state` and `dk:sync-error` together) have strictly increasing `stateVersion`, exactly one per state-changing commit (no gaps, no duplicates), and the last one equals the final `RoomInfo.stateVersion`. Variant 13b: the same run with a view that fails for one participant on odd versions → that participant's sequence alternates `dk:state` / `dk:sync-error` and is still gap-free; the others see only `dk:state`.
14. Slow async `validate` on connection A while B commits → A's frames are still in commit order.

**Idempotency interaction (C3)**

15. Replay of a state-changing request → only the replayed response (original `stateVersion`). No `dk:state`, no events on any connection.
16. Lost response → reconnect → `dk:welcome.state` already reflects the applied request → retry replays without re-sending state.
17. `IDEMPOTENCY_CONFLICT`, `REQUEST_RESULT_UNAVAILABLE` and `RATE_LIMITED` paths send no `dk:state`.
18. `idempotent: false` duplicate re-executes and does send `dk:state` (it is a new commit).

**Welcome and rejoin**

19. Rejoin → the old connection gets 4001 and no further frames. The new connection's welcome has `rejoin: true` and the current state and version.
20. Rejoin during another participant's in-flight transition → the welcome version ≤ the later `dk:state` versions; never older afterwards.
21. Joiner view throws → join rolled back (no row, no `onJoin` state change, others get nothing), close 4500, `onError` phase `sync`. On a rejoin, the previous connection stays current.

**`dk:sync`**

22. Returns `{ stateVersion, state }` for the requester's own view, with a matching top-level `stateVersion`.
23. A non-null payload → `INVALID_MESSAGE`.
24. Queued behind the same connection's earlier request → reflects that request's commit.
25. From a replaced connection → `FORBIDDEN`. In a closed room → `ROOM_CLOSED`.
26. Reusing a ledgered request id → no conflict; the current snapshot is returned. The ledger row count is unchanged.
27. Does not count toward the 4,096 limit (seed to the limit, `dk:sync` still works).
28. View failure → `INTERNAL_ERROR` response, and the state is unchanged.

**Failures and size (C6)**

29. A view that throws for one participant only → that participant gets `dk:sync-error { stateVersion }` and its events; others get normal `dk:state`; the sender's response is normal; the stored state is committed.
30. View returns a BigInt, a cycle, or a thenable → handled as 29.
31. View frame > 1 MiB → handled as 29. Just under 1 MiB → delivered (boundary).
32. State > `maxStateBytes` from a handler → rollback, `INTERNAL_ERROR`, nothing sent; exactly at the limit → commits (boundary). Also covered from `onJoin` (join rejected), `onLeave` (participant still removed) and `initialState` (`createRoom` fails).
33. `defineRoom` validation: `sync.view` must be a function; `maxStateBytes` must be within range.

**Determinism and runtime immutability (revision 2)**

36. SDK input consistency: for one participant at one version, `dk:welcome.state`, `dk:state.state` and the `dk:sync` `result.state` are **byte-identical** when the view is deterministic (fixture view). This proves the SDK passes identical inputs on all three paths.
37. Determinism contract is documented, not enforced: a fixture view that embeds a call counter (a deliberate violation) produces **different** bytes for the same `stateVersion` across `dk:state` and `dk:sync`. This pins the documented consequence (§2.2), and asserts the SDK neither caches nor "fixes" the output.
38. `participant.data` is frozen at runtime: a view that assigns to `participant.data.x` (and to a nested `participant.data.profile.name`) → `dk:sync-error` (`view-failed`) for that participant only. The **next** recipient's view, and the **same** participant's next view, see the original `data`. The stored `data_json` is unchanged.
39. `state` freeze covers nested objects and arrays (`push` on a nested array, `delete` of a nested key) → view failure; the next recipient sees the unmodified state; the stored state and version are unchanged.

**Execution isolation (revision 2)**

40. `onError` that throws: with a view failing for participant B and an `onError` that throws, A and C (before and after B in order) still receive `dk:state` and their events; B receives `dk:sync-error` and its events.
41. `ws.send()` failure: inside `runInDurableObject`, replace `send` on one server-side socket with a function that throws (the same fault-injection technique as the 3.1 R2 test). After a state-changing commit, every other participant still receives its response / `dk:state` / events, and the failing recipient's later frames are attempted, not skipped by a shared exception.
42. Exception in one view does not stop later views: a view that throws for the **first** recipient in order (the sender) → all later recipients get `dk:state`.
43. `onMetrics` receives correct counts (`recipients`, `viewsComputed`, `viewFailures`, `skippedByBudget`, `frameBytesTotal`, `frameBytesMax`) for commit, welcome and `dk:sync` triggers. A throwing `onMetrics` does not affect delivery. The metrics contain no participant ids or state.

**Fan-out policy and `dk:sync` rate limit (revision 2)**

44. `defineRoom` with `sync` and `maxParticipants: 101` → `TypeError`; `100` → accepted; without `sync`, `1000` → accepted.
45. Fan-out budget, with views sized so that the 9th frame in order would overflow 8 MiB:
    - frames 1–8 are delivered as `dk:state`;
    - the 9th view **is called** (its size can only be known afterwards), but its frame is **discarded** and it gets `dk:sync-error { reason: "fanout-budget" }`;
    - every later recipient gets `dk:sync-error { reason: "fanout-budget" }` and **its view is not called** (call counter);
    - the bytes of delivered `dk:state` frames total ≤ 8 MiB;
    - the commit, response, stored state and `stateVersion` are intact (no rollback);
    - every recipient still gets its application events after its sync-status frame;
    - `onError` is called exactly once for that commit.
46. Budget order is fixed: the sender is processed first even when its `participantId` sorts last. The others follow in ascending `participantId`. Re-running the same commit pattern skips **the same** participants every time; this pins the documented starvation behaviour.
47. A budget-skipped participant's later `dk:sync` returns the full snapshot (single frame, outside the fan-out budget).
48. `dk:sync` rate limit, basic:
    - 3 immediate calls succeed;
    - the 4th gets `RATE_LIMITED`, `details.reason: "sync-rate-limited"` and `retryAfterMs` > 0;
    - after about 1 s one more call succeeds.

    The timing test uses real waits with the 3.1 timing-test margins.

49. A rate-limited `dk:sync` touches nothing:
    - inside `runInDurableObject`, a spy on the store's `exec` (as in the 3.1 R2 test) records **zero** SQL calls for the rejected request;
    - the view call counter does not change;
    - ledger rows, state and `stateVersion` are unchanged.
50. Check on arrival, not in the queue: a slow async `validate` blocks the connection's queue while the client sends 50 `dk:sync` frames. Then:
    - 47 `RATE_LIMITED` replies arrive **before** the blocking request's response (answered on arrival, never queued);
    - after the block releases, exactly 3 `dk:sync` responses with state arrive in FIFO order after it;
    - the view runs exactly 3 times.
51. Replacement keeps the bucket: drain the bucket on connection 1, rejoin as the same participant (connection 2) → the first `dk:sync` on connection 2 gets `RATE_LIMITED`. Leaving and rejoining within the refill window also does not reset it. An in-flight `dk:sync` from the replaced connection, sent while a token is left, spends the token and still gets `FORBIDDEN` (Q8 unchanged); it never runs a view. As implemented, the token check (on arrival) precedes connection authorization (in the queue), so with an empty bucket such a frame gets `RATE_LIMITED` instead. The test drives the stale connection through an injected socket, because the real replaced socket is already closed.
52. Independent buckets: participant A drains its bucket; participant B's 3 immediate `dk:sync` calls all succeed.
53. No sync configured: 10 rapid `dk:sync` calls all get `UNKNOWN_MESSAGE_TYPE` (not `RATE_LIMITED`). As implemented, the test proves only this observable behaviour. It does not directly verify that no bucket entry is created, because the bucket map is private. That follows from the code: the arrival check requires `sync` to be configured.

**Durability and hibernation**

34. Evict the object (`runInDurableObject` + abort, as in the existing lifecycle tests) after commits → new connections' welcome and `dk:sync` return the persisted version. Nothing depends on memory.

**Regression**

35. The full existing suite (160) passes unchanged, except welcome-payload assertions that gain `stateVersion`. Those are updated by **adding** expectations, not by loosening them.

**Mutation checks** (each must make at least one test above fail; run like Slice 3.1, then revert):

- M-a: compute views inside the transaction (a view failure rolls back the commit) → 29 fails.
- M-b: broadcast one view (A's) to everyone → 1 fails.
- M-c: do not freeze the shared state → 3 fails.
- M-d: send events before `dk:state` → 12 fails.
- M-e: send `dk:state` on replay → 15 fails.
- M-f: skip the `maxStateBytes` check → 32 fails.
- M-g: build the welcome before `onJoin` (today's behaviour) → 8 or 2 fails, because the welcome shows a pre-join version.
- M-h: freeze `state` but not `participant.data` → 38 fails.
- M-i: one shared `try/catch` around the whole view loop (instead of per recipient) → 42 fails.
- M-j: call `onError` directly instead of through `#report` → 40 fails.
- M-k: call `ws.send` directly instead of `#safeSend` → 41 fails.
- M-l: keep calling views after the budget is exhausted (skip only the send) → 45 fails (the view call counter).
- M-l2: send the overflowing frame instead of discarding it → 45 fails (the byte total exceeds 8 MiB).
- M-m: remove the sync participant cap → 44 fails.
- M-n: remove the `dk:sync` bucket → 48 fails.
- M-o: move the bucket check into the queue → 50 fails (rejections arrive after the blocked response).
- M-p: key the bucket by `connectionId` → 51 fails.
- M-q: run `#checkActive` (SQLite) before the bucket check → 49 fails.

### 11.2 Expected changed files

| File                                                                                           | Change                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/room/types.ts`                                                                            | `SyncOptions` (incl. `onMetrics`), `SyncParticipant`, `SyncMetrics`, `RoomOptions.sync`, `maxStateBytes`, `ErrorInfo.phase "sync"` + `stateVersion?`; TSDoc stating the determinism contract (§2.2)                                                                                                                                                                                              |
| `src/room/define-room.ts`                                                                      | 4th type parameter `View`; validate `sync.view`, `sync.onMetrics`, `maxStateBytes`, and the sync participant cap (100); constants `DEFAULT_MAX_STATE_BYTES`, `MAX_STATE_BYTES_LIMIT`, `MAX_SYNC_PARTICIPANTS`                                                                                                                                                                                    |
| `src/durable-object/room-object.ts`                                                            | the state-size check in `#mutate`; a shared post-commit snapshot step (parse once, freeze, ordered recipients, per-recipient `try/catch`, fan-out budget, metrics); recipient-major `#flush`; welcome built in the join `finish`; the `dk:sync` token check on arrival in `webSocketMessage` (before queueing), and `dk:sync` handling ahead of the handler lookup in the queue; `dk:sync-error` |
| `src/durable-object/deep-freeze.ts` (new, small)                                               | an iterative deep freeze (used for `state` and `participant.data`)                                                                                                                                                                                                                                                                                                                               |
| `src/durable-object/sync-rate.ts` (new, small)                                                 | the in-memory per-participant token bucket (§6.5)                                                                                                                                                                                                                                                                                                                                                |
| `src/protocol/envelope.ts`                                                                     | `WelcomePayload.stateVersion` / `state?`, `StatePayload`, `SyncErrorPayload`, `SyncResult` types, `MAX_SYNC_FRAME_BYTES`, `SYSTEM_REQUEST_TYPES`                                                                                                                                                                                                                                                 |
| `src/protocol/index.ts`, `src/index.ts`                                                        | exports                                                                                                                                                                                                                                                                                                                                                                                          |
| `tests/room/fixture/worker.ts`                                                                 | a second room definition with `sync` (hidden hands, an opt-in failing view, a sized view)                                                                                                                                                                                                                                                                                                        |
| `wrangler.jsonc` / `vitest.config.ts` (test fixture only)                                      | bind the new fixture class, if a separate class is needed                                                                                                                                                                                                                                                                                                                                        |
| `tests/room/sync.test.ts` (new)                                                                | §11.1                                                                                                                                                                                                                                                                                                                                                                                            |
| `tests/room/lifecycle.test.ts`, `tests/unit/runtime.test.ts`, `tests/unit/define-room.test.ts` | added assertions (welcome `stateVersion`, exports, option validation)                                                                                                                                                                                                                                                                                                                            |
| Docs                                                                                           | PROTOCOL (State sync section, client rules), ERROR_CODES (`INTERNAL_ERROR` sync cases), ROOM_LIFECYCLE, ARCHITECTURE (pipeline), SECURITY (view isolation, "views are your access control"), DECISIONS (ADR-0021 Accepted, ADR-0023 `dk:sync-error`), ACCEPTANCE_CRITERIA, PHASE_3_DESIGN (Q6 resolved, 3.2 done)                                                                                |

---

## 12. Decisions

D1–D8 were approved on 2026-12-02. D9 and D10 were approved the same day, on condition that revision 3 (this text) is applied. Final status:

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Status                                                                                                                                                 |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | API shape `sync: { view(state, { id, data }) }`, opt-in, 4th type parameter `View`                                                                                                                                                                                                                                                                                                                                                                                                  | **Approved**, amended: normative determinism contract (§2.2); runtime freeze of `state` **and** `participant.data` (§2.5); optional `onMetrics` (§4.5) |
| D2  | Views run **after** commit (failure costs one recipient's snapshot, never the state); joiner's welcome view runs **inside** the join transaction (failure rejects the join)                                                                                                                                                                                                                                                                                                         | **Approved**, amended: it isolates failures, not cost (§4.5); per-recipient `try/catch`, guarded `onError` and `send`                                  |
| D3  | System event `dk:sync-error { stateVersion, code, reason }` per recipient                                                                                                                                                                                                                                                                                                                                                                                                           | **Approved**, amended: `reason` = `view-failed` \| `fanout-budget`                                                                                     |
| D4  | Payload field named `stateVersion` everywhere (not `version`)                                                                                                                                                                                                                                                                                                                                                                                                                       | **Approved**                                                                                                                                           |
| D5  | `maxStateBytes` default 1 MiB, max 4 MiB; `MAX_SYNC_FRAME_BYTES` 1 MiB constant                                                                                                                                                                                                                                                                                                                                                                                                     | **Approved**, extended by D9                                                                                                                           |
| D6  | `dk:sync`: queued in FIFO, not ledgered, payload must be empty                                                                                                                                                                                                                                                                                                                                                                                                                      | **Approved**, amended: interim per-participant rate limit (D10) replaces "no rate limit until Phase 4"                                                 |
| D7  | `dk:welcome.stateVersion` always present, even without `sync`                                                                                                                                                                                                                                                                                                                                                                                                                       | **Approved**                                                                                                                                           |
| D8  | No `dk:state` attached to replays; the client rule "a response's `stateVersion` is not a state"                                                                                                                                                                                                                                                                                                                                                                                     | **Approved**                                                                                                                                           |
| D9  | Fan-out policy (§8.5). Roles are separate: the ≤ 100-participant cap bounds **view calls**; the 8 MiB budget bounds **cumulative serialized bytes** and is checked **after** each view is serialized; neither bounds the CPU of a single view. Once the budget is exhausted, later recipients get `dk:sync-error` (`fanout-budget`) **without** their view being called. No rollback. Fixed order: sender first, then `participantId` ascending; the starvation risk is documented. | **Approved** (revision 3 applied)                                                                                                                      |
| D10 | `dk:sync` token bucket (§6.5): per participant; capacity 3, initial 3, refill 1/s, cost 1; checked **on arrival, before queueing**, using memory only; `RATE_LIMITED` (`sync-rate-limited`, `retryAfterMs`); survives connection replacement and leave; independent per participant; reset on eviction (documented); internal constants, replaced in Phase 4                                                                                                                        | **Approved** (revision 3 applied)                                                                                                                      |

## 13. Risks

- **Not verified on Cloudflare:**
  - outbound frame size and `send` buffering (undocumented; T6);
  - CPU cost of N views per commit (T4) and of parsing, stringifying and freezing large state (T5);
  - clock behaviour used by the `dk:sync` bucket and by `onMetrics.elapsedMs`;
  - what happens to a commit and its clients if the platform's CPU limit resets the object during fan-out.
- **Synchronous views block the room, and no SDK limit caps the CPU of one view.**
  - Running after commit isolates view **failures**, not view **latency**. A slow view delays every participant and every queued request, and the SDK cannot preempt it.
  - D9 caps the **number** of view calls (≤ 100 per commit) and the **bytes** sent (≤ 8 MiB). It does not cap a single view's CPU.
  - Per-view cost is governed only by the documented contract and made visible by `onMetrics`.
- **Starvation under the fixed fan-out order.** When views consistently exhaust the 8 MiB budget, the participants with the highest `participantId`s miss snapshots on every commit and must rely on rate-limited `dk:sync`. This is accepted for determinism; fairer ordering is deferred to Phase 5.
- **The determinism contract cannot be enforced.** A view that reads time, randomness or globals can emit **different snapshots for the same `stateVersion`**, and clients that use "newest version wins" cannot detect it. That is a correctness bug in the application. It is documented as a normative rule (§2.2) and demonstrated by test 37, but not prevented.
- **Views are the access-control boundary:** a wrong view leaks data, and the SDK cannot detect that. Application events are not filtered by views at all (§3.3). This is mitigated only by docs, examples and the SECURITY.md section.
- **Budget skips degrade, not fail.** Under the 8 MiB budget some participants may receive `dk:sync-error` instead of a snapshot on every commit if views are consistently large. Those clients must fall back to `dk:sync`, which the rate limit throttles. This is visible through `onError` and `onMetrics`.
- **The `dk:sync` limiter is in memory and per participant.**
  - Many participants can each spend their allowance: about 100 views/s per room in steady state.
  - Eviction, hibernation or reset clears all buckets (bounded effect, §6.5).
  - A replaced connection's in-flight frames may spend tokens with no refund.
  - `RATE_LIMITED` replies can overtake queued responses on the same connection; they are correlated by `id`.
  - Other message types still have no rate limit and an unbounded queue (T9).
  - Phase 4 replaces the limiter.
- **Sloppy-mode views** mutate frozen inputs silently (no corruption, but no failure reported).
- **Response-first order:** clients see a result before the snapshot that reflects it, so client libraries must handle this (§7).
- **Carried over:** a retry waiting on an in-flight request still blocks its connection's queue (T8); R1; storage errors on the join path and in `webSocketClose` (T11, Slice 3.3).
