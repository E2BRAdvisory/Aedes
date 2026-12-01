import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGeo } from '../../app/services';
import { resetI18n } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { roomStore, type ServerInfo } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { installErrorTexts, other, resetModerationState, seedRoom } from '../moderation/testing';
import type { TileDescriptor } from '../spatium/layout';
import { useGeoTileMenuItems } from './GeoRequest';
import { installFakeGeo, type FakeGeo } from './testing';

const cam = (peerId: string, self = false): TileDescriptor => ({ id: `${peerId}:cam`, peerId, kind: 'cam', self });
const screenTile: TileDescriptor = { id: 'bo:screen', peerId: 'bo', kind: 'screen', self: false };
const withGeo = (geo: boolean): void => {
  roomStore.setState({ serverInfo: { features: { geo } } as unknown as ServerInfo });
};

let geo: FakeGeo;
beforeEach(() => {
  resetModerationState();
  uiStore.setState({ toasts: [] });
  geo = installFakeGeo();
  withGeo(true);
});
afterEach(() => {
  cleanup();
  setGeo(null);
  resetI18n();
  roomStore.setState({ serverInfo: null });
});

describe('the tile menu entry of the presenter', () => {
  it('a presenter or host has it on the camera tile of another participant', () => {
    for (const role of ['presenter', 'host'] as const) {
      seedRoom(role, [other('bo', 'guest')]);
      const { result, unmount } = renderHook(() => useGeoTileMenuItems());
      expect(result.current(cam('bo'))?.map((i) => [i.id, i.label, i.disabled])).toEqual([['geo.request', 'Request location', false]]);
      unmount();
    }
  });

  it('a guest never has it', () => {
    seedRoom('guest', [other('bo', 'presenter')]);
    const { result } = renderHook(() => useGeoTileMenuItems());
    expect(result.current(cam('bo'))).toBeUndefined();
  });

  it('not on one\'s own tile, not on a screen tile, not for a participant who is gone, not while the server has geolocation off or the welcome is unknown', () => {
    seedRoom('presenter', [other('bo', 'guest')]);
    const { result, rerender } = renderHook(() => useGeoTileMenuItems());
    expect(result.current(cam('me', true))).toBeUndefined();
    expect(result.current(screenTile)).toBeUndefined();
    expect(result.current(cam('gone'))).toBeUndefined();
    act(() => {
      withGeo(false);
    });
    rerender();
    expect(result.current(cam('bo'))).toBeUndefined();
    act(() => {
      roomStore.setState({ serverInfo: null });
    });
    rerender();
    expect(result.current(cam('bo'))).toBeUndefined();
  });

  it('follows the role: a presenter who is demoted loses the entry at once', () => {
    seedRoom('presenter', [other('bo', 'guest')]);
    const { result } = renderHook(() => useGeoTileMenuItems());
    expect(result.current(cam('bo'))).toBeDefined();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(result.current(cam('bo'))).toBeUndefined();
  });

  it('selecting it asks that participant; a refusal is a toast with the error text', async () => {
    await installErrorTexts({ 'error.rate.limited': 'Too many requests. Slow down and try again.' });
    seedRoom('presenter', [other('bo', 'guest')]);
    geo.request.mockResolvedValueOnce({ ok: false, code: 'rate.limited' });
    const { result } = renderHook(() => useGeoTileMenuItems());
    act(() => {
      result.current(cam('bo'))?.[0]?.onSelect();
    });
    expect(geo.request).toHaveBeenCalledExactlyOnceWith('bo');
    await vi.waitFor(() => {
      expect(uiStore.getState().toasts.map((t) => t.message)).toEqual(['Too many requests. Slow down and try again.']);
    });
  });

  it('an accepted request needs no toast (the card is the feedback)', async () => {
    seedRoom('presenter', [other('bo', 'guest')]);
    const { result } = renderHook(() => useGeoTileMenuItems());
    act(() => {
      result.current(cam('bo'))?.[0]?.onSelect();
    });
    await Promise.resolve();
    expect(uiStore.getState().toasts).toEqual([]);
  });

  it('while a request to that participant waits the entry is disabled and says so; other participants keep theirs', () => {
    seedRoom('presenter', [other('bo', 'guest'), other('cy', 'guest')]);
    const { result } = renderHook(() => useGeoTileMenuItems());
    const before = result.current;
    geo.set({ incoming: [], outgoing: [{ requestId: 'r1', targetId: 'bo', targetName: 'Bo', status: 'waiting' }] });
    expect(result.current).not.toBe(before); // a new provider: the grid asks again
    expect(result.current(cam('bo'))?.map((i) => [i.label, i.disabled])).toEqual([['Location requested', true]]);
    expect(result.current(cam('cy'))?.map((i) => [i.label, i.disabled])).toEqual([['Request location', false]]);
    geo.set({ incoming: [], outgoing: [{ requestId: 'r1', targetId: 'bo', targetName: 'Bo', status: 'denied' }] });
    expect(result.current(cam('bo'))?.[0]?.disabled).toBe(false); // answered: it can be asked again
  });

  it('keeps the identity of the provider and of the arrays while nothing changes', () => {
    seedRoom('presenter', [other('bo', 'guest')]);
    const { result, rerender } = renderHook(() => useGeoTileMenuItems());
    const provider = result.current;
    const items = provider(cam('bo'));
    rerender();
    expect(result.current).toBe(provider);
    expect(result.current(cam('bo'))).toBe(items);
  });

  it('has nothing to offer while there is no engine (outside a room)', () => {
    seedRoom('presenter', [other('bo', 'guest')]);
    setGeo(null);
    const { result } = renderHook(() => useGeoTileMenuItems());
    expect(result.current(cam('bo'))).toBeUndefined();
    expect(peersStore.getState().peers.has('bo')).toBe(true);
  });
});
