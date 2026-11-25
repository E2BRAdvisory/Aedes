/**
 * The whiteboard as the client holds it (P5-T05; 02 section 5.10, 01 section 5.11, R3 of 05). No network, no timers, no
 * React, no stores: `sync.ts` feeds it frames and local edits; the canvas of P5-T06 reads it and listens to its changes.
 *
 * The hub is the authority. Every mutation it accepts bumps ONE room version (an object upsert or remove, the background,
 * a clear; an undo or redo is the mutation it applies, announced by a `wb.action` without version). The model therefore keeps
 * two layers:
 *
 *  - `confirmed`: what the hub said, `Map<objectId, {version, z, body}>` (plus the author), applied in version order only.
 *    A frame that is not exactly `version + 1` is a gap: the model stops applying (status `loading`), keeps the frames that
 *    follow (bounded, as the hub bounds what it holds back) and asks for a snapshot through `hooks.resync`. The snapshot is
 *    assembled part by part and swapped in ONE step, after which the held frames above its version are applied.
 *  - an overlay of the local edits that the hub has not settled yet (optimistic apply). The VIEW of an object (`get`,
 *    `ordered`, the change events) is the newest local operation on it, else the confirmed entry. An edit leaves the overlay
 *    when its echo arrives (the push of our own upsert/remove, which the hub sends BEFORE the ack but a sealed room opens
 *    asynchronously) or when its ack arrives and the version is reached, whichever comes first, or when it fails. Echo and
 *    ack may come in either order and a lost echo is covered by the ack: neither is required.
 *
 * Concurrency, in one rule: the last write the hub applied wins. Another peer's frame always updates `confirmed`; our own
 * edit hides it only while it is pending, and an edit that the hub applied after theirs settles to ours. A failed edit
 * (`wb.locked`, `wb.too_large`, `client.disconnected`...) falls back to the confirmed entry.
 *
 * A snapshot during a local drag: objects the canvas is manipulating are `held` (`beginEdit`). Changes to a held object
 * (remote frame, snapshot swap) update `confirmed` but are not announced; `endEdit` announces the outcome if the edit is
 * abandoned, and a committed edit is simply the next local upsert (it reaches the hub after those changes, so it wins).
 *
 * Paint order (`z`): the wire carries none. A snapshot lists the objects in paint order (the position is the z), a new
 * object goes on top, an upsert keeps its z, and an object that comes back after the hub's undo or redo gets its old z
 * back (the model remembers the z of the last removed objects: the hub keeps it too).
 *
 * Every object that comes from the network goes through `sanitizeReceived` before it can be drawn. One that does not
 * open (sealed and no key here, or refused by the rules) stays in the model as an opaque entry (`body: null`, `opaque`) so
 * that the version stays coherent; it is counted (`stats`) and never drawn.
 *
 * Invariant of a room with `#clavis` (`requireOpened`): an object is drawable only if the relay codec opened it
 * (`wasOpenedByCodec`) or is itself a well-formed sealed wrapper (then it is opaque). Whatever else arrives, plaintext
 * included, is opaque: the codec already refuses it, this is the second barrier against a codec that lets one through.
 */
import { isSealedShape, utf8Length } from '../../signaling/payloads';
import { wasOpenedByCodec } from '../../signaling/sealedFields';
import { WbObjectsMax, WbObjectMaxBytes, WbRoomMaxBytes, type WbMeta, type WbObjectRemoved, type WbObjectUpserted, type WbSnapshot } from '../../signaling/protocol.gen';
import { sanitizeReceived, type WbBody } from './sanitize';

export type WbOpaque = 'sealed' | 'invalid';

/** An object of the board: `body` is `null` only for an opaque entry. */
export interface WbEntry {
  readonly version: number;
  readonly z: number;
  readonly body: WbBody | null;
  readonly opaque: WbOpaque | null;
  readonly authorId: string;
  readonly authorName: string;
}

export type WbStatus = 'idle' | 'loading' | 'ready' | 'error';

export type WbChange =
  /** An object appeared or changed. `local`: caused by an edit of this client (the canvas already shows it). */
  | { readonly kind: 'upsert'; readonly id: string; readonly entry: WbEntry; readonly local: boolean }
  | { readonly kind: 'remove'; readonly id: string; readonly local: boolean }
  /**
   * The board was replaced by a snapshot: only the objects that differ are listed (held objects excluded); an object is
   * "different" when its hub version, its entry kind or the local edit shown over it changed. `reordered`: the relative
   * stacking order of objects that stay changed (read `ordered()` again); new objects are placed by their `z`.
   */
  | { readonly kind: 'snapshot'; readonly upserted: readonly string[]; readonly removed: readonly string[]; readonly reordered: boolean }
  /** The hub cleared the board (objects with a pending local edit follow as `upsert`). */
  | { readonly kind: 'clear' }
  /** The model was emptied (other room, exit): drop everything. */
  | { readonly kind: 'reset' };

export type ResyncReason = 'gap' | 'uninitialised' | 'order' | 'stale' | 'overflow';

export interface WbModelHooks {
  /** A snapshot is needed (the model is `loading`). Called at every detection; `sync.ts` keeps one request in flight. */
  resync(reason: ResyncReason): void;
  /** Status, version or counters changed. */
  state?(): void;
  /** A snapshot was swapped in; `meta` is that of its part 1 (flags and background to mirror). */
  snapshotApplied?(info: { readonly version: number; readonly meta: WbMeta | undefined }): void;
  /** The snapshot in assembly was dropped (superseded, out of order, too big): the request is over. */
  snapshotAbandoned?(): void;
}

export interface WbModelOptions {
  /** Our own peerId (`null` before the join): decides which pushes are the echo of a local edit. */
  selfId: () => string | null;
  /** The room has `#clavis`: nothing that the codec did not open may be drawn (see the invariant above). */
  requireOpened?: () => boolean;
}

export interface WbStats {
  /** Objects with a body (drawable). */
  readonly objects: number;
  /** Entries that do not open (sealed without a key, refused by the rules). */
  readonly opaque: number;
  /** Objects the last snapshot declared and did not deliver (dropped by the codec, e.g. a wrong key). */
  readonly missing: number;
}

/** Frames held while the model is not `ready`: the hub closes a member that waits for more (`wbHeldMaxFrames`). */
export const HELD_FRAMES_MAX = 256;
/** ... and the bytes they take (`wbHeldMaxBytes`, 2 MiB at the hub); a frame is counted by its object as JSON. */
export const HELD_BYTES_MAX = 2 << 20;
/** Snapshot parts of a full board (16 MiB) cannot exceed this: every part holds at least one object of at most 512 KiB. */
export const SNAPSHOT_PARTS_MAX = Math.ceil((2 * WbRoomMaxBytes) / WbObjectMaxBytes);
/** The z of this many removed objects is remembered for the hub's undo (the history is 100 deep). */
const TOMBSTONES_MAX = 128;
/** Snapshot ids remembered as finished or superseded: a late part of one of them is ignored. */
const DEAD_IDS_MAX = 16;

type Frame =
  | { readonly t: 'upsert'; readonly version: number; readonly id: string; readonly senderId: string | undefined; readonly authorId: string; readonly authorName: string; readonly object: unknown }
  | { readonly t: 'remove'; readonly version: number; readonly id: string; readonly senderId: string | undefined }
  | { readonly t: 'bg'; readonly version: number; readonly color: string | null }
  | { readonly t: 'clear'; readonly version: number };

interface Op {
  readonly opId: number;
  readonly id: string;
  readonly kind: 'upsert' | 'remove';
  readonly body: WbBody | null;
  readonly z: number;
  ackVersion: number | undefined;
}

interface Assembly {
  readonly id: string;
  readonly version: number;
  readonly parts: number;
  next: number;
  readonly objects: WbSnapshot['objects'][number][];
  meta: WbMeta | undefined;
}

function admit(object: unknown, requireOpened: boolean): { body: WbBody | null; opaque: WbOpaque | null } {
  if (isSealedShape(object)) return { body: null, opaque: 'sealed' };
  if (requireOpened && !wasOpenedByCodec(object)) return { body: null, opaque: 'invalid' };
  const r = sanitizeReceived(object);
  return r.ok ? { body: r.body, opaque: null } : { body: null, opaque: 'invalid' };
}

const sameView = (a: WbEntry | undefined, b: WbEntry | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.body === b.body && a.z === b.z && a.opaque === b.opaque);

export class WhiteboardModel {
  private confirmed = new Map<string, WbEntry>();
  private opaqueCount = 0;
  private ops = new Map<string, Op[]>();
  private opById = new Map<number, Op>();
  private opSeq = 0;
  private zseq = 0;
  private provisionalZ = 0;
  private readonly tombstones = new Map<string, number>();
  private restoreArmed = false;

  private roomId: string | null = null;
  private versionNow = 0;
  private bgNow: string | null = null;
  private statusNow: WbStatus = 'idle';
  private missingNow = 0;

  private asm: Assembly | null = null;
  private readonly dead: string[] = [];
  private held: Frame[] = [];
  private heldBytes = 0;
  /** The held frames overflowed: the snapshot that was asked for covers them, so nothing more is held until it is applied. */
  private overflowed = false;

  private readonly editing = new Set<string>();
  private readonly deferred = new Set<string>();

  private readonly listeners = new Set<(c: WbChange) => void>();
  private orderCache: { rev: number; list: readonly (readonly [string, WbEntry])[] } | null = null;
  private rev = 0;
  private disposed = false;

  constructor(
    private readonly hooks: WbModelHooks,
    private readonly options: WbModelOptions,
  ) {}

  // ---- reading ----------------------------------------------------------------------------------------------------

  get version(): number {
    return this.versionNow;
  }
  get status(): WbStatus {
    return this.statusNow;
  }
  /** Background colour (`#rrggbb`) as the hub last said, `null` = default. */
  get background(): string | null {
    return this.bgNow;
  }
  get room(): string | null {
    return this.roomId;
  }
  /** Parts of a snapshot are being collected. */
  get assembling(): boolean {
    return this.asm !== null;
  }

  /** The object as the board shows it (local edits over the hub's entry); `undefined` = not on the board. */
  get(id: string): WbEntry | undefined {
    return this.view(id);
  }

  has(id: string): boolean {
    return this.view(id) !== undefined;
  }

  /** What the hub says is there (without the local edits that wait for it). */
  confirmedEntry(id: string): WbEntry | undefined {
    return this.confirmed.get(id);
  }

  /** The board in paint order (bottom first). Stable between changes: the same array until something changes. */
  ordered(): readonly (readonly [string, WbEntry])[] {
    if (this.orderCache?.rev === this.rev) return this.orderCache.list;
    const out: (readonly [string, WbEntry])[] = [];
    for (const id of this.confirmed.keys()) {
      const e = this.view(id);
      if (e) out.push([id, e]);
    }
    for (const [id, list] of this.ops) {
      if (this.confirmed.has(id)) continue;
      const e = list.length > 0 ? this.view(id) : undefined;
      if (e) out.push([id, e]);
    }
    out.sort((a, b) => a[1].z - b[1].z);
    this.orderCache = { rev: this.rev, list: out };
    return out;
  }

  /** Number of objects on the board as shown. */
  get size(): number {
    return this.ordered().length;
  }

  stats(): WbStats {
    let objects = 0;
    for (const id of this.confirmed.keys()) if (this.view(id)?.body) objects++;
    for (const id of this.ops.keys()) if (!this.confirmed.has(id) && this.view(id)?.body) objects++;
    return { objects, opaque: this.opaqueCount, missing: this.missingNow };
  }

  /** Local edits that the hub has not settled. */
  get pendingEdits(): number {
    return this.opById.size;
  }

  subscribe(listener: (change: WbChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // ---- lifecycle --------------------------------------------------------------------------------------------------

  /**
   * A `room.joined` (join, resume, rebuild, breakout move). The metadata is authoritative for the version and the
   * background. A board with objects is awaited as a snapshot (the hub pushes it right after); the objects already
   * shown stay until it arrives (no flicker on a resume) unless the room is another one, in which case nothing stays.
   */
  join(roomId: string, meta: WbMeta): void {
    if (this.disposed) return;
    if (this.roomId !== null && this.roomId !== roomId) this.clearAll();
    this.roomId = roomId;
    this.dropAssembly(false);
    this.dead.length = 0;
    this.clearHeld();
    this.restoreArmed = false;
    this.versionNow = meta.version;
    this.bgNow = meta.bgColor ?? null;
    this.missingNow = 0;
    if (meta.objectCount === 0) {
      this.swap(new Map(), 0);
      this.statusNow = 'ready';
    } else {
      this.statusNow = 'loading';
    }
    this.touch();
  }

  /** The user left, or was thrown out: nothing of the board stays. */
  reset(): void {
    if (this.disposed) return;
    this.clearAll();
  }

  dispose(): void {
    if (this.disposed) return;
    this.clearAll();
    this.disposed = true;
    this.listeners.clear();
  }

  /** A snapshot has been asked for (or is awaited): from now on frames are held, not applied. */
  beginLoad(): void {
    if (this.statusNow === 'loading') return;
    this.statusNow = 'loading';
    this.touch();
  }

  /** The request for a snapshot failed for good: frames stay held and the status says so; `beginLoad` starts over. */
  failLoad(): void {
    if (this.statusNow === 'ready') return;
    this.statusNow = 'error';
    this.touch();
  }

  /** The assembly the sync is waiting for did not finish in time. */
  abandonAssembly(): void {
    this.dropAssembly(true);
  }

  // ---- frames from the hub ------------------------------------------------------------------------------------------

  applyUpsert(msg: { readonly senderId?: string | undefined; readonly payload: WbObjectUpserted }): void {
    const p = msg.payload;
    this.ingest({ t: 'upsert', version: p.version, id: p.objectId, senderId: msg.senderId, authorId: p.authorId, authorName: p.authorName, object: p.object });
  }

  applyRemove(msg: { readonly senderId?: string | undefined; readonly payload: WbObjectRemoved }): void {
    this.ingest({ t: 'remove', version: msg.payload.version, id: msg.payload.objectId, senderId: msg.senderId });
  }

  /**
   * `wb.action`. `bgcolor` and `clear` are mutations with a version; `undo`/`redo` announce that the next mutation restores
   * something (its z is the old one); the others (open, close, lock, unlock, participant_names) do not concern the objects.
   */
  applyAction(a: { readonly action: string; readonly color?: string | undefined; readonly version?: number | undefined }): void {
    if (this.disposed) return;
    if (a.action === 'bgcolor' && a.version !== undefined) {
      this.ingest({ t: 'bg', version: a.version, color: a.color ?? null });
    } else if (a.action === 'clear' && a.version !== undefined) {
      this.ingest({ t: 'clear', version: a.version });
    } else if (a.action === 'undo' || a.action === 'redo') {
      this.restoreArmed = true;
    }
  }

  private ingest(f: Frame): void {
    if (this.disposed) return;
    if (this.statusNow !== 'ready') {
      this.hold(f);
      if (this.statusNow === 'idle') this.hooks.resync('uninitialised');
      return;
    }
    if (f.version <= this.versionNow) return; // already covered (a snapshot, a duplicate)
    if (f.version !== this.versionNow + 1) {
      this.statusNow = 'loading';
      this.hold(f);
      this.touch();
      this.hooks.resync('gap');
      return;
    }
    this.apply(f);
    this.versionNow = f.version;
    this.settleAcked();
    this.touch();
  }

  private clearHeld(): void {
    this.held = [];
    this.heldBytes = 0;
    this.overflowed = false;
  }

  /**
   * Frames that arrive while a snapshot is awaited. Everything that arrives before the snapshot is frozen is inside it
   * (the hub holds back what comes after), so what is kept is only a safety net, bounded in number and bytes like the hub's
   * own. Past a bound the net is dropped and the snapshot is asked for (once): nothing more is held until it is applied.
   */
  private hold(f: Frame): void {
    if (this.overflowed) return;
    const bytes = f.t === 'upsert' ? utf8Length(JSON.stringify(f.object)) + 256 : 256;
    if (this.held.length >= HELD_FRAMES_MAX || this.heldBytes + bytes > HELD_BYTES_MAX) {
      this.held = [];
      this.heldBytes = 0;
      this.overflowed = true;
      this.hooks.resync('overflow');
      return;
    }
    this.held.push(f);
    this.heldBytes += bytes;
  }

  private apply(f: Frame): void {
    const armed = this.restoreArmed;
    this.restoreArmed = false;
    switch (f.t) {
      case 'upsert':
        this.applyUpsertFrame(f, armed);
        break;
      case 'remove':
        this.applyRemoveFrame(f);
        break;
      case 'bg':
        this.bgNow = f.color;
        break;
      case 'clear':
        this.applyClear();
        break;
    }
  }

  private mustBeOpened(): boolean {
    return this.options.requireOpened?.() ?? false;
  }

  private isReady(): boolean {
    return this.statusNow === 'ready';
  }

  private isMine(senderId: string | undefined): boolean {
    const self = this.options.selfId();
    return self !== null && senderId === self;
  }

  private applyUpsertFrame(f: Extract<Frame, { t: 'upsert' }>, armed: boolean): void {
    const before = this.view(f.id);
    const prev = this.confirmed.get(f.id);
    const mine = this.isMine(f.senderId) && f.authorId === this.options.selfId();
    const echoed = mine ? this.takeEcho(f.id, 'upsert', f.version) : undefined;
    // our own pending upsert: the hub applied exactly what we sent, keep our body (no re-parse, no repaint of what is on screen)
    const entry = echoed?.body ? { body: echoed.body, opaque: null } : admit(f.object, this.mustBeOpened());
    let z: number;
    if (prev) {
      z = prev.z;
    } else {
      const old = armed ? this.tombstones.get(f.id) : undefined;
      if (old !== undefined) {
        z = old;
        this.tombstones.delete(f.id);
      } else {
        z = ++this.zseq;
      }
    }
    this.zseq = Math.max(this.zseq, z);
    this.putConfirmed(f.id, { version: f.version, z, body: entry.body, opaque: entry.opaque, authorId: f.authorId, authorName: f.authorName });
    this.announce(f.id, before, this.view(f.id), false);
  }

  private applyRemoveFrame(f: Extract<Frame, { t: 'remove' }>): void {
    const before = this.view(f.id);
    if (this.isMine(f.senderId)) this.takeEcho(f.id, 'remove', f.version);
    const prev = this.confirmed.get(f.id);
    if (prev) {
      this.tombstones.delete(f.id);
      this.tombstones.set(f.id, prev.z);
      while (this.tombstones.size > TOMBSTONES_MAX) {
        const oldest = this.tombstones.keys().next();
        if (oldest.done) break;
        this.tombstones.delete(oldest.value);
      }
      this.delConfirmed(f.id);
    }
    this.announce(f.id, before, this.view(f.id), false);
  }

  private applyClear(): void {
    const held = [...this.confirmed.keys()].filter((id) => this.editing.has(id));
    this.confirmed = new Map();
    this.opaqueCount = 0;
    this.tombstones.clear();
    this.bump();
    this.emit({ kind: 'clear' });
    // what a pending local edit still shows comes back after the clear; a held object learns its outcome at `endEdit`
    for (const id of held) this.deferred.add(id);
    for (const id of this.ops.keys()) {
      const after = this.view(id);
      if (after !== undefined) this.announce(id, undefined, after, false);
    }
  }

  // ---- snapshots --------------------------------------------------------------------------------------------------

  /**
   * One part of a snapshot (`wb.snapshot`). A new `snapshotId` starts with part 1 and supersedes the one in flight (its
   * partial content is discarded); a part of a superseded or finished id, a duplicate and a part that does not belong to a
   * started assembly are ignored; a part out of order breaks the assembly (never applied partly) and asks for a new snapshot.
   * The board changes only when the last part is in, in one step.
   */
  applySnapshotPart(p: WbSnapshot): void {
    if (this.disposed) return;
    if (this.dead.includes(p.snapshotId)) return;
    if (p.parts > SNAPSHOT_PARTS_MAX) {
      this.abandon(p.snapshotId);
      return;
    }
    let asm = this.asm;
    if (asm?.id !== p.snapshotId) {
      if (p.part !== 1) return; // the head of this snapshot was never seen: nothing to assemble
      if (asm) this.markDead(asm.id);
      asm = { id: p.snapshotId, version: p.version, parts: p.parts, next: 1, objects: [], meta: undefined };
      this.asm = asm;
    } else {
      if (p.part < asm.next) return; // duplicate
      if (p.part > asm.next || p.parts !== asm.parts || p.version !== asm.version) {
        this.abandon(p.snapshotId);
        this.hooks.resync('order');
        return;
      }
    }
    if (asm.objects.length + p.objects.length > WbObjectsMax) {
      this.abandon(p.snapshotId);
      return;
    }
    if (p.meta) asm.meta = p.meta;
    for (const o of p.objects) asm.objects.push(o);
    asm.next = p.part + 1;
    if (p.part === asm.parts) this.finishAssembly(asm);
  }

  private finishAssembly(asm: Assembly): void {
    this.asm = null;
    this.markDead(asm.id);
    if (asm.version < this.versionNow) {
      // older than what we already know (the version of the join, or applied frames): never go back
      this.hooks.snapshotAbandoned?.();
      this.hooks.resync('stale');
      return;
    }
    const next = new Map<string, WbEntry>();
    const mustOpen = this.mustBeOpened();
    for (const o of asm.objects) {
      const a = admit(o.object, mustOpen);
      next.delete(o.objectId); // a repeated id moves to the position of its last occurrence
      next.set(o.objectId, { version: o.version, z: 0, body: a.body, opaque: a.opaque, authorId: o.authorId, authorName: o.authorName });
    }
    let z = 0;
    for (const [id, e] of next) next.set(id, { ...e, z: ++z });
    this.missingNow = Math.max(0, (asm.meta?.objectCount ?? next.size) - asm.objects.length);
    this.swap(next, z);
    this.versionNow = asm.version;
    if (asm.meta) this.bgNow = asm.meta.bgColor ?? null;
    this.statusNow = 'ready';
    this.restoreArmed = false;
    this.settleAcked();
    this.hooks.snapshotApplied?.({ version: asm.version, meta: asm.meta });
    this.touch();
    const frames = this.held;
    this.clearHeld();
    for (const f of frames) if (f.version > this.versionNow || !this.isReady()) this.ingest(f);
  }

  /** Replaces `confirmed` by `next` and announces the difference as seen through the overlay. */
  private swap(next: Map<string, WbEntry>, zseq: number): void {
    const ids = new Set<string>([...this.confirmed.keys(), ...next.keys(), ...this.ops.keys()]);
    const before = new Map<string, WbEntry | undefined>();
    for (const id of ids) before.set(id, this.view(id));
    const previous = this.confirmed;
    const survivors = [...previous].sort((x, y) => x[1].z - y[1].z).map(([id]) => id).filter((id) => next.has(id));
    const stay = [...next.keys()].filter((id) => previous.has(id));
    const reordered = survivors.some((id, i) => id !== stay[i]);
    this.confirmed = next;
    this.opaqueCount = 0;
    for (const e of next.values()) if (e.opaque) this.opaqueCount++;
    this.zseq = zseq;
    this.provisionalZ = Math.max(this.provisionalZ, zseq);
    this.tombstones.clear();
    this.bump();
    const upserted: string[] = [];
    const removed: string[] = [];
    for (const id of ids) {
      const b = before.get(id);
      const a = this.view(id);
      // the hub version names the content of an object; under a pending local edit what is shown is that edit
      const same = this.ops.has(id) ? sameView(b, a) : b?.version === a?.version && b?.opaque === a?.opaque && (b === undefined) === (a === undefined);
      if (same) continue;
      if (this.editing.has(id)) {
        this.deferred.add(id);
        continue;
      }
      (a === undefined ? removed : upserted).push(id);
    }
    if (upserted.length > 0 || removed.length > 0 || reordered) this.emit({ kind: 'snapshot', upserted, removed, reordered });
  }

  private markDead(id: string): void {
    if (!this.dead.includes(id)) this.dead.push(id);
    if (this.dead.length > DEAD_IDS_MAX) this.dead.shift();
  }

  /** The snapshot `id` cannot be applied (broken, too big): never accept a part of it, and tell the sync the request is over. */
  private abandon(id: string): void {
    this.markDead(id);
    if (this.asm?.id === id) this.asm = null;
    this.hooks.snapshotAbandoned?.();
  }

  private dropAssembly(notify: boolean): void {
    if (!this.asm) return;
    this.markDead(this.asm.id);
    this.asm = null;
    if (notify) this.hooks.snapshotAbandoned?.();
  }

  // ---- local edits (optimistic) -------------------------------------------------------------------------------------

  /** Shows `body` (already sanitised, within the limits) now and returns the handle of the edit for `ackOp`/`failOp`. */
  stageUpsert(id: string, body: WbBody): number {
    const before = this.view(id);
    const z = this.confirmed.get(id)?.z ?? this.nextProvisionalZ(id);
    const op = this.addOp({ id, kind: 'upsert', body, z });
    this.announce(id, before, this.view(id), true);
    this.touch();
    return op.opId;
  }

  stageRemove(id: string): number {
    const before = this.view(id);
    const op = this.addOp({ id, kind: 'remove', body: null, z: 0 });
    this.announce(id, before, this.view(id), true);
    this.touch();
    return op.opId;
  }

  /** The hub accepted the edit at `version`. It leaves the overlay when that version is reached (or its echo came). */
  ackOp(opId: number, version: number): void {
    const op = this.opById.get(opId);
    if (!op) return;
    op.ackVersion = version;
    this.settleAcked();
    this.touch();
  }

  /** The hub refused the edit, or it never got there: the object goes back to what the hub has. */
  failOp(opId: number): void {
    const op = this.opById.get(opId);
    if (!op) return;
    const before = this.view(op.id);
    this.dropOp(op);
    this.announce(op.id, before, this.view(op.id), false);
    this.touch();
  }

  private nextProvisionalZ(id: string): number {
    const list = this.ops.get(id);
    const own = list?.find((o) => o.kind === 'upsert')?.z; // a second edit of a new object keeps the place of the first
    if (own !== undefined) return own;
    this.provisionalZ = Math.max(this.provisionalZ, this.zseq) + 1;
    return this.provisionalZ;
  }

  private addOp(o: Omit<Op, 'opId' | 'ackVersion'>): Op {
    const op: Op = { ...o, opId: ++this.opSeq, ackVersion: undefined };
    const list = this.ops.get(o.id);
    if (list) list.push(op);
    else this.ops.set(o.id, [op]);
    this.opById.set(op.opId, op);
    this.bump();
    return op;
  }

  private dropOp(op: Op): void {
    this.opById.delete(op.opId);
    const list = this.ops.get(op.id);
    if (list) {
      const i = list.indexOf(op);
      if (i >= 0) list.splice(i, 1);
      if (list.length === 0) this.ops.delete(op.id);
    }
    this.bump();
  }

  /** The oldest pending edit of `id` that this push is the echo of (by version when its ack came first, else FIFO). */
  private takeEcho(id: string, kind: Op['kind'], version: number): Op | undefined {
    const list = this.ops.get(id);
    if (!list) return undefined;
    const op = list.find((o) => o.kind === kind && o.ackVersion === version) ?? list.find((o) => o.kind === kind && o.ackVersion === undefined);
    if (op) this.dropOp(op);
    return op;
  }

  /** Edits whose ack arrived and whose version the board has reached are settled: the confirmed entry takes over. */
  private settleAcked(): void {
    for (const op of [...this.opById.values()]) {
      if (op.ackVersion === undefined || op.ackVersion > this.versionNow) continue;
      const before = this.view(op.id);
      this.dropOp(op);
      this.announce(op.id, before, this.view(op.id), false);
    }
  }

  // ---- objects under manipulation -----------------------------------------------------------------------------------

  /** The canvas is dragging/transforming `id`: changes that arrive for it are kept, not announced, until `endEdit`. */
  beginEdit(id: string): void {
    this.editing.add(id);
  }

  /**
   * End of the manipulation. `commit: true`: the caller sends the final state as an upsert (it wins over whatever arrived
   * meanwhile, being later at the hub). `commit: false`: the manipulation was abandoned, what arrived meanwhile is announced.
   */
  endEdit(id: string, commit: boolean): void {
    if (!this.editing.delete(id)) return;
    if (!this.deferred.delete(id) || commit) return;
    const e = this.view(id);
    this.emit(e ? { kind: 'upsert', id, entry: e, local: false } : { kind: 'remove', id, local: false });
  }

  /**
   * Announces the current view of `id` (`upsert` or `remove`, never `local`) even if the canvas held it: the canvas calls it
   * when an edit of its own was refused before it reached the model, so that what the hub has wins on the screen.
   */
  reannounce(id: string): void {
    this.deferred.delete(id);
    const e = this.view(id);
    this.emit(e ? { kind: 'upsert', id, entry: e, local: false } : { kind: 'remove', id, local: false });
  }

  isEditing(id: string): boolean {
    return this.editing.has(id);
  }

  // ---- internals --------------------------------------------------------------------------------------------------

  private view(id: string): WbEntry | undefined {
    const list = this.ops.get(id);
    const last = list?.[list.length - 1];
    const base = this.confirmed.get(id);
    if (!last) return base;
    if (last.kind === 'remove') return undefined;
    return {
      version: base?.version ?? 0,
      z: base?.z ?? last.z,
      body: last.body,
      opaque: null,
      authorId: this.options.selfId() ?? base?.authorId ?? '',
      authorName: base?.authorName ?? '',
    };
  }

  private putConfirmed(id: string, e: WbEntry): void {
    const prev = this.confirmed.get(id);
    if (prev?.opaque) this.opaqueCount--;
    if (e.opaque) this.opaqueCount++;
    this.confirmed.set(id, e);
    this.bump();
  }

  private delConfirmed(id: string): void {
    const prev = this.confirmed.get(id);
    if (!prev) return;
    if (prev.opaque) this.opaqueCount--;
    this.confirmed.delete(id);
    this.bump();
  }

  private clearAll(): void {
    this.confirmed = new Map();
    this.opaqueCount = 0;
    this.ops.clear();
    this.opById.clear();
    this.tombstones.clear();
    this.clearHeld();
    this.asm = null;
    this.dead.length = 0;
    this.editing.clear();
    this.deferred.clear();
    this.zseq = 0;
    this.provisionalZ = 0;
    this.versionNow = 0;
    this.bgNow = null;
    this.missingNow = 0;
    this.roomId = null;
    this.restoreArmed = false;
    this.statusNow = 'idle';
    this.bump();
    this.emit({ kind: 'reset' });
    this.touch();
  }

  /** Announces what changed for `id` between two views, unless the canvas holds the object. */
  private announce(id: string, before: WbEntry | undefined, after: WbEntry | undefined, local: boolean): void {
    if (sameView(before, after)) return;
    if (this.editing.has(id) && !local) {
      this.deferred.add(id);
      return;
    }
    this.emit(after ? { kind: 'upsert', id, entry: after, local } : { kind: 'remove', id, local });
  }

  private emit(change: WbChange): void {
    for (const l of [...this.listeners]) {
      try {
        l(change);
      } catch {
        // a listener must not break the model
      }
    }
  }

  private bump(): void {
    this.rev++;
  }

  private touch(): void {
    this.hooks.state?.();
  }
}
