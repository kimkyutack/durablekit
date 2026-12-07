/**
 * Admission accounting for queued SDK links (docs/SLICE_4_1_DESIGN.md §5.3–§5.8).
 *
 * Every queued link holds exactly one record `{ owner, pool, cost }` with exactly one owner
 * (a participant, a socket during the handshake, or `orphan(p)` after a `validate` deadline,
 * Slice 4.2 §4.8.12). Admission adds the record to its owner's and its pool's counters; the
 * link's `finally` (or, for an orphan, the settlement of its `validate`) returns it, exactly
 * once, against the record's **current** owner and pool. A record in an allowance remembers
 * the participant it charged (`allowanceOf`); that allowance is returned exactly once, at
 * the deadline for an orphan, otherwise with the record. All updates are synchronous.
 *
 * Costs are admission units (au): accounting that approximates heap bytes but is not a
 * measured memory size and must not be documented as a memory limit (§5.1, §5.12).
 * Memory only: an instance reset discards every record together with the links (O9).
 */

import { costBound } from "./ingress.js";

/** Links per participant (participant queue quota, §5.3). */
export const PARTICIPANT_LINKS = 32;
/** Lower bound of the per-participant cost quota (§5.3): `max(256 KiB, F(M))`. */
const MIN_PARTICIPANT_COST = 262_144;
/** Allowance pool total `RES` (§5.4). */
export const ALLOWANCE_POOL_COST = 4_194_304;
/** Link capacity of the allowance pool and of the shared pool (§5.4). */
const POOL_LINKS = 1_024;
/** Lower bound of the shared pool (§5.4): `S(M) = max(4 MiB, F(M))`. */
const MIN_SHARED_COST = 4_194_304;
/** One leave slot per participant (§4.4, O5). */
export const LEAVE_SLOT_COST = 2_048;
/**
 * Outstanding `validate` runs (running + orphaned) per participant (Slice 4.2 §4.8.9):
 * `PARTICIPANT_LINKS / 4`.
 */
export const VALIDATES_PER_PARTICIPANT = PARTICIPANT_LINKS / 4;
/** Room limit on outstanding validates whose record is in one pool: `POOL_LINKS / 4` links. */
export const VALIDATE_POOL_LINKS = POOL_LINKS / 4;
/** One hello slot per deciding socket (§4.3); covers the worst hello link (4 608 au). */
export const HELLO_SLOT_COST = 6_144;
const HELLO_SLOTS = 64;
/** Frames a socket may queue behind its `dk:hello` (§4.3). */
export const HANDSHAKE_BACKLOG_LINKS = 4;

export type PoolName = "allowance" | "shared" | "leave" | "hello";

type Owner =
  | { readonly kind: "participant"; readonly id: string }
  | { readonly kind: "socket"; readonly id: string }
  /** A record whose `validate` passed its deadline (Slice 4.2 §4.8.12); keyed by participant. */
  | { readonly kind: "orphan"; readonly id: string };

/** One reservation. Opaque to callers: only {@link AdmissionAccounting.release} uses it. */
export interface AdmissionRecord {
  owner: Owner;
  readonly pool: PoolName;
  readonly cost: number;
  /** The participant whose leave slot this record holds (leave pool only). */
  readonly leaveOf: string | null;
  /** The participant whose own allowance this record charged (allowance pool only). */
  readonly allowanceOf: string | null;
  /** The allowance charge was returned (always `true` when `allowanceOf` is `null`). */
  allowanceReleased: boolean;
  /** The record (pool, owner, `returned`) was returned. */
  released: boolean;
}

/** Why a `validate` may not start (Slice 4.2 §4.8.9, §4.8.12). */
export type ValidateRefusal = "queue-full" | "room-overloaded";

/** One outstanding `validate` (running or orphaned). Ended exactly once. */
export interface ValidateHold {
  readonly participantId: string;
  readonly pool: "allowance" | "shared";
  readonly cost: number;
  ended: boolean;
}

export type FrameAdmission =
  | { readonly ok: true; readonly record: AdmissionRecord }
  | { readonly ok: false; readonly reason: "queue-full" | "room-overloaded" };

export interface UsageView {
  readonly au: number;
  readonly links: number;
}

export interface AdmissionSnapshot {
  readonly pools: Readonly<Record<PoolName, UsageView>>;
  readonly participants: Readonly<Record<string, UsageView>>;
  readonly sockets: Readonly<Record<string, UsageView>>;
  /** Records owned by `orphan(p)`, by participant id. */
  readonly orphans: Readonly<Record<string, UsageView>>;
  /** Own allowance use per participant (O1). */
  readonly allowances: Readonly<Record<string, UsageView>>;
  /** Outstanding validates: room-wide shared (`VS`), allowance (`VRA`), per participant (`VP`). */
  readonly validates: {
    readonly shared: UsageView;
    readonly allowance: UsageView;
    readonly participants: Readonly<Record<string, number>>;
  };
  readonly admittedRecords: number;
  readonly returnedRecords: number;
}

class Usage {
  au = 0;
  links = 0;
  add(cost: number): void {
    this.au += cost;
    this.links += 1;
  }
  remove(cost: number): void {
    this.au -= cost;
    this.links -= 1;
  }
  fits(cost: number, maxCost: number, maxLinks: number): boolean {
    return this.au + cost <= maxCost && this.links + 1 <= maxLinks;
  }
  view(): UsageView {
    return { au: this.au, links: this.links };
  }
}

const ownerKey = (owner: Owner): string => `${owner.kind}\u0000${owner.id}`;

export class AdmissionAccounting {
  /** Per-participant allowance (§5.4): `floor(RES / N)` au and `max(1, floor(1 024 / N))` links. */
  readonly #allowanceCost: number;
  readonly #allowanceLinks: number;
  readonly #leaveCost: number;
  readonly #leaveLinks: number;
  readonly #sharedCost: number;
  /** `F_K(M)`: the per-socket handshake backlog cap and the per-participant cost floor. */
  readonly #frameBound: number;
  readonly #participantCost: number;

  readonly #pools: Record<PoolName, Usage> = {
    allowance: new Usage(),
    shared: new Usage(),
    leave: new Usage(),
    hello: new Usage(),
  };
  readonly #owners = new Map<string, Usage>();
  /** Allowance-pool usage per participant (O1). */
  readonly #allowanceUse = new Map<string, Usage>();
  /** Backlog records still owned by each socket, for the one-time transfer (O6). */
  readonly #socketBacklog = new Map<string, Set<AdmissionRecord>>();
  /** Participants whose leave slot is occupied (O5). */
  readonly #leaveSlots = new Set<string>();
  /** `VS`: outstanding validates whose record is in the shared pool (§4.8.9). */
  readonly #validateShared = new Usage();
  /** `VRA`: outstanding validates whose record is in the allowance pool (§4.8.12). */
  readonly #validateAllowance = new Usage();
  /** `VP(p)`: outstanding validates per participant. */
  readonly #validatesOf = new Map<string, number>();
  #admitted = 0;
  #returned = 0;

  /**
   * @param maxParticipants N, the room's effective `maxParticipants` (fixed at room start).
   * @param maxMessageBytes M, in bytes.
   */
  constructor(maxParticipants: number, maxMessageBytes: number) {
    const n = Math.max(1, Math.floor(maxParticipants));
    this.#allowanceCost = Math.floor(ALLOWANCE_POOL_COST / n);
    this.#allowanceLinks = Math.max(1, Math.floor(POOL_LINKS / n));
    this.#leaveCost = n * LEAVE_SLOT_COST;
    this.#leaveLinks = n;
    this.#frameBound = costBound(maxMessageBytes);
    this.#sharedCost = Math.max(MIN_SHARED_COST, this.#frameBound);
    this.#participantCost = Math.max(MIN_PARTICIPANT_COST, this.#frameBound);
  }

  /**
   * An ordinary frame of participant `p` (§5.6): participant quota, then the allowance pool
   * (only while `p` holds a seat, own allowance and pool total both checked), then the
   * shared pool.
   */
  admitFrame(participantId: string, seated: boolean, cost: number): FrameAdmission {
    const owner: Owner = { kind: "participant", id: participantId };
    const used = this.#owners.get(ownerKey(owner));
    if (used !== undefined && !used.fits(cost, this.#participantCost, PARTICIPANT_LINKS)) {
      return { ok: false, reason: "queue-full" };
    }
    if (seated && this.#allowanceFits(participantId, cost)) {
      return { ok: true, record: this.#add(owner, "allowance", cost, null) };
    }
    if (this.#pools.shared.fits(cost, this.#sharedCost, POOL_LINKS)) {
      return { ok: true, record: this.#add(owner, "shared", cost, null) };
    }
    return { ok: false, reason: "room-overloaded" };
  }

  /** Whether `p`'s leave slot is free (§4.4: a leave sent while it is occupied is not eligible). */
  leaveSlotFree(participantId: string): boolean {
    return !this.#leaveSlots.has(participantId);
  }

  /**
   * An eligible `dk:leave` (§4.4): the participant's leave slot, then its allowance, then
   * the shared pool. The participant quota does not apply. `null` = `room-overloaded`.
   */
  admitLeave(participantId: string, seated: boolean, cost: number): AdmissionRecord | null {
    const owner: Owner = { kind: "participant", id: participantId };
    if (
      cost <= LEAVE_SLOT_COST &&
      !this.#leaveSlots.has(participantId) &&
      this.#pools.leave.fits(cost, this.#leaveCost, this.#leaveLinks)
    ) {
      this.#leaveSlots.add(participantId);
      return this.#add(owner, "leave", cost, participantId);
    }
    if (seated && this.#allowanceFits(participantId, cost)) {
      return this.#add(owner, "allowance", cost, null);
    }
    if (this.#pools.shared.fits(cost, this.#sharedCost, POOL_LINKS)) {
      return this.#add(owner, "shared", cost, null);
    }
    return null;
  }

  /** The hello slot of a deciding socket (§4.3). `null` when all 64 slots are taken. */
  admitHello(connectionId: string): AdmissionRecord | null {
    if (!this.#pools.hello.fits(HELLO_SLOT_COST, HELLO_SLOTS * HELLO_SLOT_COST, HELLO_SLOTS)) {
      return null;
    }
    return this.#add({ kind: "socket", id: connectionId }, "hello", HELLO_SLOT_COST, null);
  }

  /**
   * A frame queued behind `dk:hello` (§4.3): unparsed, charged `F_K(U)` to the shared pool,
   * owned by the socket, at most {@link HANDSHAKE_BACKLOG_LINKS} links and `F_K(M)` au per
   * socket. `null` = overflow (`handshake-backlog`).
   */
  admitBacklog(connectionId: string, bytes: number): AdmissionRecord | null {
    const cost = costBound(bytes);
    const owner: Owner = { kind: "socket", id: connectionId };
    const backlog = this.#socketBacklog.get(connectionId);
    let backlogCost = 0;
    for (const record of backlog ?? []) backlogCost += record.cost;
    if ((backlog?.size ?? 0) + 1 > HANDSHAKE_BACKLOG_LINKS) return null;
    if (backlogCost + cost > this.#frameBound) return null;
    if (!this.#pools.shared.fits(cost, this.#sharedCost, POOL_LINKS)) return null;
    const record = this.#add(owner, "shared", cost, null);
    if (backlog === undefined) this.#socketBacklog.set(connectionId, new Set([record]));
    else backlog.add(record);
    return record;
  }

  /**
   * O6: the handshake committed, so the socket's backlog records now belong to the
   * participant. Owner counters move; pools do not change. Runs at most once per socket,
   * because the socket's record list is removed here. May push the participant over its
   * quota (by ≤ 4 links / F_K(M)); new frames then see the quota as full.
   */
  transfer(connectionId: string, participantId: string): void {
    const backlog = this.#socketBacklog.get(connectionId);
    if (backlog === undefined) return;
    this.#socketBacklog.delete(connectionId);
    const to: Owner = { kind: "participant", id: participantId };
    for (const record of backlog) {
      if (record.released) continue;
      this.#ownerUsage(record.owner, false)?.remove(record.cost);
      this.#dropOwnerIfIdle(record.owner);
      record.owner = to;
      this.#ownerUsage(to, true).add(record.cost);
    }
  }

  /**
   * Returns a record against its current owner and pool, and its allowance charge unless
   * that was already returned (an orphan's, at the deadline). A second call is a no-op.
   */
  release(record: AdmissionRecord): void {
    if (record.released) return;
    record.released = true;
    this.#returned += 1;
    this.#pools[record.pool].remove(record.cost);
    this.#ownerUsage(record.owner, false)?.remove(record.cost);
    this.#dropOwnerIfIdle(record.owner);
    this.#releaseAllowance(record);
    if (record.leaveOf !== null) this.#leaveSlots.delete(record.leaveOf);
    if (record.owner.kind === "socket") {
      const backlog = this.#socketBacklog.get(record.owner.id);
      backlog?.delete(record);
      if (backlog?.size === 0) this.#socketBacklog.delete(record.owner.id);
    }
  }

  /**
   * Slice 4.2 §4.8.12: the record's `validate` passed its deadline. Its owner becomes
   * `orphan(p)` (the participant quota is freed) and `p`'s own allowance charge is returned
   * now. Pool usage, `admitted` and `returned` do not change: the pool is returned by
   * {@link release} when the orphan settles. No-op for a returned record, a record not owned
   * by a participant, or a second call.
   */
  orphan(record: AdmissionRecord): void {
    if (record.released || record.owner.kind !== "participant") return;
    const to: Owner = { kind: "orphan", id: record.owner.id };
    this.#ownerUsage(record.owner, false)?.remove(record.cost);
    this.#dropOwnerIfIdle(record.owner);
    record.owner = to;
    this.#ownerUsage(to, true).add(record.cost);
    this.#releaseAllowance(record);
  }

  /** Whether `p` owns any outstanding record, live or orphaned (limiter pruning, §7.5). */
  hasRecords(participantId: string): boolean {
    return (
      this.#owners.has(ownerKey({ kind: "participant", id: participantId })) ||
      this.#owners.has(ownerKey({ kind: "orphan", id: participantId }))
    );
  }

  /**
   * Slice 4.2 §4.8.9 / §4.8.12: whether participant `p` may start a `validate` for a link
   * holding `record`. `VP(p)` first, then the room limit of the record's pool: at most
   * 256 links and a quarter of that pool's au, or any one hold while the pool holds none.
   */
  validateRefusal(participantId: string, record: AdmissionRecord): ValidateRefusal | null {
    if ((this.#validatesOf.get(participantId) ?? 0) >= VALIDATES_PER_PARTICIPANT) {
      return "queue-full";
    }
    const pool = record.pool === "allowance" ? "allowance" : "shared";
    const held = pool === "allowance" ? this.#validateAllowance : this.#validateShared;
    const quarter =
      pool === "allowance" ? Math.floor(ALLOWANCE_POOL_COST / 4) : Math.floor(this.#sharedCost / 4);
    if (held.links > 0 && !held.fits(record.cost, quarter, VALIDATE_POOL_LINKS)) {
      return "room-overloaded";
    }
    return null;
  }

  /**
   * Counts a `validate` that passed {@link validateRefusal}; call in the same synchronous
   * step. The hold is ended once with {@link endValidate}.
   */
  startValidate(participantId: string, record: AdmissionRecord): ValidateHold {
    const pool = record.pool === "allowance" ? "allowance" : "shared";
    (pool === "allowance" ? this.#validateAllowance : this.#validateShared).add(record.cost);
    this.#validatesOf.set(participantId, (this.#validatesOf.get(participantId) ?? 0) + 1);
    return { participantId, pool, cost: record.cost, ended: false };
  }

  /** Ends a hold (settled, refused after start, or orphan settled). A second call is a no-op. */
  endValidate(hold: ValidateHold): void {
    if (hold.ended) return;
    hold.ended = true;
    (hold.pool === "allowance" ? this.#validateAllowance : this.#validateShared).remove(hold.cost);
    const count = (this.#validatesOf.get(hold.participantId) ?? 1) - 1;
    if (count <= 0) this.#validatesOf.delete(hold.participantId);
    else this.#validatesOf.set(hold.participantId, count);
  }

  snapshot(): AdmissionSnapshot {
    const participants: Record<string, UsageView> = {};
    const sockets: Record<string, UsageView> = {};
    const orphans: Record<string, UsageView> = {};
    for (const [key, usage] of this.#owners) {
      const split = key.indexOf("\u0000");
      const kind = key.slice(0, split);
      const id = key.slice(split + 1);
      const target = kind === "participant" ? participants : kind === "orphan" ? orphans : sockets;
      target[id] = usage.view();
    }
    const allowances: Record<string, UsageView> = {};
    for (const [id, usage] of this.#allowanceUse) allowances[id] = usage.view();
    return {
      pools: {
        allowance: this.#pools.allowance.view(),
        shared: this.#pools.shared.view(),
        leave: this.#pools.leave.view(),
        hello: this.#pools.hello.view(),
      },
      participants,
      sockets,
      orphans,
      allowances,
      validates: {
        shared: this.#validateShared.view(),
        allowance: this.#validateAllowance.view(),
        participants: Object.fromEntries(this.#validatesOf),
      },
      admittedRecords: this.#admitted,
      returnedRecords: this.#returned,
    };
  }

  #allowanceFits(participantId: string, cost: number): boolean {
    const own = this.#allowanceUse.get(participantId);
    const ownFits =
      own === undefined
        ? cost <= this.#allowanceCost && 1 <= this.#allowanceLinks
        : own.fits(cost, this.#allowanceCost, this.#allowanceLinks);
    return ownFits && this.#pools.allowance.fits(cost, ALLOWANCE_POOL_COST, POOL_LINKS);
  }

  #add(owner: Owner, pool: PoolName, cost: number, leaveOf: string | null): AdmissionRecord {
    this.#pools[pool].add(cost);
    this.#ownerUsage(owner, true).add(cost);
    if (pool === "allowance" && owner.kind === "participant") {
      let use = this.#allowanceUse.get(owner.id);
      if (use === undefined) {
        use = new Usage();
        this.#allowanceUse.set(owner.id, use);
      }
      use.add(cost);
    }
    this.#admitted += 1;
    const allowanceOf = pool === "allowance" && owner.kind === "participant" ? owner.id : null;
    return {
      owner,
      pool,
      cost,
      leaveOf,
      allowanceOf,
      allowanceReleased: allowanceOf === null,
      released: false,
    };
  }

  /** Returns the record's own-allowance charge once, by `allowanceOf` (§4.8.12). */
  #releaseAllowance(record: AdmissionRecord): void {
    if (record.allowanceReleased || record.allowanceOf === null) return;
    record.allowanceReleased = true;
    const use = this.#allowanceUse.get(record.allowanceOf);
    use?.remove(record.cost);
    if (use?.links === 0) this.#allowanceUse.delete(record.allowanceOf);
  }

  #ownerUsage(owner: Owner, create: true): Usage;
  #ownerUsage(owner: Owner, create: false): Usage | undefined;
  #ownerUsage(owner: Owner, create: boolean): Usage | undefined {
    const key = ownerKey(owner);
    let usage = this.#owners.get(key);
    if (usage === undefined && create) {
      usage = new Usage();
      this.#owners.set(key, usage);
    }
    return usage;
  }

  #dropOwnerIfIdle(owner: Owner): void {
    const key = ownerKey(owner);
    if (this.#owners.get(key)?.links === 0) this.#owners.delete(key);
  }
}
