import { beforeEach, describe, expect, it } from 'vitest';

import { peersStore } from './peersStore';
import { peerInfo } from './testing';

describe('peersStore.setSpeaking', () => {
  beforeEach(() => {
    peersStore.getState().reset();
    peersStore.getState().setPeers(peerInfo('self'), [peerInfo('a')]);
  });

  it('updates the local peer (self), not only the remote map', () => {
    const peersBefore = peersStore.getState().peers;
    peersStore.getState().setSpeaking('self', true, 0.4);
    expect(peersStore.getState().self).toMatchObject({ speaking: true, volumeLevel: 0.4 });
    expect(peersStore.getState().peers).toBe(peersBefore);
  });

  it('still updates remote peers, clamps the level and ignores unknown peers', () => {
    peersStore.getState().setSpeaking('a', true, 7);
    expect(peersStore.getState().peers.get('a')).toMatchObject({ speaking: true, volumeLevel: 1 });
    const state = peersStore.getState();
    peersStore.getState().setSpeaking('ghost', true, 0.5);
    expect(peersStore.getState().peers).toBe(state.peers);
    expect(peersStore.getState().self?.speaking).toBe(false);
  });
});
