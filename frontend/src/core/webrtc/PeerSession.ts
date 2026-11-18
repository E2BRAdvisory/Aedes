/**
 * One remote peer of the full-mesh: Perfect Negotiation (W3C), transceivers tracked by `mid`, ICE recovery and PC
 * generations. Normative rules: 02 section 8 (+ R4/R5 of 05 section 1.6); architecture view: 01 section 5.3.
 *
 * Plain TypeScript: no React, no stores. The session talks to the rest of the app through
 *  - the typed `EventBus` (`peer.connection`, `peer.path`, `peer.stream`),
 *  - its own `on()` events (`channel`, `channel.closed`, `state`) for the DataChannel consumers,
 *  - the injected signaling `send` (never `request`, never buffered: `send` returns false when nothing was sent).
 * Everything else is injected (RTCPeerConnection factory, timers/clock, stream factory, fingerprint hook, logger), so
 * the whole class runs against `testing/FakePeerConnection`.
 *
 * Model: a `PeerSession` lives as long as the remote peer is in the room; its `RTCPeerConnection` lives for one
 * generation (`gen`, starts at 1). Rebuild/teardown closes the PC, DataChannels, listeners and timers of the old
 * generation and opens `gen + 1`; every `webrtc.*` message of an older generation is dropped, a newer one rebuilds.
 * All signaling operations of the session run on one serialized chain (`ops`), so a state read after an `await`
 * is only exposed to the PC's own events, never to another operation of ours.
 *
 * Local tracks belong to `LocalMedia`: this class never calls `track.stop()`. Track changes are `replaceTrack()` only
 * (`setLocalTrack`), never a renegotiation. Logs carry `peerId`, `gen`, `signalingState`, `iceConnectionState` and an
 * error name; never SDP, candidates or key material.
 */
import type { EventBus, IcePath, MediaRole, ServerEvents } from '../events/EventBus';
import type { C2SPayloadMap, WebRTCAnswer, WebRTCIce, WebRTCOffer, WebRTCRestart } from '../signaling/protocol.gen';
import {
  DATA_CHANNELS,
  ROLE_KIND,
  ROLE_ORDER,
  ROLE_STREAM,
  TransceiverTable,
  parseRoleMap,
  trackFitsRole,
  type ChannelKind,
  type TransceiverRole,
} from './transceivers';

// ---------------------------------------------------------------------------------------------------------------
// Ports (structural views of the browser objects: the real classes are cast once in `defaultPeerConnectionFactory`)
// ---------------------------------------------------------------------------------------------------------------

export interface IceCandidateLike {
  readonly candidate: string;
  readonly sdpMid: string | null;
  readonly sdpMLineIndex: number | null;
  readonly usernameFragment: string | null;
}
export interface RtpSenderLike {
  readonly track: MediaStreamTrack | null;
  replaceTrack(track: MediaStreamTrack | null): Promise<void>;
}
export interface RtpTransceiverLike {
  readonly mid: string | null;
  direction: RTCRtpTransceiverDirection;
  readonly sender: RtpSenderLike;
  readonly receiver: { readonly track: MediaStreamTrack };
  setCodecPreferences?(codecs: Iterable<RTCRtpCodec>): void;
}
export type DataChannelLike = Pick<
  RTCDataChannel,
  'label' | 'id' | 'readyState' | 'binaryType' | 'bufferedAmount' | 'bufferedAmountLowThreshold' | 'send' | 'close' | 'addEventListener' | 'removeEventListener'
>;
export interface StatsReportLike {
  forEach(callback: (value: unknown, key: string) => void): void;
  get(key: string): unknown;
}
export interface PcEventMap {
  negotiationneeded: undefined;
  icecandidate: { readonly candidate: IceCandidateLike | null };
  iceconnectionstatechange: undefined;
  connectionstatechange: undefined;
  track: { readonly transceiver: RtpTransceiverLike; readonly track: MediaStreamTrack };
}
export interface PeerConnectionLike {
  readonly signalingState: RTCSignalingState;
  readonly iceConnectionState: RTCIceConnectionState;
  readonly connectionState: RTCPeerConnectionState;
  readonly localDescription: { readonly type: RTCSdpType; readonly sdp: string } | null;
  readonly remoteDescription: { readonly type: RTCSdpType; readonly sdp: string } | null;
  addEventListener<K extends keyof PcEventMap>(type: K, listener: (event: PcEventMap[K]) => void): void;
  removeEventListener<K extends keyof PcEventMap>(type: K, listener: (event: PcEventMap[K]) => void): void;
  setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RTCIceCandidateInit | null): Promise<void>;
  restartIce(): void;
  close(): void;
  addTransceiver(trackOrKind: MediaStreamTrack | 'audio' | 'video', init: { direction: 'sendrecv' }): RtpTransceiverLike;
  getTransceivers(): RtpTransceiverLike[];
  createDataChannel(label: string, init: RTCDataChannelInit): DataChannelLike;
  /** `sctp.maxMessageSize` bounds the DataChannel chunk size (P4-T10/T11). */
  readonly sctp: { readonly maxMessageSize: number } | null;
  getStats(): Promise<StatsReportLike>;
  setConfiguration(configuration: RTCConfiguration): void;
}
export type PeerConnectionFactory = (configuration: RTCConfiguration) => PeerConnectionLike;

/** The only place where the real `RTCPeerConnection` meets the structural port. */
export const defaultPeerConnectionFactory: PeerConnectionFactory = (configuration) =>
  new RTCPeerConnection(configuration);

export interface SessionClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}
export const REAL_CLOCK: SessionClock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  now: () => Date.now(),
};

type WebRtcOutType = 'webrtc.offer' | 'webrtc.answer' | 'webrtc.ice' | 'webrtc.restart';
/** Subset of `SignalingClient` used here (`send` is `false` when the frame was not sent; nothing is buffered). */
export interface SignalPort {
  send<T extends WebRtcOutType>(type: T, payload: C2SPayloadMap[T], options: { targetPeerId: string }): boolean;
}
/** Inbound relay as published on the bus by the `SignalingClient` (already validated, `senderId` set by the server). */
export type WebRtcInbound = ServerEvents['webrtc.offer'] | ServerEvents['webrtc.answer'] | ServerEvents['webrtc.ice'] | ServerEvents['webrtc.restart'];

/** Hook of P4-T18 (`#clavis` fingerprint authentication). `verify` false aborts the pair with `fp_mismatch`. */
export interface FpAuthHook {
  sign(sdp: string, kind: 'offer' | 'answer'): Promise<string | undefined> | string | undefined;
  verify(sdp: string, kind: 'offer' | 'answer', fpAuth: string | undefined): Promise<boolean> | boolean;
}

export interface PeerLogger {
  warn(message: string, ...args: unknown[]): void;
}

export type PeerSessionStatus = 'idle' | 'awaiting-offer' | 'active' | 'failed' | 'closed';
export type FailureReason = 'gave_up' | 'fp_mismatch';

export interface PeerSessionEvents {
  /** Negotiated DataChannels of a generation, created and not yet open: the consumer attaches its listeners here. */
  channel: { gen: number; kind: ChannelKind; channel: DataChannelLike };
  /** The generation is going away: detach listeners and drop references (the channel is closed right after). */
  'channel.closed': { gen: number; kind: ChannelKind };
  state: { status: PeerSessionStatus; gen: number; reason?: FailureReason };
}

export interface PeerSessionOptions {
  selfId: string;
  remoteId: string;
  /** The joiner (session that received `room.joined` listing this peer) initiates; existing members respond. */
  initiator: boolean;
  /** `iceServers` / `iceTransportPolicy` from `room.joined.ice`. */
  iceConfiguration: RTCConfiguration;
  signaling: SignalPort;
  bus: Pick<EventBus, 'emit'>;
  /** Current local track of a role (null = inactive). Later changes go through `setLocalTrack`. */
  localTrack?: (role: TransceiverRole) => MediaStreamTrack | null;
  createPeerConnection?: PeerConnectionFactory;
  createStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  clock?: SessionClock;
  fpAuth?: FpAuthHook;
  logger?: PeerLogger;
  /** First generation (default 1). */
  initialGen?: number;
  /**
   * The session starts after a resume without local state (02 section 8.3 rule 4): the remote may be far ahead, so until
   * the first remote-driven rebuild it accepts one explicit restart up to `MAX_GEN_RESUME_JUMP` generations ahead.
   */
  resumed?: boolean;
  /** `getStats()` polling period for `peer.path` while connected; 0 disables it (default 5000). */
  statsIntervalMs?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Constants (02 section 8.5)
// ---------------------------------------------------------------------------------------------------------------

export const DISCONNECTED_GRACE_MS = 5_000;
export const MAX_ICE_RESTARTS = 3;
export const RECOVERY_WINDOW_MS = 30_000;
export const NO_OFFER_TIMEOUT_MS = 10_000;
export const MAX_REBUILDS = 2;
/**
 * A remote message may open at most this many generations ahead of ours (02 section 8.2 lets any newer `gen` rebuild;
 * this bounds it so a flood of increasing generations cannot create PCs without limit). One lost restart still heals.
 */
export const MAX_GEN_JUMP = 2;
/** Generations are u32 on the wire; `2^32 - 1` and above are refused so the counter can always advance. */
export const MAX_GEN = 0xffffffff;
/**
 * One signaling operation (SDP exchange, `fpAuth.sign`/`verify` hook, track swap...) that does not settle in this time
 * escalates to a rebuild. The asynchronous `sign`/`verify` hooks of P4-T18 (HKDF/HMAC over the SDP) must therefore
 * finish well under 10 s: a hook that is merely slow is indistinguishable from a hung one and costs a rebuild.
 */
export const OP_TIMEOUT_MS = 10_000;
/**
 * Divergence recovery. An honest pair can drift further apart than `MAX_GEN_JUMP` (one side retried several times while
 * the other was offline). A remote generation up to this far ahead is not lost: it is remembered (`knownGen`) and the
 * pair reconverges with a counted rebuild at `max(gen, knownGen) + 1`; an explicit `webrtc.restart` may also jump this
 * far. Why a hostile peer gains nothing: every jump consumes one of the `MAX_REBUILDS` (2) slots of the 5 minute window,
 * so at most 2 x 16 = 32 generations per 5 minutes, i.e. about 1.3e8 windows (more than a thousand years) to get near
 * `MAX_GEN`; anything farther than this is dropped and never recorded, so it cannot poison `knownGen` either.
 */
export const MAX_GEN_RESYNC_JUMP = 16;
/** Jump a session that resumed without state accepts once (see `PeerSessionOptions.resumed`); still counted in the quota. */
export const MAX_GEN_RESUME_JUMP = 1 << 16;
/**
 * An offer that gets no answer for this long escalates (restart, rebuild, then `failed`/`gave_up` with the usual
 * thresholds). 02 section 8 prescribes no answer timeout; this is longer than `NO_OFFER_TIMEOUT_MS` (10 s) so the
 * responder's own `no_offer` fallback acts first when the first offer was lost, and longer than `OP_TIMEOUT_MS` so a
 * responder whose operation hangs escalates by itself before we do.
 */
export const ANSWER_TIMEOUT_MS = 15_000;
export const REBUILD_WINDOW_MS = 5 * 60_000;
export const MAX_PENDING_CANDIDATES = 200;
export const RESEND_INTERVAL_MS = 2_000;
export const MAX_RESENDS = 10;
const STATS_INTERVAL_MS = 5_000;

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------

/** `polite = self > remote` (plain comparison of the canonical lowercase UUIDv7 ids, 02 section 8.1). */
export function isPolite(selfId: string, remoteId: string): boolean {
  return selfId > remoteId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Selected ICE pair of a stats report: `relay` on either side is `relayed`, otherwise `direct`. */
export function selectedPathFromStats(report: StatsReportLike): { path: IcePath; rttMs?: number } {
  let pair: unknown;
  report.forEach((value) => {
    if (pair === undefined && isRecord(value) && value['type'] === 'transport' && typeof value['selectedCandidatePairId'] === 'string') {
      pair = report.get(value['selectedCandidatePairId']);
    }
  });
  if (!isRecord(pair)) {
    report.forEach((value) => {
      if (!isRecord(pair) && isRecord(value) && value['type'] === 'candidate-pair' && (value['selected'] === true || (value['nominated'] === true && value['state'] === 'succeeded'))) {
        pair = value;
      }
    });
  }
  if (!isRecord(pair)) return { path: 'unknown' };
  const typeOf = (id: unknown): string | undefined => {
    const candidate = typeof id === 'string' ? report.get(id) : undefined;
    return isRecord(candidate) && typeof candidate['candidateType'] === 'string' ? candidate['candidateType'] : undefined;
  };
  const local = typeOf(pair['localCandidateId']);
  const remote = typeOf(pair['remoteCandidateId']);
  let path: IcePath = 'unknown';
  if (local === 'relay' || remote === 'relay') path = 'relayed';
  else if (local !== undefined && remote !== undefined) path = 'direct';
  const rtt = pair['currentRoundTripTime'];
  return typeof rtt === 'number' && Number.isFinite(rtt) ? { path, rttMs: Math.round(rtt * 1000) } : { path };
}

// ---------------------------------------------------------------------------------------------------------------
// Generation state
// ---------------------------------------------------------------------------------------------------------------

const DEAD = Symbol('dead-generation');

class StaleGeneration extends Error {
  constructor() {
    super('stale generation');
    this.name = 'StaleGeneration';
  }
}

interface Unsent {
  type: 'webrtc.offer' | 'webrtc.answer';
  payload: WebRTCOffer | WebRTCAnswer;
  attempts: number;
}

interface Gen {
  readonly gen: number;
  readonly pc: PeerConnectionLike;
  readonly table: TransceiverTable<RtpTransceiverLike>;
  readonly offs: (() => void)[];
  readonly timers: Set<unknown>;
  readonly pending: (RTCIceCandidateInit | null)[];
  readonly streams: Map<MediaRole, MediaStream>;
  readonly seenOffers: string[];
  readonly dead: Promise<typeof DEAD>;
  resolveDead: () => void;
  channels: Partial<Record<ChannelKind, DataChannelLike>>;
  remoteRoles: ReadonlyMap<string, TransceiverRole>;
  closed: boolean;
  // Perfect Negotiation flags (02 section 8.2)
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  pendingLocalChange: boolean;
  changeSeq: number;
  offeredSeq: number;
  // ICE recovery
  restartCount: number;
  firstFailureAt: number | null;
  negotiationErrors: number;
  restarting: boolean;
  /** The offer in flight carries an ICE restart (cleared with it by its answer). */
  offerRestart: boolean;
  troubled: boolean;
  lastIce: string;
  disconnectTimer: unknown;
  escalationTimer: unknown;
  noOfferTimer: unknown;
  resendTimer: unknown;
  statsTimer: unknown;
  statsBusy: boolean;
  unsent: Unsent | null;
  /** Pending answer watchdog of the offer in flight. */
  answerTimer: unknown;
  /** Responder that has not received its first offer yet (per generation: a stale tail must never flip it). */
  awaiting: boolean;
  lastPath: { path: IcePath; rttMs: number | undefined } | null;
}

type Handlers = { [K in keyof PeerSessionEvents]?: Set<(payload: PeerSessionEvents[K]) => void> };

export interface PeerSessionSnapshot {
  status: PeerSessionStatus;
  gen: number;
  polite: boolean;
  signalingState: RTCSignalingState | null;
  iceConnectionState: RTCIceConnectionState | null;
  makingOffer: boolean;
  ignoreOffer: boolean;
  pendingLocalChange: boolean;
  restarting: boolean;
  restartCount: number;
  pendingCandidates: number;
  rebuilds: number;
  /** Colliding offers dropped by this (impolite) side since the session started. */
  ignoredOffers: number;
  /** Rebuilds not performed because the pair is connected (remote flood over quota, SRD failure, role remap). */
  suppressedRebuilds: number;
  /** Highest valid remote generation seen (also those too far ahead to follow at once). */
  knownGen: number;
}

// ---------------------------------------------------------------------------------------------------------------
// PeerSession
// ---------------------------------------------------------------------------------------------------------------

export class PeerSession {
  readonly selfId: string;
  readonly remoteId: string;
  readonly polite: boolean;

  private readonly initiator: boolean;
  private iceConfiguration: RTCConfiguration;
  private readonly signaling: SignalPort;
  private readonly bus: Pick<EventBus, 'emit'>;
  private readonly factory: PeerConnectionFactory;
  private readonly createStream: (tracks: MediaStreamTrack[]) => MediaStream;
  private readonly clock: SessionClock;
  private readonly fpAuth: FpAuthHook | undefined;
  private readonly log: PeerLogger;
  private readonly localTrackOf: ((role: TransceiverRole) => MediaStreamTrack | null) | undefined;
  private readonly statsIntervalMs: number;

  private cur: Gen | null = null;
  private genNumber: number;
  private statusValue: PeerSessionStatus = 'idle';
  private started = false;
  private closedFlag = false;
  private initiatedGen = 0;
  private ops: Promise<void> = Promise.resolve();
  private trackChain: Promise<void> = Promise.resolve();
  private readonly tracks = new Map<TransceiverRole, MediaStreamTrack | null>();
  private codecPrefs: readonly RTCRtpCodec[] | null = null;
  private rebuildLog: number[] = [];
  private ignoredOffers = 0;
  private suppressedRebuilds = 0;
  private knownGen = 0;
  /** `resumed` session that has not yet followed a remote restart: allowed the large one-off jump. */
  private resumeJump: boolean;
  /** True while a generation is being torn down and replaced: re-entrant calls (from listeners) wait for the end. */
  private transitioning = false;
  private deferred: (() => void)[] = [];
  private readonly handlers: Handlers = {};

  constructor(options: PeerSessionOptions) {
    this.selfId = options.selfId;
    this.remoteId = options.remoteId;
    this.polite = isPolite(options.selfId, options.remoteId);
    this.initiator = options.initiator;
    this.iceConfiguration = options.iceConfiguration;
    this.signaling = options.signaling;
    this.bus = options.bus;
    this.factory = options.createPeerConnection ?? defaultPeerConnectionFactory;
    this.createStream = options.createStream ?? ((tracks) => new MediaStream(tracks));
    this.clock = options.clock ?? REAL_CLOCK;
    this.fpAuth = options.fpAuth;
    this.log = options.logger ?? { warn: (message, ...args) => { console.warn(message, ...args); } };
    this.localTrackOf = options.localTrack;
    this.genNumber = Math.max(1, Math.floor(options.initialGen ?? 1));
    this.resumeJump = options.resumed === true;
    this.statsIntervalMs = options.statsIntervalMs ?? STATS_INTERVAL_MS;
  }

  // ---- public surface -----------------------------------------------------------------------------------------

  get gen(): number {
    return this.genNumber;
  }
  get status(): PeerSessionStatus {
    return this.statusValue;
  }
  get connected(): boolean {
    const state = this.cur?.pc.iceConnectionState;
    return state === 'connected' || state === 'completed';
  }
  /** The negotiated channels of the current generation (undefined between generations). */
  get channels(): Readonly<Partial<Record<ChannelKind, DataChannelLike>>> {
    return this.cur?.channels ?? {};
  }
  /** `maxMessageSize` of the SCTP transport once negotiated (null before). */
  get maxMessageSize(): number | null {
    return this.cur?.pc.sctp?.maxMessageSize ?? null;
  }
  /** `{mid -> role}` of the current generation as known locally (empty before the first description). */
  roleMap(): Record<string, TransceiverRole> {
    return this.cur?.table.toWireMap() ?? {};
  }

  on<K extends keyof PeerSessionEvents>(type: K, fn: (payload: PeerSessionEvents[K]) => void): () => void {
    let set = this.handlers[type] as Set<(payload: PeerSessionEvents[K]) => void> | undefined;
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

  /** Opens generation 1 (initiator: DataChannels + 4 transceivers, which fires `negotiationneeded`; responder: waits). */
  start(): void {
    if (this.started || this.closedFlag) return;
    this.started = true;
    this.openGeneration(this.genNumber, this.initiator);
  }

  /** Feeds one inbound `webrtc.*` relay. The sender must be this session's remote peer (identity comes from the server). */
  handleSignal(message: WebRtcInbound): void {
    // `failed` is terminal (give-up, fp_mismatch): only a manual retry() reopens the pair
    if (this.closedFlag || message.senderId !== this.remoteId || this.statusValue === 'failed') return;
    if (this.transitioning) {
      this.deferred.push(() => {
        this.handleSignal(message);
      });
      return;
    }
    // restarts and newer generations act at once, not behind a possibly hung operation: the teardown releases the chain
    if (message.type === 'webrtc.restart') {
      this.onRestart(message.payload);
      return;
    }
    const gen = message.payload.gen;
    if (gen < this.genNumber) return;
    if (gen > this.genNumber) {
      this.noteRemoteGen(gen);
      if (gen > this.genNumber + MAX_GEN_JUMP) {
        // implicit messages follow a lost restart by at most MAX_GEN_JUMP; farther means a diverged pair: reconverge
        this.reconverge(gen);
        return;
      }
      if (!this.acceptRemoteGen(gen)) return;
      this.rebuild(gen, false); // the remote started a newer generation (possibly a lost restart)
    }
    this.enqueue(null, () => this.processSignal(message));
  }

  /**
   * Port of `LocalMedia.onTrackChange`: swaps the track of a role with `replaceTrack()`; never renegotiates.
   * Idempotent (`null` on an already empty role, the same track twice). Resolves when the sender has the track.
   */
  setLocalTrack(role: TransceiverRole, track: MediaStreamTrack | null): Promise<void> {
    this.tracks.set(role, track !== null && track.readyState === 'ended' ? null : track);
    const g = this.cur;
    if (g === null || this.closedFlag) return Promise.resolve();
    this.trackChain = this.trackChain.then(() => this.applyTrack(g, role));
    return this.trackChain;
  }

  /** Codec preference change (02 section 8.7): the one local change that renegotiates besides ICE restart and rebuild. */
  changeCodecs(preferences: readonly RTCRtpCodec[]): void {
    this.codecPrefs = preferences;
    const g = this.cur;
    if (g === null || this.closedFlag) return;
    this.applyCodecPreferences(g);
    g.pendingLocalChange = true;
    g.changeSeq++;
    if (!g.awaiting) this.enqueue(g, () => this.offerIfStable(g));
  }

  /** Manual or UI-triggered ICE recovery: same rules as an observed `failed` (impolite restarts, polite asks). */
  restartIce(): void {
    const g = this.cur;
    if (g === null || this.closedFlag) return;
    this.onIceTrouble(g);
  }

  /** After `session.welcome.replayTruncated` / resume: rebuild a pair that is not connected (02 section 8.3 rule 4). */
  resync(knownGen = 0): boolean {
    if (this.closedFlag || !this.started || this.connected || this.statusValue === 'failed' || this.transitioning) return false;
    const next = Math.max(this.genNumber, this.knownGen, knownGen) + 1;
    if (next >= MAX_GEN) return false;
    this.signal('webrtc.restart', { gen: next, reason: 'resync' });
    this.rebuild(next, true);
    return true;
  }

  /** Manual retry after the give-up ("connection failed" tile). */
  retry(): void {
    if (this.closedFlag || !this.started) return;
    if (this.transitioning) {
      this.deferred.push(() => {
        this.retry();
      });
      return;
    }
    this.rebuildLog = [];
    const next = Math.max(this.genNumber, this.knownGen) + 1;
    if (next >= MAX_GEN) return;
    this.signal('webrtc.restart', { gen: next, reason: 'rebuild' });
    this.rebuild(next, true);
  }

  /**
   * The DataChannels were closed for abuse (malformed flood, 02 section 7.1): rebuild the pair with a COUNTED rebuild, the
   * same 5 minute quota as `escalate`. Never resets `rebuildLog` and never reopens a `failed` pair. Over the quota the pair
   * gives up (`failed`/`gave_up`) even when it is connected: its channels are closed, so keeping it `active` would hide a
   * peer without chat or files. Returns `rebuilt`, `failed` (quota exhausted) or `ignored` (closed, not started, already failed).
   */
  rebuildAfterAbuse(): 'rebuilt' | 'failed' | 'ignored' {
    const g = this.cur;
    if (this.closedFlag || !this.started || g === null || this.statusValue === 'failed') return 'ignored';
    if (this.transitioning) {
      this.deferred.push(() => {
        this.rebuildAfterAbuse();
      });
      return 'ignored';
    }
    const now = this.clock.now();
    this.rebuildLog = this.rebuildLog.filter((t) => now - t < REBUILD_WINDOW_MS);
    const next = Math.max(this.genNumber, this.knownGen) + 1;
    if (this.rebuildLog.length >= MAX_REBUILDS || next >= MAX_GEN) {
      this.giveUp(g, 'gave_up');
      return 'failed';
    }
    this.rebuildLog.push(now);
    this.signal('webrtc.restart', { gen: next, reason: 'rebuild' });
    this.rebuild(next, true);
    return 'rebuilt';
  }

  /** TURN credentials refreshed: applies them to the live PC (no restart). */
  setIceConfiguration(configuration: RTCConfiguration): void {
    this.iceConfiguration = configuration;
    const g = this.cur;
    if (g === null) return;
    try {
      g.pc.setConfiguration(configuration);
    } catch (error) {
      this.report('setConfiguration failed', error, g);
    }
  }

  /** Releases everything: PC, DataChannels, listeners, timers, remote streams. Idempotent. */
  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.deferred.length = 0;
    this.teardown(this.cur);
    this.cur = null;
    this.setStatus('closed');
    for (const key of Object.keys(this.handlers)) Reflect.deleteProperty(this.handlers, key);
  }

  snapshot(): PeerSessionSnapshot {
    const g = this.cur;
    return {
      status: this.statusValue,
      gen: this.genNumber,
      polite: this.polite,
      signalingState: g?.pc.signalingState ?? null,
      iceConnectionState: g?.pc.iceConnectionState ?? null,
      makingOffer: g?.makingOffer ?? false,
      ignoreOffer: g?.ignoreOffer ?? false,
      pendingLocalChange: g?.pendingLocalChange ?? false,
      restarting: g?.restarting ?? false,
      restartCount: g?.restartCount ?? 0,
      pendingCandidates: g?.pending.length ?? 0,
      rebuilds: this.rebuildLog.length,
      ignoredOffers: this.ignoredOffers,
      suppressedRebuilds: this.suppressedRebuilds,
      knownGen: this.knownGen,
    };
  }

  // ---- generations ---------------------------------------------------------------------------------------------

  private openGeneration(gen: number, initiator: boolean): void {
    // close() is final at every point of a transition: a listener may have closed the session during the teardown
    if (this.closedFlag) return;
    const pc = this.factory(this.iceConfiguration);
    let resolveDead: () => void = () => undefined;
    const dead = new Promise<typeof DEAD>((resolve) => {
      resolveDead = () => {
        resolve(DEAD);
      };
    });
    const g: Gen = {
      gen,
      pc,
      table: new TransceiverTable<RtpTransceiverLike>(),
      offs: [],
      timers: new Set(),
      pending: [],
      streams: new Map(),
      seenOffers: [],
      dead,
      resolveDead,
      channels: {},
      remoteRoles: new Map(),
      closed: false,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingLocalChange: false,
      changeSeq: 0,
      offeredSeq: 0,
      restartCount: 0,
      firstFailureAt: null,
      negotiationErrors: 0,
      restarting: false,
      offerRestart: false,
      troubled: false,
      lastIce: '',
      disconnectTimer: null,
      escalationTimer: null,
      noOfferTimer: null,
      resendTimer: null,
      statsTimer: null,
      statsBusy: false,
      unsent: null,
      awaiting: !initiator,
      answerTimer: null,
      lastPath: null,
    };
    this.cur = g;
    this.genNumber = gen;
    this.listen(g);
    this.bus.emit('peer.connection', { peerId: this.remoteId, ice: 'new' });
    if (this.isClosed() || g.closed) return; // closed by a listener of the event above: close() already released g
    if (initiator) {
      this.becomeInitiator(g);
    } else {
      this.setStatus('awaiting-offer');
      g.noOfferTimer = this.after(g, NO_OFFER_TIMEOUT_MS, () => {
        g.noOfferTimer = null;
        if (!g.awaiting || this.cur !== g) return;
        const next = g.gen + 1;
        this.signal('webrtc.restart', { gen: next, reason: 'no_offer' });
        this.rebuild(next, true);
      });
    }
  }

  private rebuild(gen: number, initiator: boolean): void {
    if (this.closedFlag) return;
    if (gen >= MAX_GEN) {
      if (this.cur !== null) this.giveUp(this.cur, 'gave_up');
      return;
    }
    this.transition(() => {
      this.teardown(this.cur);
      this.openGeneration(gen, initiator);
    });
  }

  /**
   * Replaces the generation as one step: listeners of `channel.closed`/`state`/bus events that call back into the session
   * (handleSignal, resync, retry) are deferred until the new generation exists, so two PCs never coexist.
   */
  private transition(fn: () => void): void {
    if (this.transitioning) {
      fn();
      return;
    }
    this.transitioning = true;
    try {
      fn();
    } finally {
      this.transitioning = false;
    }
    const queued = this.deferred.splice(0);
    if (this.closedFlag) return; // close() discards whatever was waiting for the end of the transition
    for (const run of queued) run();
  }

  private teardown(g: Gen | null): void {
    if (g === null || g.closed) return;
    g.closed = true;
    g.resolveDead();
    for (const off of g.offs.splice(0)) off();
    for (const handle of g.timers) this.clock.clearTimeout(handle);
    g.timers.clear();
    for (const kind of Object.keys(g.channels) as ChannelKind[]) {
      const channel = g.channels[kind];
      if (channel === undefined) continue;
      this.emit('channel.closed', { gen: g.gen, kind });
      try {
        channel.close();
      } catch {
        /* already closed */
      }
    }
    g.channels = {};
    for (const role of g.streams.keys()) this.bus.emit('peer.stream', { peerId: this.remoteId, role, stream: null });
    g.streams.clear();
    try {
      g.pc.close();
    } catch {
      /* already closed */
    }
    g.pending.length = 0;
    g.table.clear();
    g.unsent = null;
    this.bus.emit('peer.connection', { peerId: this.remoteId, ice: 'closed' });
  }

  private giveUp(g: Gen, reason: FailureReason): void {
    this.transition(() => {
      this.teardown(g);
      if (this.cur === g) this.cur = null;
      if (this.closedFlag) return;
      this.setStatus('failed', reason);
      this.bus.emit('peer.connection', { peerId: this.remoteId, ice: 'failed' });
    });
  }

  private setStatus(status: PeerSessionStatus, reason?: FailureReason): void {
    if (this.closedFlag && status !== 'closed') return; // `closed` is final
    if (this.statusValue === status && reason === undefined) return;
    this.statusValue = status;
    this.emit('state', reason === undefined ? { status, gen: this.genNumber } : { status, gen: this.genNumber, reason });
  }

  private emit<K extends keyof PeerSessionEvents>(type: K, payload: PeerSessionEvents[K]): void {
    const set = this.handlers[type] as Set<(p: PeerSessionEvents[K]) => void> | undefined;
    if (set === undefined) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch (error) {
        this.report('listener threw', error, this.cur);
      }
    }
  }

  // ---- setup of a generation -------------------------------------------------------------------------------------

  private listen(g: Gen): void {
    const on = <K extends keyof PcEventMap>(type: K, fn: (event: PcEventMap[K]) => void): void => {
      g.pc.addEventListener(type, fn);
      g.offs.push(() => {
        g.pc.removeEventListener(type, fn);
      });
    };
    // fires for the initial setup and for restartIce(); never calls createOffer anywhere else (except codec change)
    on('negotiationneeded', () => {
      this.enqueue(g, () => this.offerNow(g));
    });
    on('icecandidate', (event) => {
      if (g.closed) return;
      const c = event.candidate;
      const payload: WebRTCIce = { gen: g.gen, candidate: c?.candidate ?? '' };
      const mid = c?.sdpMid;
      const index = c?.sdpMLineIndex;
      const ufrag = c?.usernameFragment;
      if (typeof mid === 'string') payload.sdpMid = mid;
      if (typeof index === 'number') payload.sdpMLineIndex = index;
      if (typeof ufrag === 'string' && ufrag !== '') payload.usernameFragment = ufrag;
      this.signal('webrtc.ice', payload);
    });
    on('iceconnectionstatechange', () => {
      this.onIceState(g);
    });
    on('connectionstatechange', () => {
      this.onIceState(g);
    });
    on('track', (event) => {
      this.onTrack(g, event.transceiver, event.track);
    });
  }

  private becomeInitiator(g: Gen): void {
    this.initiatedGen = g.gen;
    this.setStatus('active');
    this.createChannels(g);
    for (const role of ROLE_ORDER) {
      if (g.closed) return; // a listener closed the session while we were creating channels
      const track = this.desiredTrack(role);
      const usable = track !== null && trackFitsRole(role, track);
      const transceiver = usable ? g.pc.addTransceiver(track, { direction: 'sendrecv' }) : g.pc.addTransceiver(ROLE_KIND[role], { direction: 'sendrecv' });
      g.table.set(role, transceiver);
    }
    this.applyCodecPreferences(g);
  }

  private createChannels(g: Gen): void {
    for (const kind of Object.keys(DATA_CHANNELS) as ChannelKind[]) {
      if (g.closed || this.closedFlag) return;
      if (g.channels[kind] !== undefined) continue;
      const spec = DATA_CHANNELS[kind];
      const channel = g.pc.createDataChannel(spec.label, { negotiated: true, id: spec.id, ordered: true, protocol: spec.protocol });
      channel.binaryType = 'arraybuffer';
      g.channels[kind] = channel;
      this.emit('channel', { gen: g.gen, kind, channel });
    }
  }

  private desiredTrack(role: TransceiverRole): MediaStreamTrack | null {
    if (!this.tracks.has(role)) this.tracks.set(role, this.localTrackOf?.(role) ?? null);
    const track = this.tracks.get(role) ?? null;
    return track !== null && track.readyState !== 'ended' ? track : null;
  }

  /** Puts the desired track of a role on its sender. Never throws; converges to the last requested track. */
  private async applyTrack(g: Gen, role: TransceiverRole): Promise<void> {
    const transceiver = g.table.get(role);
    if (transceiver === undefined) return;
    for (let attempt = 0; attempt < 3 && !g.closed; attempt++) {
      const want = this.desiredTrack(role);
      if (want !== null && !trackFitsRole(role, want)) {
        this.report(`track kind does not fit role ${role}`, undefined, g);
        return;
      }
      if (transceiver.sender.track === want) return;
      try {
        await this.run(g, transceiver.sender.replaceTrack(want));
      } catch (error) {
        this.report(`replaceTrack(${role}) failed`, error, g);
        return;
      }
    }
  }

  private applyCodecPreferences(g: Gen): void {
    const prefs = this.codecPrefs;
    if (prefs === null) return;
    for (const role of ['cam', 'screen'] as const) {
      const transceiver = g.table.get(role);
      if (transceiver?.setCodecPreferences === undefined) continue;
      try {
        transceiver.setCodecPreferences(prefs);
      } catch (error) {
        this.report('setCodecPreferences failed', error, g);
      }
    }
  }

  // ---- serialized operations ---------------------------------------------------------------------------------------

  /**
   * Runs `fn` after the previous operation. An operation that does not settle within `OP_TIMEOUT_MS` (a PC promise or
   * an fpAuth hook that never resolves) escalates to a rebuild, and the teardown of its generation releases the chain.
   */
  private enqueue(g: Gen | null, fn: () => Promise<void>): void {
    this.ops = this.ops
      .then(async () => {
        if (this.closedFlag || (g !== null && (g.closed || this.cur !== g))) return;
        const owner = g ?? this.cur;
        if (owner === null) {
          await fn();
          return;
        }
        let handle: unknown = null;
        const timeout = new Promise<'timeout'>((resolve) => {
          handle = this.after(owner, OP_TIMEOUT_MS, () => {
            resolve('timeout');
          });
        });
        try {
          const outcome = await Promise.race([fn().then(() => 'done' as const), timeout, owner.dead]);
          if (outcome === 'timeout') {
            this.report('operation timed out', undefined, owner);
            this.escalate(owner);
          }
        } finally {
          this.cancel(owner, handle);
        }
      })
      .catch((error: unknown) => {
        this.report('operation failed', error, g ?? this.cur);
      });
  }

  /** Awaits a PC promise but gives up as soon as the generation is torn down (a closed PC may never settle it). */
  private async run<T>(g: Gen, promise: Promise<T>): Promise<T> {
    const result = await Promise.race([promise, g.dead]);
    if (result === DEAD) throw new StaleGeneration();
    return result;
  }

  /** Re-read of `closedFlag` after a call that may have run a listener (the compiler cannot see the re-entrancy). */
  private isClosed(): boolean {
    return this.closedFlag;
  }

  private isStale(g: Gen): boolean {
    return g.closed || this.cur !== g || this.closedFlag;
  }

  private async offerIfStable(g: Gen): Promise<void> {
    if (g.pc.signalingState === 'stable' && g.pendingLocalChange) await this.offerNow(g);
  }

  private async offerNow(g: Gen): Promise<void> {
    if (g.awaiting) return; // 02 section 8.3 rule 2: the responder never offers first
    const pc = g.pc;
    if (pc.signalingState === 'have-remote-offer') return; // the answer comes first; negotiationneeded refires when stable
    g.makingOffer = true;
    try {
      g.offeredSeq = g.changeSeq;
      await this.run(g, pc.setLocalDescription());
      const sdp = pc.localDescription?.sdp;
      if (sdp === undefined || pc.signalingState !== 'have-local-offer') return;
      const fp = await this.sign(g, sdp, 'offer');
      const payload: WebRTCOffer = { gen: g.gen, sdp, transceivers: g.table.toWireMap() };
      g.offerRestart = g.restarting;
      if (g.restarting) payload.iceRestart = true;
      if (fp !== undefined) payload.fpAuth = fp;
      this.sendDescription(g, 'webrtc.offer', payload);
    } catch (error) {
      this.report('offer failed', error, g);
    } finally {
      g.makingOffer = false;
    }
  }

  private sendDescription(g: Gen, type: 'webrtc.offer' | 'webrtc.answer', payload: WebRTCOffer | WebRTCAnswer): void {
    if (this.isStale(g)) return; // the generation was torn down while the hook ran: nothing of it may leave
    const sent = type === 'webrtc.offer' ? this.signal('webrtc.offer', payload as WebRTCOffer) : this.signal('webrtc.answer', payload);
    g.unsent = sent ? null : { type, payload, attempts: 0 };
    if (!sent) this.scheduleResend(g);
    if (type === 'webrtc.offer') this.armAnswerTimer(g);
  }

  /** Watchdog of the offer in flight: no answer in `ANSWER_TIMEOUT_MS` means the pair is stuck, so it escalates. */
  private armAnswerTimer(g: Gen): void {
    this.cancel(g, g.answerTimer);
    g.answerTimer = this.after(g, ANSWER_TIMEOUT_MS, () => {
      g.answerTimer = null;
      if (g.pc.signalingState === 'have-local-offer') this.escalate(g);
    });
  }

  /** Signaling was down when a description should have left: retry the same frame (events are never buffered). */
  private scheduleResend(g: Gen): void {
    if (g.resendTimer !== null) return;
    g.resendTimer = this.after(g, RESEND_INTERVAL_MS, () => {
      g.resendTimer = null;
      const unsent = g.unsent;
      if (unsent === null) return;
      const stillOffered = unsent.type === 'webrtc.offer' ? g.pc.signalingState === 'have-local-offer' : true;
      if (!stillOffered || ++unsent.attempts > MAX_RESENDS) {
        g.unsent = null;
        return;
      }
      const sent = unsent.type === 'webrtc.offer' ? this.signal('webrtc.offer', unsent.payload as WebRTCOffer) : this.signal('webrtc.answer', unsent.payload);
      if (sent) g.unsent = null;
      else this.scheduleResend(g);
    });
  }

  private async sign(g: Gen, sdp: string, kind: 'offer' | 'answer'): Promise<string | undefined> {
    if (this.fpAuth === undefined) return undefined;
    const result = await this.run(g, Promise.resolve(this.fpAuth.sign(sdp, kind)));
    return result === '' ? undefined : result;
  }

  /**
   * `fpAuth.verify` fails closed: a hook that throws counts as a mismatch (only a torn-down generation propagates, as
   * everywhere else). A rejection is also what a missing or malformed `fpAuth` of the remote side ends in.
   */
  private async verifyFp(g: Gen, sdp: string, kind: 'offer' | 'answer', fpAuth: string | undefined): Promise<boolean> {
    const hook = this.fpAuth;
    if (hook === undefined) return true;
    try {
      return await this.run(g, Promise.resolve(hook.verify(sdp, kind, fpAuth)));
    } catch (error) {
      if (error instanceof StaleGeneration || this.isStale(g)) throw error;
      this.report('fpAuth verification failed', error, g);
      return false;
    }
  }

  // ---- inbound signaling -----------------------------------------------------------------------------------------

  private async processSignal(message: WebRtcInbound): Promise<void> {
    if (message.type === 'webrtc.restart') return; // handled synchronously in handleSignal
    if (message.payload.gen !== this.genNumber) return; // stale: a rebuild happened while it waited
    const g = this.cur;
    if (g === null || g.closed) return;
    if (message.type === 'webrtc.ice') {
      await this.onIce(g, message.payload);
    } else if (message.type === 'webrtc.offer') {
      await this.onDescription(g, 'offer', message.payload);
    } else {
      await this.onDescription(g, 'answer', message.payload);
    }
  }

  private async onDescription(g: Gen, kind: 'offer' | 'answer', m: WebRTCOffer | WebRTCAnswer): Promise<void> {
    const pc = g.pc;
    try {
      // an answer is only meaningful against our own pending offer (duplicates and late answers are dropped)
      if (kind === 'answer' && pc.signalingState !== 'have-local-offer') return;
      if (kind === 'offer' && g.seenOffers.includes(m.sdp)) return; // duplicate delivery (replayed relay)
      const roles = this.remoteRolesOf(g, kind, m);
      if (roles === null) {
        this.report(`${kind} with an invalid transceiver map dropped`, undefined, g);
        return;
      }
      if (!this.rolesMatchTable(g, roles)) {
        // 02 section 8.6: the role map is fixed for the whole generation
        this.report(`${kind} remaps the transceiver roles`, undefined, g);
        this.noteNegotiationError(g);
        return;
      }
      if (this.fpAuth !== undefined && !(await this.verifyFp(g, m.sdp, kind, m.fpAuth))) {
        this.abort(g, true);
        return;
      }
      const offerCollision = kind === 'offer' && (g.makingOffer || (pc.signalingState !== 'stable' && !g.isSettingRemoteAnswerPending));
      g.ignoreOffer = !this.polite && offerCollision;
      if (g.ignoreOffer) {
        this.ignoredOffers++;
        return; // impolite: the colliding offer is dropped
      }
      if (kind === 'offer') {
        g.seenOffers.push(m.sdp);
        if (g.seenOffers.length > 8) g.seenOffers.shift();
      }
      g.remoteRoles = roles;
      g.negotiationErrors = 0;
      g.isSettingRemoteAnswerPending = kind === 'answer';
      try {
        await this.run(g, pc.setRemoteDescription({ type: kind, sdp: m.sdp })); // polite: implicit rollback of our own offer
      } catch (error) {
        if (error instanceof StaleGeneration || this.isStale(g)) throw error;
        // the description cannot be applied (e.g. the remote DTLS identity changed: a message of a discarded PC that
        // shared our generation number after a tie): the pair is unusable, so rebuild it
        this.report(`${kind} could not be applied`, error, g);
        this.escalateUnlessHealthy(g);
        return;
      } finally {
        g.isSettingRemoteAnswerPending = false;
      }
      this.cancel(g, g.answerTimer); // an answer arrived, or our offer was rolled back: nothing left to wait for
      g.answerTimer = null;
      if (kind === 'answer') {
        if (g.offeredSeq === g.changeSeq) g.pendingLocalChange = false; // our change is applied; a rollback keeps it pending
        if (g.offerRestart) g.restarting = false; // only the answer to the restart offer ends the restart in flight
        g.offerRestart = false;
        g.unsent = null;
      }
      await this.flushCandidates(g);
      if (kind === 'offer') {
        if (this.isStale(g)) return;
        if (g.awaiting) await this.becomeActive(g);
        else await this.rebindRoles(g);
        await this.run(g, pc.setLocalDescription()); // implicit answer
        const sdp = pc.localDescription?.sdp;
        if (sdp !== undefined && pc.signalingState === 'stable') {
          const fp = await this.sign(g, sdp, 'answer');
          const payload: WebRTCAnswer = { gen: g.gen, sdp, transceivers: g.table.toWireMap() };
          if (fp !== undefined) payload.fpAuth = fp;
          this.sendDescription(g, 'webrtc.answer', payload);
        }
      }
      // re-offer a change that a glare rolled back (02 section 8.8)
      if (!this.isStale(g)) await this.offerIfStable(g);
    } catch (error) {
      this.report(`${kind} handling failed`, error, g);
    }
  }

  /** The map of a later description must be the one already bound (nothing is bound yet on a fresh responder). */
  private rolesMatchTable(g: Gen, roles: ReadonlyMap<string, TransceiverRole>): boolean {
    const bound = Object.entries(g.table.toWireMap());
    if (bound.length === 0) return true;
    if (bound.length !== roles.size) return false;
    return bound.every(([mid, role]) => roles.get(mid) === role);
  }

  private noteNegotiationError(g: Gen): void {
    g.negotiationErrors++;
    if (g.negotiationErrors >= MAX_ICE_RESTARTS) this.escalateUnlessHealthy(g);
  }

  /** A connected pair is not torn down because of negotiation noise (rejected map, failed SRD): log and count only. */
  private escalateUnlessHealthy(g: Gen): void {
    if (this.connectedNow(g)) {
      this.suppressedRebuilds++;
      this.report('rebuild suppressed: the pair is connected', undefined, g);
      return;
    }
    this.escalate(g);
  }

  /** Role map to use for a description: the one on the wire; an answer without a map mirrors ours (symmetric binding). */
  private remoteRolesOf(g: Gen, kind: 'offer' | 'answer', m: WebRTCOffer | WebRTCAnswer): ReadonlyMap<string, TransceiverRole> | null {
    if (m.transceivers === undefined) {
      if (kind === 'offer') return null;
      return new Map(Object.entries(g.table.toWireMap()));
    }
    return parseRoleMap(m.transceivers);
  }

  /** First offer on the responder: DataChannels, then bind local tracks by the offer's `{mid -> role}` map. */
  private async becomeActive(g: Gen): Promise<void> {
    this.cancel(g, g.noOfferTimer);
    g.noOfferTimer = null;
    g.awaiting = false;
    this.setStatus('active');
    this.createChannels(g);
    await this.rebindRoles(g);
    this.applyCodecPreferences(g);
  }

  private async rebindRoles(g: Gen): Promise<void> {
    const transceivers = g.pc.getTransceivers();
    for (const [mid, role] of g.remoteRoles) {
      const transceiver = transceivers.find((t) => t.mid === mid);
      if (transceiver === undefined) {
        this.report(`offer maps unknown mid to ${role}`, undefined, g);
        continue;
      }
      if (transceiver.receiver.track.kind !== ROLE_KIND[role]) {
        this.report(`offer maps a ${transceiver.receiver.track.kind} m-line to ${role}`, undefined, g);
        continue;
      }
      g.table.set(role, transceiver);
      if (transceiver.direction !== 'sendrecv') transceiver.direction = 'sendrecv';
    }
    await Promise.all(g.table.roles().map((role) => this.applyTrack(g, role)));
  }

  private async onIce(g: Gen, m: WebRTCIce): Promise<void> {
    let candidate: RTCIceCandidateInit | null = null;
    if (m.candidate !== '') {
      candidate = { candidate: m.candidate };
      if (m.sdpMid !== undefined) candidate.sdpMid = m.sdpMid;
      if (m.sdpMLineIndex !== undefined) candidate.sdpMLineIndex = m.sdpMLineIndex;
      if (m.usernameFragment !== undefined) candidate.usernameFragment = m.usernameFragment;
    }
    if (g.pc.remoteDescription === null) {
      if (g.ignoreOffer) return; // candidate of an offer we ignored
      if (g.pending.length >= MAX_PENDING_CANDIDATES) g.pending.shift(); // FIFO, oldest dropped
      g.pending.push(candidate);
      return;
    }
    await this.addCandidate(g, candidate);
  }

  private async addCandidate(g: Gen, candidate: RTCIceCandidateInit | null): Promise<void> {
    try {
      await this.run(g, g.pc.addIceCandidate(candidate));
    } catch (error) {
      const ufrag = candidate?.usernameFragment;
      const remoteSdp = g.pc.remoteDescription?.sdp ?? '';
      const staleIce = typeof ufrag === 'string' && ufrag !== '' && !remoteSdp.includes(`a=ice-ufrag:${ufrag}`);
      if (!g.ignoreOffer && !staleIce) this.report('addIceCandidate failed', error, g); // old ICE generation: expected noise
    }
  }

  private async flushCandidates(g: Gen): Promise<void> {
    for (const candidate of g.pending.splice(0)) {
      if (this.isStale(g)) return;
      await this.addCandidate(g, candidate);
    }
  }

  private onRestart(m: WebRTCRestart): void {
    if (!Number.isInteger(m.gen) || m.gen < 1 || m.gen >= MAX_GEN) return;
    switch (m.reason) {
      case 'ice_failed': {
        // the polite side asks us (impolite) to restart; only for the current generation, and only while we are not
        // connected. Requests beyond the one in flight count as failed restarts, so a flood escalates instead of looping.
        const g = this.cur;
        if (g !== null && m.gen === this.genNumber && !this.polite && !this.connectedNow(g)) this.onIceTrouble(g);
        return;
      }
      case 'no_offer':
      case 'rebuild':
      case 'resync':
        if (m.gen > this.genNumber) {
          // an explicit, counted restart may jump up to MAX_GEN_RESYNC_JUMP (a diverged pair); never farther
          this.noteRemoteGen(m.gen);
          if (m.gen > this.genNumber + (this.resumeJump ? MAX_GEN_RESUME_JUMP : MAX_GEN_RESYNC_JUMP)) {
            this.report('generation out of range dropped', undefined, this.cur);
          } else if (this.admitRemoteRebuild()) {
            this.resumeJump = false;
            this.rebuild(m.gen, false);
          }
        } else if (m.gen === this.genNumber && this.initiatedGen === m.gen && this.polite) {
          if (this.admitRemoteRebuild()) this.rebuild(m.gen, false); // simultaneous restarts: the impolite side wins
        } else if (m.reason !== 'no_offer' && (m.gen < this.genNumber || (m.reason === 'resync' && this.initiatedGen !== m.gen))) {
          this.realign(m.gen);
        }
        return;
      case 'fp_mismatch':
        if (m.gen >= this.genNumber && this.cur !== null) this.abort(this.cur, false);
        return;
    }
  }

  /**
   * 02 section 8.3 rule 4. An explicit `webrtc.restart{resync|rebuild}` whose `gen` is not ahead of ours comes from a peer
   * that starts over (it resumed without local state, or its counter fell behind): it cannot know our generation, and
   * dropping the message would leave the pair broken until ICE fails. We therefore rebuild at `max(local, known, gen) + 1`
   * and announce it with `webrtc.restart{resync}`, so the lagging side follows (an explicit jump of up to
   * `MAX_GEN_RESYNC_JUMP` is accepted). This applies even when our PC looks `connected`: the peer's PC for it is gone.
   * The rebuild is counted in the 5 minute window like every remote-provoked one, so a hostile peer repeating low-gen
   * restarts is bounded by `MAX_REBUILDS` (a connected pair then ignores the surplus, a disconnected one gives up).
   * Realigned: `gen` below ours (`rebuild` or `resync`), or equal to ours for a `resync` we did not initiate (the peer has
   * no PC for that generation). A restart equal to the generation WE initiated is the simultaneous-restart case
   * (handled above, impolite side wins); `no_offer` is never realigned (it always targets the live generation + 1).
   */
  private realign(gen: number): void {
    if (this.cur === null) return;
    if (!this.admitRemoteRebuild()) return;
    const next = Math.max(this.genNumber, this.knownGen, gen) + 1;
    if (next >= MAX_GEN) return;
    this.signal('webrtc.restart', { gen: next, reason: 'resync' });
    this.rebuild(next, true);
  }

  /** Remembers the highest remote generation seen, if it is valid and not absurdly far (never poisons `knownGen`). */
  private noteRemoteGen(gen: number): void {
    if (Number.isInteger(gen) && gen >= 1 && gen < MAX_GEN && gen <= this.genNumber + MAX_GEN_RESYNC_JUMP) this.knownGen = Math.max(this.knownGen, gen);
  }

  /** An implicit newer generation within `MAX_GEN_JUMP`: counted in the same 5 minute window as local rebuilds. */
  private acceptRemoteGen(gen: number): boolean {
    if (!Number.isInteger(gen) || gen < 1 || gen >= MAX_GEN) {
      this.report('generation out of range dropped', undefined, this.cur);
      return false;
    }
    return this.admitRemoteRebuild();
  }

  /**
   * An implicit message more than `MAX_GEN_JUMP` ahead: the two sides drifted apart (retries while one was offline).
   * Follow it with a counted rebuild at `max(gen, knownGen) + 1`, announced with `resync`, so the peer converges too.
   */
  private reconverge(gen: number): void {
    if (!Number.isInteger(gen) || gen < 1 || gen >= MAX_GEN || gen > this.genNumber + MAX_GEN_RESYNC_JUMP) {
      this.report('generation out of range dropped', undefined, this.cur);
      return;
    }
    if (!this.admitRemoteRebuild()) return;
    const next = Math.max(this.genNumber, this.knownGen) + 1;
    this.signal('webrtc.restart', { gen: next, reason: 'resync' });
    this.rebuild(next, true);
  }

  /**
   * Every rebuild the remote provokes (implicit or explicit, any reason) is counted; over the quota a disconnected pair
   * fails, while a connected one keeps its media and the surplus is only logged and counted (`suppressedRebuilds`).
   */
  private admitRemoteRebuild(): boolean {
    const now = this.clock.now();
    this.rebuildLog = this.rebuildLog.filter((t) => now - t < REBUILD_WINDOW_MS);
    if (this.rebuildLog.length >= MAX_REBUILDS) {
      const g = this.cur;
      if (g !== null && this.connectedNow(g)) {
        this.suppressedRebuilds++;
        this.report('remote rebuild over quota ignored: the pair is connected', undefined, g);
      } else if (g !== null) {
        this.giveUp(g, 'gave_up');
      }
      return false;
    }
    this.rebuildLog.push(now);
    return true;
  }

  private abort(g: Gen, notify: boolean): void {
    if (notify) this.signal('webrtc.restart', { gen: g.gen, reason: 'fp_mismatch' });
    this.giveUp(g, 'fp_mismatch');
  }

  // ---- tracks received -------------------------------------------------------------------------------------------

  private onTrack(g: Gen, transceiver: RtpTransceiverLike, track: MediaStreamTrack): void {
    if (g.closed) return;
    const mid = transceiver.mid;
    const role = (mid !== null ? g.remoteRoles.get(mid) : undefined) ?? g.table.roleOf(transceiver);
    if (role === undefined || track.kind !== ROLE_KIND[role]) {
      this.report('remote track without a known role', undefined, g);
      return;
    }
    const streamRole = ROLE_STREAM[role];
    const existing = g.streams.get(streamRole);
    if (existing === undefined) {
      const stream = this.createStream([track]);
      g.streams.set(streamRole, stream);
      this.bus.emit('peer.stream', { peerId: this.remoteId, role: streamRole, stream });
    } else if (!existing.getTracks().includes(track)) {
      existing.addTrack(track);
    }
  }

  // ---- ICE recovery (02 section 8.5) -------------------------------------------------------------------------------

  private onIceState(g: Gen): void {
    if (g.closed) return;
    const ice = g.pc.iceConnectionState;
    // browsers fire iceconnectionstatechange and connectionstatechange for the same transition: act once per change
    if (ice !== g.lastIce) {
      g.lastIce = ice;
      this.bus.emit('peer.connection', { peerId: this.remoteId, ice });
    }
    if (ice !== 'disconnected') {
      this.cancel(g, g.disconnectTimer);
      g.disconnectTimer = null;
    } else if (g.disconnectTimer === null) {
      g.disconnectTimer = this.after(g, DISCONNECTED_GRACE_MS, () => {
        g.disconnectTimer = null;
        this.onIceTrouble(g);
      });
    }
    const wasTroubled = g.troubled;
    g.troubled = ice === 'failed' || g.pc.connectionState === 'failed';
    if (ice === 'connected' || ice === 'completed') this.onConnected(g);
    else if (g.troubled && !wasTroubled) this.onIceTrouble(g);
  }

  private onConnected(g: Gen): void {
    this.cancel(g, g.escalationTimer);
    g.escalationTimer = null;
    g.firstFailureAt = null;
    g.restartCount = 0;
    g.restarting = false;
    if (g.statsTimer === null && !g.statsBusy && this.statsIntervalMs > 0) void this.pollStats(g);
  }

  /** `failed`, or `disconnected` for more than 5 s: impolite restarts, polite asks; escalation to a rebuild. */
  private onIceTrouble(g: Gen): void {
    if (this.isStale(g)) return;
    const now = this.clock.now();
    if (g.firstFailureAt === null) {
      g.firstFailureAt = now;
      g.escalationTimer = this.after(g, RECOVERY_WINDOW_MS, () => {
        g.escalationTimer = null;
        if (!this.connectedNow(g)) this.escalate(g);
      });
    }
    if (g.restartCount >= MAX_ICE_RESTARTS || now - g.firstFailureAt > RECOVERY_WINDOW_MS) {
      this.escalate(g);
      return;
    }
    if (this.polite) {
      if (!this.signal('webrtc.restart', { gen: g.gen, reason: 'ice_failed' })) {
        // not sent (signaling down): not counted, try again shortly while still unrecovered
        this.after(g, RESEND_INTERVAL_MS, () => {
          if (!this.connectedNow(g)) this.onIceTrouble(g);
        });
        return;
      }
      g.restartCount++;
    } else {
      g.restartCount++;
      if (!g.restarting) this.restartIceNow(g);
    }
  }

  private connectedNow(g: Gen): boolean {
    const state = g.pc.iceConnectionState;
    return state === 'connected' || state === 'completed';
  }

  /** One restart offer in flight at a time; `restartIce()` fires `negotiationneeded` and the offer carries `iceRestart`. */
  private restartIceNow(g: Gen): void {
    if (this.isStale(g) || g.restarting) return;
    g.restarting = true;
    try {
      g.pc.restartIce();
    } catch (error) {
      g.restarting = false;
      this.report('restartIce failed', error, g);
    }
  }

  /** 3 failed restarts or 30 s: rebuild with `gen + 1`; at the third rebuild within 5 min the pair gives up. */
  private escalate(g: Gen): void {
    if (this.isStale(g)) return;
    const now = this.clock.now();
    this.rebuildLog = this.rebuildLog.filter((t) => now - t < REBUILD_WINDOW_MS);
    if (this.rebuildLog.length >= MAX_REBUILDS) {
      this.giveUp(g, 'gave_up');
      return;
    }
    this.rebuildLog.push(now);
    const next = g.gen + 1;
    this.signal('webrtc.restart', { gen: next, reason: 'rebuild' });
    this.rebuild(next, true);
  }

  // ---- path detection --------------------------------------------------------------------------------------------

  private async pollStats(g: Gen): Promise<void> {
    if (g.statsBusy || this.isStale(g)) return;
    g.statsBusy = true;
    try {
      const report = await this.run(g, g.pc.getStats());
      if (this.isStale(g)) return;
      const { path, rttMs } = selectedPathFromStats(report);
      const last = g.lastPath;
      if (last === null || last.path !== path || last.rttMs !== rttMs) {
        g.lastPath = { path, rttMs };
        this.bus.emit('peer.path', rttMs === undefined ? { peerId: this.remoteId, path } : { peerId: this.remoteId, path, rttMs });
      }
    } catch {
      /* stats are best effort */
    } finally {
      g.statsBusy = false;
      if (!this.isStale(g) && this.connectedNow(g) && g.statsTimer === null) {
        g.statsTimer = this.after(g, this.statsIntervalMs, () => {
          g.statsTimer = null;
          void this.pollStats(g);
        });
      }
    }
  }

  // ---- plumbing --------------------------------------------------------------------------------------------------

  private after(g: Gen, ms: number, fn: () => void): unknown {
    if (g.closed || this.closedFlag) return null; // nothing may be armed on a released generation or a closed session
    const handle: unknown = this.clock.setTimeout(() => {
      g.timers.delete(handle);
      if (!g.closed) fn();
    }, ms);
    g.timers.add(handle);
    return handle;
  }

  private cancel(g: Gen, handle: unknown): void {
    if (handle === null || handle === undefined) return;
    this.clock.clearTimeout(handle);
    g.timers.delete(handle);
  }

  private signal<T extends WebRtcOutType>(type: T, payload: C2SPayloadMap[T]): boolean {
    if (this.closedFlag) return false; // a closed session never speaks
    try {
      return this.signaling.send(type, payload, { targetPeerId: this.remoteId });
    } catch (error) {
      this.report(`${type} not sent`, error, this.cur);
      return false;
    }
  }

  /** Negotiation errors are logged with the pair state; stale-generation noise is silent. Never SDP or candidates. */
  private report(what: string, error: unknown, g: Gen | null): void {
    if (error instanceof StaleGeneration || (g !== null && g.closed && error !== undefined)) return;
    this.log.warn(`webrtc: ${what}`, {
      peerId: this.remoteId,
      gen: g?.gen ?? this.genNumber,
      signalingState: g?.pc.signalingState ?? 'closed',
      iceConnectionState: g?.pc.iceConnectionState ?? 'closed',
      error: error instanceof Error ? error.name : error === undefined ? undefined : typeof error,
    });
  }
}
