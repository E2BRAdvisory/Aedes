import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_QUALITY_THRESHOLDS, gradeOf, resolveThresholds, StatsMonitor, type PeerStats, type StatsPort, type StatsTimers } from './StatsMonitor';
import type { StatsReportLike } from './PeerSession';

class ManualTimers implements StatsTimers {
  intervals = new Map<number, { fn: () => void; ms: number }>();
  timeouts = new Map<number, { fn: () => void; ms: number }>();
  private n = 0;
  setInterval = (fn: () => void, ms: number): unknown => {
    this.intervals.set(++this.n, { fn, ms });
    return this.n;
  };
  clearInterval = (h: unknown): void => {
    this.intervals.delete(h as number);
  };
  setTimeout = (fn: () => void, ms: number): unknown => {
    this.timeouts.set(++this.n, { fn, ms });
    return this.n;
  };
  clearTimeout = (h: unknown): void => {
    this.timeouts.delete(h as number);
  };
  tick(ms: number): void {
    for (const t of [...this.intervals.values()]) if (t.ms === ms) t.fn();
  }
  get live(): number {
    return this.intervals.size + this.timeouts.size;
  }
}

const report = (entries: Record<string, Record<string, unknown>>): StatsReportLike => {
  const m = new Map(Object.entries(entries));
  return {
    forEach: (cb) => {
      m.forEach((v, k) => {
        cb(v, k);
      });
    },
    get: (k) => m.get(k),
  };
};
const lastStats = (emit: ReturnType<typeof vi.fn>): PeerStats => {
  const call = emit.mock.calls.filter((c) => c[0] === 'peer.stats').at(-1) as [string, { stats: PeerStats }] | undefined;
  if (call === undefined) throw new Error('no peer.stats emitted');
  return call[1].stats;
};
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const pathEntries = (local = 'host', remote = 'srflx'): Record<string, Record<string, unknown>> => ({
  t: { type: 'transport', selectedCandidatePairId: 'p' },
  p: { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.04 },
  l: { type: 'local-candidate', candidateType: local, address: '10.0.0.1', protocol: 'udp' },
  r: { type: 'remote-candidate', candidateType: remote, address: '1.2.3.4', protocol: 'udp' },
});

function setup(getStats: () => Promise<StatsReportLike>, state = 'connected', opts: Partial<ConstructorParameters<typeof StatsMonitor>[0]> = {}) {
  const timers = new ManualTimers();
  const emit = vi.fn();
  let now = 0;
  const mon = new StatsMonitor({ bus: { emit } as never, timers, now: () => now, ...opts });
  const getStatsMock = vi.fn(getStats);
  const port: StatsPort = { getStats: getStatsMock, connectionState: state };
  mon.addPeer('a', port);
  return { timers, emit, mon, port, getStats: getStatsMock, advance: (ms: number) => {
      now += ms;
    } };
}

describe('StatsMonitor path sampler', () => {
  it('emits direct + RTT every 2 s, only on change, with a single timer', async () => {
    const { timers, emit, mon, port } = setup(() => Promise.resolve(report(pathEntries())));
    mon.addPeer('b', port);
    mon.start();
    mon.start();
    expect(timers.intervals.size).toBe(1);
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalledWith('peer.path', { peerId: 'a', path: 'direct', rttMs: 40 });
    expect(emit).toHaveBeenCalledTimes(2);
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('relay on either side is relayed and addresses never leave the monitor', async () => {
    const { timers, emit, mon } = setup(() => Promise.resolve(report(pathEntries('host', 'relay'))));
    mon.start();
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalledWith('peer.path', { peerId: 'a', path: 'relayed', rttMs: 40 });
    expect(JSON.stringify(emit.mock.calls)).not.toMatch(/1\.2\.3\.4|10\.0\.0\.1/);
  });

  it('Firefox shape: candidate-pair selected without transport', async () => {
    const e = pathEntries();
    delete e['t'];
    (e['p'] as Record<string, unknown>)['selected'] = true;
    const { timers, emit, mon } = setup(() => Promise.resolve(report(e)));
    mon.start();
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalledWith('peer.path', { peerId: 'a', path: 'direct', rttMs: 40 });
  });

  it('missing rtt and missing pair give unknown without NaN', async () => {
    const e = pathEntries();
    delete (e['p'] as Record<string, unknown>)['currentRoundTripTime'];
    const { timers, emit, mon } = setup(() => Promise.resolve(report(e)));
    mon.start();
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalledWith('peer.path', { peerId: 'a', path: 'direct' });
  });

  it('does not run the full sampler while the panel is hidden', async () => {
    const { timers, emit, mon } = setup(() => Promise.resolve(report(pathEntries())));
    mon.start();
    expect(timers.intervals.size).toBe(1);
    timers.tick(1000);
    await flush();
    expect(emit).not.toHaveBeenCalledWith('peer.stats', expect.anything());
  });
});

describe('StatsMonitor full sampler', () => {
  const rtp = (inB: number, outB: number, extra: Record<string, unknown> = {}): StatsReportLike =>
    report({
      ...pathEntries(),
      in: { type: 'inbound-rtp', kind: 'video', bytesReceived: inB, packetsLost: 0, packetsReceived: 100, jitter: 0.01, framesPerSecond: 30, frameWidth: 640, frameHeight: 360, codecId: 'c', ...extra },
      out: { type: 'outbound-rtp', kind: 'video', bytesSent: outB, qualityLimitationReason: 'bandwidth' },
      c: { type: 'codec', mimeType: 'video/VP8' },
    });

  it('computes bitrate by delta and tolerates counters that go backwards', async () => {
    let step = 0;
    const reports = [rtp(0, 0), rtp(125_000, 250_000), rtp(1000, 260_000)];
    const { timers, emit, mon, advance } = setup(() => Promise.resolve(reports[step++] as StatsReportLike));
    mon.start();
    mon.setPanelVisible(true);
    mon.setPanelVisible(true);
    expect(timers.intervals.size).toBe(2);
    const stats = (): PeerStats => lastStats(emit);
    advance(1000);
    timers.tick(1000);
    await flush();
    expect(stats().bitrateInKbps).toBeNull();
    advance(1000);
    timers.tick(1000);
    await flush();
    expect(stats()).toMatchObject({ bitrateInKbps: 1000, bitrateOutKbps: 2000, fps: 30, width: 640, height: 360, limitation: 'bandwidth', codec: 'video/VP8', jitterMs: 10, lossPct: null, rttMs: 40 });
    advance(1000);
    timers.tick(1000);
    await flush();
    expect(stats().bitrateInKbps).toBe(0);
    expect(stats().bitrateOutKbps).toBe(80);
  });

  it('reports loss from deltas and leaves unknown values null without remote-inbound-rtp', async () => {
    const reports = [rtp(0, 0), rtp(1000, 1000, { packetsLost: 10, packetsReceived: 190 })];
    let i = 0;
    const { timers, emit, mon, advance } = setup(() => Promise.resolve(reports[i++] as StatsReportLike));
    mon.start();
    mon.setPanelVisible(true);
    for (let k = 0; k < 2; k++) {
      advance(1000);
      timers.tick(1000);
      await flush();
    }
    const s = lastStats(emit);
    expect(s.lossPct).toBe(10);
    const e2 = setup(() => Promise.resolve(report({ x: { type: 'peer-connection' } })));
    e2.mon.start();
    e2.mon.setPanelVisible(true);
    e2.timers.tick(1000);
    await flush();
    const s2 = lastStats(e2.emit);
    expect(s2).toMatchObject({ grade: 'unknown', lossPct: null, rttMs: null, bitrateInKbps: null, codec: null });
    expect(JSON.stringify(s2)).not.toContain('NaN');
  });

  it('hiding the panel stops the full timer; stop/dispose leave no timers and are idempotent', () => {
    const { timers, mon } = setup(() => Promise.resolve(report(pathEntries())));
    mon.start();
    mon.setPanelVisible(true);
    mon.setPanelVisible(false);
    expect(timers.intervals.size).toBe(1);
    mon.setPanelVisible(true);
    mon.stop();
    mon.stop();
    expect(timers.live).toBe(0);
    mon.start();
    mon.dispose();
    mon.dispose();
    mon.start();
    mon.setPanelVisible(true);
    expect(timers.live).toBe(0);
  });
});

describe('StatsMonitor cadence', () => {
  it('panel open: one getStats per second, peer.stats every second, path still updated; closed: path every 2 s only', async () => {
    const open = setup(() => Promise.resolve(report(pathEntries())));
    open.mon.start();
    open.mon.setPanelVisible(true);
    for (let t = 1; t <= 20; t++) {
      open.advance(1000);
      open.timers.tick(1000);
      if (t % 2 === 0) open.timers.tick(2000);
      await flush();
    }
    expect(open.emit.mock.calls.filter((c) => c[0] === 'peer.stats')).toHaveLength(20);
    expect(open.getStats).toHaveBeenCalledTimes(20);
    expect(open.emit).toHaveBeenCalledWith('peer.path', expect.objectContaining({ path: 'direct' }));
    const closed = setup(() => Promise.resolve(report(pathEntries())));
    closed.mon.start();
    for (let t = 1; t <= 20; t++) {
      closed.advance(1000);
      closed.timers.tick(1000);
      if (t % 2 === 0) closed.timers.tick(2000);
      await flush();
    }
    expect(closed.emit.mock.calls.filter((c) => c[0] === 'peer.stats')).toHaveLength(0);
    expect(closed.getStats).toHaveBeenCalledTimes(10);
  });
});

describe('StatsMonitor robustness', () => {
  it('a single rejection is transient: backs off, then resumes', async () => {
    let n = 0;
    const { timers, mon, getStats, emit, advance } = setup(() => (n++ === 0 ? Promise.reject(new Error('x')) : Promise.resolve(report(pathEntries()))));
    mon.start();
    timers.tick(2000);
    await flush();
    timers.tick(2000);
    await flush();
    expect(getStats).toHaveBeenCalledTimes(1);
    advance(2000);
    timers.tick(2000);
    await flush();
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledWith('peer.path', expect.objectContaining({ path: 'direct' }));
  });

  it('backoff grows with consecutive failures up to the cap and resets on success', async () => {
    let ok = false;
    const { timers, mon, getStats, advance } = setup(() => (ok ? Promise.resolve(report(pathEntries())) : Promise.reject(new Error('x'))), 'connected', { maxBackoffMs: 5000 });
    mon.start();
    const times: number[] = [];
    for (let t = 0; t < 30; t++) {
      const before = getStats.mock.calls.length;
      timers.tick(2000);
      await flush();
      if (getStats.mock.calls.length > before) times.push(t * 1000);
      advance(1000);
    }
    expect(times.slice(0, 3)).toEqual([0, 2000, 6000]);
    expect((times.at(-1) ?? 0) - (times.at(-2) ?? 0)).toBeLessThanOrEqual(5000);
    ok = true;
    advance(10_000);
    timers.tick(2000);
    await flush();
    const n = getStats.mock.calls.length;
    timers.tick(2000);
    await flush();
    expect(getStats.mock.calls.length).toBe(n + 1);
  });

  it('an empty first report is transient; events resume with a valid one', async () => {
    let n = 0;
    const { timers, mon, emit, advance } = setup(() => Promise.resolve(n++ === 0 ? report({}) : report(pathEntries())));
    mon.start();
    timers.tick(2000);
    await flush();
    expect(emit).not.toHaveBeenCalled();
    advance(2000);
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalledWith('peer.path', expect.objectContaining({ path: 'direct' }));
  });

  it('closed connection is the only definitive stop', async () => {
    const e = setup(() => Promise.resolve(report(pathEntries())), 'closed');
    e.mon.start();
    e.timers.tick(2000);
    await flush();
    expect(e.getStats).not.toHaveBeenCalled();
    let state = 'connected';
    const port = { getStats: vi.fn(() => Promise.reject(new Error('x'))), get connectionState() { return state; } };
    const f = setup(() => Promise.resolve(report({})));
    f.mon.addPeer('z', port);
    f.mon.start();
    f.timers.tick(2000);
    await flush();
    state = 'closed';
    f.advance(100_000);
    f.timers.tick(2000);
    await flush();
    f.timers.tick(2000);
    await flush();
    expect(port.getStats).toHaveBeenCalledTimes(1);
  });

  it('a synchronous throw is transient', async () => {
    let n = 0;
    const { timers, mon, emit, advance } = setup(() => {
      if (n++ === 0) throw new Error('boom');
      return Promise.resolve(report(pathEntries()));
    });
    mon.start();
    timers.tick(2000);
    await flush();
    advance(2000);
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenCalled();
  });

  it('a throwing bus.emit does not stop sampling nor count as a getStats failure', async () => {
    const emit = vi.fn(() => {
      throw new Error('listener');
    });
    const timers = new ManualTimers();
    const getStats = vi.fn(() => Promise.resolve(report({ ...pathEntries(), ...{ o: { type: 'outbound-rtp', kind: 'video', qualityLimitationReason: 'cpu' } } })));
    const mon = new StatsMonitor({ bus: { emit } as never, timers, now: () => 0 });
    mon.addPeer('a', { getStats, connectionState: 'connected' });
    mon.start();
    timers.tick(2000);
    await flush();
    timers.tick(2000);
    await flush();
    expect(getStats).toHaveBeenCalledTimes(2);
  });

  it('samples while connecting but not while new', async () => {
    const c = setup(() => Promise.resolve(report(pathEntries())), 'connecting');
    c.mon.start();
    c.timers.tick(2000);
    await flush();
    expect(c.getStats).toHaveBeenCalledTimes(1);
    const n = setup(() => Promise.resolve(report(pathEntries())), 'new');
    n.mon.start();
    n.timers.tick(2000);
    await flush();
    expect(n.getStats).not.toHaveBeenCalled();
  });

  it('a hung getStats is never overlapped: one promise for any number of rounds, timeouts back off', async () => {
    let resolveFirst: (r: StatsReportLike) => void = () => undefined;
    let calls = 0;
    const { timers, mon, getStats, emit, advance } = setup(() => {
      calls++;
      return calls === 1 ? new Promise<StatsReportLike>((r) => {
        resolveFirst = r;
      }) : Promise.resolve(report(pathEntries()));
    });
    mon.start();
    for (let i = 0; i < 5; i++) {
      timers.tick(2000);
      advance(5000);
    }
    [...timers.timeouts.values()][0]?.fn();
    await flush();
    for (let i = 0; i < 5; i++) {
      timers.tick(2000);
      advance(5000);
      await flush();
    }
    expect(getStats).toHaveBeenCalledTimes(1);
    resolveFirst(report(pathEntries('relay')));
    await flush();
    expect(emit).not.toHaveBeenCalled();
    advance(60_000);
    timers.tick(2000);
    await flush();
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenCalledTimes(1);
    mon.dispose();
    expect(timers.live).toBe(0);
  });

  it('a peer removed during a round publishes nothing', async () => {
    let res: (r: StatsReportLike) => void = () => undefined;
    const { timers, mon, emit } = setup(() => new Promise<StatsReportLike>((r) => {
      res = r;
    }));
    mon.start();
    timers.tick(2000);
    mon.removePeer('a');
    res(report(pathEntries()));
    await flush();
    expect(emit).not.toHaveBeenCalled();
  });

  it('emits peer.limitation from the light sampler, only on change, with the panel closed', async () => {
    let reason = 'bandwidth';
    const { timers, mon, emit, advance } = setup(() => Promise.resolve(report({ ...pathEntries(), o: { type: 'outbound-rtp', kind: 'video', qualityLimitationReason: reason } })));
    mon.start();
    timers.tick(2000);
    await flush();
    timers.tick(2000);
    await flush();
    expect(emit.mock.calls.filter((c) => c[0] === 'peer.limitation')).toEqual([['peer.limitation', { peerId: 'a', limitation: 'bandwidth' }]]);
    reason = 'none';
    advance(1);
    timers.tick(2000);
    await flush();
    expect(emit).toHaveBeenLastCalledWith('peer.limitation', { peerId: 'a', limitation: 'none' });
  });
});

describe('StatsMonitor hostile input', () => {
  const hostile = [-5, NaN, Infinity, -Infinity, 'x', '12', {}, [], null, undefined, true, 1e308, -0.5, 3];
  const pickH = (i: number): unknown => hostile[i % hostile.length];
  it('every published number is finite and >= 0, or null', async () => {
    for (let seed = 0; seed < 60; seed++) {
      const r = (k: number): unknown => pickH(seed * 7 + k * 3);
      const e = setup(() =>
        Promise.resolve(
          report({
            t: { type: 'transport', selectedCandidatePairId: 'p' },
            p: { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: r(1) },
            l: { type: 'local-candidate', candidateType: 'host' },
            r: { type: 'remote-candidate', candidateType: 'host' },
            i: { type: 'inbound-rtp', kind: 'video', bytesReceived: r(2), packetsLost: r(3), packetsReceived: r(4), jitter: r(5), framesPerSecond: r(6), frameWidth: r(7), frameHeight: r(8), codecId: r(9) },
            o: { type: 'outbound-rtp', kind: 'video', bytesSent: r(10), framesPerSecond: r(11), qualityLimitationReason: r(12) },
            ri: { type: 'remote-inbound-rtp', fractionLost: r(13), roundTripTime: r(14), jitter: r(15) },
          }),
        ),
      );
      e.mon.start();
      e.mon.setPanelVisible(true);
      for (let k = 0; k < 3; k++) {
        e.advance(1000);
        e.timers.tick(1000);
        await flush();
      }
      const check = (v: unknown): void => {
        if (typeof v === 'number') expect(Number.isFinite(v) && v >= 0).toBe(true);
        else if (typeof v === 'object' && v !== null) Object.values(v).forEach(check);
      };
      for (const c of e.emit.mock.calls) check(c[1]);
    }
  });

  it('does not mix camera and screen: one video stream decides fps, resolution and codec', async () => {
    const e = setup(() =>
      Promise.resolve(
        report({
          ...pathEntries(),
          cam: { type: 'inbound-rtp', kind: 'video', bytesReceived: 1, frameWidth: 1280, frameHeight: 720, framesPerSecond: 30, codecId: 'c1' },
          scr: { type: 'inbound-rtp', kind: 'video', bytesReceived: 9, frameWidth: 1920, framesPerSecond: 5, codecId: 'c2' },
          c1: { type: 'codec', mimeType: 'video/VP8' },
          c2: { type: 'codec', mimeType: 'video/H264' },
        }),
      ),
    );
    e.mon.start();
    e.mon.setPanelVisible(true);
    e.timers.tick(1000);
    await flush();
    expect(lastStats(e.emit)).toMatchObject({ fps: 30, width: 1280, height: 720, codec: 'video/VP8' });
  });

  it('negative path RTT is dropped and unknown RTT does not grade', async () => {
    const e = setup(() => Promise.resolve(report({ ...pathEntries(), p: { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: -1 } })));
    e.mon.start();
    e.timers.tick(2000);
    await flush();
    expect(e.emit).toHaveBeenCalledWith('peer.path', { peerId: 'a', path: 'direct' });
    expect(gradeOf({ lossPct: null, rttMs: null, jitterMs: null }, 'good')).toBe('unknown');
  });

  it('resolveThresholds falls back on NaN, negative and fair > poor', () => {
    const d = DEFAULT_QUALITY_THRESHOLDS;
    const t = resolveThresholds({ fair: { lossPct: NaN, rttMs: -1, jitterMs: 500 }, poor: { jitterMs: 100 }, hysteresis: 5 });
    expect(t.fair.lossPct).toBe(d.fair.lossPct);
    expect(t.fair.rttMs).toBe(d.fair.rttMs);
    expect(t.fair.jitterMs).toBe(d.fair.jitterMs);
    expect(t.poor.jitterMs).toBe(d.poor.jitterMs);
    expect(t.hysteresis).toBe(d.hysteresis);
    expect(resolveThresholds({ fair: { lossPct: 1 } }).fair.lossPct).toBe(1);
  });
});

describe('gradeOf', () => {
  const m = (lossPct: number | null, rttMs: number | null = null, jitterMs: number | null = null) => ({ lossPct, rttMs, jitterMs });
  it('grades by thresholds', () => {
    expect(gradeOf(m(0, 20, 5), 'unknown')).toBe('good');
    expect(gradeOf(m(3), 'unknown')).toBe('fair');
    expect(gradeOf(m(0, 500), 'unknown')).toBe('poor');
    expect(gradeOf(m(null), 'unknown')).toBe('unknown');
  });
  it('uses hysteresis when improving', () => {
    expect(gradeOf(m(1.9), 'fair')).toBe('fair');
    expect(gradeOf(m(1.5), 'fair')).toBe('good');
    expect(gradeOf(m(7), 'poor')).toBe('poor');
    expect(gradeOf(m(5), 'poor')).toBe('fair');
  });
  it('thresholds are configurable', () => {
    const t = { ...DEFAULT_QUALITY_THRESHOLDS, fair: { lossPct: 10, rttMs: 1000, jitterMs: 1000 } };
    expect(gradeOf(m(5), 'unknown', t)).toBe('good');
  });
});
