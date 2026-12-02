import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setMediaTools } from '../../app/services';
import { gateTileMenu } from '../../app/features';
import { resetI18n } from '../../i18n';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { peerInfo } from '../../store/testing';
import type { TileDescriptor } from './layout';
import { composeTileMenuItems } from './TileViewMenu';
import { useTileMediaMenuItems } from './TileMediaMenu';
import { fakeMediaTools, fakeStream } from './testing';

const cam = (peerId: string, self = false): TileDescriptor => ({ id: `${peerId}:cam`, peerId, kind: 'cam', self });
const screenTile = (peerId: string): TileDescriptor => ({ id: `${peerId}:screen`, peerId, kind: 'screen', self: false });

beforeEach(() => {
  setMediaTools(fakeMediaTools());
  peersStore.getState().reset();
  mediaStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('self'), [peerInfo('a', { joinedAt: 5 }), peerInfo('b', { joinedAt: 6 })]);
});
afterEach(() => {
  cleanup();
  setMediaTools(null);
  resetI18n();
});

describe('useTileMediaMenuItems', () => {
  it('offers snapshot, full screen and picture-in-picture on the tiles that show a picture', () => {
    peersStore.getState().setPeerStream('a', 'cam', fakeStream('cam-a'));
    peersStore.getState().applyChanges('a', { media: { video: true } });
    const { result } = renderHook(() => useTileMediaMenuItems());
    expect(result.current(cam('a'))?.map((item) => item.id)).toEqual(['snapshot:a:cam', 'fullscreen:a:cam', 'pip:a:cam']);
    expect(result.current(cam('a'))?.map((item) => item.label)).toEqual(['Save snapshot (PNG)', 'Full screen', 'Picture-in-picture']);
    // a camera that is off has an avatar, nothing to capture; a shared screen always has a picture
    expect(result.current(cam('b'))).toBeUndefined();
    expect(result.current(screenTile('b'))).toHaveLength(3);
  });

  it('follows the own camera and the remote camera switching on and off, and keeps the array of a tile while nothing changes', () => {
    const { result } = renderHook(() => useTileMediaMenuItems());
    expect(result.current(cam('self', true))).toBeUndefined();
    act(() => {
      mediaStore.getState().setLocalTrack('cam', fakeStream('mine'), true);
    });
    const first = result.current(cam('self', true));
    expect(first).toHaveLength(3);
    expect(result.current(cam('self', true))).toBe(first);
    act(() => {
      mediaStore.getState().setLocalTrack('cam', null, false);
    });
    expect(result.current(cam('self', true))).toBeUndefined();
    act(() => {
      peersStore.getState().setPeerStream('b', 'cam', fakeStream('cam-b'));
      peersStore.getState().applyChanges('b', { media: { video: true } });
    });
    expect(result.current(cam('b'))).toHaveLength(3);
    act(() => {
      peersStore.getState().applyChanges('b', { media: { video: false } });
    });
    expect(result.current(cam('b'))).toBeUndefined();
  });

  it('composes after the view entries with a separator and the button flags remove each entry on its own', () => {
    const { result } = renderHook(() => useTileMediaMenuItems());
    const view = (): readonly { id: string; label: string; onSelect: () => void }[] => [{ id: 'view.focus', label: 'Focus', onSelect: () => undefined }];
    const compose = composeTileMenuItems(view, result.current);
    const items = compose(screenTile('a')) ?? [];
    expect(items.map((item) => item.id)).toEqual(['view.focus', 'snapshot:a:screen', 'fullscreen:a:screen', 'pip:a:screen']);
    expect(items[1]?.separatorBefore).toBe(true);
    const gated = gateTileMenu(compose, { local: { snapshot: false }, main: { pip: false } });
    expect((gated(screenTile('a')) ?? []).map((item) => item.id)).toEqual(['view.focus', 'fullscreen:a:screen']);
    const all = gateTileMenu(composeTileMenuItems(result.current), { local: { snapshot: false }, main: { pip: false, fullscreen: false } });
    expect(all(screenTile('a'))).toBeUndefined(); // no empty menu is left
  });
});
