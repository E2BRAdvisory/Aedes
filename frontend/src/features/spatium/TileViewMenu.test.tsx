import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setViewCommands } from '../../app/services';
import { resetI18n } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { settingsStore } from '../../store/settingsStore';
import { peerInfo } from '../../store/testing';
import { viewStore } from '../../store/viewStore';
import { tileIdOf, type TileDescriptor } from './layout';
import type { TileMenuItem } from './TileMenu';
import { composeTileMenuItems, setOwnPrivacy, useTileViewMenuItems } from './TileViewMenu';

const tile = (peerId: string, kind: 'cam' | 'screen' = 'cam'): TileDescriptor => ({ id: tileIdOf(peerId, kind), peerId, kind, self: peerId === 'me' });
const ids = (items: readonly TileMenuItem[] | undefined) => items?.map((i) => i.id);
const byId = (items: readonly TileMenuItem[] | undefined, id: string): TileMenuItem => {
  const found = items?.find((i) => i.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
};

beforeEach(() => {
  peersStore.getState().setPeers(peerInfo('me'), [peerInfo('p1'), peerInfo('p2')]);
  settingsStore.getState().resetAll();
  viewStore.getState().resetRoom();
  setViewCommands(null);
});
afterEach(() => {
  cleanup();
  resetI18n();
  setViewCommands(null);
});

const provider = () => renderHook(() => useTileViewMenuItems());

describe('view menu entries per tile', () => {
  it('offers volume, focus, zoom, fit and view mode on a remote camera, not the own-video controls', () => {
    const { result } = provider();
    expect(ids(result.current(tile('p1')))).toEqual([
      'view.focus',
      'view.zoomIn',
      'view.zoomOut',
      'view.volume',
      'view.fit.cover',
      'view.fit.contain',
      'view.fit.fill',
      'view.mode.auto',
      'view.mode.grid',
      'view.mode.speaker',
      'view.mode.sidebar',
    ]);
  });

  it('offers mirror, privacy blur and hide me (and no volume) on the own camera', () => {
    const { result } = provider();
    const items = ids(result.current(tile('me')));
    expect(items).toEqual(expect.arrayContaining(['view.mirror', 'view.privacy', 'view.hideMe']));
    expect(items).not.toContain('view.volume');
  });

  it('offers the screen + camera layout, and no fit or volume, on a screen tile', () => {
    const { result } = provider();
    const items = result.current(tile('p1', 'screen'));
    expect(ids(items)).toEqual(expect.arrayContaining(['view.screenCamera.separate', 'view.screenCamera.pip', 'view.screenCamera.split']));
    expect(ids(items)?.some((id) => id.startsWith('view.fit') || id === 'view.volume')).toBe(false);
    expect(byId(items, 'view.screenCamera.pip').checked).toBe(true); // default 'overlay'
    byId(items, 'view.screenCamera.split').onSelect();
    expect(settingsStore.getState().screenCameraLayout).toBe('side');
    byId(items, 'view.screenCamera.separate').onSelect();
    expect(settingsStore.getState().screenCameraLayout).toBe('stack');
  });

  it('gives nothing for a peer that is gone', () => {
    const { result } = provider();
    expect(result.current(tile('ghost'))).toBeUndefined();
  });

  it('sets the persisted preferences: mirror, object-fit and participant view', () => {
    const { result } = provider();
    act(() => {
      byId(result.current(tile('me')), 'view.mirror').onSelect();
    });
    expect(settingsStore.getState().mirrorSelfVideo).toBe(false); // default true
    act(() => {
      byId(result.current(tile('p1')), 'view.fit.contain').onSelect();
    });
    expect(settingsStore.getState().videoObjectFit).toBe('contain');
    act(() => {
      byId(result.current(tile('p1')), 'view.mode.speaker').onSelect();
    });
    expect(settingsStore.getState().participantView).toBe('speaker');
    const items = result.current(tile('p1'));
    expect(byId(items, 'view.fit.contain').checked).toBe(true);
    expect(byId(items, 'view.fit.cover').checked).toBe(false);
    expect(byId(items, 'view.mode.speaker').checked).toBe(true);
  });
});

describe('view menu: focus, zoom, volume, hide', () => {
  it('toggles focus with a name that follows the state', () => {
    const { result } = provider();
    const first = byId(result.current(tile('p1')), 'view.focus');
    expect(first.label).toBe('Focus on this tile');
    act(() => {
      first.onSelect();
    });
    expect(viewStore.getState().focusedTile).toBe('p1:cam');
    const again = byId(result.current(tile('p1')), 'view.focus');
    expect(again.label).toBe('Leave focus mode');
    expect(byId(result.current(tile('p2')), 'view.focus').label).toBe('Focus on this tile');
    act(() => {
      again.onSelect();
    });
    expect(viewStore.getState().focusedTile).toBeNull();
  });

  it('zooms in and out in steps, with the buttons disabled at the limits', () => {
    const { result } = provider();
    expect(byId(result.current(tile('p1')), 'view.zoomOut').disabled).toBe(true);
    act(() => {
      byId(result.current(tile('p1')), 'view.zoomIn').onSelect();
    });
    expect(viewStore.getState().zoom['p1:cam']).toBe(1.25);
    expect(byId(result.current(tile('p1')), 'view.zoomOut').disabled).toBe(false);
    act(() => {
      for (let i = 0; i < 20; i++) byId(result.current(tile('p1')), 'view.zoomIn').onSelect();
    });
    expect(viewStore.getState().zoom['p1:cam']).toBe(6);
    expect(byId(result.current(tile('p1')), 'view.zoomIn').disabled).toBe(true);
    act(() => {
      for (let i = 0; i < 20; i++) byId(result.current(tile('p1')), 'view.zoomOut').onSelect();
    });
    expect(viewStore.getState().zoom['p1:cam']).toBeUndefined();
  });

  it('sets the remote volume of that peer only, through the store the audio element reads', () => {
    const { result } = provider();
    const volume = byId(result.current(tile('p1')), 'view.volume');
    expect(volume.slider?.value).toBe(100);
    act(() => {
      volume.slider?.onValueChange(35);
    });
    expect(peersStore.getState().peers.get('p1')?.localVolume).toBe(0.35);
    expect(peersStore.getState().peers.get('p2')?.localVolume).toBe(1);
    const next = byId(result.current(tile('p1')), 'view.volume');
    expect(next.slider?.value).toBe(35);
    expect(next.slider?.valueText(35)).toBe('35 percent');
  });

  it('hides the own tile', () => {
    const { result } = provider();
    act(() => {
      byId(result.current(tile('me')), 'view.hideMe').onSelect();
    });
    expect(viewStore.getState().hideSelf).toBe(true);
  });

  it('keeps the array identity per tile until its own state changes', () => {
    const { result } = provider();
    const a = result.current(tile('p1'));
    const b = result.current(tile('p2'));
    expect(result.current(tile('p1'))).toBe(a);
    act(() => {
      peersStore.getState().setLocalVolume('p2', 0.5);
    });
    expect(result.current(tile('p1'))).toBe(a);
    expect(result.current(tile('p2'))).not.toBe(b);
  });
});

describe('privacy blur of the own tile', () => {
  it('shows the blur at once and publishes peer.status{privacy}', () => {
    const setPrivacy = vi.fn(() => Promise.resolve());
    setViewCommands({ setPrivacy });
    const { result } = provider();
    act(() => {
      byId(result.current(tile('me')), 'view.privacy').onSelect();
    });
    expect(peersStore.getState().self?.status.privacy).toBe(true);
    expect(setPrivacy).toHaveBeenCalledWith(true);
    expect(byId(result.current(tile('me')), 'view.privacy').checked).toBe(true);
    act(() => {
      byId(result.current(tile('me')), 'view.privacy').onSelect();
    });
    expect(setPrivacy).toHaveBeenLastCalledWith(false);
    expect(peersStore.getState().self?.status.privacy).toBe(false);
  });

  it('restores the previous value when the publish fails, so the UI never claims a blur the others do not see', async () => {
    setViewCommands({ setPrivacy: () => Promise.reject(new Error('offline')) });
    setOwnPrivacy(true);
    expect(peersStore.getState().self?.status.privacy).toBe(true);
    await vi.waitFor(() => {
      expect(peersStore.getState().self?.status.privacy).toBe(false);
    });
  });

  it('works inertly without the wiring and does nothing without a self peer', () => {
    setOwnPrivacy(true);
    expect(peersStore.getState().self?.status.privacy).toBe(true);
    peersStore.getState().reset();
    expect(() => {
      setOwnPrivacy(false);
    }).not.toThrow();
  });
});

describe('composeTileMenuItems', () => {
  const item = (id: string): TileMenuItem => ({ id, label: id, onSelect: () => undefined });
  const t = tile('p1');

  it('concatenates the sources in order with a separator at each seam, and returns nothing when all are empty', () => {
    const a = [item('a1'), item('a2')];
    const b = [item('b1')];
    const merged = composeTileMenuItems(() => a, () => b, () => undefined)(t);
    expect(ids(merged)).toEqual(['a1', 'a2', 'b1']);
    expect(merged?.map((i) => i.separatorBefore === true)).toEqual([false, false, true]);
    expect(composeTileMenuItems(() => undefined, () => [])(t)).toBeUndefined();
    expect(composeTileMenuItems()(t)).toBeUndefined();
  });

  it('keeps identity while the parts keep theirs, and returns a lone part untouched', () => {
    const a = [item('a1')];
    const b = [item('b1')];
    const compose = composeTileMenuItems(() => a, () => b);
    expect(compose(t)).toBe(compose(t));
    expect(composeTileMenuItems(() => a)(t)).toBe(a);
    let current = b;
    const dynamic = composeTileMenuItems(() => a, () => current);
    const first = dynamic(t);
    current = [item('b2')];
    expect(dynamic(t)).not.toBe(first);
  });
});
