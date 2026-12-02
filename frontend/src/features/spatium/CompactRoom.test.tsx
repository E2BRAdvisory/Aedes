import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { peerInfo } from '../../store/testing';
import { viewStore } from '../../store/viewStore';
import { CompactRoom } from './CompactRoom';
import { fakeStream, installMediaStubs } from './testing';

let stubs: ReturnType<typeof installMediaStubs>;
beforeEach(() => {
  stubs = installMediaStubs();
  peersStore.getState().reset();
  mediaStore.getState().reset();
  viewStore.getState().resetRoom();
  peersStore.getState().setPeers(peerInfo('self', { displayName: 'Me' }), [peerInfo('a', { displayName: 'Ada', joinedAt: 5 })]);
});
afterEach(() => {
  cleanup();
  stubs.restore();
});

describe('CompactRoom (the Document PiP view)', () => {
  it('shows the pictures of the room in a region, with no menu, no audio element and the same streams as the main window', () => {
    const cam = fakeStream('cam-a');
    peersStore.getState().setPeerStream('a', 'cam', cam);
    peersStore.getState().applyChanges('a', { media: { video: true } });
    render(<CompactRoom />);
    const region = screen.getByRole('region', { name: 'Floating room view' });
    expect(region.querySelectorAll('[data-sp-tile]')).toHaveLength(2);
    expect(region.querySelectorAll('[data-variant="compact"]')).toHaveLength(2);
    expect(region.querySelector('[aria-haspopup]')).toBeNull(); // no tile menu button
    expect(screen.queryByRole('button')).toBeNull();
    expect(region.querySelector('audio')).toBeNull();
    expect(region.querySelector('.sp-tile__zoom')).toBeNull();
    expect((region.querySelector('[data-tile-id="a:cam"] video') as HTMLVideoElement).srcObject).toBe(cam);
  });

  it('follows the peers: a screen share adds a tile, a peer that leaves removes its tiles and releases the stream, "hide me" drops the own tile', () => {
    const cam = fakeStream('cam-a');
    peersStore.getState().setPeerStream('a', 'cam', cam);
    render(<CompactRoom />);
    const tiles = (): string[] => [...document.querySelectorAll('[data-sp-tile]')].map((el) => el.getAttribute('data-tile-id') ?? '');
    expect(tiles()).toEqual(['self:cam', 'a:cam']);
    const video = document.querySelector('[data-tile-id="a:cam"] video') as HTMLVideoElement;
    act(() => {
      peersStore.getState().setPeerStream('a', 'screen', fakeStream('scr-a'));
      peersStore.getState().applyChanges('a', { media: { screen: true } });
    });
    expect(tiles()).toEqual(['self:cam', 'a:cam', 'a:screen']);
    act(() => {
      viewStore.getState().setHideSelf(true);
    });
    expect(tiles()).toEqual(['a:cam', 'a:screen']);
    act(() => {
      peersStore.getState().removePeer('a');
    });
    expect(tiles()).toEqual([]);
    expect(video.srcObject).toBeNull();
    expect(cam.stopSpy).not.toHaveBeenCalled(); // the tracks belong to the engine, not to the view
  });
});
