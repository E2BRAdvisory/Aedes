import { describe, expect, it, vi } from 'vitest';

import { PeerHistory, SampleRing, summarize, type Sample } from './history';

const S = (n: number | null): Sample => ({ inKbps: n, outKbps: n, rttMs: n, lossPct: n, jitterMs: n });

describe('SampleRing', () => {
  it('is bounded and keeps the newest samples in order', () => {
    const r = new SampleRing(3);
    for (let i = 1; i <= 5; i++) r.push(S(i));
    expect(r.size).toBe(3);
    expect(r.toArray().map((s) => s.inKbps)).toEqual([3, 4, 5]);
  });
});

describe('summarize', () => {
  it('ignores unknown values and is null when empty', () => {
    expect(summarize([null, 2, 4, NaN])).toEqual({ min: 2, avg: 3, max: 4 });
    expect(summarize([null])).toBeNull();
  });
});

describe('PeerHistory', () => {
  it('records one sample per new stats identity and drops departed peers and everything on clear', () => {
    const h = new PeerHistory();
    const listener = vi.fn();
    h.subscribe(listener);
    const a1 = {};
    h.ingest([{ peerId: 'a', stats: a1, sample: S(1) }, { peerId: 'b', stats: undefined, sample: null }]);
    h.ingest([{ peerId: 'a', stats: a1, sample: S(1) }, { peerId: 'b', stats: undefined, sample: null }]);
    expect(h.samples('a')).toHaveLength(1);
    h.ingest([{ peerId: 'a', stats: {}, sample: S(2) }]);
    expect(h.samples('a')).toHaveLength(2);
    expect(h.peerCount).toBe(1);
    const before = listener.mock.calls.length;
    h.clear();
    expect(h.peerCount).toBe(0);
    expect(h.samples('a')).toEqual([]);
    expect(listener.mock.calls.length).toBe(before + 1);
    h.clear();
    expect(listener.mock.calls.length).toBe(before + 1);
  });
});

describe('PeerHistory.tick', () => {
  it('repeats the last sample of a peer whose sample was not renewed, and skips fresh or empty ones', () => {
    const h = new PeerHistory();
    const s = {};
    h.ingest([{ peerId: 'a', stats: s, sample: S(1) }, { peerId: 'b', stats: undefined, sample: null }]);
    h.tick();
    expect(h.samples('a')).toHaveLength(1);
    h.tick();
    h.tick();
    expect(h.samples('a')).toHaveLength(3);
    expect(h.samples('b')).toHaveLength(0);
  });
});
