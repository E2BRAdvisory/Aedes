/**
 * Owner of the full-mesh: one `PeerSession` per remote peer (01 section 5.3, 02 section 8.3).
 *
 *  - `room.joined`  -> a session per listed peer, as INITIATOR (the joiner offers). `resumed:true` in the same room is a
 *    reconciliation instead: orphan sessions are destroyed, missing ones are created as responders (their joiner will
 *    offer), and every session gets `resync()` (a no-op for connected pairs).
 *  - `room.peer.joined` -> a responder session (`awaiting-offer`: no transceivers, no DataChannels).
 *  - `room.peer.left`, `session.kicked`, `room.exit`, a `room.joined` of another room (breakout hop), a non-resumed
 *    `room.joined` (the old PCs belong to a dead session) and a definitive signaling close -> destroy.
 *  - `webrtc.*` relays are routed by `senderId` (the identity always comes from the server, never from the payload).
 *
 * Re-entrancy: sessions emit on the bus and on their own `on()` listeners while they swap generations. Anything a
 * listener of those events asks of the manager (retry, resync, destroy, a signal) is deferred with `queueMicrotask`;
 * the manager tracks "a session is emitting" with a guarded bus. Inbound signals keep their order through one queue.
 *
 * RK-5: every `RTCPeerConnection` a session creates is recorded; `teardownAll()`/`destroy()` verify that each one is
 * `closed` afterwards (a leaked one is force-closed and reported).
 *
 * Plain TypeScript: no React, no stores (the stores follow through the bus: `peer.connection`, with `failed` set when a
 * pair gave up and cleared when it is retried).
 */
import type { CoreEventName, CoreEvents, EventBus } from '../events/EventBus';
import type { RoomJoined } from '../signaling/protocol.gen';
import {
  PeerSession,
  REAL_CLOCK,
  defaultPeerConnectionFactory,
  type PeerConnectionFactory,
  type PeerConnectionLike,
  type PeerLogger,
  type PeerSessionOptions,
  type PeerSessionStatus,
  type SessionClock,
  type SignalPort,
  type WebRtcInbound,
  type FpAuthHook,
} from './PeerSession';
import type { StatsPort } from './StatsMonitor';
import type { TransceiverRole } from './transceivers';

/**
 * 02 section 8.3 rule 4: the side resuming without a PC restarts at `max(local, known) + 1`. A session created now has
 * local generation 1 and knows no remote one; the remote's own generation is learned through the realignment exchange
 * of `PeerSession` (a lower `webrtc.restart{resync}` is answered with a higher one and the lagging side follows).
 */
const resumeGen = (localGen = 1, knownGen = 0): number => Math.max(localGen, knownGen) + 1;

export interface PeerManagerOptions {
  bus: Pick<EventBus, 'on' | 'emit'>;
  signaling: SignalPort;
  /** Used until the first `setIceConfiguration` (`room.joined.ice` normally goes through `IceServerService`). */
  iceConfiguration?: RTCConfiguration;
  /** Current local track of a role: sessions created later start with it (`MeshController.trackOf`). */
  localTrack?: (role: TransceiverRole) => MediaStreamTrack | null;
  createPeerConnection?: PeerConnectionFactory;
  createStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  clock?: SessionClock;
  fpAuth?: FpAuthHook;
  logger?: PeerLogger;
  statsIntervalMs?: number;
  /** Called after a session is created and before `start()` (codec preferences must be in place before the offer). */
  beforeStart?: (session: PeerSession) => void;
  /** `teardownAll`/`destroy` throw (after releasing everything) when a PC is left open. Tests and dev builds. */
  assertClosed?: boolean;
  /** Test seam. */
  createSession?: (options: PeerSessionOptions) => PeerSession;
}

export interface PeerManagerEvents {
  added: { peerId: string; session: PeerSession; initiator: boolean };
  removed: { peerId: string };
  /** A pair gave up (`failed: true`) or was reopened (`failed: false`). */
  failed: { peerId: string; failed: boolean };
}

export interface PeerSnapshot {
  peerId: string;
  status: PeerSessionStatus;
  gen: number;
  failed: boolean;
}

export interface TeardownReport {
  sessions: number;
  peerConnections: number;
  /** PCs found not closed after the session was released (each one was force-closed). */
  leaked: number;
}

/** What `MeshController` needs of a sender (a structural view of `RTCRtpSender`). */
export interface SenderLike {
  readonly track: MediaStreamTrack | null;
  getParameters(): RTCRtpSendParameters;
  setParameters(parameters: RTCRtpSendParameters): Promise<void>;
  getStats?(): Promise<{ forEach(callback: (value: unknown) => void): void }>;
}

interface Record_ {
  readonly peerId: string;
  readonly session: PeerSession;
  readonly initiator: boolean;
  readonly pcs: PeerConnectionLike[];
  failed: boolean;
  offs: (() => void)[];
}

type Handlers = { [K in keyof PeerManagerEvents]?: Set<(payload: PeerManagerEvents[K]) => void> };

export class PeerManager {
  private readonly o: PeerManagerOptions;
  private readonly bus: Pick<EventBus, 'on' | 'emit'>;
  private readonly clock: SessionClock;
  private readonly log: PeerLogger;
  private readonly sessionBus: Pick<EventBus, 'emit'>;
  private readonly records = new Map<string, Record_>();
  private readonly handlers: Handlers = {};
  private offs: (() => void)[] = [];
  private ice: RTCConfiguration;
  /** Last configuration a PC was successfully built with (fallback when a later one is refused). */
  private goodIce: RTCConfiguration;
  private selfId: string | null = null;
  private roomId: string | null = null;
  private started = false;
  private disposed = false;
  /** > 0 while a session (or the manager itself) is emitting: manager commands asked then are deferred. */
  private emitting = 0;
  /** FIFO of bus-driven work that arrived while a session was emitting (signals and room events keep their order). */
  private inbound: { signal: boolean; run: () => void }[] = [];
  private drainScheduled = false;

  constructor(options: PeerManagerOptions) {
    this.o = options;
    this.bus = options.bus;
    this.clock = options.clock ?? REAL_CLOCK;
    this.log = options.logger ?? { warn: (message, ...args) => { console.warn(message, ...args); } };
    this.ice = options.iceConfiguration ?? { iceServers: [] };
    this.goodIce = this.ice;
    this.sessionBus = { emit: (type, payload) => { this.emit(type, payload); } };
  }

  // ---- lifecycle --------------------------------------------------------------------------------------------------

  /** Subscribes to the bus. Idempotent. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const bus = this.bus;
    this.offs.push(
      bus.on('room.joined', ({ payload }) => {
        this.enqueue(false, () => { this.onJoined(payload); });
      }),
      bus.on('room.peer.joined', ({ payload }) => {
        this.enqueue(false, () => { this.onPeerJoined(payload.peer.peerId); });
      }),
      bus.on('room.peer.left', ({ payload }) => {
        this.enqueue(false, () => { this.destroyNow(payload.peerId); });
      }),
      bus.on('session.kicked', () => {
        this.enqueue(false, () => { this.leaveRoom(); });
      }),
      bus.on('room.exit', () => {
        this.enqueue(false, () => { this.leaveRoom(); });
      }),
      bus.on('signaling.state', ({ state }) => {
        if (state === 'closed') this.enqueue(false, () => { this.leaveRoom(); });
      }),
      bus.on('webrtc.offer', (message) => {
        this.onSignal(message);
      }),
      bus.on('webrtc.answer', (message) => {
        this.onSignal(message);
      }),
      bus.on('webrtc.ice', (message) => {
        this.onSignal(message);
      }),
      bus.on('webrtc.restart', (message) => {
        this.onSignal(message);
      }),
    );
  }

  /** Releases every session and the bus subscriptions. Idempotent; the manager is not reusable afterwards. */
  dispose(): TeardownReport {
    try {
      return this.teardownAll(); // may throw (assertClosed) after releasing everything: the cleanup below still runs
    } finally {
      this.disposed = true;
      for (const off of this.offs.splice(0)) off();
      for (const key of Object.keys(this.handlers)) Reflect.deleteProperty(this.handlers, key);
    }
  }

  on<K extends keyof PeerManagerEvents>(type: K, fn: (payload: PeerManagerEvents[K]) => void): () => void {
    let set = this.handlers[type] as Set<(payload: PeerManagerEvents[K]) => void> | undefined;
    if (set === undefined) {
      set = new Set();
      (this.handlers as Record<string, unknown>)[type] = set;
    }
    const target = set;
    target.add(fn);
    return () => {
      target.delete(fn);
    };
  }

  // ---- queries ----------------------------------------------------------------------------------------------------

  get size(): number {
    return this.records.size;
  }
  has(peerId: string): boolean {
    return this.records.has(peerId);
  }
  get(peerId: string): PeerSession | undefined {
    return this.records.get(peerId)?.session;
  }
  peerIds(): string[] {
    return [...this.records.keys()];
  }
  sessions(): PeerSession[] {
    return [...this.records.values()].map((r) => r.session);
  }
  snapshot(): PeerSnapshot[] {
    return [...this.records.values()].map((r) => ({ peerId: r.peerId, status: r.session.status, gen: r.session.gen, failed: r.failed }));
  }
  /** Peer connections recorded and still open (tests: after `teardownAll()` this is 0). */
  get openPeerConnections(): number {
    let n = 0;
    for (const r of this.records.values()) for (const pc of r.pcs) if (pc.connectionState !== 'closed') n++;
    return n;
  }

  /**
   * `StatsMonitor` port of a peer (P4-T19): `getStats()` and `connectionState` of the connection of the CURRENT generation, read
   * at call time, so a rebuild (new generation, new `RTCPeerConnection`) is followed without re-registering. Before the first
   * connection exists it reads `new`; once the peer was destroyed it reads `closed` (the monitor then stops sampling it).
   */
  statsPortOf(peerId: string): StatsPort {
    const records = this.records; // the getter below has its own `this`
    const live = (): PeerConnectionLike | undefined => {
      const record = records.get(peerId);
      return record?.pcs[record.pcs.length - 1];
    };
    return {
      getStats: () => {
        const pc = live();
        return pc === undefined ? Promise.reject(new Error('no connection')) : pc.getStats();
      },
      get connectionState(): string {
        const pc = live();
        return pc !== undefined ? pc.connectionState : records.has(peerId) ? 'new' : 'closed';
      },
    };
  }

  /** Senders of the current generation of a peer, by role (a role without a `mid` yet is absent). */
  sendersOf(peerId: string): Map<TransceiverRole, SenderLike> {
    const out = new Map<TransceiverRole, SenderLike>();
    const record = this.records.get(peerId);
    const pc = record?.pcs[record.pcs.length - 1];
    if (record === undefined || pc === undefined || pc.connectionState === 'closed') return out;
    const roles = record.session.roleMap();
    for (const transceiver of pc.getTransceivers()) {
      const role = transceiver.mid === null ? undefined : roles[transceiver.mid];
      const sender = transceiver.sender as unknown as Partial<SenderLike>;
      if (role !== undefined && typeof sender.getParameters === 'function' && typeof sender.setParameters === 'function') out.set(role, sender as SenderLike);
    }
    return out;
  }

  // ---- commands ---------------------------------------------------------------------------------------------------

  /** TURN credentials / policy changed: applies them to every live PC (`setConfiguration`) and to the next sessions. */
  setIceConfiguration(configuration: RTCConfiguration): void {
    this.ice = configuration;
    for (const record of this.records.values()) this.guard(record, 'setIceConfiguration', () => { record.session.setIceConfiguration(configuration); });
  }

  /** "Connection failed" tile: reopens the pair (a new generation, rebuild budget reset). Deferred when re-entrant. */
  retry(peerId: string): void {
    this.whenSafe(peerId, 'retry', (record) => {
      record.session.retry();
    });
  }

  /** Rebuilds the pairs that are not connected (after a resume with a truncated replay). Deferred when re-entrant. */
  resyncAll(): void {
    for (const peerId of this.records.keys()) {
      this.whenSafe(peerId, 'resync', (record) => {
        record.session.resync();
      });
    }
  }

  /** Destroys one session (peer left). Idempotent. Deferred when re-entrant. */
  destroy(peerId: string): void {
    if (this.emitting > 0) {
      const record = this.records.get(peerId);
      queueMicrotask(() => {
        if (this.records.get(peerId) === record) this.destroyNow(peerId);
      });
      return;
    }
    this.destroyNow(peerId);
  }

  /** Destroys every session and asserts that no `RTCPeerConnection` stays open (RK-5). */
  teardownAll(): TeardownReport {
    this.inbound = this.inbound.filter((item) => !item.signal); // queued relays belong to the dead sessions
    const report: TeardownReport = { sessions: 0, peerConnections: 0, leaked: 0 };
    for (const peerId of [...this.records.keys()]) {
      const one = this.destroyNow(peerId);
      report.sessions += one.sessions;
      report.peerConnections += one.peerConnections;
      report.leaked += one.leaked;
    }
    if (report.leaked > 0 && this.o.assertClosed === true) throw new Error(`PeerManager: ${String(report.leaked)} RTCPeerConnection(s) were not closed`);
    return report;
  }

  // ---- bus handlers -----------------------------------------------------------------------------------------------

  private leaveRoom(): void {
    this.teardownAll();
    this.roomId = null;
    this.selfId = null;
  }

  private onJoined(p: RoomJoined): void {
    if (this.disposed) return;
    const sameRoom = this.roomId === p.roomId && this.selfId === p.self.peerId;
    this.selfId = p.self.peerId;
    if (p.resumed && sameRoom) {
      this.reconcile(p);
      return;
    }
    // first join, breakout hop, another room, or a fresh session: the previous PCs are dead weight
    this.teardownAll();
    this.roomId = p.roomId;
    for (const peer of p.peers) {
      if (peer.peerId === this.selfId) continue;
      // `resumed` without any local state (page reload): the others may hold a live generation with us, so a plain
      // generation-1 offer would be stale. Rule 4 of 02 section 8.3: restart at gen + 1 and initiate.
      if (p.resumed) this.createSession(peer.peerId, true, resumeGen());
      else this.createSession(peer.peerId, true);
    }
  }

  /** 02 section 8.3 rule 4 and 01 section 5.5 ("Signaling suspended"). */
  private reconcile(p: RoomJoined): void {
    const wanted = new Set(p.peers.map((peer) => peer.peerId).filter((id) => id !== this.selfId));
    for (const peerId of [...this.records.keys()]) if (!wanted.has(peerId)) this.destroyNow(peerId);
    for (const peerId of wanted) {
      const record = this.records.get(peerId);
      if (record === undefined) this.createSession(peerId, false); // the peer joined while we were away: it offers
      else this.guard(record, 'resync', () => record.session.resync());
    }
  }

  private onPeerJoined(peerId: string): void {
    if (this.disposed || this.selfId === null || peerId === this.selfId || this.records.has(peerId)) return;
    this.createSession(peerId, false);
  }

  private onSignal(message: WebRtcInbound): void {
    this.enqueue(true, () => { this.deliver(message); });
  }

  /** Runs bus-driven work at once, or after the emission in progress (in order) when a session is emitting. */
  private enqueue(signal: boolean, run: () => void): void {
    if (this.disposed) return;
    if (this.emitting > 0 || this.inbound.length > 0) {
      this.inbound.push({ signal, run });
      this.scheduleDrain();
      return;
    }
    run();
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      if (this.emitting > 0) {
        this.scheduleDrain();
        return;
      }
      for (let item = this.inbound.shift(); item !== undefined; item = this.inbound.shift()) {
        if (!this.disposed) item.run();
      }
    });
  }

  private deliver(message: WebRtcInbound): void {
    const from = message.senderId; // set by the server; never read from the payload
    const record = from === undefined ? undefined : this.records.get(from); // unknown sender (left, never listed): dropped
    if (record === undefined) return;
    this.guard(record, 'handleSignal', () => { record.session.handleSignal(message); });
  }

  // ---- sessions ---------------------------------------------------------------------------------------------------

  private createSession(peerId: string, initiator: boolean, initialGen?: number): void {
    const selfId = this.selfId;
    if (selfId === null || this.records.has(peerId)) return;
    const base = this.o.createPeerConnection ?? defaultPeerConnectionFactory;
    const pcs: PeerConnectionLike[] = [];
    const factory: PeerConnectionFactory = (configuration) => {
      let pc: PeerConnectionLike;
      try {
        pc = base(configuration);
        this.goodIce = configuration;
      } catch (error) {
        // a configuration the browser refuses (a bad server entry) must not stop the pair: fall back to the last good one
        if (this.goodIce === configuration) throw error;
        this.log.warn('peer manager: ICE configuration refused, using the previous one', { peerId, error: error instanceof Error ? error.name : 'unknown' });
        pc = base(this.goodIce);
      }
      pcs.splice(0, pcs.length, ...pcs.filter((p) => p.connectionState !== 'closed')); // closed ones were verified at teardown
      pcs.push(pc);
      return pc;
    };
    const options: PeerSessionOptions = {
      selfId,
      remoteId: peerId,
      initiator,
      ...(initialGen !== undefined ? { initialGen, resumed: true } : {}),
      iceConfiguration: this.ice,
      signaling: this.o.signaling,
      bus: this.sessionBus,
      createPeerConnection: factory,
      clock: this.clock,
      logger: this.log,
      ...(this.o.localTrack !== undefined ? { localTrack: this.o.localTrack } : {}),
      ...(this.o.createStream !== undefined ? { createStream: this.o.createStream } : {}),
      ...(this.o.fpAuth !== undefined ? { fpAuth: this.o.fpAuth } : {}),
      ...(this.o.statsIntervalMs !== undefined ? { statsIntervalMs: this.o.statsIntervalMs } : {}),
    };
    const session = this.o.createSession !== undefined ? this.o.createSession(options) : new PeerSession(options);
    const owned: Record_ = { peerId, session, initiator, pcs, failed: false, offs: [] };
    owned.offs.push(
      session.on('state', ({ status }) => {
        this.onSessionState(owned, status);
      }),
    );
    this.records.set(peerId, owned);
    try {
      if (initialGen !== undefined) this.o.signaling.send('webrtc.restart', { gen: initialGen, reason: 'resync' }, { targetPeerId: peerId });
      this.o.beforeStart?.(session);
      this.fire('added', { peerId, session, initiator });
      session.start();
    } catch (error) {
      this.log.warn('peer manager: session start failed', { peerId, error: error instanceof Error ? error.name : 'unknown' });
      this.destroyNow(peerId);
    }
  }

  private onSessionState(record: Record_, status: PeerSessionStatus): void {
    if (this.records.get(record.peerId) !== record) return;
    const failed = status === 'failed';
    if (failed === record.failed || status === 'closed') return;
    record.failed = failed;
    // `failed` rides on the ordinary connection event: the store keeps the tile "connection failed" until a new
    // generation (ice: 'new') clears it, on both sides (the give-up is local to each side)
    if (failed) this.emit('peer.connection', { peerId: record.peerId, ice: 'failed', failed: true });
    this.fire('failed', { peerId: record.peerId, failed });
  }

  private destroyNow(peerId: string): TeardownReport {
    const report: TeardownReport = { sessions: 0, peerConnections: 0, leaked: 0 };
    const record = this.records.get(peerId);
    if (record === undefined) return report;
    this.records.delete(peerId);
    for (const off of record.offs.splice(0)) off();
    try {
      record.session.close();
    } catch (error) {
      this.log.warn('peer manager: session close failed', { peerId, error: error instanceof Error ? error.name : 'unknown' });
    }
    report.sessions = 1;
    for (const pc of record.pcs) {
      report.peerConnections++;
      if (pc.connectionState === 'closed') continue;
      report.leaked++;
      this.log.warn('peer manager: peer connection left open, forcing close', { peerId, signalingState: pc.signalingState, iceConnectionState: pc.iceConnectionState });
      try {
        pc.close();
      } catch {
        /* already closing */
      }
    }
    record.pcs.length = 0;
    this.fire('removed', { peerId });
    return report;
  }

  // ---- plumbing ---------------------------------------------------------------------------------------------------

  /** Runs a command on a session, deferred (microtask) when a session is currently emitting. Never throws. */
  private whenSafe(peerId: string, what: string, fn: (record: Record_) => void): void {
    const record = this.records.get(peerId);
    if (record === undefined) return;
    const run = (): void => {
      if (this.records.get(peerId) !== record) return; // destroyed or replaced meanwhile
      this.guard(record, what, () => { fn(record); });
    };
    if (this.emitting > 0) queueMicrotask(run);
    else run();
  }

  private guard(record: Record_, what: string, fn: () => unknown): void {
    try {
      fn();
    } catch (error) {
      const pc = record.pcs[record.pcs.length - 1];
      this.log.warn(`peer manager: ${what} failed`, {
        peerId: record.peerId,
        signalingState: pc?.signalingState ?? null,
        iceConnectionState: pc?.iceConnectionState ?? null,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private emit<K extends CoreEventName>(type: K, payload: CoreEvents[K]): void {
    this.emitting++;
    try {
      this.bus.emit(type, payload);
    } finally {
      this.emitting--;
    }
  }

  private fire<K extends keyof PeerManagerEvents>(type: K, payload: PeerManagerEvents[K]): void {
    const set = this.handlers[type] as Set<(p: PeerManagerEvents[K]) => void> | undefined;
    if (set === undefined) return;
    this.emitting++;
    try {
      for (const fn of [...set]) {
        try {
          fn(payload);
        } catch (error) {
          this.log.warn('peer manager: listener threw', { event: type, error: error instanceof Error ? error.name : 'unknown' });
        }
      }
    } finally {
      this.emitting--;
    }
  }
}
