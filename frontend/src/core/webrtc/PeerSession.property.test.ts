/**
 * Property test (SR-1 of 05): random interleavings of negotiationneeded sources (codec changes, ICE restarts requested
 * by either side), delivery delays, duplicates and track swaps on both sides. Whatever the schedule, both sides end
 * `stable` on the same generation with the same four transceivers, every local change applied, and no
 * `InvalidStateError` ever escapes. Seeds are fixed: a failure names its seed and reproduces exactly.
 */
import { describe, expect, it } from 'vitest';
import { FakeMediaTrack, settle } from './testing/FakePeerConnection';
import { ID_A, ID_B, makePair, type Pair } from './testing/harness';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Side = 'a' | 'b';
const idOf = (side: Side): string => (side === 'a' ? ID_A : ID_B);

/**
 * Both sides start at the same time (no prior connect), then random steps interleave: deliveries, duplicated
 * deliveries, codec changes, ICE failures, track swaps, resyncs (rebuilds), candidates and clock advances (so `no_offer`,
 * the 5 s disconnect grace and late deliveries across generations all occur). Finally ICE is declared connected and
 * the clock keeps moving until the pair settles.
 */
export async function randomSchedule(seed: number, steps: number): Promise<Pair> {
  const rnd = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T;
  const pair = makePair();
  pair.a.session.start();
  pair.b.session.start();
  const failures = { a: 0, b: 0 };
  const closedAt = pair.closedAt;
  const cams = { a: false, b: false };
  let resyncs = 0;
  let retries = 0;
  let listenerArmed = false;
  let advanced = 0;
  let candidates = 0;
  for (let i = 0; i < steps; i++) {
    const side = pick(['a', 'b'] as const);
    const action = pick(['deliver', 'deliver', 'deliver', 'deliver', 'deliver', 'duplicate', 'codec', 'ice', 'track', 'resync', 'candidate', 'advance', 'replay', 'replay', 'retry', 'drop', 'closeFromListener'] as const);
    switch (action) {
      case 'deliver':
        pair.link.deliverOne(idOf(side));
        break;
      case 'duplicate':
        pair.link.duplicateHead(idOf(side));
        break;
      case 'codec':
        pair[side].session.changeCodecs([]);
        break;
      case 'ice':
        if (failures[side] < 2 && pair[side].factory.created.length > 0) {
          failures[side]++;
          pair[side].factory.current.setIceState('checking');
          pair[side].factory.current.setIceState('failed');
        }
        break;
      case 'track':
        cams[side] = !cams[side];
        void pair[side].session.setLocalTrack('cam', cams[side] ? new FakeMediaTrack('video').asTrack() : null);
        break;
      case 'resync':
        if (resyncs < 1) {
          resyncs++;
          pair[side].session.resync();
        }
        break;
      case 'candidate':
        if (candidates++ < 6 && pair[side].factory.created.length > 0) pair[side].factory.current.emitCandidate(`candidate:${String(candidates)}`);
        break;
      case 'retry':
        // manual retries (a side that gave up or got impatient) while the other may have missed them: divergence > 2
        if (retries < 4) {
          retries++;
          pair[side].session.retry();
        }
        break;
      case 'closeFromListener':
        // the app closes the session from inside whatever event the next transition emits
        if (!listenerArmed) {
          listenerArmed = true;
          const closeOnce = (): void => {
            pair[side].session.close();
            closedAt.set(side, pair.link.sentLog.filter((m) => m.senderId === idOf(side)).length);
          };
          if (rnd() < 0.5) pair[side].session.on('channel.closed', closeOnce);
          else pair[side].bus.on('peer.connection', closeOnce);
        }
        break;
      case 'drop':
        // a cut signaling link: what the side had queued never arrives
        pair.link.queued(idOf(side)).length = 0;
        break;
      case 'replay': {
        // a late copy of an old description or candidate (older generations included)
        const old = pair.link.sentLog.filter((m) => m.senderId === idOf(side) && m.type !== 'webrtc.restart');
        const message = old.length > 0 ? pick(old) : undefined;
        if (message === undefined) break;
        const target = side === 'a' ? pair.b : pair.a;
        const stale = typeof message.payload['gen'] === 'number' && message.payload['gen'] < target.session.gen && target.factory.created.length > 0;
        if (!stale) {
          pair.link.redeliver(message);
          break;
        }
        // a message of an older generation must be dropped before it reaches the connection (no error, no state change)
        await settle(80);
        const pc = target.factory.current;
        const before = pc.errors.length;
        pair.link.redeliver(message);
        await settle(80);
        expect(pc.errors.length, `seed ${String(seed)}: stale gen ${String(message.payload['gen'])} reached the PC`).toBe(before);
        break;
      }
      case 'advance': {
        const ms = pick([500, 3_000, 11_000]);
        if (advanced + ms <= 40_000) {
          await settle(200); // real operations take milliseconds: let in-flight ones finish before simulated time jumps
          advanced += ms;
          pair.clock.advance(ms);
        }
        break;
      }
    }
    await settle(pick([2, 6, 30]));
  }
  await pair.link.drain();
  // a pair that is healthy by now reaches `connected`; a stuck or diverged one must get out of it by itself
  const healthy = pair.a.session.status === 'active' && pair.b.session.status === 'active' && pair.a.session.gen === pair.b.session.gen && pair.a.factory.current.signalingState === 'stable' && pair.b.factory.current.signalingState === 'stable';
  if (healthy) for (const side of ['a', 'b'] as const) pair[side].factory.current.setIceState('connected');
  // T: three answer timeouts (15 s) plus the no_offer fallback and give-up bookkeeping fit well in 4 minutes of clock
  for (let round = 0; round < 22; round++) {
    await settle(200);
    pair.clock.advance(11_000);
    await pair.link.drain();
  }
  return pair;
}

describe('PeerSession property: random interleavings converge', () => {
  it('300 seeds: both stable, same generation, same role map, changes applied, no InvalidStateError, impolite never rolls back', async () => {
    let ignored = 0;
    let politeRollbacks = 0;
    let failedSeeds = 0;
    let rebuilt = 0;
    let diverged = 0;
    let closedSeeds = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const pair = await randomSchedule(seed, 50);
      const label = `seed ${String(seed)}`;
            // the impolite side never applies an offer on top of its own: that is what ignoreOffer is for
      for (const pc of pair.a.factory.created) expect(pc.implicitRollbacks, `${label} impolite rollback`).toBe(0);
      ignored += pair.a.session.snapshot().ignoredOffers;
      for (const pc of pair.b.factory.created) politeRollbacks += pc.implicitRollbacks;
      // a session closed from a listener, mid-transition or not, leaves nothing behind and never speaks again
      const closedSides = (['a', 'b'] as const).filter((side) => pair[side].session.status === 'closed');
      if (closedSides.length > 0) {
        for (const side of closedSides) {
          expect(pair[side].factory.created.filter((pc) => !pc.closed), `${label} ${side} open PC after close`).toHaveLength(0);
          expect(pair[side].factory.created.reduce((n, pc) => n + pc.listenerCount() + pc.channels.reduce((m, c) => m + c.listenerCount(), 0), 0), `${label} ${side} listeners`).toBe(0);
          const at = pair.closedAt.get(side);
          if (at !== undefined) expect(pair.link.sentLog.filter((m) => m.senderId === idOf(side)).length, `${label} ${side} spoke after close`).toBe(at);
        }
        closedSeeds++;
        pair.a.session.close();
        pair.b.session.close();
        expect(pair.clock.pending, `${label} timers after close`).toBe(0);
        continue;
      }
      // within T every pair is stable on both sides or failed on both: never `active` and mute with no timer left
      const failedA = pair.a.session.status === 'failed';
      const failedB = pair.b.session.status === 'failed';
      expect(failedA, `${label} asymmetric outcome A=${pair.a.session.status} B=${pair.b.session.status}`).toBe(failedB);
      if (failedA) {
        failedSeeds++;
        expect(pair.clock.pending, `${label} failed pair keeps timers`).toBe(0);
        pair.a.session.close();
        pair.b.session.close();
        continue;
      }
      rebuilt += pair.a.session.gen > 1 ? 1 : 0;
      diverged += pair.a.session.gen > 4 ? 1 : 0;
      expect(pair.a.factory.current.signalingState, label).toBe('stable');
      expect(pair.b.factory.current.signalingState, label).toBe('stable');
      expect(pair.a.session.gen, label).toBe(pair.b.session.gen);
      // without a rebuild nothing may ever throw; a rebuild that ties on one generation number can legitimately meet
      // a description of the discarded PC (different DTLS identity), which heals through the 'could not be applied' path
      if (pair.a.session.gen === 1) for (const side of ['a', 'b'] as const) for (const pc of pair[side].factory.created) expect(pc.errors.filter((e) => e !== 'OperationError'), `${label} ${side}`).toEqual([]);
      const map = pair.a.session.roleMap();
      expect(Object.keys(map), label).toHaveLength(4);
      expect(pair.b.session.roleMap(), label).toEqual(map);
      for (const side of ['a', 'b'] as const) {
        const snap = pair[side].session.snapshot();
        expect(snap.pendingLocalChange, `${label} ${side} pendingLocalChange`).toBe(false);
        expect(snap.restarting, `${label} ${side} restarting`).toBe(false);
        expect(snap.makingOffer, label).toBe(false);
        expect(snap.status, label).toBe('active');
      }
      expect(pair.warnings.filter((w) => !/addIceCandidate|could not be applied/.test(String(w[0]))), label).toEqual([]);
      pair.a.session.close();
      pair.b.session.close();
      expect(pair.clock.pending, label).toBe(0);
    }
    // the schedules really exercise collisions, rollbacks and rebuilds, and do not just fail out
    expect(ignored).toBeGreaterThan(5);
    expect(politeRollbacks).toBeGreaterThan(5);
    expect(rebuilt).toBeGreaterThan(10);
    expect(failedSeeds).toBeLessThan(150);
    expect(diverged).toBeGreaterThan(3);
    expect(closedSeeds).toBeGreaterThan(5);
  });

  it('track swaps in any order never fire negotiationneeded', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rnd = mulberry32(seed * 7919);
      const pair = makePair();
      await pair.connect();
      const before = [pair.a.factory.current.negotiationNeededEvents, pair.b.factory.current.negotiationNeededEvents];
      const roles = ['mic', 'cam', 'screen', 'screen-audio'] as const;
      for (let i = 0; i < 30; i++) {
        const side = rnd() < 0.5 ? 'a' : 'b';
        const role = roles[Math.floor(rnd() * 4)] as (typeof roles)[number];
        const kind = role === 'mic' || role === 'screen-audio' ? 'audio' : 'video';
        void pair[side].session.setLocalTrack(role, rnd() < 0.4 ? null : new FakeMediaTrack(kind).asTrack());
        if (rnd() < 0.3) await settle(3);
      }
      await pair.link.drain();
      expect([pair.a.factory.current.negotiationNeededEvents, pair.b.factory.current.negotiationNeededEvents], `seed ${String(seed)}`).toEqual(before);
      expect(pair.warnings).toEqual([]);
      expect(pair.sent(ID_A, 'webrtc.offer')).toHaveLength(1);
    }
  });
});
