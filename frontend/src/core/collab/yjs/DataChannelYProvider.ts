/**
 * Yjs provider over the `reliable-collab` DataChannel (02 section 7.2.3).
 *
 * Wire format: one Yjs frame is `0xA1 | kind | docIdLen | docId | y-protocols message` (built by `DataChannelMux`).
 *  - `kind` 0x00 `yjs.sync`: sync step 1 (state vector) or step 2 (missing updates); sent to a peer whenever its channel opens;
 *  - `kind` 0x01 `yjs.update`: incremental update, sent to every open channel;
 *  - `kind` 0x02 `yjs.awareness`: presence, sanitised on the way in (see `awarenessGuard.ts`).
 *
 * Fragmentation. [02] 7.2.3 says frames above `maxMessageSize` "are split by Yjs update boundaries" but defines no
 * binary fragment, and Yjs cannot cut a single struct or a step 2. SPEC GAP (to be settled in [02]): this provider
 * sends a y-protocols message as one frame whenever it fits the peer's effective frame budget (`transport.frameLimit`,
 * the connection's `maxMessageSize`, at most 64 KiB, 16 KiB when unknown); only a message that cannot fit is split, with
 * an Aedes extension that standard peers ignore. A chunk travels in a `sync`/`update` frame whose y-protocols message
 * type is `MESSAGE_FRAGMENT` (3, unknown to y-protocols):
 *     varUint 3 | varUint innerKind (0 sync, 1 update) | varUint fid | varUint i | varUint n | varUint8Array chunk
 * (all varUint are lib0 LEB128). The channel is ordered and reliable, so chunks must arrive in order; a gap drops the
 * reassembly. `fragments.golden` in the tests pins the exact bytes.
 *
 * Healing. A frame that is dropped or not sent (rate limit, discarded reassembly, reassembly timeout, send failure,
 * deferred buffer full) leaves the CRDT behind: later updates of that author wait as "pending structs". So every such
 * loss, and every pending struct, schedules a debounced, capped sync step 1 with that peer (`scheduleResync`).
 *
 * The peer on the other side of a channel is possibly hostile. Every inbound frame is checked and then applied or dropped
 * and counted in `stats`; nothing throws to the caller, and memory is bounded by: a rate limit per peer (frames and
 * bytes), at most `MAX_REASSEMBLIES_PER_PEER` partial messages and `MAX_REASSEMBLY_BYTES_PER_PEER` bytes per peer, a 30 s
 * reassembly timeout, `MAX_MESSAGE_BYTES` per logical message, a bounded deferred buffer and `maxDocBytes` for the
 * document. The sender identity is always the channel owner, never a field of the payload.
 *
 * Document size. Past `maxDocBytes` remote updates of non-privileged peers are refused; privileged peers (presenters)
 * are still applied, and the size is recomputed after every change, so a presenter's clear brings the document back
 * under the limit (then everybody resyncs). A LOCAL change whose update would exceed `MAX_MESSAGE_BYTES` is undone
 * right away (`undoScope`), so the local copy never diverges from what could be sent, and `onLocalRejected` fires.
 */
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { applyAwarenessUpdate, encodeAwarenessUpdate, type Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { DCFragCountMax, DCFragTimeoutSec, DCYjsUpdateMaxBytes } from '../../signaling/protocol.gen';
import type { SessionClock } from '../../webrtc/PeerSession';
import { decodeAwarenessEntries, encodeAwarenessEntries, sanitizeState, type AwarenessEntry } from './awarenessGuard';

export type YjsKind = 'sync' | 'update' | 'awareness';

/** Frame budget when the transport does not know the connection's `maxMessageSize`. */
export const FRAME_MAX_BYTES = 16 * 1024;
/** Largest chunk accepted from a peer. */
export const RECV_CHUNK_MAX_BYTES = 64 * 1024;
export const MESSAGE_FRAGMENT = 3;
/**
 * Aedes extension, kind `sync`, one byte: `varUint 4`. "My state is too large for one message, I cannot answer your step 1":
 * the receiver warns its user; the sender pushes its whole state when its document is back under the limit.
 */
export const MESSAGE_OVERFLOW = 4;
/** Largest logical message (before/after fragmentation) and largest accepted reassembly. */
export const MAX_MESSAGE_BYTES = DCYjsUpdateMaxBytes;
export const MAX_REASSEMBLIES_PER_PEER = 4;
export const MAX_REASSEMBLY_BYTES_PER_PEER = 2 * MAX_MESSAGE_BYTES;
export const REASSEMBLY_TIMEOUT_MS = DCFragTimeoutSec * 1000;
/** Below `MAX_MESSAGE_BYTES` by a margin (step 2 framing, and the growth between two size checks), so the whole state always fits one message. */
export const DEFAULT_MAX_DOC_BYTES = MAX_MESSAGE_BYTES - 64 * 1024;
export const MAX_CLIENTS_PER_PEER = 8;
/** Token buckets per peer: burst, refill per second. */
export const RATE_FRAMES = { burst: 512, perSec: 256 };
export const RATE_BYTES = { burst: 4 * 1024 * 1024, perSec: 2 * 1024 * 1024 };
export const RESYNC_DELAY_MS = 1000;
export const RESYNC_MAX_PER_WINDOW = 5;
export const RESYNC_WINDOW_MS = 60_000;
/** Unapplied data (pending structs + delete sets) kept at most this big, encoded. */
export const MAX_PENDING_BYTES = 256 * 1024;
export const MAX_DEFERRED = 16;
export const MAX_DEFERRED_BYTES = 4 * 1024 * 1024;
const DOC_CHECK_EVERY_BYTES = 32 * 1024;
const FRAGMENT_OVERHEAD = 32;
const MIN_CHUNK = 64;
/** Awareness ids of remote clients live in their own range (see `onAwareness`). */
const SYNTHETIC_ID_BASE = 0x40000000;

export interface YProviderTransport {
  send: (peerId: string, kind: YjsKind, docId: string, data: Uint8Array) => Promise<void>;
  onFrame: (fn: (peerId: string, frame: { kind: YjsKind; docId: string; data: Uint8Array }) => void) => () => void;
  onEvent: (fn: (event: { type: 'open' | 'close'; peerId: string; channel: 'collab' | 'file' }) => void) => () => void;
  openPeers: () => string[];
  /** Frame budget (bytes, header included) of the connection to `peerId`. Default 16 KiB. */
  frameLimit?: (peerId: string) => number;
}

/** Adapter for the real `DataChannelMux` (structural, so this file does not import it). */
export interface MuxLike {
  sendYjs: (peerId: string, kind: YjsKind, docId: string, data: Uint8Array) => Promise<void>;
  onYjs: (fn: (peerId: string, frame: { kind: YjsKind; docId: string; data: Uint8Array }) => void) => () => void;
  onEvent: (fn: (event: { type: string; peerId: string; channel?: string }) => void) => () => void;
  openPeers: () => string[];
  maxFrameBytes?: (peerId: string) => number;
}

export function muxTransport(mux: MuxLike): YProviderTransport {
  return {
    send: (peerId, kind, docId, data) => mux.sendYjs(peerId, kind, docId, data),
    onFrame: (fn) => mux.onYjs(fn),
    onEvent: (fn) =>
      mux.onEvent((e) => {
        if ((e.type === 'open' || e.type === 'close') && (e.channel === 'collab' || e.channel === 'file')) fn({ type: e.type, peerId: e.peerId, channel: e.channel });
      }),
    openPeers: () => mux.openPeers(),
    frameLimit: (peerId) => mux.maxFrameBytes?.(peerId) ?? FRAME_MAX_BYTES,
  };
}

export interface ProviderStats {
  /** Frames and messages dropped, by reason. Counters only: never content. */
  malformed: number;
  rateLimited: number;
  denied: number;
  oversized: number;
  fragmentsDropped: number;
  docTooLarge: number;
  awarenessRejected: number;
  sendFailed: number;
  applied: number;
  deferred: number;
  resyncs: number;
  localRejected: number;
  /** Updates refused because a delete range points at state that does not exist (here or in the update itself). */
  invalid: number;
  /** Times unapplied data (pending structs / delete sets) was discarded. */
  pendingDropped: number;
  /** Exact measurements of the whole document (each one re-encodes it): must not grow with hostile traffic. */
  measured: number;
}

export type WriteVerdict = boolean | 'defer';

export interface DataChannelYProviderOptions {
  doc: Y.Doc;
  docId: string;
  transport: YProviderTransport;
  awareness?: Awareness;
  /** May a step 2 / update of this channel owner change the document? `'defer'` = not known yet: keep it for `releaseDeferred()`. */
  canWrite: (peerId: string) => WriteVerdict;
  /** Peers whose updates are applied even when the document is over its limit (presenters). */
  isPrivileged?: (peerId: string) => boolean;
  /** Server-attested display name of a peer (cursor labels). */
  nameOf?: (peerId: string) => string | undefined;
  clock?: SessionClock;
  maxDocBytes?: number;
  /** Upper bound of the frame budget (tests). */
  frameMaxBytes?: number;
  /** First fragment id (tests: deterministic bytes). */
  initialFid?: number;
  /** Types of the document that a local change may touch: enables the undo of an oversized local change. */
  undoScope?: ConstructorParameters<typeof Y.UndoManager>[0];
  /** The document passed (`true`) or went back under (`false`) `maxDocBytes`. */
  onLimitChange?: (reached: boolean) => void;
  /** A local change was too large to send and has been undone. */
  onLocalRejected?: () => void;
  /** Some peer told us its state is too large to send to us (`true`), or no peer does any more (`false`). */
  onPeerOverflowChange?: (any: boolean) => void;
  /** A change of a peer was applied (after the write policy). */
  onApplied?: (peerId: string) => void;
}

interface Reassembly {
  kind: 'sync' | 'update';
  n: number;
  next: number;
  parts: Uint8Array[];
  bytes: number;
  timer: unknown;
}

interface Bucket {
  tokens: number;
  at: number;
}

interface PeerState {
  reasm: Map<number, Reassembly>;
  reasmBytes: number;
  frames: Bucket;
  bytes: Bucket;
  /** Remote awareness client id -> the synthetic id it is stored under here. */
  clients: Map<number, number>;
  resyncTimer: unknown;
  /** The pending resync must also push our state (we lost something we SENT: the peer cannot ask for it). */
  resyncPush: boolean;
  resyncCount: number;
  resyncWindowStart: number;
}

interface Deferred {
  peerId: string;
  type: number;
  update: Uint8Array;
}

const REAL: SessionClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
  now: () => Date.now(),
};

function take(b: Bucket, spec: { burst: number; perSec: number }, n: number, now: number): boolean {
  b.tokens = Math.min(spec.burst, b.tokens + ((now - b.at) / 1000) * spec.perSec);
  b.at = now;
  if (b.tokens < n) return false;
  b.tokens -= n;
  return true;
}

/** Every origin except the provider's own remote one counts as a local change for the undo manager. */
class LocalOrigins extends Set<unknown> {
  /** The undo manager itself: its own undo is not captured, so the undone items are garbage-collected and nothing keeps them (a captured deletion would be kept for a redo). */
  self: unknown = null;
  constructor(private readonly remote: object) {
    super();
  }
  override has(origin: unknown): boolean {
    // `Object` is what Yjs asks for after the origin itself: the remote origin is a plain object, its constructor must not match either
    return origin !== this.remote && origin !== this.self && origin !== Y.UndoManager && origin !== Object;
  }
}

export class DataChannelYProvider {
  readonly doc: Y.Doc;
  readonly docId: string;
  /** Origin of every transaction this provider applies from a peer. */
  readonly remoteOrigin: object = { provider: 'DataChannelYProvider' };
  private readonly t: YProviderTransport;
  private readonly awareness: Awareness | undefined;
  private readonly clock: SessionClock;
  private readonly peers = new Map<string, PeerState>();
  private readonly offs: (() => void)[] = [];
  private readonly counters: ProviderStats = {
    malformed: 0,
    rateLimited: 0,
    denied: 0,
    oversized: 0,
    fragmentsDropped: 0,
    docTooLarge: 0,
    awarenessRejected: 0,
    sendFailed: 0,
    applied: 0,
    deferred: 0,
    resyncs: 0,
    localRejected: 0,
    invalid: 0,
    pendingDropped: 0,
    measured: 0,
  };
  private readonly frameCap: number;
  private readonly maxDocBytes: number;
  private readonly undo: Y.UndoManager | null;
  private deferred: Deferred[] = [];
  private deferredBytes = 0;
  private sinceCheck = 0;
  /** Bytes of updates (local and remote) applied since `lastSize` was measured: an upper bound of the growth. */
  private grown = 0;
  private readonly overflowSignaled = new Set<string>();
  private readonly peersInOverflow = new Set<string>();
  private lastSize = 0;
  private overflow = false;
  private nextFid: number;
  private nextSynthetic = SYNTHETIC_ID_BASE;
  private destroyed = false;

  constructor(private readonly o: DataChannelYProviderOptions) {
    this.doc = o.doc;
    this.docId = o.docId;
    this.t = o.transport;
    this.awareness = o.awareness;
    this.clock = o.clock ?? REAL;
    this.frameCap = o.frameMaxBytes ?? Number.POSITIVE_INFINITY;
    // never above what one step 2 message can carry (see DEFAULT_MAX_DOC_BYTES)
    this.maxDocBytes = Math.min(o.maxDocBytes ?? DEFAULT_MAX_DOC_BYTES, DEFAULT_MAX_DOC_BYTES);
    this.nextFid = o.initialFid ?? randomFid();
    if (o.undoScope) {
      const origins = new LocalOrigins(this.remoteOrigin);
      this.undo = new Y.UndoManager(o.undoScope, { trackedOrigins: origins, captureTimeout: 0, captureTransaction: insertsSomething });
      origins.self = this.undo;
    } else this.undo = null;

    const onDocUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === this.remoteOrigin || this.destroyed) return;
      const accepted = this.acceptLocal(update);
      this.undo?.clear(); // nothing is kept for a redo: the content of an undone change must be collectable
      if (!accepted) return;
      this.broadcast('update', syncUpdateMessage(update));
      if (this.overflow) this.checkDocSize();
    };
    this.doc.on('update', onDocUpdate);
    this.offs.push(() => {
      this.doc.off('update', onDocUpdate);
    });

    if (this.awareness) {
      const aw = this.awareness;
      const onAwareness = (c: { added: number[]; updated: number[]; removed: number[] }, origin: unknown): void => {
        if (origin === this.remoteOrigin || this.destroyed) return;
        if (![...c.added, ...c.updated, ...c.removed].includes(aw.clientID)) return;
        this.broadcast('awareness', encodeAwarenessUpdate(aw, [aw.clientID]));
      };
      aw.on('update', onAwareness);
      this.offs.push(() => {
        aw.off('update', onAwareness);
      });
    }

    this.offs.push(
      this.t.onFrame((peerId, frame) => {
        if (frame.docId === this.docId) this.onFrame(peerId, frame.kind, frame.data);
      }),
      this.t.onEvent((e) => {
        if (e.channel !== 'collab') return;
        if (e.type === 'open') this.peerOpened(e.peerId);
        else this.peerGone(e.peerId);
      }),
    );
    for (const id of this.t.openPeers()) this.peerOpened(id);
  }

  get stats(): Readonly<ProviderStats> {
    return { ...this.counters };
  }

  /** True while the document is over `maxDocBytes`. */
  get limitReached(): boolean {
    return this.overflow;
  }

  /** Number of partial messages held, for tests and diagnostics. */
  get pendingReassemblies(): number {
    let n = 0;
    for (const p of this.peers.values()) n += p.reasm.size;
    return n;
  }

  /** Items held by the local undo manager (always 0 after a refusal: nothing keeps the undone content). */
  get undoDepth(): number {
    return this.undo ? this.undo.undoStack.length + this.undo.redoStack.length : 0;
  }

  get deferredCount(): number {
    return this.deferred.length;
  }

  /** Sends sync step 1 to every open peer (e.g. after a lock was lifted: heals edits that were refused meanwhile). */
  resync(): void {
    for (const id of this.t.openPeers()) this.sendStep1(id);
  }

  /** Re-evaluates the changes kept by a `'defer'` verdict: applied, refused or (still unknown) kept. */
  releaseDeferred(): void {
    const items = this.deferred;
    this.deferred = [];
    this.deferredBytes = 0;
    for (const d of items) {
      const verdict = this.o.canWrite(d.peerId);
      if (verdict === 'defer') this.keepDeferred(d);
      else if (verdict) this.applyRemote(d.peerId, d.type, d.update);
      else this.counters.denied++;
    }
  }

  /** `room.peer.left` or a closed channel: drops partials, the rate state and the awareness of that peer. */
  peerGone(peerId: string): void {
    const p = this.peers.get(peerId);
    if (p === undefined) return;
    this.dropReassemblies(p);
    if (p.resyncTimer !== undefined) this.clock.clearTimeout(p.resyncTimer);
    this.peers.delete(peerId);
    this.overflowSignaled.delete(peerId);
    if (this.peersInOverflow.delete(peerId) && this.peersInOverflow.size === 0) this.o.onPeerOverflowChange?.(false);
    this.deferred = this.deferred.filter((d) => {
      if (d.peerId !== peerId) return true;
      this.deferredBytes -= d.update.byteLength;
      return false;
    });
    if (this.awareness && p.clients.size > 0) this.forgetClients(this.awareness, [...p.clients.values()]);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const off of this.offs.splice(0)) off();
    for (const id of [...this.peers.keys()]) this.peerGone(id);
    this.peers.clear();
    this.deferred = [];
    this.deferredBytes = 0;
    this.undo?.destroy();
  }

  // ---- peers ---------------------------------------------------------------------------------------------------

  private peer(peerId: string): PeerState {
    let p = this.peers.get(peerId);
    if (p === undefined) {
      const now = this.clock.now();
      p = {
        reasm: new Map(),
        reasmBytes: 0,
        frames: { tokens: RATE_FRAMES.burst, at: now },
        bytes: { tokens: RATE_BYTES.burst, at: now },
        clients: new Map(),
        resyncTimer: undefined,
        resyncPush: false,
        resyncCount: 0,
        resyncWindowStart: now,
      };
      this.peers.set(peerId, p);
    }
    return p;
  }

  private peerOpened(peerId: string): void {
    if (this.destroyed) return;
    // a channel that was rebuilt: nothing of the previous one survives
    this.peerGone(peerId);
    this.peer(peerId);
    this.sendStep1(peerId);
    if (this.awareness && this.awareness.getLocalState() !== null) {
      this.sendRaw(peerId, 'awareness', encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
    }
  }

  private sendStep1(peerId: string): void {
    const e = encoding.createEncoder();
    syncProtocol.writeSyncStep1(e, this.doc);
    this.sendMessage(peerId, 'sync', encoding.toUint8Array(e));
  }

  /**
   * A change of `peerId` was lost (or is waiting for one that was): ask for a state exchange after a short delay (the
   * rate bucket refills meanwhile), at most `RESYNC_MAX_PER_WINDOW` times a minute per peer.
   */
  private scheduleResync(peerId: string, push = false): void {
    if (this.destroyed) return;
    const p = this.peers.get(peerId);
    if (p === undefined || !this.t.openPeers().includes(peerId)) return;
    if (push) p.resyncPush = true;
    if (p.resyncTimer !== undefined) return;
    const now = this.clock.now();
    if (now - p.resyncWindowStart > RESYNC_WINDOW_MS) {
      p.resyncWindowStart = now;
      p.resyncCount = 0;
    }
    if (p.resyncCount >= RESYNC_MAX_PER_WINDOW) return;
    p.resyncTimer = this.clock.setTimeout(() => {
      p.resyncTimer = undefined;
      if (this.destroyed || this.peers.get(peerId) !== p || !this.t.openPeers().includes(peerId)) return;
      p.resyncCount++;
      this.counters.resyncs++;
      this.sendStep1(peerId);
      if (p.resyncPush) {
        p.resyncPush = false;
        // the peer misses something we sent: give it our whole state (applying known updates is idempotent)
        const e = encoding.createEncoder();
        encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
        encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(this.doc));
        this.sendMessage(peerId, 'sync', encoding.toUint8Array(e));
      }
    }, RESYNC_DELAY_MS);
  }

  // ---- sending ---------------------------------------------------------------------------------------------------

  private frameBudget(peerId: string): number {
    const limit = this.t.frameLimit?.(peerId) ?? FRAME_MAX_BYTES;
    return Math.max(256, Math.min(this.frameCap, limit));
  }

  private broadcast(kind: YjsKind, message: Uint8Array): void {
    if (message.byteLength > MAX_MESSAGE_BYTES) {
      this.counters.oversized++;
      return;
    }
    for (const id of this.t.openPeers()) this.sendMessage(id, kind, message);
  }

  private sendRaw(peerId: string, kind: YjsKind, data: Uint8Array): void {
    this.t.send(peerId, kind, this.docId, data).catch(() => {
      this.counters.sendFailed++;
      if (kind !== 'awareness') this.scheduleResync(peerId, true);
    });
  }

  private sendMessage(peerId: string, kind: YjsKind, message: Uint8Array): void {
    if (this.destroyed) return;
    const header = 3 + this.docId.length;
    const budget = this.frameBudget(peerId);
    if (header + message.byteLength <= budget) {
      this.sendRaw(peerId, kind, message);
      return;
    }
    if (kind === 'awareness' || message.byteLength > MAX_MESSAGE_BYTES) {
      this.counters.oversized++;
      // a state that no longer fits one message is a document at its limit: say so instead of losing it silently
      if (kind === 'sync' && !this.overflow) {
        this.overflow = true;
        this.o.onLimitChange?.(true);
      }
      return;
    }
    const chunk = Math.max(MIN_CHUNK, budget - header - FRAGMENT_OVERHEAD);
    const n = Math.ceil(message.byteLength / chunk);
    if (n > DCFragCountMax) {
      this.counters.oversized++;
      return;
    }
    const fid = this.nextFid;
    this.nextFid = (this.nextFid + 1) >>> 0;
    for (let i = 0; i < n; i++) {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MESSAGE_FRAGMENT);
      encoding.writeVarUint(e, kind === 'sync' ? 0 : 1);
      encoding.writeVarUint(e, fid);
      encoding.writeVarUint(e, i);
      encoding.writeVarUint(e, n);
      encoding.writeVarUint8Array(e, message.subarray(i * chunk, Math.min(message.byteLength, (i + 1) * chunk)));
      this.sendRaw(peerId, kind === 'sync' ? 'sync' : 'update', encoding.toUint8Array(e));
    }
  }

  // ---- receiving -------------------------------------------------------------------------------------------------

  private onFrame(peerId: string, kind: YjsKind, data: Uint8Array): void {
    if (this.destroyed) return;
    try {
      const p = this.peer(peerId);
      const now = this.clock.now();
      if (!take(p.frames, RATE_FRAMES, 1, now) || !take(p.bytes, RATE_BYTES, data.byteLength, now)) {
        this.counters.rateLimited++;
        if (kind !== 'awareness') this.scheduleResync(peerId);
        return;
      }
      if (kind === 'awareness') {
        this.onAwareness(peerId, p, data);
        return;
      }
      if (data.byteLength > MAX_MESSAGE_BYTES) {
        this.counters.oversized++;
        return;
      }
      const d = decoding.createDecoder(data);
      const type = decoding.readVarUint(d);
      if (type === MESSAGE_FRAGMENT) this.onFragment(peerId, p, kind, d);
      else this.onMessage(peerId, kind, data);
    } catch {
      this.counters.malformed++;
    }
  }

  private onFragment(peerId: string, p: PeerState, kind: 'sync' | 'update', d: decoding.Decoder): void {
    const inner = decoding.readVarUint(d);
    const fid = decoding.readVarUint(d);
    const i = decoding.readVarUint(d);
    const n = decoding.readVarUint(d);
    const chunk = decoding.readVarUint8Array(d);
    const innerKind = inner === 0 ? 'sync' : inner === 1 ? 'update' : null;
    if (innerKind === null || innerKind !== kind || n < 2 || n > DCFragCountMax || i >= n || chunk.byteLength === 0 || chunk.byteLength > RECV_CHUNK_MAX_BYTES) {
      this.counters.malformed++;
      return;
    }
    let r = p.reasm.get(fid);
    if (r === undefined) {
      if (i !== 0 || p.reasm.size >= MAX_REASSEMBLIES_PER_PEER) {
        this.counters.fragmentsDropped++;
        this.scheduleResync(peerId);
        return;
      }
      const created: Reassembly = { kind: innerKind, n, next: 0, parts: [], bytes: 0, timer: undefined };
      created.timer = this.clock.setTimeout(() => {
        if (p.reasm.has(fid)) {
          this.dropOne(p, fid);
          this.counters.fragmentsDropped++;
          this.scheduleResync(peerId);
        }
      }, REASSEMBLY_TIMEOUT_MS);
      p.reasm.set(fid, created);
      r = created;
    }
    if (r.n !== n || r.next !== i || r.bytes + chunk.byteLength > MAX_MESSAGE_BYTES || p.reasmBytes + chunk.byteLength > MAX_REASSEMBLY_BYTES_PER_PEER) {
      this.dropOne(p, fid);
      this.counters.fragmentsDropped++;
      this.scheduleResync(peerId);
      return;
    }
    // copy: the frame buffer belongs to the channel
    r.parts.push(chunk.slice());
    r.bytes += chunk.byteLength;
    p.reasmBytes += chunk.byteLength;
    r.next++;
    if (r.next < r.n) return;
    const whole = new Uint8Array(r.bytes);
    let off = 0;
    for (const part of r.parts) {
      whole.set(part, off);
      off += part.byteLength;
    }
    const k = r.kind;
    this.dropOne(p, fid);
    const head = decoding.readVarUint(decoding.createDecoder(whole));
    if (head === MESSAGE_FRAGMENT) {
      this.counters.malformed++; // a fragment inside a fragment
      return;
    }
    this.onMessage(peerId, k, whole);
  }

  private dropOne(p: PeerState, fid: number): void {
    const r = p.reasm.get(fid);
    if (r === undefined) return;
    this.clock.clearTimeout(r.timer);
    p.reasmBytes -= r.bytes;
    p.reasm.delete(fid);
  }

  private dropReassemblies(p: PeerState): void {
    for (const fid of [...p.reasm.keys()]) this.dropOne(p, fid);
  }

  private onMessage(peerId: string, kind: 'sync' | 'update', message: Uint8Array): void {
    const d = decoding.createDecoder(message);
    const type = decoding.readVarUint(d);
    const ok =
      kind === 'sync'
        ? type === syncProtocol.messageYjsSyncStep1 || type === syncProtocol.messageYjsSyncStep2 || type === MESSAGE_OVERFLOW
        : type === syncProtocol.messageYjsUpdate;
    if (!ok) {
      this.counters.malformed++;
      return;
    }
    if (type === MESSAGE_OVERFLOW) {
      // the peer cannot send us its state (too large for one message): tell the panel until a state arrives from it
      if (!this.peersInOverflow.has(peerId)) {
        this.peersInOverflow.add(peerId);
        this.o.onPeerOverflowChange?.(true);
      }
      return;
    }
    if (type === syncProtocol.messageYjsSyncStep1) {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
      const sv = decoding.readVarUint8Array(d);
      encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(this.doc, sv));
      this.sendStep2(peerId, encoding.toUint8Array(e));
      return;
    }
    const update = decoding.readVarUint8Array(d);
    if (this.overflow && this.o.isPrivileged?.(peerId) !== true && !isDeletionOnly(this.doc, update)) {
      this.counters.docTooLarge++;
      return;
    }
    const verdict = this.o.canWrite(peerId);
    if (verdict === false) {
      this.counters.denied++;
      return;
    }
    if (verdict === 'defer') {
      this.keepDeferred({ peerId, type, update: update.slice() });
      return;
    }
    this.applyRemote(peerId, type, update);
  }

  /**
   * Local changes are checked one by one, before they are sent. Nothing that would take the document over
   * `maxDocBytes` (or over one message) is ever transmitted: it is undone here. The size is estimated for free
   * (`lastSize + grown`, an upper bound) and measured exactly only near the limit, and from there at every update.
   * Over the limit, only a change made of deletions (checked by decoding it) is accepted.
   */
  private acceptLocal(update: Uint8Array): boolean {
    if (update.byteLength > MAX_MESSAGE_BYTES - 16) {
      this.counters.oversized++;
      return this.reject();
    }
    if (this.overflow) return isDeletionOnly(this.doc, update) || this.reject();
    this.grown += update.byteLength;
    if (this.lastSize + this.grown <= this.maxDocBytes) return true;
    // unapplied remote data must not make an honest local change fail: drop it first, then measure
    this.dropPending();
    this.measure();
    return this.lastSize <= this.maxDocBytes || this.reject();
  }

  /** Takes a local change back (the local copy never holds what nobody else can get). Always returns false. */
  private reject(): boolean {
    this.counters.localRejected++;
    if (this.undo) {
      this.undo.undo();
      this.undo.clear();
      this.measure();
    }
    this.o.onLocalRejected?.();
    return false;
  }

  private keepDeferred(d: Deferred): void {
    if (this.deferred.length >= MAX_DEFERRED || this.deferredBytes + d.update.byteLength > MAX_DEFERRED_BYTES) {
      // dropped for lack of room: the state exchange after the policy is known brings it back
      this.scheduleResync(d.peerId);
      return;
    }
    this.counters.deferred++;
    this.deferred.push(d);
    this.deferredBytes += d.update.byteLength;
  }

  /** A step 2 answer; one that cannot fit a message is replaced by a small overflow signal, and sent again when the document shrinks. */
  private sendStep2(peerId: string, message: Uint8Array): void {
    if (message.byteLength > MAX_MESSAGE_BYTES) {
      this.counters.oversized++;
      this.overflowSignaled.add(peerId);
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, MESSAGE_OVERFLOW);
      this.sendRaw(peerId, 'sync', encoding.toUint8Array(e));
      if (!this.overflow) {
        this.overflow = true;
        this.o.onLimitChange?.(true);
      }
      return;
    }
    this.sendMessage(peerId, 'sync', message);
  }

  private applyRemote(peerId: string, type: number, update: Uint8Array): void {
    // deletions always apply (they shrink the document, whoever makes them); anything that grows it is refused over the limit
    const shrinking = this.overflow && isDeletionOnly(this.doc, update);
    if (this.overflow && this.o.isPrivileged?.(peerId) !== true && !shrinking) {
      this.counters.docTooLarge++;
      return;
    }
    // Hard ceiling for EVERYONE (presenters and deletions included): the encoded document, pending structs and delete sets
    // included, never passes 2 x maxDocBytes. An applied update cannot be taken back, so this is checked before applying,
    // on a safe bound (the last exact size, plus what was applied since, plus this update).
    if (this.lastSize + this.grown + update.byteLength > 2 * this.maxDocBytes) {
      this.counters.docTooLarge++;
      this.scheduleResync(peerId);
      return;
    }
    if (!this.validRanges(update)) {
      this.counters.invalid++;
      this.scheduleResync(peerId);
      return;
    }
    Y.applyUpdate(this.doc, update, this.remoteOrigin); // the only application of remote data
    this.counters.applied++;
    this.o.onApplied?.(peerId);
    const pending = this.pendingBytes();
    if (pending > MAX_PENDING_BYTES) {
      this.dropPending();
      this.scheduleResync(peerId);
    } else if (pending > 0) this.scheduleResync(peerId);
    this.sinceCheck += update.byteLength;
    this.grown += update.byteLength;
    if (this.peersInOverflow.delete(peerId) && this.peersInOverflow.size === 0) this.o.onPeerOverflowChange?.(false);
    if (this.overflow || type === syncProtocol.messageYjsSyncStep2 || this.sinceCheck >= Math.min(DOC_CHECK_EVERY_BYTES, this.maxDocBytes / 4)) this.checkDocSize();
  }

  private measure(): number {
    this.counters.measured++;
    this.lastSize = Y.encodeStateAsUpdate(this.doc).byteLength;
    this.grown = 0;
    return this.lastSize;
  }

  private pendingBytes(): number {
    const st = this.doc.store;
    return (st.pendingStructs?.update.byteLength ?? 0) + (st.pendingDs?.byteLength ?? 0);
  }

  /** Throws away unapplied data (peers resend what was real). */
  private dropPending(): boolean {
    const st = this.doc.store;
    if (st.pendingDs === null && st.pendingStructs === null) return false;
    st.pendingDs = null;
    st.pendingStructs = null;
    this.counters.pendingDropped++;
    return true;
  }

  /**
   * Admission of remote data, the one gate of this provider: every update from a peer (plain, step 2, reassembled, held
   * and released) is applied by `applyRemote` and by nothing else. A delete set may only reach state that exists here
   * or that the same update brings; otherwise Yjs would park it as pending data (growing the document, costing more at
   * every message). A refused update is healed by the resync (an honest delete that overtook its insert comes back).
   */
  private validRanges(update: Uint8Array): boolean {
    let d: ReturnType<typeof Y.decodeUpdate>;
    try {
      d = Y.decodeUpdate(update);
    } catch {
      this.counters.malformed++;
      return false;
    }
    if (d.ds.clients.size === 0) return true;
    const own = new Map<number, number>();
    for (const st of d.structs) own.set(st.id.client, Math.max(own.get(st.id.client) ?? 0, st.id.clock + st.length));
    for (const [client, ranges] of d.ds.clients) {
      const known = Math.max(Y.getState(this.doc.store, client), own.get(client) ?? 0);
      for (const r of ranges) if (r.clock + r.len > known) return false;
    }
    return true;
  }

  /** Recomputes the encoded size (it also shrinks after deletions) and reports crossings in both directions. */
  private checkDocSize(): void {
    this.sinceCheck = 0;
    this.measure();
    // unapplied data counts in the size: over the limit it is dropped so that a clear can recover
    if (this.lastSize > this.maxDocBytes && this.dropPending()) this.measure();
    const over = this.lastSize > this.maxDocBytes;
    if (over === this.overflow) return;
    this.overflow = over;
    this.o.onLimitChange?.(over);
    if (over) return;
    // back under the limit: peers that were told they cannot get our state now get it, and we ask for what we refused
    for (const id of [...this.overflowSignaled]) {
      const e = encoding.createEncoder();
      encoding.writeVarUint(e, syncProtocol.messageYjsSyncStep2);
      encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(this.doc));
      this.sendStep2(id, encoding.toUint8Array(e));
    }
    this.overflowSignaled.clear();
    this.resync(); // peers refused our side while it was over: reconcile
  }

  /**
   * Awareness ids. y-protocols keys the states by the client id the peer chose, so two peers could fight over one id
   * (a hostile peer claiming another's id first would hide that cursor for good). Here every (peer, remote id) pair is
   * stored under its own synthetic id, allocated on first sight and freed when that peer sends `null` for it or its
   * channel closes: no claim can touch another peer's entry, and ids a peer invents cannot collide with ours.
   */
  private onAwareness(peerId: string, p: PeerState, data: Uint8Array): void {
    const aw = this.awareness;
    if (aw === undefined) return;
    const raw = decodeAwarenessEntries(data);
    if (raw === null) {
      this.counters.malformed++;
      return;
    }
    const clean: AwarenessEntry[] = [];
    for (const r of raw) {
      const known = p.clients.get(r.clientID);
      const state = sanitizeState(r.json, peerId, (id) => this.o.nameOf?.(id));
      if (state === undefined) {
        this.counters.awarenessRejected++;
        continue;
      }
      if (state === null) {
        if (known !== undefined) {
          p.clients.delete(r.clientID);
          this.forgetClients(aw, [known]);
        }
        continue;
      }
      let id = known;
      if (id === undefined) {
        if (p.clients.size >= MAX_CLIENTS_PER_PEER) {
          this.counters.awarenessRejected++;
          continue;
        }
        id = this.nextSynthetic++;
        if (id === aw.clientID) id = this.nextSynthetic++;
        p.clients.set(r.clientID, id);
      }
      clean.push({ clientID: id, clock: r.clock, state });
    }
    if (clean.length > 0) applyAwarenessUpdate(aw, encodeAwarenessEntries(clean), this.remoteOrigin);
  }

  /** Drops the awareness entries and their clocks (so the same peer can come back after a rebuilt channel). */
  private forgetClients(aw: Awareness, ids: number[]): void {
    const removed: number[] = [];
    for (const c of ids) {
      if (aw.states.delete(c)) removed.push(c);
      aw.meta.delete(c);
    }
    if (removed.length === 0) return;
    const change = { added: [], updated: [], removed };
    aw.emit('change', [change, this.remoteOrigin]);
    aw.emit('update', [change, this.remoteOrigin]);
  }
}

/**
 * Only a transaction that inserted something is captured for the undo: a pure deletion (a clear) is never undone here, and
 * capturing it would keep the deleted content (for a redo) instead of letting Yjs collect it.
 */
function insertsSomething(tr: Y.Transaction): boolean {
  for (const [client, clock] of tr.afterState) if ((tr.beforeState.get(client) ?? 0) !== clock) return true;
  return false;
}

/**
 * True when the update only deletes content that exists here: no struct, and every delete range lies inside the state we
 * know (`clock + len <= state of that client`; an unknown client is not valid). A delete set on unknown state is not a
 * clear: Yjs keeps it as pending data that grows the document, so it gets no exception. Malformed = false.
 */
function isDeletionOnly(doc: Y.Doc, update: Uint8Array): boolean {
  try {
    const d = Y.decodeUpdate(update);
    if (d.structs.length !== 0) return false;
    for (const [client, ranges] of d.ds.clients) {
      const known = Y.getState(doc.store, client);
      for (const r of ranges) if (r.clock + r.len > known) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function syncUpdateMessage(update: Uint8Array): Uint8Array {
  const e = encoding.createEncoder();
  syncProtocol.writeUpdate(e, update);
  return encoding.toUint8Array(e);
}

function randomFid(): number {
  const a = new Uint32Array(1);
  globalThis.crypto.getRandomValues(a);
  return a[0] ?? 1;
}
