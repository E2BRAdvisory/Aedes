/**
 * Media policy of the full-mesh (01 section 6.5), on top of `PeerManager`:
 *  - local role tracks -> every session via `replaceTrack` (`onTrackChange` is the port of `LocalMedia`; also for the
 *    peers that join later: `trackOf` feeds the new sessions) - never a renegotiation;
 *  - the bitrate ladder by `k = N - 1` remote peers, applied with `setParameters` on every join/leave and again when a
 *    pair connects (before the first negotiation the senders have no encodings yet);
 *  - step-down / recovery on `qualityLimitationReason === 'bandwidth'`: x1.5 `scaleResolutionDownBy` after 5 s (max 4),
 *    one step back after 20 s without the limit (hysteresis: the two windows restart after each step);
 *  - codec preferences VP9 -> VP8 -> H264 (H264 first on Safari/iOS, AV1 only when opted in) through
 *    `setCodecPreferences` before the first offer (`PeerSession.changeCodecs` on a not yet started session).
 *
 * `setParameters` is serialised per sender and always preceded by a fresh `getParameters` (a stale read is an
 * `InvalidStateError`); `InvalidStateError`/`InvalidModificationError` re-read and retry once, then the peer is retried
 * with a short backoff (states that are not ready) or the failure is logged. Nothing here throws into its caller.
 *
 * Plain TypeScript: no React, no stores.
 */
import type { EventBus } from '../events/EventBus';
import type { TrackChangePort } from '../media/types';
import { IceServerService, iceRefreshPortFor } from './iceServers';
import { PeerManager, type PeerManagerOptions, type SenderLike } from './PeerManager';
import { REAL_CLOCK, type PeerLogger, type PeerSession, type SessionClock } from './PeerSession';
import type { TransceiverRole } from './transceivers';

// ---------------------------------------------------------------------------------------------------------------
// Ladder (01 section 6.5)
// ---------------------------------------------------------------------------------------------------------------

export interface VideoRung {
  /** Target height of the camera at this `k` (the encoder scales down when the capture is larger). */
  height: number;
  camBitrate: number;
  camFps: number;
  screenBitrate: number;
  screenFps: number;
}
export interface Ladder {
  k: number;
  video: VideoRung;
  audioBitrate: number;
}

/** `k` = number of remote peers; 0 behaves like 1, anything above 7 like the last row (the hub caps at 8 members). */
export function ladderFor(k: number): Ladder {
  if (k <= 1) return { k, video: { height: 1080, camBitrate: 2_500_000, camFps: 30, screenBitrate: 3_000_000, screenFps: 15 }, audioBitrate: 64_000 };
  if (k <= 3) return { k, video: { height: 720, camBitrate: 1_200_000, camFps: 30, screenBitrate: 2_000_000, screenFps: 10 }, audioBitrate: 48_000 };
  if (k <= 5) return { k, video: { height: 540, camBitrate: 600_000, camFps: 24, screenBitrate: 1_500_000, screenFps: 8 }, audioBitrate: 40_000 };
  return { k, video: { height: 360, camBitrate: 350_000, camFps: 20, screenBitrate: 1_200_000, screenFps: 5 }, audioBitrate: 32_000 };
}

export const STEP_DOWN_AFTER_MS = 5_000;
export const RECOVER_AFTER_MS = 20_000;
export const STEP_FACTOR = 1.5;
export const MAX_SCALE = 4;
const MAX_STEPS = 4; // 1.5^4 = 5.06 -> capped at MAX_SCALE
const SET_RETRY_BASE_MS = 1_000;
const MAX_SET_RETRIES = 3;
export const DEFAULT_POLL_MS = 1_000;

/** Down-scale factor of step `n` (0 = none). */
export function scaleOfStep(step: number): number {
  return Math.min(MAX_SCALE, STEP_FACTOR ** step);
}

// ---------------------------------------------------------------------------------------------------------------
// Codec preferences
// ---------------------------------------------------------------------------------------------------------------

export interface CodecOptions {
  /** Safari / iOS: H264 first (hardware encoder). */
  preferH264: boolean;
  /** Opt-in: AV1 first. Off: AV1 is not offered at all. */
  av1: boolean;
}

/** Orders the capabilities of a video sender (`RTCRtpSender.getCapabilities('video').codecs`) for `setCodecPreferences`. */
export function orderVideoCodecs(codecs: readonly RTCRtpCodec[], options: CodecOptions): RTCRtpCodec[] {
  const priority = options.preferH264 ? ['video/h264', 'video/vp9', 'video/vp8'] : ['video/vp9', 'video/vp8', 'video/h264'];
  if (options.av1) priority.unshift('video/av1');
  const rank = (codec: RTCRtpCodec): number => {
    const i = priority.indexOf(codec.mimeType.toLowerCase());
    return i === -1 ? priority.length : i; // rtx / red / ulpfec stay behind the media codecs
  };
  return codecs
    .map((codec, index) => ({ codec, index }))
    .filter(({ codec }) => options.av1 || codec.mimeType.toLowerCase() !== 'video/av1')
    .sort((a, b) => rank(a.codec) - rank(b.codec) || a.index - b.index)
    .map(({ codec }) => codec);
}

/** Safari (desktop or iOS) prefers H264; every browser on iOS is WebKit underneath. */
export function prefersH264(nav: { userAgent?: string } | undefined): boolean {
  const ua = nav?.userAgent ?? '';
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Safari\//.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Android|Edg/.test(ua);
}

function browserVideoCapabilities(): readonly RTCRtpCodec[] | null {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') return null;
  return RTCRtpSender.getCapabilities('video')?.codecs ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------------------------------------------

export interface MeshControllerOptions {
  bus: Pick<EventBus, 'on'>;
  clock?: SessionClock;
  logger?: PeerLogger;
  /** Current track of a role for roles never reported through `onTrackChange` (prejoin tracks). */
  currentTrack?: (role: TransceiverRole) => MediaStreamTrack | null;
  /** Cap of the camera bitrate chosen by the user (bit/s); the ladder never exceeds it. */
  cameraCapBps?: number;
  codec?: Partial<CodecOptions>;
  getVideoCapabilities?: () => readonly RTCRtpCodec[] | null;
  /** `qualityLimitationReason` polling period; 0 disables it. */
  pollIntervalMs?: number;
}

interface QualityState {
  step: number;
  bandwidthSince: number | null;
  cleanSince: number | null;
}

type StatsLike = { forEach(callback: (value: unknown) => void): void };

export class MeshController {
  private readonly bus: Pick<EventBus, 'on'>;
  private readonly clock: SessionClock;
  private readonly log: PeerLogger;
  private readonly currentTrack: ((role: TransceiverRole) => MediaStreamTrack | null) | undefined;
  private readonly pollMs: number;
  private readonly capabilities: () => readonly RTCRtpCodec[] | null;
  private cameraCap: number | undefined;
  private codec: CodecOptions;
  private manager: PeerManager | null = null;
  private offs: (() => void)[] = [];
  private readonly tracks = new Map<TransceiverRole, MediaStreamTrack | null>();
  private readonly quality = new Map<string, QualityState>();
  private readonly chains = new WeakMap<object, Promise<void>>();
  private readonly retryTimers = new Map<string, { handle: unknown; attempts: number }>();
  /** Peers whose limitation arrives from the bus (`peer.limitation`): not polled here. */
  private readonly externalLimitation = new Set<string>();
  private pollTimer: unknown = null;
  private polling = false;
  private disposed = false;
  private codecCache: RTCRtpCodec[] | null | undefined;

  constructor(options: MeshControllerOptions) {
    this.bus = options.bus;
    this.clock = options.clock ?? REAL_CLOCK;
    this.log = options.logger ?? { warn: (message, ...args) => { console.warn(message, ...args); } };
    this.currentTrack = options.currentTrack;
    this.cameraCap = options.cameraCapBps;
    this.pollMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.capabilities = options.getVideoCapabilities ?? browserVideoCapabilities;
    this.codec = {
      preferH264: options.codec?.preferH264 ?? (typeof navigator !== 'undefined' && prefersH264(navigator)),
      av1: options.codec?.av1 ?? false,
    };
  }

  /** Wires the controller to a manager (join/leave -> ladder) and the bus (`peer.connection` connected -> ladder). */
  attach(manager: PeerManager): void {
    if (this.manager !== null || this.disposed) return;
    this.manager = manager;
    this.offs.push(
      manager.on('added', () => {
        this.applyAll();
        this.ensurePolling();
      }),
      manager.on('failed', () => {
        this.applyAll(); // a pair that gave up (or came back) changes k
      }),
      manager.on('removed', ({ peerId }) => {
        this.externalLimitation.delete(peerId);
        this.forget(peerId);
        this.applyAll();
        if (manager.size === 0) this.stopPolling();
      }),
      this.bus.on('peer.connection', ({ peerId, ice }) => {
        if (ice === 'connected' || ice === 'completed') this.applyPeer(peerId);
      }),
      // `StatsMonitor` (P4-T11) is the preferred source of the limitation: the internal poll skips such peers
      this.bus.on('peer.limitation', ({ peerId, limitation }) => {
        this.onLimitation(peerId, limitation);
      }),
    );
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    this.stopPolling();
    for (const entry of this.retryTimers.values()) this.clock.clearTimeout(entry.handle);
    this.retryTimers.clear();
    this.quality.clear();
    this.externalLimitation.clear();
    this.tracks.clear();
    this.manager = null;
  }

  // ---- tracks -----------------------------------------------------------------------------------------------------

  /**
   * Port of `LocalMedia.onTrackChange` (wrap it with the noise suppressor's `port()` if one is installed). Never
   * throws: the caller may be in the middle of reverting a virtual background.
   */
  readonly onTrackChange: TrackChangePort = (role, track) => {
    try {
      this.tracks.set(role, track);
      for (const session of this.manager?.sessions() ?? []) {
        session
          .setLocalTrack(role, track)
          .then(() => {
            if (!this.disposed && role !== 'mic' && role !== 'screen-audio') this.applyPeer(session.remoteId); // the new track has its own size
          })
          .catch((error: unknown) => {
            this.log.warn('mesh: replaceTrack failed', { peerId: session.remoteId, role, error: errName(error) });
          });
      }
    } catch (error) {
      this.log.warn('mesh: onTrackChange failed', { role, error: errName(error) });
    }
  };

  /** Track new sessions start with (`PeerManagerOptions.localTrack`). Ended tracks count as none. */
  readonly trackOf = (role: TransceiverRole): MediaStreamTrack | null => {
    const track = this.tracks.has(role) ? (this.tracks.get(role) ?? null) : (this.currentTrack?.(role) ?? null);
    return track !== null && track.readyState === 'ended' ? null : track;
  };

  // ---- codecs -----------------------------------------------------------------------------------------------------

  /** `PeerManagerOptions.beforeStart`: preferences are in place before the first offer (no renegotiation). */
  readonly prepare = (session: PeerSession): void => {
    const prefs = this.codecPreferences();
    if (prefs !== null) session.changeCodecs(prefs);
  };

  /** AV1 opt-in / platform change: renegotiates every pair once (the one track-less change that does). */
  setCodecOptions(patch: Partial<CodecOptions>): void {
    this.codec = { ...this.codec, ...patch };
    this.codecCache = undefined;
    const prefs = this.codecPreferences();
    if (prefs === null) return;
    for (const session of this.manager?.sessions() ?? []) session.changeCodecs(prefs);
  }

  private codecPreferences(): RTCRtpCodec[] | null {
    if (this.codecCache !== undefined) return this.codecCache;
    let list: RTCRtpCodec[] | null = null;
    try {
      const caps = this.capabilities();
      if (caps !== null) {
        const ordered = orderVideoCodecs(caps, this.codec);
        list = ordered.length > 0 ? ordered : null;
      }
    } catch (error) {
      this.log.warn('mesh: codec capabilities unavailable', { error: errName(error) });
    }
    this.codecCache = list;
    return list;
  }

  // ---- ladder -----------------------------------------------------------------------------------------------------

  /** Number of remote peers that count for the ladder (pairs that gave up carry no encoder). */
  get remotePeers(): number {
    return this.manager?.snapshot().filter((p) => !p.failed).length ?? 0;
  }

  setCameraCap(bitsPerSecond: number | undefined): void {
    this.cameraCap = bitsPerSecond;
    this.applyAll();
  }

  /** Re-applies the ladder to every pair (join/leave, cap change). */
  applyAll(): void {
    const manager = this.manager;
    if (manager === null || this.disposed) return;
    for (const peerId of manager.peerIds()) this.applyPeer(peerId);
  }

  applyPeer(peerId: string): void {
    const manager = this.manager;
    if (manager === null || this.disposed) return;
    const ladder = ladderFor(Math.max(1, this.remotePeers));
    for (const [role, sender] of manager.sendersOf(peerId)) {
      this.enqueue(sender, () => this.setEncoding(peerId, role, sender, ladder));
    }
  }

  private wanted(role: TransceiverRole, sender: SenderLike, ladder: Ladder, step: number): Partial<RTCRtpEncodingParameters> {
    if (role === 'mic' || role === 'screen-audio') return { maxBitrate: ladder.audioBitrate };
    if (role === 'screen') {
      // 01 section 6.5: the screen keeps its resolution (`maintain-resolution`); pressure lowers bitrate and frame rate only
      const factor = scaleOfStep(step);
      return { maxBitrate: Math.round(ladder.video.screenBitrate / factor), maxFramerate: Math.max(1, Math.round(ladder.video.screenFps / factor)) };
    }
    const maxBitrate = Math.min(ladder.video.camBitrate, this.cameraCap ?? Infinity);
    const maxFramerate = ladder.video.camFps;
    const height = captureHeight(sender.track);
    const base = height > ladder.video.height ? height / ladder.video.height : 1;
    const scale = Math.min(MAX_SCALE, Math.round(base * scaleOfStep(step) * 100) / 100);
    return { maxBitrate, maxFramerate, scaleResolutionDownBy: Math.max(1, scale) };
  }

  /** Read through a method: TypeScript narrows a plain field check across an `await`. */
  private isDisposed(): boolean {
    return this.disposed;
  }

  private enqueue(sender: SenderLike, fn: () => Promise<void>): void {
    const previous = this.chains.get(sender) ?? Promise.resolve();
    const next = previous.then(fn).catch((error: unknown) => {
      this.log.warn('mesh: sender update failed', { error: errName(error) });
    });
    this.chains.set(sender, next);
  }

  private async setEncoding(peerId: string, role: TransceiverRole, sender: SenderLike, ladder: Ladder): Promise<void> {
    if (this.disposed) return;
    const want = this.wanted(role, sender, ladder, this.quality.get(`${peerId}:${role}`)?.step ?? 0);
    let lastState = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let params: RTCRtpSendParameters;
      try {
        params = sender.getParameters(); // fresh read before every set
      } catch {
        lastState = true;
        break;
      }
      const encodings = params.encodings as RTCRtpEncodingParameters[] | undefined;
      if (encodings === undefined || encodings.length === 0) {
        lastState = true; // not negotiated yet: retried when the pair connects
        break;
      }
      let changed = false;
      for (const encoding of encodings) {
        for (const key of Object.keys(want) as (keyof RTCRtpEncodingParameters)[]) {
          if (encoding[key] !== want[key]) {
            (encoding as unknown as Record<string, unknown>)[key] = want[key];
            changed = true;
          }
        }
      }
      if (!changed) {
        this.clearRetry(peerId, role);
        return;
      }
      try {
        await sender.setParameters(params);
        this.clearRetry(peerId, role);
        return;
      } catch (error) {
        const name = errName(error);
        if (name === 'InvalidStateError') lastState = true; // stale read or a PC that is not ready: re-read once
        else if (name !== 'InvalidModificationError') {
          this.log.warn('mesh: setParameters failed', { peerId, role, error: name });
          return;
        } else lastState = false;
      }
    }
    if (lastState) this.scheduleRetry(peerId, role);
    else this.log.warn('mesh: setParameters rejected', { peerId, role, error: 'InvalidModificationError' });
  }

  /** Retry state per sender (`peerId:role`): senders of one pair fail and succeed independently. */
  private scheduleRetry(peerId: string, role: TransceiverRole): void {
    if (this.disposed) return;
    const key = `${peerId}:${role}`;
    const entry = this.retryTimers.get(key);
    const attempts = entry?.attempts ?? 0;
    if (entry !== undefined) this.clock.clearTimeout(entry.handle);
    if (attempts >= MAX_SET_RETRIES) {
      this.retryTimers.delete(key); // the next join/leave or `connected` event starts over
      return;
    }
    const handle = this.clock.setTimeout(() => {
      const current = this.retryTimers.get(key);
      if (current === undefined || current.handle !== handle) return;
      this.retryTimers.set(key, { handle: null, attempts: current.attempts });
      this.applyPeer(peerId);
    }, SET_RETRY_BASE_MS * 2 ** attempts);
    this.retryTimers.set(key, { handle, attempts: attempts + 1 });
  }

  private clearRetry(peerId: string, role: TransceiverRole): void {
    const key = `${peerId}:${role}`;
    const entry = this.retryTimers.get(key);
    if (entry === undefined) return;
    this.clock.clearTimeout(entry.handle);
    this.retryTimers.delete(key);
  }

  private forget(peerId: string): void {
    for (const key of [...this.retryTimers.keys()]) {
      if (!key.startsWith(`${peerId}:`)) continue;
      this.clock.clearTimeout(this.retryTimers.get(key)?.handle);
      this.retryTimers.delete(key);
    }
    for (const key of [...this.quality.keys()]) if (key.startsWith(`${peerId}:`)) this.quality.delete(key);
  }

  // ---- quality step-down / recovery --------------------------------------------------------------------------------

  /** One sampling round (driven by the internal timer; exposed for tests). */
  async pollQuality(): Promise<void> {
    const manager = this.manager;
    if (manager === null || this.polling || this.disposed) return;
    this.polling = true;
    try {
      for (const peerId of manager.peerIds()) {
        if (this.externalLimitation.has(peerId)) continue;
        for (const [role, sender] of manager.sendersOf(peerId)) {
          if ((role !== 'cam' && role !== 'screen') || sender.getStats === undefined || sender.track === null) continue;
          const reason = await readLimitation(sender);
          if (reason === undefined || this.isDisposed() || !manager.has(peerId)) continue;
          if (this.step(`${peerId}:${role}`, reason)) this.applyPeer(peerId);
        }
      }
    } catch (error) {
      this.log.warn('mesh: quality poll failed', { error: errName(error) });
    } finally {
      this.polling = false;
    }
  }

  /** `peer.limitation` from the stats monitor: same hysteresis as the internal poll, on the video senders with a track. */
  private onLimitation(peerId: string, limitation: string): void {
    const manager = this.manager;
    if (manager === null || this.disposed || !manager.has(peerId)) return;
    this.externalLimitation.add(peerId);
    let changed = false;
    for (const [role, sender] of manager.sendersOf(peerId)) {
      if ((role === 'cam' || role === 'screen') && sender.track !== null && this.step(`${peerId}:${role}`, limitation)) changed = true;
    }
    if (changed) this.applyPeer(peerId);
  }

  /** Hysteresis state machine; returns true when the step changed. */
  private step(key: string, reason: string): boolean {
    const now = this.clock.now();
    let q = this.quality.get(key);
    if (q === undefined) this.quality.set(key, (q = { step: 0, bandwidthSince: null, cleanSince: null }));
    if (reason === 'bandwidth') {
      q.cleanSince = null;
      q.bandwidthSince ??= now;
      if (now - q.bandwidthSince >= STEP_DOWN_AFTER_MS && q.step < MAX_STEPS) {
        q.step++;
        q.bandwidthSince = now;
        return true;
      }
      return false;
    }
    q.bandwidthSince = null;
    if (q.step === 0) {
      q.cleanSince = null;
      return false;
    }
    q.cleanSince ??= now;
    if (now - q.cleanSince >= RECOVER_AFTER_MS) {
      q.step--;
      q.cleanSince = now;
      return true;
    }
    return false;
  }

  /** Current step-down of a sender (0 = none). */
  stepOf(peerId: string, role: TransceiverRole): number {
    return this.quality.get(`${peerId}:${role}`)?.step ?? 0;
  }

  private ensurePolling(): void {
    if (this.pollTimer !== null || this.pollMs <= 0 || this.disposed) return;
    const tick = (): void => {
      this.pollTimer = null;
      if (this.disposed || (this.manager?.size ?? 0) === 0) return;
      void this.pollQuality().finally(() => {
        if (!this.disposed && (this.manager?.size ?? 0) > 0 && this.pollTimer === null) this.pollTimer = this.clock.setTimeout(tick, this.pollMs);
      });
    };
    this.pollTimer = this.clock.setTimeout(tick, this.pollMs);
  }

  private stopPolling(): void {
    if (this.pollTimer === null) return;
    this.clock.clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }
}

function captureHeight(track: MediaStreamTrack | null): number {
  try {
    const h = track?.getSettings().height;
    return typeof h === 'number' && Number.isFinite(h) ? h : 0;
  } catch {
    return 0;
  }
}

async function readLimitation(sender: SenderLike): Promise<string | undefined> {
  try {
    const report: StatsLike | undefined = await sender.getStats?.();
    let reason: string | undefined;
    report?.forEach((value) => {
      const v = value as { type?: unknown; kind?: unknown; qualityLimitationReason?: unknown };
      if (reason === undefined && v.type === 'outbound-rtp' && typeof v.qualityLimitationReason === 'string') reason = v.qualityLimitationReason;
    });
    return reason;
  } catch {
    return undefined;
  }
}

function errName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

// ---------------------------------------------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------------------------------------------

export interface MeshEngineOptions extends Omit<PeerManagerOptions, 'beforeStart' | 'localTrack'> {
  /** `SignalingClient` (only `request` is used, for `session.ice_refresh`). */
  signalingClient: Parameters<typeof iceRefreshPortFor>[0];
  mesh?: Omit<MeshControllerOptions, 'bus' | 'clock' | 'logger'>;
  random?: () => number;
  /** Optional `DataChannelMux` (P4-T10): attached to each session before it starts, detached when it is destroyed. */
  mux?: { attach(peerId: string, session: PeerSession): unknown; detach(peerId: string): void };
}

export interface MeshEngine {
  manager: PeerManager;
  mesh: MeshController;
  ice: IceServerService;
  /** Port for `LocalMedia({ onTrackChange })` (possibly wrapped by the noise suppressor). */
  readonly trackPort: TrackChangePort;
  /** Leaves the mesh: sessions, PCs, listeners, timers. Idempotent. */
  dispose(): void;
}

/**
 * Composable factory. Order matters: the ICE service subscribes first so that the `ice` of a `room.joined` is applied
 * before the manager creates the sessions of that same frame.
 */
export function createMeshEngine(options: MeshEngineOptions): MeshEngine {
  const { signalingClient, mesh: meshOptions, random, mux, ...managerOptions } = options;
  const mesh = new MeshController({
    bus: options.bus,
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...meshOptions,
  });
  const manager = new PeerManager({ ...managerOptions, localTrack: mesh.trackOf, beforeStart: mesh.prepare });
  const ice = new IceServerService({
    apply: (configuration) => {
      manager.setIceConfiguration(configuration);
    },
    refresh: iceRefreshPortFor(signalingClient),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(random !== undefined ? { random } : {}),
  });
  ice.bind(options.bus);
  const muxOffs: (() => void)[] = [];
  if (mux !== undefined) {
    muxOffs.push(
      manager.on('added', ({ peerId, session }) => {
        try {
          mux.attach(peerId, session);
        } catch (error) {
          (options.logger ?? console).warn('mesh: mux attach failed', { peerId, error: errName(error) });
        }
      }),
      manager.on('removed', ({ peerId }) => {
        try {
          mux.detach(peerId);
        } catch (error) {
          (options.logger ?? console).warn('mesh: mux detach failed', { peerId, error: errName(error) });
        }
      }),
    );
  }
  manager.start();
  mesh.attach(manager);
  let disposed = false;
  return {
    manager,
    mesh,
    ice,
    trackPort: mesh.onTrackChange,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      ice.dispose();
      mesh.dispose();
      try {
        manager.dispose();
      } finally {
        for (const off of muxOffs.splice(0)) off();
      }
    },
  };
}
