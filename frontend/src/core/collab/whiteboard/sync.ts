/**
 * Synchronisation of the whiteboard: connects the model (`model.ts`) to the signaling client and the event bus (P5-T05).
 *
 * Inbound (bus, frames already validated by the signaling client; with `#clavis` the codec has already opened the sealed
 * objects): `room.joined` (join, resume, rebuild: the model is told the room and the metadata, the hub pushes the snapshot),
 * `wb.snapshot`, `wb.object.upsert|remove`, `wb.action`, `wb.pointer`, `room.peer.left`, `room.exit`. Everything that can
 * become part of the board goes through the model, whose admission sanitises it again (one point of admission).
 *
 * Outbound: `upsert`/`remove`/`action` are requests (`retry: yes`, effectively-once across a resume), `pointer` an event.
 *  - an object is prepared first (`prepareObject`: normalised, sanitised, `blob:` images read, images reduced to fit) and
 *    shown at once (optimistic); the ack settles it, a refusal puts the confirmed state back;
 *  - snapshot requests: ONE in flight at a time, spaced (the hub allows one every 5 s sustained), backed off on failure;
 *    an assembly that does not finish is abandoned and asked again;
 *  - pointers leave at most 20 per second (a trailing update carries the last position), only while the presenters have the
 *    names on and the board is not locked for us; remote pointers expire (3 s) and go with the peer.
 *
 * Time is an injected clock; nothing here touches React, the stores (a `sink` mirrors the state) or the DOM. The identity of
 * a remote pointer is the `senderId` of the envelope (set by the server), never a field of the payload.
 */
import type { EventBus } from '../../events/EventBus';
import type { RequestResponse } from '../../signaling/ack';
import { SignalingRequestError } from '../../signaling/ack';
import {
  WbCoordinateMax,
  type ErrorCode,
  type FabricObject,
  type WbAction,
  type WbMeta,
} from '../../signaling/protocol.gen';
import type { SignalingClient } from '../../signaling/SignalingClient';
import { WhiteboardModel, type WbChange, type WbEntry, type WbStatus } from './model';
import { isObjectId, objectBudget, prepareObject, type PrepareOptions, type SanitizeFailCode, type SanitizeResult } from './sanitize';

// ---- constants -----------------------------------------------------------------------------------------------------

/** Pointers leave at most this often (02 section 5.10: "client emits <= 20/s"; the hub's own gap is 25 ms). */
export const POINTER_MIN_GAP_MS = 50;
/** A remote pointer that has not moved for this long disappears (its owner may have lost the connection). */
export const POINTER_TTL_MS = 3000;
/** After a join with a board, how long the pushed snapshot is awaited before it is asked for. */
export const JOIN_SNAPSHOT_WAIT_MS = 5000;
/**
 * How long a snapshot may go without making progress: the guard is armed again by every part that arrives, so it measures
 * the silence between parts, not the whole delivery. The hub paces the parts to the speed of the client (it watches the
 * outbound queue of the connection): a 16 MiB board takes a few seconds on a good link and a minute or more on a slow one.
 */
export const SNAPSHOT_TIMEOUT_MS = 30_000;
/** The most an object may take to be prepared (blob read, image reduction); after that the operation fails and the next one on the id goes on. */
export const PREPARE_TIMEOUT_MS = 30_000;
/** Spacing of snapshot requests: the hub allows one every 5 s sustained (`wb.snapshot.get` 0.2/s). */
export const RESYNC_MIN_GAP_MS = 5000;
/** Backoff after a failed request: doubles up to the cap. */
export const RESYNC_BACKOFF_MS = { base: 1000, cap: 15_000 } as const;

// ---- ports ---------------------------------------------------------------------------------------------------------

export interface WbClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const REAL_WB_CLOCK: WbClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

/** What the sync reads about the room (the facade of `app/services.ts` answers from the stores). */
export interface WbEnv {
  selfId(): string | null;
  /** Host or presenter. */
  isPresenter(): boolean;
  /** The board is locked: only presenters draw and point. */
  locked(): boolean;
  /** Presenters turned the participant pointers on. */
  participantNames(): boolean;
  /** The room has `#clavis`: objects travel sealed and must fit the smaller budget. */
  sealed(): boolean;
  nameOf(peerId: string): string | undefined;
}

export interface WbSyncState {
  readonly status: WbStatus;
  readonly version: number;
  /** Objects on the board as shown (opaque ones included). */
  readonly objectCount: number;
  /** Objects that exist but cannot be shown: sealed without a key, refused by the rules, dropped by the codec. */
  readonly unreadable: number;
}

/** Where the state is mirrored (the facade writes it into `collabStore`). */
export interface WbSink {
  state(state: WbSyncState): void;
  /** Flags and background of the hub, from the metadata of a snapshot (a patch: it does not touch the version). */
  meta(meta: { open: boolean; locked: boolean; participantNames: boolean; bg: string | null }): void;
}

export type WbPort = Pick<SignalingClient, 'request' | 'send'>;

/** The failure of a local operation: a registry code, or what the client found before sending. */
export type WbRejection = ErrorCode | 'image_unreadable';
export type WbResult = { readonly ok: true; readonly version: number } | { readonly ok: false; readonly code: WbRejection; readonly retryAfterMs?: number };

export interface WhiteboardSyncOptions {
  bus: EventBus;
  client: WbPort;
  env: WbEnv;
  sink?: WbSink;
  clock?: WbClock;
  /** Bitmap work (canvas): `blob:` images to data URLs, images reduced to fit. Without them such objects are refused. */
  images?: Pick<PrepareOptions, 'blobToDataUrl' | 'reduceImage'>;
}

export interface WbPointerView {
  readonly peerId: string;
  /** Resolved when the snapshot was built; empty when the peer is unknown. */
  readonly name: string;
  readonly x: number;
  readonly y: number;
}

/** A fresh `objectId` (grammar of 02 section 5.10). */
export function newObjectId(): string {
  return globalThis.crypto.randomUUID(); // hex digits and hyphens: always inside the grammar
}

const SANITIZE_CODES: Record<SanitizeFailCode, WbRejection> = {
  invalid: 'protocol.invalid_payload',
  too_complex: 'protocol.invalid_payload',
  too_large: 'wb.too_large',
  image_unreadable: 'image_unreadable',
};

// ---- remote pointers ---------------------------------------------------------------------------------------------

interface PointerState {
  x: number;
  y: number;
  expiresAt: number;
}

/**
 * The pointers of the other participants. Immutable snapshots (`useSyncExternalStore`-friendly: the array changes identity
 * only when something changes); expiry runs on the injected clock with ONE timer at a time.
 */
export class PointerBoard {
  private readonly pointers = new Map<string, PointerState>();
  private snapshot: readonly WbPointerView[] = [];
  private readonly listeners = new Set<() => void>();
  private timer: unknown = null;
  private disposed = false;

  constructor(
    private readonly clock: WbClock,
    private readonly nameOf: (peerId: string) => string | undefined,
  ) {}

  getSnapshot = (): readonly WbPointerView[] => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** `active: false` hides the pointer of the peer. */
  set(peerId: string, x: number, y: number, active: boolean): void {
    if (this.disposed) return;
    if (!active) {
      this.drop(peerId);
      return;
    }
    this.pointers.set(peerId, { x, y, expiresAt: this.clock.now() + POINTER_TTL_MS });
    this.rebuild();
    this.arm();
  }

  drop(peerId: string): void {
    if (this.pointers.delete(peerId)) {
      this.rebuild();
      this.arm();
    }
  }

  clear(): void {
    if (this.pointers.size === 0) return;
    this.pointers.clear();
    this.rebuild();
    this.arm();
  }

  dispose(): void {
    this.disposed = true;
    this.pointers.clear();
    this.snapshot = [];
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.listeners.clear();
  }

  private rebuild(): void {
    this.snapshot = [...this.pointers].map(([peerId, p]) => ({ peerId, name: this.nameOf(peerId) ?? '', x: p.x, y: p.y }));
    for (const l of [...this.listeners]) l();
  }

  private arm(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    let first = Infinity;
    for (const p of this.pointers.values()) first = Math.min(first, p.expiresAt);
    if (first === Infinity) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      const now = this.clock.now();
      let changed = false;
      for (const [id, p] of this.pointers) {
        if (p.expiresAt <= now) {
          this.pointers.delete(id);
          changed = true;
        }
      }
      if (changed) this.rebuild();
      this.arm();
    }, Math.max(0, first - this.clock.now()));
  }
}

// ---- the sync ------------------------------------------------------------------------------------------------------

export class WhiteboardSync {
  readonly model: WhiteboardModel;
  readonly pointers: PointerBoard;

  private readonly clock: WbClock;
  private readonly offs: (() => void)[] = [];
  private disposed = false;

  // snapshot requests
  private epoch = 0;
  /** Changes with the board (another room, disposal), not with a resume: local operations that wait carry it. */
  private opsEpoch = 0;
  /** Per object, the end of the preparation and the sending of its last queued operation (see `enqueue`). */
  private readonly tails = new Map<string, Promise<void>>();
  /** The preparations under way, each as the function that stops it: `dispose` runs them all (a finished one removes itself). */
  private readonly preparing = new Set<() => void>();
  private want = false;
  private inflight = false;
  private lastRequestAt: number | null = null;
  private failures = 0;
  private retryTimer: unknown = null;
  private watchdog: unknown = null;
  /** The watchdog is the wait for the first part after a join (it is not re-armed by a part: it ends by itself). */
  private joinWaiting = false;

  // outbound pointer
  private pointerTimer: unknown = null;
  private pointerPending: { x: number; y: number } | null = null;
  private lastActiveAt: number | null = null;
  private lastSent: { x: number; y: number; active: boolean } | null = null;

  private published: WbSyncState | null = null;

  constructor(private readonly o: WhiteboardSyncOptions) {
    this.clock = o.clock ?? REAL_WB_CLOCK;
    this.pointers = new PointerBoard(this.clock, (id) => o.env.nameOf(id));
    this.model = new WhiteboardModel(
      {
        resync: () => {
          this.want = true;
          this.pump();
        },
        state: () => {
          this.publish();
        },
        snapshotApplied: ({ meta }) => {
          this.finishRequest(true);
          if (meta) this.o.sink?.meta({ open: meta.open, locked: meta.locked, participantNames: meta.participantNames, bg: meta.bgColor ?? null });
          if (!meta?.participantNames) this.pointers.clear();
        },
        snapshotAbandoned: () => {
          this.finishRequest(false);
        },
      },
      { selfId: () => o.env.selfId(), requireOpened: () => o.env.sealed() },
    );
    this.attach(o.bus);
  }

  // ---- bus ----------------------------------------------------------------------------------------------------------

  private attach(bus: EventBus): void {
    this.offs.push(
      bus.on('room.joined', ({ payload: p }) => {
        this.onJoined(p.roomId, p.wb);
      }),
      bus.on('wb.snapshot', ({ payload }) => {
        this.model.applySnapshotPart(payload);
        // a snapshot nobody asked for (after the undo of a clear) or the one of a join: parts that stop coming must not
        // leave the board loading for ever
        if (this.model.assembling && !this.joinWaiting) {
          // every part is progress: the time starts again (the request's watchdog when one is in flight, the guard otherwise)
          if (this.inflight) this.armWatchdog();
          else this.armAssemblyGuard();
        }
      }),
      bus.on('wb.object.upsert', (msg) => {
        this.model.applyUpsert(msg);
      }),
      bus.on('wb.object.remove', (msg) => {
        this.model.applyRemove(msg);
      }),
      bus.on('wb.action', ({ payload: p }) => {
        this.model.applyAction(p);
        if (p.action === 'participant_names' && p.enabled === false) this.pointers.clear();
      }),
      bus.on('wb.pointer', (msg) => {
        this.onPointer(msg.senderId, msg.payload.x, msg.payload.y, msg.payload.active);
      }),
      bus.on('room.peer.left', ({ payload: p }) => {
        this.pointers.drop(p.peerId);
      }),
      bus.on('room.exit', () => {
        this.dispose();
      }),
      // the session ends without a `room.exit` (expelled, banned, replaced by another tab) or for good: nothing of the board stays
      bus.on('session.kicked', () => {
        this.dispose();
      }),
      bus.on('signaling.state', ({ state }) => {
        if (state === 'closed') this.dispose();
      }),
    );
  }

  private onJoined(roomId: string, meta: WbMeta): void {
    this.epoch++; // an answer to a request of the previous session means nothing now
    if (this.model.room !== roomId) this.opsEpoch++; // operations waiting for the board of another room are void
    this.clearTimers();
    this.want = false;
    this.inflight = false;
    this.failures = 0;
    this.pointers.clear();
    this.published = null; // a join may follow a reset of the store: say it again even if the model looks the same
    this.model.join(roomId, meta);
    if (this.model.status === 'loading') this.armJoinWait();
  }

  /** The hub pushes the snapshot right after `room.joined`: wait for it, then ask. */
  private armJoinWait(): void {
    this.joinWaiting = true;
    this.watchdog = this.clock.setTimeout(() => {
      this.watchdog = null;
      this.joinWaiting = false;
      if (this.disposed || this.model.status === 'ready' || this.inflight) return;
      if (this.model.assembling) {
        this.armAssemblyGuard(); // parts are coming in: give the assembly the time of a requested one, then ask
        return;
      }
      this.want = true;
      this.pump();
    }, JOIN_SNAPSHOT_WAIT_MS);
  }

  /** An assembly that has not finished `SNAPSHOT_TIMEOUT_MS` after this was armed is abandoned and the snapshot asked for. */
  private armAssemblyGuard(): void {
    if (this.watchdog !== null) this.clock.clearTimeout(this.watchdog);
    this.joinWaiting = false;
    this.watchdog = this.clock.setTimeout(() => {
      this.watchdog = null;
      if (this.disposed || !this.model.assembling) return;
      this.model.abandonAssembly(); // the hook counts the failure and asks again (spaced, with backoff)
      if (!this.inflight && !this.want && !this.isReady()) {
        this.failures++;
        this.want = true;
        this.model.failLoad();
        this.pump();
      }
    }, SNAPSHOT_TIMEOUT_MS);
  }

  // ---- snapshot requests ----------------------------------------------------------------------------------------------

  /** Asks for a snapshot now (the user pressed "reload the board"); subject to the same spacing. */
  requestSnapshot(): void {
    if (this.disposed) return;
    this.want = true;
    this.pump();
  }

  private pump(): void {
    if (this.disposed || !this.want || this.inflight) return;
    const now = this.clock.now();
    const backoff = this.failures === 0 ? 0 : Math.min(RESYNC_BACKOFF_MS.cap, RESYNC_BACKOFF_MS.base * 2 ** (this.failures - 1));
    const due = this.lastRequestAt === null ? now : this.lastRequestAt + Math.max(this.failures === 0 ? RESYNC_MIN_GAP_MS : 0, backoff);
    if (now < due) {
      if (this.retryTimer === null) {
        this.retryTimer = this.clock.setTimeout(() => {
          this.retryTimer = null;
          this.pump();
        }, due - now);
      }
      return;
    }
    this.sendRequest();
  }

  private sendRequest(): void {
    const epoch = this.epoch;
    this.want = false;
    this.inflight = true;
    this.lastRequestAt = this.clock.now();
    this.model.beginLoad();
    this.armWatchdog();
    this.o.client.request('wb.snapshot.get', {}).then(
      () => {
        // the parts follow the ack: the watchdog covers a snapshot that never arrives
      },
      () => {
        if (epoch !== this.epoch || this.disposed) return;
        this.finishRequest(false);
      },
    );
  }

  private armWatchdog(): void {
    if (this.watchdog !== null) this.clock.clearTimeout(this.watchdog);
    this.joinWaiting = false;
    this.watchdog = this.clock.setTimeout(() => {
      this.watchdog = null;
      if (this.disposed || !this.inflight) return;
      this.model.abandonAssembly();
      if (this.isInflight()) this.finishRequest(false); // nothing was being assembled: the request itself got nowhere
    }, SNAPSHOT_TIMEOUT_MS);
  }

  /** The request in flight is over: applied (`ok`) or failed/abandoned (retry with backoff). */
  private finishRequest(ok: boolean): void {
    if (this.watchdog !== null) this.clock.clearTimeout(this.watchdog);
    this.watchdog = null;
    this.joinWaiting = false;
    this.inflight = false;
    if (ok) {
      this.failures = 0;
      this.want = false;
      return;
    }
    this.failures++;
    this.want = true;
    this.model.failLoad();
    this.pump();
  }

  private clearTimers(): void {
    for (const t of [this.retryTimer, this.watchdog]) if (t !== null) this.clock.clearTimeout(t);
    this.retryTimer = null;
    this.watchdog = null;
    this.joinWaiting = false;
    this.cancelPointerTimer();
  }

  /** Preparations that have not finished (a test seam: it must go back to 0, nothing stays referenced). */
  get pendingPreparations(): number {
    return this.preparing.size;
  }

  private isReady(): boolean {
    return this.model.status === 'ready';
  }

  private isInflight(): boolean {
    return this.inflight;
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  // ---- local commands -------------------------------------------------------------------------------------------------

  /**
   * Creates or replaces an object. `object` is what the canvas serialised (`toObject()`); it is normalised, sanitised and
   * fitted to the size budget first, shown at once, then sent. Resolves with the hub's version, or with the reason it was
   * refused (the board shows the confirmed state again).
   *
   * Operations on one `objectId` go out in the order they were called, whatever the preparation of each takes (a `blob:`
   * image is read and reduced first): see `enqueue`. A refusal that comes before the object reached the model announces
   * the current view of the object (`reannounce`): on `ok: false` the canvas shows what `entry(id)` says.
   */
  upsert(id: string, object: unknown): Promise<WbResult> {
    if (this.disposed) return Promise.resolve({ ok: false, code: 'client.disconnected' });
    if (!isObjectId(id)) return Promise.resolve({ ok: false, code: 'protocol.invalid_payload' });
    return this.enqueue(id, (release) => this.runUpsert(id, object, release));
  }

  remove(id: string): Promise<WbResult> {
    if (this.disposed) return Promise.resolve({ ok: false, code: 'client.disconnected' });
    if (!isObjectId(id)) return Promise.resolve({ ok: false, code: 'protocol.invalid_payload' });
    return this.enqueue(id, (release) => this.runRemove(id, release));
  }

  /**
   * One queue per object: an operation starts when the previous one on the same id has been prepared and handed to the
   * signaling client (not when it was answered), so the wire order is the call order; other objects do not wait.
   * `release` is called by the operation as soon as it has sent (or refused); it is called again, harmlessly, at the end.
   */
  private enqueue(id: string, run: (release: () => void) => Promise<WbResult>): Promise<WbResult> {
    const prev = this.tails.get(id) ?? Promise.resolve();
    const epoch = this.opsEpoch;
    let release: () => void = () => undefined;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(id, tail);
    void tail.then(() => {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    });
    return prev.then(() => {
      if (this.disposed || epoch !== this.opsEpoch) {
        release();
        return { ok: false, code: 'client.disconnected' } satisfies WbResult;
      }
      // an exception of the operation (a getter of the environment, anything unforeseen) is a result, never a rejection
      return run(release)
        .catch(() => this.refused(id, 'internal'))
        .finally(release);
    });
  }

  /** A refusal before the model was touched: the canvas may have moved on, so the authoritative view is announced. */
  private refused(id: string, code: WbRejection): WbResult {
    if (!this.disposed) this.model.reannounce(id);
    return { ok: false, code };
  }

  private async runUpsert(id: string, object: unknown, release: () => void): Promise<WbResult> {
    if (this.o.env.locked() && !this.o.env.isPresenter()) return this.refused(id, 'wb.locked');
    const epoch = this.opsEpoch;
    const prepared = await this.prepare(object);
    // the room changed (or we left) while the object was being prepared: it belongs to a board that is gone
    if (this.isDisposed() || epoch !== this.opsEpoch) return { ok: false, code: 'client.disconnected' };
    if (!prepared.ok) return this.refused(id, SANITIZE_CODES[prepared.code]);
    const opId = this.model.stageUpsert(id, prepared.body);
    // `settle` issues the request before its first await: when it returns the request is on its way
    const sending = this.settle(opId, () => this.o.client.request('wb.object.upsert', { objectId: id, object: prepared.body as FabricObject }));
    release();
    return sending;
  }

  /** `prepareObject` with a time limit on the injected clock; it also stops waiting when the sync is disposed. */
  private prepare(object: unknown): Promise<SanitizeResult> {
    const work = prepareObject(object, { maxBytes: objectBudget(this.o.env.sealed()), ...this.o.images });
    return new Promise<SanitizeResult>((resolve) => {
      const finish = (r: SanitizeResult): void => {
        this.clock.clearTimeout(timer);
        this.preparing.delete(stop);
        resolve(r);
      };
      const stop = (): void => {
        finish({ ok: false, code: 'invalid', reason: 'disposed' });
      };
      const timer = this.clock.setTimeout(() => {
        finish({ ok: false, code: 'image_unreadable', reason: 'preparation timed out' });
      }, PREPARE_TIMEOUT_MS);
      work.then(finish, () => {
        finish({ ok: false, code: 'image_unreadable', reason: 'preparation failed' });
      });
      this.preparing.add(stop);
    });
  }

  private async runRemove(id: string, release: () => void): Promise<WbResult> {
    if (this.o.env.locked() && !this.o.env.isPresenter()) return this.refused(id, 'wb.locked');
    const opId = this.model.stageRemove(id);
    const sending = this.settle(opId, () => this.o.client.request('wb.object.remove', { objectId: id }));
    release();
    const result = await sending;
    // an object that is not there any more is what was asked for
    return !result.ok && result.code === 'wb.not_found' ? { ok: true, version: this.model.version } : result;
  }

  /** A presenter command (`bgcolor`, `undo`, `redo`, `clear`, `open`, `close`, `lock`, `unlock`, `participant_names`). */
  async action(action: WbAction): Promise<WbResult> {
    if (this.disposed) return { ok: false, code: 'client.disconnected' };
    if (!this.o.env.isPresenter()) return { ok: false, code: 'auth.forbidden' };
    try {
      const body: WbAction = { action: action.action };
      if (action.color !== undefined) body.color = action.color;
      if (action.enabled !== undefined) body.enabled = action.enabled;
      const res = await this.o.client.request('wb.action', body);
      return { ok: true, version: versionOf(res) ?? this.model.version };
    } catch (e) {
      return failure(e);
    }
  }

  private async settle(opId: number, send: () => Promise<RequestResponse<'wb.object.upsert' | 'wb.object.remove'>>): Promise<WbResult> {
    try {
      const res = await send();
      const version = versionOf(res);
      // no version in the answer (cannot happen with a conforming hub): settle when the next frame applies
      this.model.ackOp(opId, version ?? this.model.version + 1);
      return { ok: true, version: version ?? this.model.version };
    } catch (e) {
      this.model.failOp(opId);
      return failure(e);
    }
  }

  /** The canvas starts manipulating `id`: changes of the hub to it are kept for later (see `WhiteboardModel.beginEdit`). */
  beginEdit(id: string): void {
    this.model.beginEdit(id);
  }

  endEdit(id: string, commit: boolean): void {
    this.model.endEdit(id, commit);
  }

  // ---- pointers -------------------------------------------------------------------------------------------------------

  /** The local pointer moved (`active: true`) or left the board (`active: false`). Throttled; never sent when it would be refused. */
  pointer(x: number, y: number, active: boolean): void {
    if (this.disposed) return;
    const env = this.o.env;
    if (!env.participantNames() || (env.locked() && !env.isPresenter()) || !Number.isFinite(x) || !Number.isFinite(y)) {
      this.cancelPointerTimer();
      return;
    }
    const cx = Math.max(-WbCoordinateMax, Math.min(WbCoordinateMax, x));
    const cy = Math.max(-WbCoordinateMax, Math.min(WbCoordinateMax, y));
    if (!active) {
      this.cancelPointerTimer();
      if (this.lastSent?.active === false) return;
      this.sendPointer(cx, cy, false);
      return;
    }
    const wait = this.lastActiveAt === null ? 0 : this.lastActiveAt + POINTER_MIN_GAP_MS - this.clock.now();
    if (wait <= 0) {
      this.cancelPointerTimer();
      this.sendPointer(cx, cy, true);
      return;
    }
    this.pointerPending = { x: cx, y: cy }; // the last position wins
    this.pointerTimer ??= this.clock.setTimeout(() => {
      this.pointerTimer = null;
      const p = this.pointerPending;
      this.pointerPending = null;
      if (p && !this.disposed) this.sendPointer(p.x, p.y, true);
    }, wait);
  }

  private sendPointer(x: number, y: number, active: boolean): void {
    const last = this.lastSent;
    if (last && last.active === active && last.x === x && last.y === y) return;
    this.o.client.send('wb.pointer', { x, y, active });
    this.lastSent = { x, y, active };
    if (active) this.lastActiveAt = this.clock.now();
  }

  private cancelPointerTimer(): void {
    if (this.pointerTimer !== null) this.clock.clearTimeout(this.pointerTimer);
    this.pointerTimer = null;
    this.pointerPending = null;
  }

  private onPointer(senderId: string | undefined, x: number, y: number, active: boolean): void {
    if (senderId === undefined || senderId === this.o.env.selfId()) return;
    if (!this.o.env.participantNames()) return;
    this.pointers.set(senderId, x, y, active);
  }

  // ---- state ----------------------------------------------------------------------------------------------------------

  private publish(): void {
    if (this.disposed || !this.o.sink) return;
    const stats = this.model.stats();
    const next: WbSyncState = {
      status: this.model.status,
      version: this.model.version,
      objectCount: this.model.size,
      unreadable: stats.opaque + stats.missing,
    };
    const p = this.published;
    if (p && p.status === next.status && p.version === next.version && p.objectCount === next.objectCount && p.unreadable === next.unreadable) return;
    this.published = next;
    this.o.sink.state(next);
  }

  /** Listens to the changes of the board (the canvas). */
  subscribe(listener: (change: WbChange) => void): () => void {
    return this.model.subscribe(listener);
  }

  entry(id: string): WbEntry | undefined {
    return this.model.get(id);
  }

  /** Releases listeners, timers and the model; idempotent (also runs on `room.exit`). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch++;
    this.opsEpoch++;
    this.tails.clear();
    for (const stop of [...this.preparing]) stop();
    for (const off of this.offs.splice(0)) off();
    this.clearTimers();
    this.pointers.dispose();
    this.model.dispose();
  }
}

function versionOf(res: RequestResponse<'wb.object.upsert' | 'wb.object.remove' | 'wb.action'>): number | undefined {
  return res.kind === 'ack' ? res.result?.version : undefined;
}

function failure(e: unknown): WbResult {
  if (e instanceof SignalingRequestError) {
    const retry = e.detail?.retryAfterMs;
    return retry !== undefined ? { ok: false, code: e.code, retryAfterMs: retry } : { ok: false, code: e.code };
  }
  return { ok: false, code: 'internal' };
}
