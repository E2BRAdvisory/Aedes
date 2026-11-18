import { describe, expect, it } from 'vitest';

import { deriveIceStatus, medianRtt, type PairInput } from './iceModel';

const pair = (peerId: string, over: Partial<PairInput> = {}): PairInput => ({ peerId, ice: 'connected', failed: false, path: 'direct', rttMs: 20, ...over });

describe('medianRtt', () => {
  it.each([
    [[], null],
    [[null, undefined], null],
    [[Number.NaN, Infinity, -5], null],
    [[30], 30],
    [[10, null, 30, 20], 20],
    [[10, 21], 16],
    [[5, 100, 7], 7],
  ] as const)('%j -> %j', (values, want) => {
    expect(medianRtt(values)).toBe(want);
  });
});

describe('deriveIceStatus', () => {
  const cases: { name: string; pairs: PairInput[]; joined?: boolean; kind: string; rttMs?: number | null; relayed?: number; connected?: number; failed?: string[] }[] = [
    { name: 'alone in the room (N = 0)', pairs: [], kind: 'alone' },
    { name: 'only closed pairs count as nobody', pairs: [pair('a', { ice: 'closed' })], kind: 'alone' },
    { name: 'room not joined yet', pairs: [], joined: false, kind: 'connecting' },
    { name: 'all direct: median RTT', pairs: [pair('a', { rttMs: 10 }), pair('b', { rttMs: 30 }), pair('c', { rttMs: 20 })], kind: 'direct', rttMs: 20, connected: 3 },
    { name: 'direct with missing RTT values', pairs: [pair('a', { rttMs: null }), pair('b', { rttMs: 40 })], kind: 'direct', rttMs: 40 },
    { name: 'direct without any RTT', pairs: [pair('a', { rttMs: null })], kind: 'direct', rttMs: null },
    { name: 'completed counts as connected', pairs: [pair('a', { ice: 'completed' })], kind: 'direct', rttMs: 20 },
    { name: 'k of N relayed', pairs: [pair('a'), pair('b', { path: 'relayed' }), pair('c', { path: 'relayed' })], kind: 'relayed', relayed: 2, connected: 3 },
    { name: 'a pair still negotiating does not change a healthy label', pairs: [pair('a'), pair('b', { ice: 'checking', path: 'unknown' })], kind: 'direct', rttMs: 20, connected: 1 },
    { name: 'nobody connected yet', pairs: [pair('a', { ice: 'checking', path: 'unknown' })], kind: 'connecting' },
    { name: 'disconnected is not connected', pairs: [pair('a', { ice: 'disconnected' })], kind: 'reconnecting' },
    { name: 'a connected pair whose path is unknown does not degrade direct pairs', pairs: [pair('a', { rttMs: 10 }), pair('b', { path: 'unknown' })], kind: 'direct', rttMs: 10, connected: 1 },
    { name: 'a connected pair whose path is unknown does not degrade a relayed state (k/N counts known pairs)', pairs: [pair('a', { path: 'relayed' }), pair('b', { path: 'unknown' }), pair('c')], kind: 'relayed', relayed: 1, connected: 2 },
    { name: 'only disconnected pairs: reconnecting (neutral)', pairs: [pair('a', { ice: 'disconnected' }), pair('b', { ice: 'checking', path: 'unknown' })], kind: 'reconnecting' },
    { name: 'disconnected next to a healthy pair does not change the label', pairs: [pair('a'), pair('b', { ice: 'disconnected' })], kind: 'direct', connected: 1 },
    { name: 'connected with unknown path waits', pairs: [pair('a', { path: 'unknown' })], kind: 'connecting' },
    { name: 'failed flag outranks relayed and direct', pairs: [pair('a'), pair('b', { path: 'relayed' }), pair('c', { failed: true, ice: 'failed' })], kind: 'failed', failed: ['c'] },
    { name: 'ICE failed without the flag still fails', pairs: [pair('a', { ice: 'failed' })], kind: 'failed', failed: ['a'] },
    { name: 'not joined hides stale failures', pairs: [pair('a', { ice: 'failed' })], joined: false, kind: 'connecting', failed: [] },
  ];
  it.each(cases)('$name', (c) => {
    const m = deriveIceStatus(c.pairs, c.joined ?? true);
    expect(m.kind).toBe(c.kind);
    if (c.rttMs !== undefined) expect(m.rttMs).toBe(c.rttMs);
    if (c.relayed !== undefined) expect(m.relayed).toBe(c.relayed);
    if (c.connected !== undefined) expect(m.connected).toBe(c.connected);
    if (c.failed !== undefined) expect(m.failedPeerIds).toEqual(c.failed);
  });
});
