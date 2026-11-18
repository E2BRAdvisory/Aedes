import { afterEach, describe, expect, it } from 'vitest';
import { createEventBus } from '../core/events/EventBus';
import { bindStores } from './bindings';
import { peersStore } from './peersStore';

describe('peer.stats binding', () => {
  afterEach(() => {
    peersStore.getState().reset();
  });
  it('stores the sample on a known peer and ignores an unknown one', () => {
    const bus = createEventBus();
    const unbind = bindStores(bus);
    peersStore.getState().upsertPeer({
      peerId: 'p1', displayName: 'P', role: 'guest', authenticated: false, nameVerified: false, joinedAt: 0, connection: 'connected',
      media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false },
    } as never);
    const stats = { grade: 'good', bitrateInKbps: 1, bitrateOutKbps: 2, lossPct: 0, jitterMs: 1, fps: 30, width: 1, height: 1, limitation: 'none', codec: null, rttMs: 5 } as const;
    bus.emit('peer.stats', { peerId: 'p1', stats });
    bus.emit('peer.stats', { peerId: 'ghost', stats });
    expect(peersStore.getState().peers.get('p1')?.stats).toEqual(stats);
    expect(peersStore.getState().peers.has('ghost')).toBe(false);
    const before = peersStore.getState().peers;
    bus.emit('peer.stats', { peerId: 'p1', stats: { ...stats } });
    expect(peersStore.getState().peers).toBe(before);
    bus.emit('peer.stats', { peerId: 'p1', stats: { ...stats, fps: 15 } });
    expect(peersStore.getState().peers).not.toBe(before);
    unbind();
  });
});
