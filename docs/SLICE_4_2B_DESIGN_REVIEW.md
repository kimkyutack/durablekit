# Slice 4.2b Design Review — Idle Timeout

- Status: **Final — all 14 review questions decided by the maintainer (2026-12-04: Q-1, Q-2, Q-3, Q-4, Q-6, Q-10, Q-11, Q-12; final approval: Q-5, Q-7, Q-8, Q-9, Q-13, Q-14). ADR-0027 written. Slice 4.2b implementation authorized; 4.2c not started.** First written 2026-12-04 after Slice 4.2a (ADR-0026) was implemented and verified locally (31 test files, 442 tests).
- Amendment 2026-12-04 (maintainer Q-R1 – Q-R4): 4429-closing sockets are no longer idle-evaluated; reconciliation settles them as `stale` and retries the 4429 close. Where §4.3 (`EVALUATED_PHASES`), §4.5 (closing branch) and Q-13 say otherwise, ADR-0027's amendment wins. Q-13's five guarantees still hold.
- Precedence: where this document and `SLICE_4_2_DESIGN.md` §5–§6 / §13–§14 differ, this document wins for 4.2b; `SLICE_4_2_DESIGN.md` Revision 5 points here.
- Scope: idle timeout for Cloudflare Workers + SQLite-backed Durable Objects, and the heartbeat parts it depends on. Slice 4.2c work is not started here.
- Inputs: `AGENTS.md`; `docs/SLICE_4_2_DESIGN.md` (§1, §5, §6, §7.3, §9–§15); `docs/PHASE_4_PLAN.md` (§4.C, C7); `docs/SLICE_3_3_DESIGN.md` (D1–D31); `docs/DECISIONS.md` (ADR-0012, ADR-0015, ADR-0022, ADR-0024, ADR-0025, ADR-0026); `docs/PROTOCOL.md`; `docs/PLATFORM_SPIKE.md` (F3, F6, F9); `src/durable-object/room-object.ts`, `room-store.ts`; `src/room/types.ts`, `define-room.ts`; `src/protocol/error-codes.ts`; `tests/room/alarm.test.ts`, `tests/integration/websocket-hibernation.test.ts`.
- Cloudflare pages re-read on 2026-12-04: [State API](https://developers.cloudflare.com/durable-objects/api/state/) (page metadata 2026-09-30), [WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) (2026-11-18), [Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/) (2026-11-18), [Base class](https://developers.cloudflare.com/durable-objects/api/base/) (2026-11-19).

**Labels used on every decision**

| Label                | Meaning                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| **[MAINTAINER]**     | Earlier maintainer decision (including the direction given for the 4.2b review on 2026-12-04)                |
| **[ADR]**            | Settled by an existing ADR                                                                                   |
| **[CODE]**           | Fact confirmed in the implementation (file and line of the working tree at review time)                      |
| **[NEW-MAINTAINER]** | Needs a new maintainer decision. No question carries this label any more (§12).                              |
| **[CF-VERIFY]**      | Needs verification on real Cloudflare (listed again in §10). Nothing with this label is claimed as verified. |

---

## 0. Maintainer decisions applied (2026-12-04)

| ID   | Decision **[MAINTAINER]**                                                                                                                                                                                                                                                                                                                                                                                                | Applied in            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| Q-1  | Option S. **4.2b = idle timeout + SDK-handled `dk:ping`**; **4.2c = Cloudflare auto-response and its optimization**. 4.2b does **not** depend on the auto-response timestamp.                                                                                                                                                                                                                                            | §3.1, §5.2            |
| Q-2  | Idle timeout is a **connection liveness** check, not AFK detection. Heartbeats only confirm liveness; they never affect game state, play time or reward calculation.                                                                                                                                                                                                                                                     | §3.2, §3.3            |
| Q-3  | Add `cause: "idle"`; do **not** reuse `"stale"`. Compatibility of the public union and its call sites is reviewed and recorded in an ADR.                                                                                                                                                                                                                                                                                | §6.3 (ADR-0027 draft) |
| Q-4  | Close code **4408**, reason **`IDLE_TIMEOUT`**.                                                                                                                                                                                                                                                                                                                                                                          | §6                    |
| Q-6  | `idleTimeoutMs` range **30 s – 1 h**; default **off**; a session-recovery grace (`reconnectGraceMs > 0`) is **mandatory**.                                                                                                                                                                                                                                                                                               | §3.5                  |
| Q-10 | **Lazy idle sweep** is introduced, so that alarm failures never leave due sockets unprocessed forever, without unbounded retries or immediately repeating alarms.                                                                                                                                                                                                                                                        | §4.6                  |
| Q-11 | `dk:ping` on a **pending** socket keeps the D26 rule: not a heartbeat; closed with **1008**.                                                                                                                                                                                                                                                                                                                             | §3.3, §6.4            |
| Q-12 | The number of sockets processed per sweep is **capped**; the rest is scheduled for the next alarm, without duplicate processing or immediately repeating alarms.                                                                                                                                                                                                                                                         | §4.4                  |
| Q-5  | `W = idleTimeoutMs / 4` (integer division: `floor`).                                                                                                                                                                                                                                                                                                                                                                     | §3.4, §4.2, §7.2      |
| Q-7  | Without grace, `defineRoom()` throws `TypeError`.                                                                                                                                                                                                                                                                                                                                                                        | §3.5                  |
| Q-8  | Only frames that passed **authentication, protocol validation and the ingress limits** count as activity: admitted application requests, admitted `dk:sync`, canonical `dk:ping`. Not: malformed / non-canonical frames, oversized frames, rate-limit rejections, admission rejections, frames on pending sockets. The timestamp is updated where the ingress order guarantees this, never before an admission decision. | §3.2, §3.3            |
| Q-9  | Non-canonical `dk:ping` and client `dk:pong` → `INVALID_MESSAGE`; not activity.                                                                                                                                                                                                                                                                                                                                          | §3.3                  |
| Q-13 | 4429 `closing` sockets are evaluated by idle, without reverting to `active`, without overwriting the close reason, preserving `seenAt`, without duplicate transitions or events, without disturbing the rate-limit close.                                                                                                                                                                                                | §4.3, §4.5, §7.2      |
| Q-14 | Before public beta: V-I1, V-I2, V-D1, V-M1. Before GA: V-I3, V-I4. Before 4.2c: V-H1 – V-H4, V-C1. A severe connection loss or alarm malfunction found in the beta checks stops the public beta.                                                                                                                                                                                                                         | §10                   |

Directions in the instruction that accompany these decisions (also **[MAINTAINER]**): §5.5 / §5.7 deadline unified; §5.4 / §5.7 closing-socket rule unified; one eligibility predicate for `#wantedAlarm` and the sweep; constructor initialization of missing `seenAt`; `closingAttachment()` preserves `seenAt`; WebSocket close only after the committed transition. Cloudflare items V-I1, V-I2, V-I3, V-I4, V-D1, V-M1 stay separate verification targets (§10); no Cloudflare resource is created or changed by this document.

### 0.1 Resolution of the findings (§1.3)

| #   | Status                                                                                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------------------- |
| F1  | Resolved by Q-1 (§3.1); `SLICE_4_2_DESIGN.md` §14 rewritten in Revision 5                                                     |
| F2  | Resolved: one deadline formula (§4.2); `SLICE_4_2_DESIGN.md` §5.5 aligned                                                     |
| F3  | Resolved: one predicate (§4.3), normative                                                                                     |
| F4  | Resolved: constructor stamp + never-close-unstamped rule (§7.3)                                                               |
| F5  | Resolved: `seenAt` copied into the v3 attachment and never refreshed (§7.2); closing sockets are evaluated (Q-13, §4.3, §4.5) |
| F6  | Resolved: commit → flush → close; no close on fence miss or failure (§4.5)                                                    |
| F7  | Resolved by Q-10 (§4.6)                                                                                                       |
| F8  | Resolved by Q-11 (§3.3)                                                                                                       |
| F9  | Recorded (§5.1 A4)                                                                                                            |
| F10 | Recorded (§5.1, §7.4)                                                                                                         |

---

## 1. Existing design analysis

### 1.1 What `SLICE_4_2_DESIGN.md` already proposes

| Topic          | Proposal (Revision 4, not decided)                                                                                                                      | Section    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Unit           | The **connection** (transport liveness). The participant is affected only through the existing lifecycle.                                               | §5.1       |
| Trigger        | Sweep inside `#runAlarm`, after reconciliation and before expiry; fenced `#loseConnection(…, "idle")`; then close 4408 `IDLE_TIMEOUT`                   | §5.2       |
| Durability     | Optional `seenAt` on the v2 `active` attachment, written throttled (every `W = idleTimeoutMs / 4`)                                                      | §5.4, §5.7 |
| Activity       | `lastActivity = max(seenAt, memSeenAt, autoAt if gate G1 passed)`; idle when `now ≥ lastActivity + idleTimeoutMs + W`                                   | §5.7       |
| Option         | `defineRoom({ idleTimeoutMs })`, 0 (off) or 30 000 – 3 600 000                                                                                          | §5.6       |
| Heartbeat      | `PING_FRAME` `{"v":1,"type":"dk:ping"}` answered by `setWebSocketAutoResponse`; SDK fallback when a ping reaches `webSocketMessage`; plan B if G1 fails | §6.2–§6.5  |
| Order          | **4.2b = Heartbeat**, **4.2c = Idle timeout (only after G1)**                                                                                           | §14        |
| Open decisions | Q-B1 – Q-B5, Q-C1 – Q-C5 (recommendations only; the maintainer approval of 2026-12-04 covered Q-A8 – Q-A11 and 4.2a only)                               | §13        |

### 1.2 Direction of the 4.2b review instruction **[MAINTAINER]**

1. Idle timeout is **off by default**; the default configuration must not change existing games.
2. Enabling it **requires** a session-recovery grace (`reconnectGraceMs > 0`). This settles Q-B4 in the direction already recommended.
3. Ordinary messages and heartbeats are **not automatically the same kind of activity**.
4. Behaviour that Cloudflare does not guarantee is not designed in as fact.
5. Existing connections must **not** be closed in bulk right after a deploy.
6. Slice 3.3 session-recovery invariants stay intact.
7. The SDK keeps alarm ownership (also **[ADR]** ADR-0022, D21).

### 1.3 Findings in the existing design (resolution status in §0.1)

| #   | Finding                                                                                                                                                                                                                                                                                                                                                         | Effect                                                                                                                                                                           | Proposed resolution                                                                                                       |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| F1  | **Slice naming conflict.** §14 puts idle in **4.2c**, gated by G1; this instruction calls idle **4.2b** and forbids starting 4.2c.                                                                                                                                                                                                                              | Idle cannot be specified in isolation if it depends on the auto-response timestamp.                                                                                              | §3.1: split so that idle does **not** depend on the timestamp. **[MAINTAINER] Q-1** (decided)                             |
| F2  | §5.5 puts the alarm term at `lastActivity + idleTimeoutMs`; §5.7 closes at `lastActivity + idleTimeoutMs + W`.                                                                                                                                                                                                                                                  | One wasted wake per period.                                                                                                                                                      | Use `+ W` in both (§4.2).                                                                                                 |
| F3  | §5.5 does not say that `#wantedAlarm` must use the **same eligibility predicate** as the sweep.                                                                                                                                                                                                                                                                 | A replaced or in-grace socket with an old `seenAt` gives a deadline in the past that the sweep then skips → the alarm is re-set to "now" forever (hot loop).                     | Shared predicate (§4.3).                                                                                                  |
| F4  | §5.7 "old sockets without `seenAt` are stamped by the first sweep" — but such a socket contributes **no deadline**, so nothing schedules that sweep.                                                                                                                                                                                                            | Old sockets are never evaluated until some other deadline fires.                                                                                                                 | Stamp in the constructor, plus a fallback deadline (§7.3).                                                                |
| F5  | §5.4 says `seenAt` is "never [written] on a `closing` socket"; §5.7 says it is "also kept on a v3 `closing` attachment" and that closing sockets are evaluated. `closingAttachment()` (room-object.ts:208–214) **drops** extra fields **[CODE]**.                                                                                                               | A 4429 decision would erase `seenAt`; the closing socket would then look like an old socket (F4).                                                                                | Copy `seenAt` into the v3 attachment; never refresh it there (§7.2).                                                      |
| F6  | §5.2 pseudo-code closes the socket after `#loseConnection` but does not say what happens when the transition **fails** (storage error, reported by the per-row guard).                                                                                                                                                                                          | Closing without a committed transition can leave a `connected` row bound to a socket that will never send `webSocketClose` (half-open) — reconcile cannot see it (still listed). | Close **only after** a committed (or fenced-out) transition; on failure keep the socket and retry on the next run (§4.5). |
| F7  | D28 / X13 **[ADR]**: after six `setAlarm` failures the SDK relies on **lazy** checks until the next event. Grace expiry has a lazy path (`#expireDue` at admission, room-object.ts:747, :1133 **[CODE]**); idle has none.                                                                                                                                       | Idle detection stops silently when alarms cannot be written.                                                                                                                     | Lazy idle sweep at the same points. **[MAINTAINER] Q-10** (decided)                                                       |
| F8  | Plan B pings on a `pending` socket: D26 **[ADR]** allows only `dk:hello` there, so an exact ping before `dk:welcome` closes the socket with 1008. With auto-response (4.2c) the runtime would answer the same frame.                                                                                                                                            | Client behaviour would differ between 4.2b and 4.2c.                                                                                                                             | **[MAINTAINER] Q-11** (decided)                                                                                           |
| F9  | §1.8 CF3 said "one pair per object". The current State API page does not give a count; it describes a single configuration that a later call replaces or removes.                                                                                                                                                                                               | Wording only.                                                                                                                                                                    | Record as "single configuration (API shape), count not stated".                                                           |
| F10 | New facts from the pages (not in §1.8): hibernation-API connections **stay connected** when an object adopts new code after hibernating, but a **forced code update disconnects** WebSockets of the running instance; alarm retries apply **only to the most recent `setAlarm()`**, and after the retries an alarm is not run again until `setAlarm` is called. | Deploys: §7.5. Alarm retries: unused by the SDK (the handler never throws) — no change.                                                                                          | Add to the facts table (§5.1).                                                                                            |

---

## 2. Differences between the design and the current code

| Area                | Current code **[CODE]**                                                                                                                                                                                              | Idle design needs                                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Heartbeat           | No `dk:ping` / `dk:pong`; no `setWebSocketAutoResponse` in `src/`. A client `dk:ping` today is answered `UNKNOWN_MESSAGE_TYPE` (room-object.ts:1558).                                                                | Either plan-B ping handling in the SDK (§3.1 option S) or nothing (option T, timestamp-dependent).                                         |
| Attachments         | v1 / v2 `active` (ids only), v2 `pending` (`helloDeadline`), v3 `closing` (`reason: "rate-limit"`). Parser ignores unknown fields on all three (room-object.ts:220–245).                                             | Optional numeric `seenAt` on v2 `active` and v3 `closing`. No new version number (rollback keeps working, §7.4).                           |
| Arrival             | `webSocketMessage` (room-object.ts:1167) → `closing` / `pending` / `#arrive` (size → closing mark → token → parse …).                                                                                                | Record activity **before** step 1 for `active` sockets; `memSeenAt` only for `closing` (§7.2).                                             |
| Lifecycle           | `#loseConnection(store, row, cause: "closed" \| "error" \| "stale")` (room-object.ts:2160). Grace > 0: `markDisconnected` fenced on `(participant_id, connection_id, status)`, `onDisconnect({ cause, expiresAt })`. | New cause `"idle"` (or reuse `"stale"`, Q-3). Because grace is required, the grace-0 branch (`onLeave`) is never taken by idle.            |
| `DisconnectContext` | `cause: "closed" \| "error" \| "stale"` (types.ts:156). `LeaveContext.reason` unchanged by idle (grace required).                                                                                                    | Public union widening if Q-3 = `"idle"`. **Public API — needs approval.**                                                                  |
| Alarm               | `#wantedAlarm` = min(`nextExpiry`, pending `helloDeadline`s, repair hint), floored by failure back-off (room-object.ts:2342). `#runAlarm`: reconcile → handshakes → expiry → recompute (:2403).                      | Add idle deadlines (shared predicate) and the idle sweep between reconcile and expiry.                                                     |
| Options             | `reconnectGraceMs` 0 – 3 600 000, ≤ `requestIdRetentionMs` (define-room.ts:189–201). `validateTimeoutMs` 100 – 60 000.                                                                                               | `idleTimeoutMs` 0 or 30 000 – 3 600 000; `TypeError` when `> 0` and `reconnectGraceMs === 0`.                                              |
| Close codes         | `CLOSE_CODES`: 1000, 1008, 1009, 1011, 4001, 4400 (error-codes.ts:115). `4000 + HTTP` for error codes; no error code uses HTTP 408.                                                                                  | `CLOSE_CODES.IDLE_TIMEOUT = 4408`, reason `IDLE_TIMEOUT` (Q-4). 4408 must stay unused by any future error code.                            |
| Test hooks          | `accounting`, `validateSnapshots`, `participantsRevision`, `limiter`, … (internal-test-hooks.ts).                                                                                                                    | Internal `idle()` view: per socket `seenAt`, `memSeenAt`, computed deadline, eligibility; attachment-write counter (internal, not public). |

---

## 3. Idle timeout behaviour

### 3.1 Slice split (resolves F1) — **[MAINTAINER] Q-1: option S**

| Option                         | 4.2b contains                                                                                                                                                                                           | 4.2c contains                                                                                         | Depends on unverified Cloudflare behaviour?                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **S (decided)** — idle first   | `idleTimeoutMs`, `seenAt`, sweep, 4408, **plus SDK-handled `dk:ping` / `dk:pong`** (the §6.2 "SDK fallback" row, i.e. plan B). **No auto-response pair is installed.** Activity = SDK-seen frames only. | Auto-response pair + timestamp as a **cost optimization**, gated by G1 (local) and V-H2 (Cloudflare). | **No.** Every ping reaches the SDK, so correctness uses only documented APIs. |
| T — keep §14 order             | Heartbeat with auto-response + G1 checks                                                                                                                                                                | Idle (uses `autoAt` if G1 passed)                                                                     | Idle depends on G1 and later V-H2.                                            |
| U — idle without any heartbeat | Idle; clients keep alive only with application frames                                                                                                                                                   | Heartbeat later                                                                                       | No, but quiet-but-healthy clients (spectators, turn waiting) are closed.      |

Options T and U are rejected. Option S is correct on its own and later changes only **cost**: with plan B every ping wakes the object (cost ∝ connected clients ÷ ping interval, opt-in rooms only). Switching to auto-response in 4.2c removes those wakes and adds the timestamp as a second activity source; it does not change the idle rules.

### 3.2 Activity classes (addresses "heartbeat ≠ ordinary message") — **[MAINTAINER] Q-2: liveness**

The SDK cannot see intent, only frames. The review separates two notions:

| Class                    | Meaning                                            | Sources                                                                                                                                                                                         | Used by idle timeout?                                                                                                     |
| ------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Liveness** (transport) | The peer on this socket can still reach the object | Every inbound frame on an `active` socket (application request, `dk:sync`, `dk:leave`, exact or non-exact `dk:ping`, `dk:pong`, rejected or rate-limited frames); 4.2c: auto-response timestamp | **Yes** — this is what `idleTimeoutMs` measures (half-open detection, PHASE_4_PLAN C7 / X7)                               |
| **Engagement** (AFK)     | The player is doing something in the game          | Accepted application requests only                                                                                                                                                              | **No.** Not observable reliably by the SDK (a `dk:sync` loop or a bot also "engages"); left to applications (game state). |

How the instruction's rule is kept:

- Heartbeats are a **separate path**: they never run a hook, never change `stateVersion`, the ledger, seats or the 4.1 violation counter, and never reach `validate` (§6.2 of the 4.2 design, unchanged).
- They are **equal only for liveness**. A design that refused heartbeats as liveness would close every quiet but healthy client (spectators, a player waiting for a turn), which is the failure mode that "default off + grace required" is meant to avoid.
- Engagement-based removal (an "AFK kick") is **not** part of idle timeout **[MAINTAINER] Q-2**; it stays an application concern.
- Heartbeats never feed game state, play-time or reward data: the SDK does not expose activity times to hooks, and `dk:ping` never reaches `validate`, handlers, `onJoin` / `onLeave` / `onDisconnect` or the ledger **[MAINTAINER] Q-2**.
- **[MAINTAINER] Q-8:** only frames that passed authentication, protocol validation, the ingress token and admission count. Rejected, malformed, non-canonical, oversized and pending-socket frames do not. The canonical `dk:ping` counts once it has taken its ingress token (it is never queued, so it has no admission step).

### 3.3 Activity table (requested categories)

| Event                                                                                                                                                | Counts as liveness?                                                                                               | Writes `seenAt`?                   | Basis                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application request **admitted** to the queue (envelope valid, token and admission passed)                                                           | Yes — recorded in `#arrive` right after a successful `admitFrame` (step 6), never earlier                         | Throttled (≥ `W` since last write) | **[MAINTAINER] Q-8**. A later handler outcome (validate rejection, unknown type, timeout) does not undo it: the frame passed every ingress check                                |
| Rejected frame (oversized, binary, malformed JSON, value limit, invalid envelope, ingress token refused, `dk:sync` token refused, admission refused) | **No** **[MAINTAINER] Q-8**                                                                                       | No                                 | Each rejection returns before step 6                                                                                                                                            |
| `dk:sync` admitted to the queue                                                                                                                      | Yes (same point as application requests)                                                                          | Throttled                          | **[MAINTAINER] Q-8**                                                                                                                                                            |
| Canonical `dk:ping` (byte-identical `PING_FRAME`) on an active socket                                                                                | Yes — recorded right after the ingress token (step 3), before the parse; answered with `PONG_FRAME`; never queued | Throttled                          | **[MAINTAINER] Q-1, Q-8**                                                                                                                                                       |
| Non-canonical `dk:ping` (valid envelope with an `id`) or client `dk:pong`                                                                            | **No**                                                                                                            | No                                 | `INVALID_MESSAGE`, `details.reason: "heartbeat-not-canonical"` **[MAINTAINER] Q-9**. A non-canonical ping without a valid envelope gets the parser's ordinary `INVALID_MESSAGE` |
| Exact `dk:ping` answered by the runtime (4.2c only)                                                                                                  | Only through `getWebSocketAutoResponseTimestamp`, and only after G1 / V-H2                                        | No (the SDK does not run)          | **[CF-VERIFY]** V-H2, V-H3                                                                                                                                                      |
| Protocol ping / pong (RFC 6455 control frames)                                                                                                       | **No.** Answered by the runtime; handlers are not called for control frames; not observable                       | —                                  | Official (WebSockets, Base class pages). Browsers cannot send them.                                                                                                             |
| Frame on a `closing` (4429) socket                                                                                                                   | **No** (discarded unanswered before any ingress step)                                                             | No                                 | **[MAINTAINER] Q-8**; 4.1 rule unchanged                                                                                                                                        |
| Frame on a `pending` socket, including an exact `dk:ping`                                                                                            | **No.** Not a heartbeat; any non-hello frame closes 1008 `HANDSHAKE_REQUIRED`                                     | —                                  | [ADR] D26, **[MAINTAINER] Q-11**                                                                                                                                                |
| Connection admitted (`dk:welcome`, new / supersede / resume)                                                                                         | Yes: `seenAt = now` written with the active attachment                                                            | Yes (part of the admission write)  | New connection id → new attachment (room-object.ts:753, :855)                                                                                                                   |
| Network loss (no close frame)                                                                                                                        | Nothing arrives — this is what idle detects                                                                       | —                                  | Official: `webSocketClose` not guaranteed; [CODE] F9 (1006 without close)                                                                                                       |
| Server → client frames (responses, broadcasts, `dk:state`, pong)                                                                                     | **No.** `send()` after a failure may discard silently; the server cannot learn delivery                           | —                                  | Official (WebSockets page); 4.2 design §5.1                                                                                                                                     |

### 3.4 Flow

```text
admission (welcome)  → attachment v2 active { …, seenAt: now }                     (one write, already happening)
frame admitted       → memSeenAt[conn] = now; if now − seenAt ≥ W: serializeAttachment({ …, seenAt: now })   (Q-8: after admission / after the ping's token)
alarm / lazy sweep   → for each eligible socket (§4.3):
                         lastActivity = max(seenAt, memSeenAt[conn] ?? −∞)          (4.2c adds autoAt after G1)
                         if now ≥ lastActivity + idleTimeoutMs + W:
                           commit markDisconnected (fence connection_id + status) + onDisconnect({cause:"idle"})
                           if committed or fenced out: close 4408 "IDLE_TIMEOUT"
                           if failed (storage): keep the socket; report; repair back-off (F6)
grace expiry         → existing path: onLeave("expired") at expiresAt (unchanged)
```

- `W = floor(idleTimeoutMs / 4)` **[MAINTAINER] Q-5**. Earliest close: `idleTimeoutMs` after the true last counted frame. Latest: `1.25 × idleTimeoutMs` plus alarm latency (**[CF-VERIFY]** V-I1).
- `Date.now()` in a Durable Object advances only across I/O; the sweep reads it once per run and decides every socket against that value (deterministic per run).

### 3.5 Option rules — **[MAINTAINER] Q-6** (range, default off, grace mandatory)

| Rule         | Proposal                                                                                                                                                                                                                            |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Default      | `0` = off **[MAINTAINER]**. No idle term in `#wantedAlarm`, no `seenAt` writes, no `memSeenAt` map, no lazy sweep: byte-identical behaviour to today (except that `dk:ping` becomes a known type, Q-1).                             |
| Range        | `0` or an integer `30 000 – 3 600 000` **[MAINTAINER] Q-6**. Lower bound: background-tab timer throttling (≈ 1 / min in some browsers, not verified) and 3 × a 10 s ping interval. Upper bound: the same 1 h as `reconnectGraceMs`. |
| Grace        | Mandatory **[MAINTAINER] Q-6**: `idleTimeoutMs > 0` with `reconnectGraceMs === 0` → `TypeError` at `defineRoom` **[MAINTAINER] Q-7**.                                                                                               |
| Not allowed  | Non-integers, negatives, `NaN`, `Infinity`, values in `(0, 30 000)` — `TypeError` through the existing `integerOption` helper.                                                                                                      |
| Not proposed | Per-room overrides through `createRoom`, a disable switch other than `0`, a relation to `validateTimeoutMs` (a client waiting on a slow `validate` still sends pings).                                                              |

---

## 4. Alarm integration

### 4.1 Ownership **[ADR]** D20, D21, D28

No change: `alarm` remains the SDK's own non-writable property; applications still cannot schedule the slot. Idle adds a deadline kind to the existing recomputed minimum; there is still exactly one `setAlarm` writer (`#recomputeAlarm` through `#alarmChain`).

### 4.2 Deadline term (resolves F2) — normative, single formula

```text
idleDeadline(socket) = lastActivity(socket) + idleTimeoutMs + W      (only for eligible sockets, §4.3)
wanted = min(nextExpiry, pending helloDeadlines, repairAt, min over sockets of idleDeadline)
wanted = max(wanted, alarmFloor)                                     (existing failure back-off)
```

- This is the **only** idle deadline. The sweep closes a socket exactly when `now ≥ idleDeadline(socket)`, with the same `lastActivity`; `#wantedAlarm` schedules the same value (the earlier `lastActivity + idleTimeoutMs` of `SLICE_4_2_DESIGN.md` §5.5 is withdrawn).
- In 4.2b `lastActivity = max(seenAt, memSeenAt ?? −∞)`. The auto-response timestamp is **not** an input (**[MAINTAINER] Q-1**); 4.2c may add it only after G1 and V-H2.
- `lastActivity` in `#wantedAlarm` uses `memSeenAt` too, so a busy socket moves its own deadline forward without attachment writes.
- An early alarm is harmless: the sweep closes only sockets whose `lastActivity` is past the deadline. After eviction `memSeenAt` is gone and the durable `seenAt` lags the true last frame by at most `W` (throttle), so the `+ W` margin still keeps every close at or after `idleTimeoutMs` from the last frame.

### 4.3 One eligibility predicate (resolves F3) — normative

```text
EVALUATED_PHASES = {active, closing}                                   // [MAINTAINER] Q-13


eligible(socket, participantsById) =
  idleTimeoutMs > 0 and reconnectGraceMs > 0 and room.status == "open"
  and attachment = readAttachment(socket) is not null and attachment.phase ∈ EVALUATED_PHASES
  and row = participantsById[attachment.participantId] exists
  and row.connectionId == attachment.connectionId and row.status == "connected"
```

- **One function**, called by `#wantedAlarm`, the alarm sweep and the lazy sweep (§4.6). No call site may add or drop a condition; in particular none may compute deadlines for sockets the sweep would skip. This is what makes a past deadline always actionable (no hot loop) and every action scheduled (no forgotten socket).
- `participantsById` is read once per call site invocation from `listParticipants()` (one query, bounded by `maxParticipants`).
- `#wantedAlarm` and the sweep both call it. `#wantedAlarm` loads participants with **one** `listParticipants()` query per recompute (bounded by `maxParticipants`); today it already walks `getWebSockets()` for pending sockets.
- Replaced sockets (row on another connection), in-grace rows, missing rows and pending sockets therefore never produce deadlines — no hot loop.
- A socket that stays eligible after a failed transition keeps a past deadline; the existing `#alarmFloor` back-off (REPAIR_DELAY_MS doubling, capped) prevents a tight loop.

### 4.4 Many sockets and the per-sweep cap — **[MAINTAINER] Q-12**

One synchronous function serves the alarm and the lazy path:

```text
#sweepIdle(now):                                   // no await inside; cannot interleave with events
  participantsById = listParticipants()
  due = [s for s in getWebSockets(SOCKET_TAG) if eligible(s, participantsById) and now ≥ idleDeadline(s)]
  sort due by (idleDeadline asc, participantId asc)  // oldest first, deterministic
  for s in due[0 : IDLE_SWEEP_BATCH]:
      if s has no usable seenAt: stamp it (§7.3), never close; continue
      outcome = transition(s)                       // §4.5
  idleBacklog = due.length > IDLE_SWEEP_BATCH
  if idleBacklog: #idleNotBefore = now + IDLE_SWEEP_CONTINUE_MS
  return healthy (false if any transition failed)
```

| Rule                    | Specification                                                                                                                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cap                     | `IDLE_SWEEP_BATCH` sockets per sweep (alarm or lazy). Proposed internal constant **256**; not a public option. A due socket that is stamped instead of closed counts toward the cap.                                                               |
| Order                   | Earliest deadline first, then participant id; the same input always yields the same batch.                                                                                                                                                         |
| Leftovers               | Not touched in this sweep. They stay eligible with past deadlines and are taken by the **next** alarm.                                                                                                                                             |
| Next alarm              | `#wantedAlarm` uses `idleTerm = max(min idleDeadline, #idleNotBefore ?? −∞)`. After a capped sweep `#idleNotBefore = now + IDLE_SWEEP_CONTINUE_MS` (proposed internal constant **1 000 ms**), so the continuation never fires in the same instant. |
| No immediate repetition | Every sweep that finds due sockets makes progress (each batch item is transitioned, stamped or fails); a run with failures sets the existing `#alarmFloor` back-off (doubling from `REPAIR_DELAY_MS`, capped), which also floors `idleTerm`.       |
| No duplicate processing | A transitioned socket fails `eligible` (row no longer `connected` for it); a stamped socket has a future deadline; the D22 fence makes a repeated transition a no-op.                                                                              |
| After eviction          | `#idleNotBefore` is memory and resets to `null`: leftovers are due at once, the constructor's `#scheduleAlarm()` arms the slot at `now`, and the next run processes the next batch. One run per batch, never a loop without progress.              |
| CPU                     | ≤ 256 fenced transactions (each may run `onDisconnect`) per invocation; Cloudflare's per-invocation CPU limit is 30 s by default (official).                                                                                                       |

The two constants are implementation parameters inside decision Q-12 (proposed values, adjustable in the implementation review); they are not new public API.

### 4.5 Ordering inside `#runAlarm` and failure handling (resolves F6) — normative

```text
#runAlarm: reconcile → close timed-out handshakes → #sweepIdle → expire due rows → recompute
transition(socket) for one due socket:
  1. transaction: markDisconnected(participant, connectionId, now, now + reconnectGraceMs)   // D22 fence
                  + onDisconnect({ cause: "idle", expiresAt })                               // D10: hook failure → transition without hook
  2. committed   → flush the outbox (broadcasts from onDisconnect) → #safeClose(ws, 4408, "IDLE_TIMEOUT") → #scheduleAlarm()
     fence miss  → nothing is sent and the socket is NOT closed by idle: the path that won the fence owns the close
                   (webSocketClose reciprocation, 4001 replacement, 4410 room close)
     failed      → (storage error) report { phase: "disconnect", participantId }; healthy = false;
                   the socket stays open and eligible; retried after the #alarmFloor back-off
```

- **Closing (4429) sockets [MAINTAINER] Q-13.** The transition is the same (`markDisconnected` + `onDisconnect({ cause: "idle" })`), but the close step re-attempts the existing rate-limit close (4429, `RATE_LIMITED_CLOSE_REASON`) instead of 4408, so the rate-limit close reason is never overwritten. The v3 attachment is not rewritten (no reversion to `active`, `seenAt` kept), the `#closing` mark and `#forgetClosing` are untouched, and a later `webSocketClose` hits the D22 fence (no second `onDisconnect`).
- **Close strictly after commit.** The WebSocket is closed only once the SQLite transition is committed, so a half-open peer can never be left with a `connected` row bound to a closed socket that reconciliation cannot see (it is still listed by `getWebSockets()`).
- Idle never calls the grace-0 branch of `#loseConnection` (which maps every non-`stale` cause to `onLeave("disconnected")`, room-object.ts:2166–2172 **[CODE]**): the predicate requires `reconnectGraceMs > 0`, and the implementation must make an `"idle"` call with grace 0 an internal error (reported, no transition), not a silent `"disconnected"`.

- Idle runs **after** reconciliation (stale rows without sockets are handled first) and **before** expiry (a row disconnected by idle gets `expiresAt = now + grace`, never due in the same run).
- The idle result feeds the existing `healthy` flag, so `#alarmFailures` / `#alarmFloor` apply unchanged.
- The idle socket receives no frame before the close (no `dk:sync-error`, no error frame); the close code and reason are the only signal.

### 4.6 `setAlarm` failure and the lazy idle sweep (resolves F7) — **[MAINTAINER] Q-10**

Unchanged parts **[ADR]** D28: `#recomputeAlarm` retries a failed `setAlarm` after 1, 2, 4, 8, 16, 32 s (six in-memory attempts), then stops; every later `#scheduleAlarm()` (called by every lifecycle event) tries again, because `#alarmWritten` stays unknown after a failure. The alarm handler never throws, so Cloudflare's own alarm retries (which apply only to the most recent `setAlarm`, official) are not used.

New lazy path (only when `idleTimeoutMs > 0`):

| Rule           | Specification                                                                                                                                                                                                                                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trigger points | (1) the `dk:hello` admission path, after `#expireDue` (room-object.ts:1133); (2) `getRoomInfo` (already reconciles, D28); (3) `webSocketMessage` on an **active** socket, **after** `#arrive` returns (an admitted frame has already recorded its activity, Q-8) and before the link is queued.                           |
| Gate           | Runs only if `now ≥ #idleLazyAt`. `#idleLazyAt` (memory) is set after every sweep — alarm or lazy — to `max(earliest eligible idleDeadline, #idleNotBefore, #alarmFloor)`, or `+∞` when nothing is eligible. Fresh instance: `−∞` (one sweep on the first event, then gated).                                             |
| Work           | The same `#sweepIdle(now)` as the alarm (same predicate, same cap, same order, same commit-then-close), then `#scheduleAlarm()` (which also re-attempts `setAlarm`).                                                                                                                                                      |
| Synchrony      | `#sweepIdle` has no `await`, so a lazy sweep never interleaves with an alarm sweep or another event. At trigger (3) the socket is evaluated after its frame went through `#arrive`: an admitted frame or canonical ping has refreshed its activity, so that frame cannot close it; a rejected frame does not count (Q-8). |
| Bounded        | Per event: at most one sweep of ≤ `IDLE_SWEEP_BATCH` sockets, and only when the gate is open. Between events nothing runs: no timer, no retry loop. A room in which **no** event arrives and no alarm can be written stays unswept until the next event — the same documented residue as grace expiry (X13).              |
| Failure        | A failing transition sets `#alarmFloor` (existing back-off), which raises `#idleLazyAt`: a broken storage cannot turn every frame into a retry.                                                                                                                                                                           |
| Off            | `idleTimeoutMs = 0`: no gate, no sweep, no extra query on any path (default behaviour unchanged, **[MAINTAINER] Q-6**).                                                                                                                                                                                                   |

### 4.7 Hibernation and eviction

- Deadlines are derived from attachments + SQLite at every recompute; the constructor already calls `#scheduleAlarm()` (room-object.ts:563). After eviction, `memSeenAt` is empty and `seenAt` (≤ `W` stale) drives the deadline — which is what `W` compensates.
- An idle-enabled room with connected sockets always has an alarm scheduled. Official: an alarm wakes an inactive object and the constructor runs before the handler; timers and running events prevent hibernation. Whether a merely **scheduled** future alarm delays hibernation is not stated precisely, so the expected "hibernate between alarms" pattern is **[CF-VERIFY]** V-I2.

### 4.8 Idempotency

| Repeat                                                                  | Why it is a no-op                                                                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Duplicate / early alarm run (at-least-once, official)                   | The row is already `disconnected` → not eligible; `markDisconnected` fence fails → no hook                                                     |
| Socket still listed after 4408 (half-open peer, close not acknowledged) | Not eligible (row no longer `connected` for it); a repeated `#safeClose` is harmless; `webSocketClose`, if it ever arrives, hits the D22 fence |
| `webSocketClose` before the sweep                                       | Row already `disconnected` with `cause: "closed"`; the sweep skips it                                                                          |
| Resume after idle, then an old alarm                                    | Row bound to the new connection → the old socket is not eligible                                                                               |

---

## 5. Auto-response reliability analysis

### 5.1 Facts (re-read 2026-12-04)

| #   | Fact                                                                                                                                                                                              | Source / status                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| A1  | `setWebSocketAutoResponse(pair?)` sets an automatic response for all WebSockets of the object; a matching request is answered without waking hibernated WebSockets and without billable duration  | Official (State API)                               |
| A2  | Request and response are each ≤ 2 048 characters                                                                                                                                                  | Official                                           |
| A3  | Calling it without an argument removes the configuration; the timestamp keeps its last value                                                                                                      | Official                                           |
| A4  | Number of pairs, exact-match rule                                                                                                                                                                 | **Not stated** (single configuration by API shape) |
| A5  | `getWebSocketAutoResponse()` returns the last pair or `null`                                                                                                                                      | Official                                           |
| A6  | `getWebSocketAutoResponseTimestamp(ws)` returns the `Date` of the most recent auto-response on that socket, or `null`                                                                             | Official                                           |
| A7  | Survival of the pair or the timestamp across hibernation, eviction or a deploy; the timestamp's clock                                                                                             | **Not stated** → **[CF-VERIFY]** V-H2, V-C1        |
| A8  | Whether an **awake** object auto-responds or delivers the matching frame to `webSocketMessage`                                                                                                    | **Not stated** → **[CF-VERIFY]** V-H3              |
| A9  | Rate limits, request billing, abuse limits of auto-responses                                                                                                                                      | **Not stated** → **[CF-VERIFY]** V-H4              |
| A10 | Any way to observe an auto-responded request other than the timestamp                                                                                                                             | **Not stated** (none documented)                   |
| A11 | Protocol ping frames get automatic pongs without interrupting hibernation; handlers are not called for control frames                                                                             | Official (WebSockets, Base class)                  |
| A12 | Local: an auto-response is answered while the object is evicted, without `webSocketMessage` (spike F6); the timestamp is a `Date` after one auto-response (websocket-hibernation.test.ts:134–147) | **Local only** (workerd / Miniflare)               |
| A13 | Local: timestamp across eviction, awake-object delivery, clock alignment                                                                                                                          | **Not tested** (G1a–G1g in the 4.2 design, §6.5)   |

### 5.2 When the timestamp may be trusted (4.2c, not 4.2b)

All of: G1a–G1g pass locally; V-H2 (survives real hibernation), V-H3 (awake behaviour) and V-C1 (clock within ±1 s of `Date.now()` in the object) pass on Cloudflare; and `getWebSocketAutoResponse()` still returns the SDK pair (Q-C5 self-check). Otherwise idle uses only SDK-seen frames — which, under option S, is the only source anyway.

When the timestamp is unusable or unverified: `autoAt` is ignored (`−∞`), the pair is not installed (option S) or removed (plan B), and pings are handled by the SDK. Behaviour stays correct; only cost changes.

### 5.3 Abuse and forgery

| Concern                                 | Analysis                                                                                                                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forged heartbeat                        | A frame can only prove liveness of **the socket it arrives on**. Keeping one's own socket alive by pinging is the intended meaning of liveness; it does not bypass authentication (the socket was admitted by the Worker) or affect other sockets (per-socket timestamp, G1e).        |
| Seat held by a live but inactive player | Engagement, not liveness (§3.2): out of scope, application concern.                                                                                                                                                                                                                   |
| Ping flood under option S               | Each ping reaches the SDK and takes an ingress token (4.1); sustained floods close with 4429 as for any frame. Pings are never queued (no admission record).                                                                                                                          |
| Ping flood under auto-response (4.2c)   | Bypasses the SDK rate limiter by design; runtime cost / limits not documented (**[CF-VERIFY]** V-H4). Plan B remains available.                                                                                                                                                       |
| Application overrides the pair (4.2c)   | Not preventable (the subclass constructor runs after the SDK's). Effect: exact pings reach `webSocketMessage` → SDK fallback still counts them; the timestamp then reflects the **application's** pair (still liveness of that socket). P1 self-check reports a mismatch once (Q-C5). |

---

## 6. Session recovery impact (Slice 3.3)

| Item                        | Behaviour on idle                                                                                                                                                                                                                  | Label                                                |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Close code / reason         | `4408` / `"IDLE_TIMEOUT"` as `CLOSE_CODES.IDLE_TIMEOUT` (not an error code, like 4001). 4408 fits the `4000 + HTTP 408` pattern; no error code may later use HTTP 408.                                                             | **[MAINTAINER] Q-4**                                 |
| Seat                        | Kept: `markDisconnected` (`status = disconnected`, `expiresAt = now + reconnectGraceMs`), exactly like a lost connection                                                                                                           | [ADR] ADR-0022, D10; grace required **[MAINTAINER]** |
| Hooks and order             | `onDisconnect({ cause: "idle", expiresAt })` in the transition transaction → close 4408 → (at `expiresAt`, if not resumed) `onLeave({ reason: "expired" })`. `onLeave` is never called by the idle transition itself.              | [ADR] D10, D23; cause **[MAINTAINER] Q-3**           |
| Hook failure                | D10 fallback: the transition is applied without the hook; reported once                                                                                                                                                            | [CODE] `#lifecycle` (room-object.ts ~2215)           |
| Resume token                | **Kept** (the row's `resume_token_hash` is not touched by `markDisconnected`, room-store.ts:359–376). Single-use rotation on the next welcome is unchanged. Revoked only by expiry, `dk:leave`, room close or a successful resume. | [ADR] D15, D17, ADR-0024                             |
| Reconnect with token        | `onJoin({ rejoin: true, resumed: true })`, state and `joined_at` kept                                                                                                                                                              | [ADR] D16, D27, D31                                  |
| Reconnect without token     | Supersede within grace: `onJoin({ rejoin: true, resumed: false })`, seat and state kept                                                                                                                                            | [ADR] D16, D27                                       |
| Frames after the transition | On the idle socket: `#checkActive` fails → `FORBIDDEN` (if the socket still delivers anything); queued links fail the in-transaction re-check (I4) → no commit                                                                     | [CODE] `#checkActive`, `#mutate`                     |
| `LeaveContext.reason`       | Unchanged (grace 0 is impossible with idle enabled)                                                                                                                                                                                | follows from **[MAINTAINER]** grace required         |

### 6.1 Relation to the Slice 3.3 session-recovery invariants

| Invariant **[ADR]**                                                                        | How idle relates                                                                                                                                                                |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1 Session = participant row; generation = connection id + token hash                      | Idle ends a **connection**, not the session: the row, `joined_at`, data and token hash stay.                                                                                    |
| D6 Grace default 0, opt-in                                                                 | Unchanged; idle is opt-in on top and **requires** grace > 0 (**[MAINTAINER] Q-6**), so idle never ends a membership directly.                                                   |
| D7 / D23 Expiry by alarm and lazily, strict time predicate                                 | The idle transition sets `expiresAt = now + reconnectGraceMs` through the same `markDisconnected`; expiry then follows the unchanged path (`onLeave("expired")`).               |
| D10 `onDisconnect({ cause })`, grace > 0 only; hook failure fallback                       | Idle uses `onDisconnect` with the new cause `"idle"` and the same D10 fallback.                                                                                                 |
| D15 / D17 / ADR-0024 Opaque token, strict single use, rotation in the deciding transaction | The token is neither rotated nor revoked by idle; the next successful resume rotates it as today.                                                                               |
| D16 / D27 / D31 Resume, supersede, welcome-failure rule                                    | Reconnect after idle is an ordinary reconnect of a disconnected row: `resumed: true` with a valid token, supersede (`resumed: false`) without one; seat and state kept in both. |
| D22 Fences on `(connection_id, status)`                                                    | The only idle write is fenced; races with close, resume, replacement and duplicate alarms are fence misses (§8).                                                                |
| D26 Pending sockets: hello-only, own deadline                                              | Pending sockets are never idle-evaluated; a `dk:ping` there is a protocol violation → 1008 (**[MAINTAINER] Q-11**).                                                             |
| D20 / D21 / D28 One SDK-owned alarm, recomputed minimum, bounded retries                   | Idle adds a deadline kind and a lazy path; alarm ownership is not exposed (§4.1, §4.6).                                                                                         |
| ADR-0026 Validate deadline / orphans                                                       | Unchanged; a queued request on an idle socket fails the in-transaction re-check (I4) or times out (§8 RC5).                                                                     |

No new durable schema; no change to `_dk_participants`, the ledger or the alarm ownership.

### 6.2 Close code **[MAINTAINER] Q-4**

`CLOSE_CODES.IDLE_TIMEOUT = 4408`, reason `"IDLE_TIMEOUT"`. It is a close code only, not an error code (no error response frame precedes it). It follows the `4000 + HTTP status` pattern (HTTP 408); no error code may later be mapped to HTTP 408. `PROTOCOL.md` close-code table and `ERROR_CODES.md` get the row at implementation.

### 6.3 `cause: "idle"` — compatibility review and ADR-0027 draft **[MAINTAINER] Q-3**

Call sites of the union **[CODE]**:

| Site                                                                       | Effect of adding `"idle"`                                                                                                                                                                                                        |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/room/types.ts:156` `DisconnectContext.cause`                          | Public union becomes `"closed" \| "error" \| "stale" \| "idle"`.                                                                                                                                                                 |
| `room-object.ts:2160–2172` `#loseConnection(…, cause)`                     | Parameter widened. Grace-0 branch must reject `"idle"` explicitly (§4.5) instead of mapping it to `onLeave("disconnected")`.                                                                                                     |
| `room-object.ts:2125`, `:2143` (`#guardedDisconnect`, `#handleDisconnect`) | Unchanged (`"closed" \| "error"` only).                                                                                                                                                                                          |
| `LeaveContext.reason` (types.ts:169)                                       | **Unchanged**: with grace mandatory, idle never ends a membership directly.                                                                                                                                                      |
| Test fixture `tests/room/fixture/worker.ts:905–907`                        | Prints / broadcasts the cause as a string; no change needed.                                                                                                                                                                     |
| Application code                                                           | Type level: an exhaustive `switch` with a `never` check stops compiling until `"idle"` is handled (intended signal). Runtime: the value appears **only** in rooms that set `idleTimeoutMs > 0`; existing rooms never receive it. |

Recorded as **ADR-0027** in `docs/DECISIONS.md` (the draft below was the review text):

> **ADR-0027: Idle timeout (connection liveness) and SDK-handled heartbeat (Slice 4.2b).** Context: half-open sockets hold seats (X7). Decision: opt-in `idleTimeoutMs` (0 or 30 s – 1 h), grace mandatory; liveness = inbound frames on the connection, including SDK-handled `dk:ping`; no auto-response timestamp in 4.2b; sweep in the SDK alarm and lazily, capped per sweep; transition `markDisconnected` + `onDisconnect({ cause: "idle" })` committed before close 4408 `IDLE_TIMEOUT`. `DisconnectContext.cause` gains `"idle"` (pre-release union widening under the ADR-0015 amendment; `"stale"` not reused because it means "found without a live socket"). Consequences: exhaustive switches must add a case; rooms without idle are unaffected; heartbeats wake the object until 4.2c.

### 6.4 Pending sockets **[MAINTAINER] Q-11**

D26 is unchanged: before `dk:welcome`, every frame other than a valid `dk:hello` — including an exact `dk:ping` — closes the socket with 1008 `HANDSHAKE_REQUIRED`. Client guidance: start heartbeats only after `dk:welcome`. In 4.2c, an installed auto-response pair would answer an exact ping on a pending socket in the runtime; 4.2c must document that difference or not rely on it (noted for the 4.2c review).

---

## 7. Attachments and migration

### 7.1 Encoding

| Attachment   | Today                         | 4.2b                                                                                      |
| ------------ | ----------------------------- | ----------------------------------------------------------------------------------------- |
| v1 (pre-3.3) | ids only, treated as `active` | Readable; `seenAt` absent → stamped (§7.3). Re-written as v2 `active` with `seenAt`.      |
| v2 `active`  | ids only                      | `{ v: 2, phase: "active", …ids, seenAt?: number }` — same version number                  |
| v2 `pending` | `dataJson`, `helloDeadline`   | Unchanged (not evaluated by idle)                                                         |
| v3 `closing` | ids + `reason: "rate-limit"`  | `seenAt` **copied** from the active attachment at the 4429 decision; never refreshed (F5) |

`seenAt` validation: a finite number `≤ now + 1 000` is used; anything else (missing, non-numeric, in the future) is treated as **missing** → stamped, never closed on that run. A damaged attachment keeps the existing fail-closed rule (1011).

### 7.2 Writes — normative

- Admission writes `seenAt` in the same `serializeAttachment` call that already happens (no extra write).
- Frame arrival on `active`: `memSeenAt = now` always; attachment write only when `now − seenAt ≥ W` (≤ 4 writes per idle period per socket). Internal counter for tests (IA8).
- **`closingAttachment()` preserves `seenAt` [MAINTAINER]:** the 4429 decision writes `{ v: 3, phase: "closing", …ids, reason: "rate-limit", seenAt }`, copying the active attachment's usable `seenAt` (or `now` if it has none). The function takes the previous attachment's `seenAt` as an argument; dropping it is a defect.
- `closing`: frames are discarded before any ingress step and **do not count** (Q-8); the v3 `seenAt` is **never refreshed** (one rule replacing §5.4 / §5.7 of `SLICE_4_2_DESIGN.md`). Rationale: 4.1 discards those frames uncharged; a 4429 socket that keeps sending will still be closed by the 4429 path; an idle close of a half-open 4429 socket (R11) uses the copied `seenAt`.
- Idle off: nothing is written (default behaviour unchanged).

### 7.3 Existing connections when idle is turned on (no bulk close) **[MAINTAINER]** — normative

**Rule:** a socket without a usable `seenAt` is never transitioned by idle, on any path (alarm or lazy). The three mechanisms below only stamp it.

1. **Constructor stamp** (resolves F4): when `idleTimeoutMs > 0`, the constructor — after the store is opened and `#reconcileParticipants()` has run, before `#scheduleAlarm()` — walks `getWebSockets(SOCKET_TAG)` and, for each socket with an `active` (v1 or v2) or `closing` attachment without a usable `seenAt`, writes `seenAt = now` (a v1 attachment is rewritten as v2 `active`; a v3 attachment keeps phase and reason). Synchronous, idempotent (a stamped socket is skipped next time), bounded by the number of sockets. A `serializeAttachment` failure is reported (`phase: "startup"`) and handled by rule 2.
2. **Sweep fallback:** a socket that still has no usable `seenAt` at sweep time is stamped, never closed (counts toward the cap).
3. **Deadline fallback:** for scheduling, a socket without a usable `seenAt` contributes `instanceStart + W` (memory) so that a stamping sweep runs soon; it can still never be closed before a full `idleTimeoutMs + W` after its stamp.

Result: after a deploy that enables idle (or restores from v1/v2 attachments), no existing connection can be closed earlier than one full `idleTimeoutMs + W` after the first instance of the new code saw it.

### 7.4 Rollback and configuration changes

| Case                                 | Result                                                                                                                                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roll back to 4.2a / 4.1 code         | v2 `active` and v3 `closing` parsers ignore `seenAt` → sockets keep working **[CODE]** (room-object.ts:232, :242). Test required (R9 in the 4.2 design).                                                                                        |
| Roll back below 3.3                  | Not supported already (schema v3); unchanged                                                                                                                                                                                                    |
| `idleTimeoutMs` lowered by a deploy  | Sockets silent longer than the new value are closed at the first sweep — correct under the new setting; they are resumed through grace. Documented, not prevented.                                                                              |
| `idleTimeoutMs` set to 0 by a deploy | No idle term; stale `seenAt` fields are ignored                                                                                                                                                                                                 |
| Deploy itself                        | Official: hibernation-API connections stay connected when an object adopts new code **after hibernating**; a **forced** code update disconnects them. Those clients reconnect and resume (new attachment, fresh `seenAt`). **[CF-VERIFY]** V-D1 |

### 7.5 Hibernation and restart

`seenAt` lives in the attachment, which survives hibernation and `evictDurableObject` locally (spike F6) **[CODE/local]**; real idle hibernation is **[CF-VERIFY]** V-I2. `memSeenAt` is lost by design; `W` covers the gap.

---

## 8. Race conditions

All participant transitions are synchronous transactions fenced on `(participant_id, connection_id, status)` (D22). Durable Object events interleave only at `await` points, and the sweep evaluates and transitions one socket in one synchronous step.

| #    | Race                                                           | Outcome                                                                                                                                                                                                                                                                                                   |
| ---- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| RC1  | Idle sweep vs `webSocketClose` on the same socket              | First committer wins; the other is a fence miss. Exactly one `onDisconnect` (cause `idle` or `closed`).                                                                                                                                                                                                   |
| RC2  | Idle sweep vs a frame arriving in the same instant             | Serialized. Frame first → `memSeenAt` updated → not idle. Sweep first → frame gets `FORBIDDEN`, client sees 4408 and reconnects (resumes).                                                                                                                                                                |
| RC3  | Idle vs reconnect just before the timeout (resume / supersede) | Reconnect commits first → row bound to the new connection → old socket not eligible. Idle commits first → row `disconnected` → the reconnect resumes it (`resumed: true`) or supersedes it. Same seat either way.                                                                                         |
| RC4  | Idle vs `dk:leave` queued on the same socket                   | Idle first → the leave link fails `#checkActive` (`FORBIDDEN`), the seat stays until grace expiry (`onLeave("expired")`). Leave first → row gone, socket not eligible. Documented residue: a dead client's late leave cannot shorten the grace.                                                           |
| RC5  | Idle during `validate`                                         | 4.2 design S1: in-transaction re-check fails → no commit; or `REQUEST_TIMEOUT` if the deadline wins. Orphan accounting (ADR-0026) unchanged.                                                                                                                                                              |
| RC6  | Idle vs reconciliation (`stale`)                               | **Amended 2026-12-04 (Q-R1):** the original "disjoint" claim was wrong for 4429-closing sockets (reconcile's live set held `active` only). Both now share one classification: no socket or closing socket → reconcile (`stale`, 4429 retried for closing); active and due → idle. See ADR-0027 amendment. |
| RC7  | Idle vs `closeRoom`                                            | The sweep runs only for open rooms; `closeRoom` deletes all rows and closes with 4410.                                                                                                                                                                                                                    |
| RC8  | Idle vs replacement (4001)                                     | The replaced socket is not eligible (row on another connection).                                                                                                                                                                                                                                          |
| RC9  | Duplicate alarm, early alarm, alarm after eviction             | §4.8 table; no second hook.                                                                                                                                                                                                                                                                               |
| RC10 | Idle vs a pending 4429 close                                   | Closing sockets are evaluated with the copied `seenAt`; whichever of `webSocketClose` / idle commits first wins (RC1).                                                                                                                                                                                    |
| RC11 | Exact ping answered by the runtime during the sweep (4.2c)     | Not serialized with the object. Covered by the margin only if the client pings at least every `idleTimeoutMs − W` (guidance: idle ≥ 3 × ping interval).                                                                                                                                                   |

---

## 9. Test plan (design only; nothing written)

Conventions: deterministic ordering through `fixture/gates.ts`, `runInDurableObject`, `runDurableObjectAlarm`, `evictDurableObject`; deadlines made due by **rewriting `seenAt`** in the attachment (the AL4 / handshake pattern, alarm.test.ts:116–128) instead of sleeping; `setAlarm` failures injected as in AL8 (alarm.test.ts:152–184). A fixture room with `idleTimeoutMs: 30_000`, `reconnectGraceMs > 0`, and an internal `idle()` test hook. No assertion depends on elapsed wall time.

| ID  | Requested test                             | Method                                                                                                         | Expected                                                                                                                        | Local  | Cloudflare only                    |
| --- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------- |
| I1  | Off by default                             | Existing fixtures; hooks `idle()`; alarm slot                                                                  | No idle deadline, no `seenAt` writes, existing suites unchanged                                                                 | Yes    | —                                  |
| I2  | Invalid `idleTimeoutMs`                    | Unit: `-1`, `1.5`, `NaN`, `Infinity`, `29_999`, `3_600_001`, string                                            | `TypeError` at `defineRoom`                                                                                                     | Yes    | —                                  |
| I3  | Idle without grace                         | Unit: `idleTimeoutMs: 30_000`, `reconnectGraceMs: 0` / unset                                                   | `TypeError`                                                                                                                     | Yes    | —                                  |
| I4  | Ordinary message refreshes                 | Set `seenAt` to just inside the limit, send a frame, run the alarm                                             | Not closed; next slot = new activity + idle + `W`                                                                               | Yes    | —                                  |
| I5  | Heartbeat refreshes (4.2b, SDK path)       | Old `seenAt`, send exact `dk:ping`, run the alarm                                                              | `dk:pong`; not closed; no hook, state, ledger or violation change                                                               | Yes    | —                                  |
| I5b | Heartbeat via auto-response (4.2c)         | G1a–G1g                                                                                                        | As in the 4.2 design §6.5                                                                                                       | Partly | V-H2, V-H3, V-C1                   |
| I6  | Invalid heartbeat                          | Non-canonical `dk:ping`, client `dk:pong`, ping with payload / id; exact ping on a pending socket              | `INVALID_MESSAGE` (`heartbeat-not-canonical`), **not** activity (Q-8, Q-9); pending: 1008 (Q-11)                                | Yes    | —                                  |
| I7  | Timestamp unavailable                      | 4.2b: none used. 4.2c: hook stubs `autoAt` as `null` / future (IA3)                                            | Ignored; decision from `seenAt` only; reported once if skewed                                                                   | Yes    | V-H2                               |
| I8  | Independent per-participant timeouts       | Two sockets; only one `seenAt` made old                                                                        | Only that participant transitions; the other untouched                                                                          | Yes    | —                                  |
| I9  | Many sockets expire together               | N ≤ cap sockets old; one alarm                                                                                 | N transitions, N × 4408, one run                                                                                                | Yes    | Timing at scale (V-I1)             |
| I10 | Timeout just before reconnect              | (a) sweep, then resume with token; (b) resume, then sweep                                                      | (a) `resumed: true`; (b) old socket not eligible; one `onDisconnect` at most                                                    | Yes    | —                                  |
| I11 | Normal disconnect vs idle                  | (a) alarm then client close; (b) client close then alarm                                                       | Exactly one `onDisconnect` (`idle` / `closed`)                                                                                  | Yes    | Real close delivery (V-I3)         |
| I12 | Restored attachments                       | Rewrite to v1, v2 without `seenAt`, v3 closing, damaged `seenAt`; evict; run alarm                             | Stamped, not closed; v1 rewritten as v2                                                                                         | Yes    | —                                  |
| I13 | Old connection without timestamp           | Enable idle on a room whose sockets were admitted by a non-idle fixture (two room classes sharing attachments) | First run stamps, closes nothing; close only after a full period                                                                | Yes    | Real deploy (V-D1)                 |
| I14 | `setAlarm` failure                         | AL8 injection (all attempts fail); make a socket due; send a frame from another socket                         | Lazy sweep closes the due socket at that event; the slot is re-attempted                                                        | Yes    | —                                  |
| I15 | Hibernation restore                        | `evictDurableObject`; run the alarm                                                                            | Deadline from `seenAt` (not wake time); `memSeenAt` empty                                                                       | Yes    | Real hibernation (V-I2)            |
| I16 | Resume after timeout                       | Idle close, reconnect with the token                                                                           | `onJoin({ rejoin: true, resumed: true })`, state kept, token rotated                                                            | Yes    | —                                  |
| I17 | Duplicate alarm                            | Run the alarm twice                                                                                            | Second run: no hook, no close, slot unchanged                                                                                   | Yes    | At-least-once in production (V-I1) |
| I18 | No reprocessing of closed sockets          | Idle-closed socket still listed (client does not answer the close); run the alarm again; read the slot         | Not eligible; no deadline in the past (no hot loop, F3)                                                                         | Yes    | —                                  |
| I19 | Replaced / in-grace / pending excluded     | Replace a socket; disconnect another; pending socket with old fields                                           | No transition, no deadline for them                                                                                             | Yes    | —                                  |
| I20 | Closing (4429) half-open socket            | v3 attachment with copied old `seenAt`, row still bound                                                        | Idle transition happens; close re-attempted as 4429 (reason kept); `seenAt` survived; no second `onDisconnect` on a later close | Yes    | —                                  |
| I21 | Throttled writes                           | 100 frames within `W`                                                                                          | Exactly one attachment write (hook counter)                                                                                     | Yes    | —                                  |
| I22 | Transition failure keeps the socket        | Inject a failing `markDisconnected`                                                                            | No 4408; reported; next run (after back-off) transitions and closes                                                             | Yes    | —                                  |
| I23 | Rollback compatibility                     | 4.1/4.2a parser on attachments with `seenAt` (pure unit over `parseAttachment`)                                | Accepted as `active` / `closing`                                                                                                | Yes    | —                                  |
| I25 | Cap and continuation (Q-12)                | Fixture constant lowered through an internal test hook (e.g. cap 2); 5 due sockets; run the alarm 3 times      | 2, 2, 1 transitions in deadline order; between runs the slot is `≥ now + continue delay`; no socket twice                       | Yes    | —                                  |
| I26 | Lazy gate (Q-10)                           | Two frames on healthy sockets with no due socket                                                               | No sweep work after the first (gate closed; internal counter)                                                                   | Yes    | —                                  |
| I27 | Lazy gate after failure                    | Failing transition injected; send frames                                                                       | One failed attempt, then no retry before `#alarmFloor`                                                                          | Yes    | —                                  |
| I28 | Own admitted frame never closes its socket | Socket due; it sends an admitted frame (lazy trigger 3); then a due socket sends only rejected frames          | First: not closed; second: closed (rejected frames are not activity, Q-8)                                                       | Yes    | —                                  |
| I29 | Fence miss does not close                  | Replace the connection, then sweep the old socket's stale view                                                 | Old socket gets only 4001; no 4408                                                                                              | Yes    | —                                  |
| I30 | `closingAttachment()` keeps `seenAt`       | 4429 decision on a socket with `seenAt`                                                                        | v3 attachment carries the same `seenAt`; later frames do not change it                                                          | Yes    | —                                  |
| I24 | Hooks-disabled project                     | Existing `tests/room-hooks-disabled` suite                                                                     | Unchanged                                                                                                                       | Yes    | —                                  |

Mutation checks to run once during implementation: remove the fence (I11 must fail); remove the cap (I25 must fail); drop the lazy gate (I26 must fail); drop `seenAt` in `closingAttachment()` (I30 must fail); use `+ idleTimeoutMs` without `W` (I4 boundary must fail); drop the shared predicate in `#wantedAlarm` (I18 must fail); write `seenAt` on every frame (I21 must fail); close before commit (I22 must fail).

---

## 10. Cloudflare verification plan (approval required; nothing run)

Each item needs a non-production Cloudflare account and Worker, which is an approval-gated action (AGENTS.md / CLAUDE.md). Nothing below is claimed as verified. **[MAINTAINER] Q-14:** before public beta — V-I1, V-I2, V-D1, V-M1; before GA — V-I3, V-I4; before 4.2c — V-H1 – V-H4, V-C1. A severe connection loss or alarm malfunction found in a beta check stops the public beta. None is run without a separate approval.

| ID   | Question                                                                                           | Procedure (sketch)                                                                                           | Needed for     |
| ---- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------- |
| V-I1 | Alarm latency and at-least-once behaviour for idle deadlines                                       | Room with idle 30 s; record scheduled vs actual run times over many periods                                  | 4.2b beta docs |
| V-I2 | `seenAt` restored after a real idle hibernation                                                    | Connect, stay silent past hibernation, check a new instance (construction counter) and the computed deadline | 4.2b           |
| V-I3 | Whether and when `webSocketClose` / 1006 arrives on real network loss                              | Kill client network; observe close vs idle detection                                                         | 4.2b docs      |
| V-I4 | Whether Cloudflare closes idle inbound WebSockets on its own                                       | Silent client, no pings, idle off; observe for hours                                                         | Guidance       |
| V-D1 | Deploy behaviour: connections kept after code adoption post-hibernation; forced update disconnects | Deploy during a connected session in both states; check reconnect + resume and no bulk 4408                  | 4.2b           |
| V-M1 | Mobile / background tabs against 30 s / 90 s settings                                              | Real devices, backgrounded tabs and apps                                                                     | Guidance       |
| V-H1 | Auto-response answered while hibernated                                                            | Exact ping on a hibernated object; no wake (duration metrics)                                                | 4.2c           |
| V-H2 | Timestamp survives hibernation / eviction / deploy                                                 | Ping, hibernate, wake, read                                                                                  | 4.2c gate      |
| V-H3 | Awake object: auto-response or `webSocketMessage`?                                                 | Ping while a request is running                                                                              | 4.2c gate      |
| V-H4 | Billing / limits of auto-responses                                                                 | Account metrics under a ping load                                                                            | 4.2c cost docs |
| V-C1 | Timestamp clock vs `Date.now()` in the object                                                      | Compare in the same step                                                                                     | 4.2c gate      |

---

## 11. Remaining risks and trade-offs

| #   | Risk / trade-off                                                                                  | Mitigation / status                                                                                 |
| --- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| K1  | Option S: every heartbeat wakes the object (cost ∝ clients ÷ ping interval) in idle-enabled rooms | Opt-in only; 4.2c removes it after G1 / V-H2                                                        |
| K2  | False idle for backgrounded mobile clients                                                        | Grace required **[MAINTAINER]**; resume keeps everything; ≥ 30 s; guidance idle ≥ 3 × ping interval |
| K3  | Close happens between 1.0× and 1.25× the timeout, plus alarm latency                              | Documented; V-I1                                                                                    |
| K4  | Alarm write failures pause detection                                                              | Lazy sweep **[MAINTAINER] Q-10**; residue only when no event at all arrives (X13)                   |
| K5  | `DisconnectContext.cause` widening breaks exhaustive switches in applications                     | **[MAINTAINER] Q-3**; pre-release; ADR-0027 + changelog; only idle-enabled rooms see the value      |
| K6  | A dead client's queued `dk:leave` cannot shorten the grace after an idle transition (RC4)         | Documented; seat freed at grace expiry                                                              |
| K7  | Lowering `idleTimeoutMs` by a deploy can close silent sockets at the first sweep                  | Correct under the new value; resume through grace; documented                                       |
| K8  | Idle measures liveness, not engagement; a live AFK player keeps the seat                          | Out of scope; application concern (§3.2, Q-2)                                                       |
| K9  | `#wantedAlarm` now reads participants once per recompute                                          | One indexed query bounded by `maxParticipants`; only when idle is on                                |
| K10 | Production behaviour of everything in §10 is unknown                                              | Approval-gated verification before general availability                                             |
| K11 | Exact pings bypass the SDK rate limiter once auto-response is used (4.2c)                         | Not in 4.2b under option S; V-H4                                                                    |
| K12 | Cap and continuation delay are internal constants chosen without production data                  | Proposed 256 / 1 000 ms; revisited after V-I1                                                       |
| K13 | Lazy trigger (4) adds a gate check to every frame of idle-enabled rooms                           | O(1) when the gate is closed; a sweep only when something is due                                    |

---

## 12. Maintainer decisions and open questions

### 12.1 Decided first (2026-12-04) **[MAINTAINER]**

Q-1 (option S), Q-2 (liveness), Q-3 (`cause: "idle"`), Q-4 (4408 `IDLE_TIMEOUT`), Q-6 (30 s – 1 h, default off, grace mandatory), Q-10 (lazy idle sweep), Q-11 (pending `dk:ping` → 1008), Q-12 (per-sweep cap). Details in §0.

### 12.2 Final approval (2026-12-04) **[MAINTAINER]**

Q-5 (`W = idleTimeoutMs / 4`), Q-7 (`TypeError` without grace), Q-8 (only frames past authentication, validation, ingress and admission), Q-9 (`INVALID_MESSAGE`), Q-13 (closing sockets evaluated, with the five guarantees in §0), Q-14 (verification timing). **No open question remains.**

Public API surface of 4.2b (final approval: nothing beyond the approved option and cause union): `RoomOptions.idleTimeoutMs`; `DisconnectContext.cause` `"idle"`; `CLOSE_CODES.IDLE_TIMEOUT` (4408 — the representation of Q-4 in the existing close-code table). `PING_FRAME` / `PONG_FRAME` are **internal** constants; the wire text is documented in PROTOCOL.md but not exported (a later export needs its own approval). Recorded in ADR-0027. No schema migration, no dependency change.

### 12.3 4.2b implementation scope (Q-1 = S; for planning only, not started)

| Part                   | Files (expected)                                                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Option + validation    | `src/room/define-room.ts`, `src/room/types.ts`                                                                                                                                                       |
| Protocol constants     | `src/protocol/envelope.ts`, `src/protocol/index.ts`, `src/protocol/error-codes.ts` (`CLOSE_CODES`)                                                                                                   |
| Activity, sweep, alarm | `src/durable-object/room-object.ts` (attachments, `webSocketMessage`, constructor stamp, `#wantedAlarm`, `#runAlarm`, lazy sweep), `internal-test-hooks.ts`                                          |
| Docs                   | `docs/PROTOCOL.md`, `docs/ROOM_LIFECYCLE.md`, `docs/ERROR_CODES.md` (close-code table), `docs/DECISIONS.md` (ADR-0027)                                                                               |
| Tests                  | `tests/unit/idle-option.test.ts`, `tests/room/idle.test.ts`, `tests/room/heartbeat.test.ts` (planned name; the heartbeat tests landed in `tests/room/idle.test.ts`), fixture room + wrangler binding |
