/**
 * `StatsMonitor` (01 section 5.7): the `getStats()` samplers of the mesh. Pure TypeScript, no React.
 *
 *  - Path sampler, every 2 s while started: selected candidate pair -> `peer.path` (`relayed` when either candidate is
 *    `relay`) and RTT. The extraction is `selectedPathFromStats` of `PeerSession` (not duplicated here).
 *  - Full sampler, every 1 s ONLY while the network panel is visible: bitrate in/out (counter deltas), loss, jitter,
 *    fps, resolution, `qualityLimitationReason`, codec and a quality grade with hysteresis -> `peer.stats`.
 *
 * One timer per sampler (not per peer). A peer is read through a minimal port; a round never starts a second
 * `getStats()` on a peer while the previous one is in flight (a hung call is abandoned after `statsTimeoutMs` and its
 * late answer ignored). A closed connection (rejected promise, empty report, `closed` state) stops sampling for that
 * peer without throwing. Candidate addresses are never read, logged or published: only the type of the pair.
 * Unknown values are `null`, never NaN.
 */
import type { EventBus } from '../events/EventBus';
import type { IcePath } from '../events/EventBus';
import { selectedPathFromStats, type StatsReportLike } from './PeerSession';

export type QualityGrade = 'good' | 'fair' | 'poor' | 'unknown';
export type QualityLimitation = 'none' | 'cpu' | 'bandwidth' | 'other';

export interface PeerStats {
  grade: QualityGrade;
  bitrateInKbps: number | null;
  bitrateOutKbps: number | null;
  /** Percentage 0-100. */
  lossPct: number | null;
  jitterMs: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  limitation: QualityLimitation | null;
  codec: string | null;
  rttMs: number | null;
}

export interface StatsPort {
  getStats(): Promise<StatsReportLike>;
  readonly connectionState: string;
}

export interface QualityThresholds {
  /** A metric at or above `fair` makes the grade at best fair; at or above `poor`, poor. */
  fair: { lossPct: number; rttMs: number; jitterMs: number };
  poor: { lossPct: number; rttMs: number; jitterMs: number };
  /** Improving needs the metric below `threshold * hysteresis` (0 < h <= 1) so the grade does not flap. */
  hysteresis: number;
}

export const DEFAULT_QUALITY_THRESHOLDS: QualityThresholds = {
  fair: { lossPct: 2, rttMs: 150, jitterMs: 30 },
  poor: { lossPct: 8, rttMs: 400, jitterMs: 80 },
  hysteresis: 0.8,
};

export const PATH_INTERVAL_MS = 2_000;
export const FULL_INTERVAL_MS = 1_000;
export const STATS_TIMEOUT_MS = 5_000;
/** Failure backoff: the sampling interval doubles per consecutive failure up to this cap; reset on the first success. */
export const MAX_BACKOFF_MS = 30_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Finite and >= 0, otherwise unknown (`null`): hostile or out-of-domain numbers never reach the stores. */
function nonNeg(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Sanitises threshold overrides: a non-finite or non-positive value falls back to the default of that key, and a key whose
 * `fair` is greater than its `poor` falls back to the defaults for both (documented fallback, never a throw).
 */
export function resolveThresholds(o: StatsMonitorOptions['thresholds']): QualityThresholds {
  const d = DEFAULT_QUALITY_THRESHOLDS;
  const pick = (v: unknown, def: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : def);
  const fair = { ...d.fair };
  const poor = { ...d.poor };
  for (const k of ['lossPct', 'rttMs', 'jitterMs'] as const) {
    const f = pick(o?.fair?.[k], d.fair[k]);
    const p = pick(o?.poor?.[k], d.poor[k]);
    if (f <= p) {
      fair[k] = f;
      poor[k] = p;
    }
  }
  const h = o?.hysteresis;
  return { fair, poor, hysteresis: typeof h === 'number' && Number.isFinite(h) && h > 0 && h <= 1 ? h : d.hysteresis };
}

export interface StatsTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: StatsTimers = {
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (h) => {
    globalThis.clearInterval(h as ReturnType<typeof setInterval>);
  },
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

export interface StatsMonitorOptions {
  bus: Pick<EventBus, 'emit'>;
  now?: () => number;
  timers?: StatsTimers;
  thresholds?: Partial<Omit<QualityThresholds, 'fair' | 'poor'>> & { fair?: Partial<QualityThresholds['fair']>; poor?: Partial<QualityThresholds['poor']> };
  pathIntervalMs?: number;
  fullIntervalMs?: number;
  statsTimeoutMs?: number;
  maxBackoffMs?: number;
}

interface Entry {
  readonly port: StatsPort;
  /** A `getStats()` promise that has not settled yet: no new call is made until it does (the timeout only frees the round). */
  pending: boolean;
  /** Definitive stop: only `connectionState === 'closed'`. */
  stopped: boolean;
  failures: number;
  nextAllowedAt: number;
  lastPath: { path: IcePath; rttMs: number | undefined } | null;
  lastLimitation: QualityLimitation | null;
  prevBytes: Map<string, number>;
  prevAt: number | null;
  prevLoss: Map<string, { lost: number; received: number }>;
  grade: QualityGrade;
}

type Level = 0 | 1 | 2;

/** Pure grade computation with hysteresis, exported for tests and for consumers that want other thresholds. */
export function gradeOf(
  metrics: { lossPct: number | null; rttMs: number | null; jitterMs: number | null },
  previous: QualityGrade,
  thresholds: QualityThresholds = DEFAULT_QUALITY_THRESHOLDS,
): QualityGrade {
  if (metrics.lossPct === null && metrics.rttMs === null && metrics.jitterMs === null) return 'unknown';
  const level = (scale: number): Level => {
    let worst: Level = 0;
    const check = (value: number | null, key: 'lossPct' | 'rttMs' | 'jitterMs'): void => {
      if (value === null) return;
      if (value >= thresholds.poor[key] * scale) worst = 2;
      else if (value >= thresholds.fair[key] * scale && worst < 1) worst = 1;
    };
    check(metrics.lossPct, 'lossPct');
    check(metrics.rttMs, 'rttMs');
    check(metrics.jitterMs, 'jitterMs');
    return worst;
  };
  const names: QualityGrade[] = ['good', 'fair', 'poor'];
  const fresh = level(1);
  const prevLevel = previous === 'good' ? 0 : previous === 'fair' ? 1 : previous === 'poor' ? 2 : null;
  if (prevLevel === null || fresh >= prevLevel) return names[fresh] ?? 'unknown';
  const strict = level(thresholds.hysteresis);
  return names[Math.min(prevLevel, strict)] ?? 'unknown';
}

const LIMITATION_RANK: Record<QualityLimitation, number> = { none: 0, other: 1, cpu: 2, bandwidth: 3 };

/** Worst `qualityLimitationReason` among the outbound video streams of a report; `null` when none reports it. */
export function limitationFromStats(report: StatsReportLike): QualityLimitation | null {
  let worst = null as QualityLimitation | null;
  report.forEach((raw) => {
    if (!isRecord(raw) || raw['type'] !== 'outbound-rtp') return;
    if (raw['kind'] !== 'video' && raw['mediaType'] !== 'video') return;
    const r = raw['qualityLimitationReason'];
    if (r !== 'none' && r !== 'cpu' && r !== 'bandwidth' && r !== 'other') return;
    if (worst === null || LIMITATION_RANK[r] > LIMITATION_RANK[worst]) worst = r;
  });
  return worst;
}

interface VideoPick {
  area: number;
  bytes: number;
  fps: number | null;
  width: number | null;
  height: number | null;
  codecId: string | null;
}

function better(a: VideoPick, b: VideoPick | null): boolean {
  return b === null || a.area > b.area || (a.area === b.area && a.bytes > b.bytes);
}

export class StatsMonitor {
  private readonly bus: Pick<EventBus, 'emit'>;
  private readonly now: () => number;
  private readonly timers: StatsTimers;
  private readonly thresholds: QualityThresholds;
  private readonly pathMs: number;
  private readonly fullMs: number;
  private readonly timeoutMs: number;
  private readonly maxBackoffMs: number;
  private readonly peers = new Map<string, Entry>();
  private pathTimer: unknown = null;
  private fullTimer: unknown = null;
  private started = false;
  private visible = false;
  private disposed = false;

  constructor(opts: StatsMonitorOptions) {
    this.bus = opts.bus;
    this.now = opts.now ?? ((): number => Date.now());
    this.timers = opts.timers ?? REAL_TIMERS;
    this.thresholds = resolveThresholds(opts.thresholds);
    this.pathMs = opts.pathIntervalMs ?? PATH_INTERVAL_MS;
    this.fullMs = opts.fullIntervalMs ?? FULL_INTERVAL_MS;
    this.timeoutMs = opts.statsTimeoutMs ?? STATS_TIMEOUT_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? MAX_BACKOFF_MS;
  }

  /** Registers (or replaces) the port of a peer; sampling begins at the next tick. */
  addPeer(peerId: string, port: StatsPort): void {
    if (this.disposed) return;
    this.peers.set(peerId, {
      port,
      pending: false,
      stopped: false,
      failures: 0,
      nextAllowedAt: 0,
      lastPath: null,
      lastLimitation: null,
      prevBytes: new Map(),
      prevAt: null,
      prevLoss: new Map(),
      grade: 'unknown',
    });
  }

  removePeer(peerId: string): void {
    this.peers.delete(peerId);
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.pathTimer = this.timers.setInterval(() => {
      this.round('path');
    }, this.pathMs);
    this.syncFull();
  }

  stop(): void {
    this.started = false;
    if (this.pathTimer !== null) this.timers.clearInterval(this.pathTimer);
    this.pathTimer = null;
    this.syncFull();
  }

  setPanelVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return;
    this.visible = visible;
    this.syncFull();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.peers.clear();
  }

  private syncFull(): void {
    const want = this.started && this.visible && !this.disposed;
    if (want && this.fullTimer === null) {
      this.fullTimer = this.timers.setInterval(() => {
        this.round('full');
      }, this.fullMs);
    } else if (!want && this.fullTimer !== null) {
      this.timers.clearInterval(this.fullTimer);
      this.fullTimer = null;
      for (const e of this.peers.values()) {
        e.prevBytes.clear();
        e.prevLoss.clear();
        e.prevAt = null;
      }
    }
  }

  private round(kind: 'path' | 'full'): void {
    if (this.disposed) return;
    // Panel visible: the 1 s full round already publishes path and limitation from the same report, so it replaces the 2 s one.
    if (kind === 'path' && this.fullTimer !== null) return;
    const at = this.now();
    for (const [peerId, entry] of [...this.peers]) {
      if (entry.stopped || entry.pending) continue;
      if (entry.port.connectionState === 'closed') {
        entry.stopped = true;
        continue;
      }
      if (entry.port.connectionState === 'new' || at < entry.nextAllowedAt) continue;
      this.sample(peerId, entry, kind);
    }
  }

  /** Transient failure: skip the round and back off (interval doubles up to the cap); `closed` is the only definitive stop. */
  private fail(entry: Entry): void {
    if (entry.port.connectionState === 'closed') {
      entry.stopped = true;
      return;
    }
    entry.failures++;
    const delay = Math.min(this.pathMs * 2 ** Math.min(entry.failures - 1, 10), this.maxBackoffMs);
    entry.nextAllowedAt = this.now() + delay;
  }

  private sample(peerId: string, entry: Entry, kind: 'path' | 'full'): void {
    let call: Promise<StatsReportLike>;
    try {
      call = entry.port.getStats();
    } catch {
      this.fail(entry);
      return;
    }
    entry.pending = true;
    let done = false;
    const timer = this.timers.setTimeout(() => {
      if (done) return;
      done = true;
      this.fail(entry);
    }, this.timeoutMs);
    call.then(
      (report) => {
        entry.pending = false;
        this.timers.clearTimeout(timer);
        if (done) return;
        done = true;
        if (this.disposed || this.peers.get(peerId) !== entry) return;
        this.handle(peerId, entry, kind, report);
      },
      () => {
        entry.pending = false;
        this.timers.clearTimeout(timer);
        if (done) return;
        done = true;
        if (this.disposed || this.peers.get(peerId) !== entry) return;
        this.fail(entry);
      },
    );
  }

  private handle(peerId: string, entry: Entry, kind: 'path' | 'full', report: StatsReportLike): void {
    let count = 0;
    try {
      report.forEach(() => {
        count++;
      });
    } catch {
      count = 0;
    }
    if (count === 0) {
      this.fail(entry);
      return;
    }
    entry.failures = 0;
    entry.nextAllowedAt = 0;
    // The bus is isolated from the sampler: a throwing listener is not a getStats failure.
    try {
      this.publishPath(peerId, entry, report);
      if (kind === 'full') this.publishFull(peerId, entry, report);
    } catch {
      /* swallowed on purpose: sampling continues */
    }
  }

  private publishPath(peerId: string, entry: Entry, report: StatsReportLike): void {
    const sel = selectedPathFromStats(report);
    const rttMs = sel.rttMs !== undefined && Number.isFinite(sel.rttMs) && sel.rttMs >= 0 ? sel.rttMs : undefined;
    const path = sel.path;
    const limitation = limitationFromStats(report);
    const last = entry.lastPath;
    const lastLim = entry.lastLimitation;
    entry.lastPath = { path, rttMs };
    if (limitation !== null) entry.lastLimitation = limitation;
    if (last === null || last.path !== path || last.rttMs !== rttMs) {
      this.bus.emit('peer.path', rttMs === undefined ? { peerId, path } : { peerId, path, rttMs });
    }
    if (limitation !== null && limitation !== lastLim) this.bus.emit('peer.limitation', { peerId, limitation });
  }

  private publishFull(peerId: string, entry: Entry, report: StatsReportLike): void {
    const at = this.now();
    const dt = entry.prevAt === null ? 0 : (at - entry.prevAt) / 1000;
    const bytes = new Map<string, number>();
    const loss = new Map<string, { lost: number; received: number }>();
    let inBytes = 0;
    let outBytes = 0;
    let haveIn = false as boolean;
    let haveOut = false as boolean;
    let lost = 0;
    let received = 0;
    let haveLoss = false as boolean;
    let jitter = null as number | null;
    let remoteLossPct = null as number | null;
    let remoteRtt = null as number | null;
    let inPick = null as VideoPick | null;
    let outPick = null as VideoPick | null;

    report.forEach((raw, key) => {
      if (!isRecord(raw)) return;
      const type = raw['type'];
      const video = raw['kind'] === 'video' || raw['mediaType'] === 'video';
      const pick = (b: number | null): VideoPick => {
        const w = nonNeg(raw['frameWidth']);
        const h = nonNeg(raw['frameHeight']);
        return {
          area: w !== null && h !== null ? w * h : 0,
          bytes: b ?? 0,
          fps: nonNeg(raw['framesPerSecond']),
          width: w,
          height: h,
          codecId: typeof raw['codecId'] === 'string' ? raw['codecId'] : null,
        };
      };
      if (type === 'inbound-rtp') {
        const b = nonNeg(raw['bytesReceived']);
        if (b !== null) {
          bytes.set(key, b);
          const p = entry.prevBytes.get(key);
          if (p !== undefined && b >= p) inBytes += b - p;
          haveIn = true;
        }
        const l = nonNeg(raw['packetsLost']);
        const r = nonNeg(raw['packetsReceived']);
        if (l !== null && r !== null) {
          loss.set(key, { lost: l, received: r });
          const pl = entry.prevLoss.get(key);
          if (pl !== undefined && l >= pl.lost && r >= pl.received) {
            lost += l - pl.lost;
            received += r - pl.received;
            haveLoss = true;
          }
        }
        const j = nonNeg(raw['jitter']);
        if (j !== null) jitter = Math.max(jitter ?? 0, j * 1000);
        if (video) {
          const c = pick(b);
          if (better(c, inPick)) inPick = c;
        }
      } else if (type === 'outbound-rtp') {
        const b = nonNeg(raw['bytesSent']);
        if (b !== null) {
          bytes.set(key, b);
          const p = entry.prevBytes.get(key);
          if (p !== undefined && b >= p) outBytes += b - p;
          haveOut = true;
        }
        if (video) {
          const c = pick(b);
          if (better(c, outPick)) outPick = c;
        }
      } else if (type === 'remote-inbound-rtp') {
        const f = nonNeg(raw['fractionLost']);
        if (f !== null && f <= 1) remoteLossPct = Math.max(remoteLossPct ?? 0, f * 100);
        const rtt = nonNeg(raw['roundTripTime']);
        if (rtt !== null) remoteRtt = rtt * 1000;
        const j = nonNeg(raw['jitter']);
        if (j !== null && jitter === null) jitter = j * 1000;
      }
    });

    entry.prevBytes = bytes;
    entry.prevLoss = loss;
    entry.prevAt = at;

    const kbps = (b: number, have: boolean): number | null => (have && dt > 0 ? Math.round((b * 8) / dt / 1000) : null);
    const rawLoss = haveLoss && lost + received > 0 ? (lost / (lost + received)) * 100 : remoteLossPct;
    const lossPct = rawLoss === null ? null : Math.min(100, Math.max(0, rawLoss));
    const rttMs = entry.lastPath?.rttMs ?? (remoteRtt === null ? null : Math.round(remoteRtt));
    // One video stream decides fps, resolution and codec together (never mixed between camera and screen).
    const video = inPick ?? outPick;
    let codec: string | null = null;
    if (video?.codecId !== undefined && video.codecId !== null) {
      const c = report.get(video.codecId);
      if (isRecord(c) && typeof c['mimeType'] === 'string') codec = c['mimeType'];
    }
    const grade = gradeOf({ lossPct, rttMs, jitterMs: jitter }, entry.grade, this.thresholds);
    entry.grade = grade;
    const stats: PeerStats = {
      grade,
      bitrateInKbps: kbps(inBytes, haveIn),
      bitrateOutKbps: kbps(outBytes, haveOut),
      lossPct: lossPct === null ? null : Math.round(lossPct * 100) / 100,
      jitterMs: jitter === null ? null : Math.round(jitter * 10) / 10,
      fps: video?.fps ?? null,
      width: video?.width ?? null,
      height: video?.height ?? null,
      limitation: limitationFromStats(report),
      codec,
      rttMs,
    };
    this.bus.emit('peer.stats', { peerId, stats });
  }
}
