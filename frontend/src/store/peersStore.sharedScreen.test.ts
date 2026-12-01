import { afterEach, describe, expect, it } from 'vitest';

import { peersStore, sharedScreenStream } from './peersStore';
import { peerInfo } from './testing';

const stream = (): MediaStream => ({ id: 'screen-stream' }) as unknown as MediaStream;

afterEach(() => {
  peersStore.getState().reset();
});

describe('sharedScreenStream (D-1: a stream is not a share)', () => {
  it('is undefined while the peer does not share, whatever the pre-negotiated transceiver delivered', () => {
    peersStore.getState().setPeers(peerInfo('me'), [peerInfo('a')]);
    const s = stream();
    peersStore.getState().setPeerStream('a', 'screen', s);
    const peer = peersStore.getState().peers.get('a');
    expect(peer?.streams.screen).toBe(s); // core's reference is kept
    expect(sharedScreenStream(peer)).toBeUndefined();
  });

  it('follows the signalled status: share -> the stream, stop -> nothing, share again -> the same stream', () => {
    peersStore.getState().setPeers(peerInfo('me'), [peerInfo('a')]);
    const s = stream();
    peersStore.getState().setPeerStream('a', 'screen', s);
    peersStore.getState().applyChanges('a', { media: { screen: true } });
    expect(sharedScreenStream(peersStore.getState().peers.get('a'))).toBe(s);
    peersStore.getState().applyChanges('a', { media: { screen: false } });
    expect(sharedScreenStream(peersStore.getState().peers.get('a'))).toBeUndefined();
    peersStore.getState().setPeerStatus('a', { screen: true });
    expect(sharedScreenStream(peersStore.getState().peers.get('a'))).toBe(s);
  });

  it('a share signalled before the stream exists shows nothing until the stream arrives; an unknown peer shows nothing', () => {
    peersStore.getState().setPeers(peerInfo('me'), [peerInfo('a', { media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: true, hand: false, rec: false, privacy: false } })]);
    expect(sharedScreenStream(peersStore.getState().peers.get('a'))).toBeUndefined();
    const s = stream();
    peersStore.getState().setPeerStream('a', 'screen', s);
    expect(sharedScreenStream(peersStore.getState().peers.get('a'))).toBe(s);
    expect(sharedScreenStream(undefined)).toBeUndefined();
    expect(sharedScreenStream(null)).toBeUndefined();
  });
});
