// P5-T09: share commands (chat, tile menu), the tile-menu provider and the availability rule.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setPlayer } from '../../app/services';
import { translateError, t } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import type { TileDescriptor } from '../spatium/layout';
import { playerSharingAvailable, playerTileMenuItems, sharePlayerUrl, shareVideoFromChat } from './commands';
import { shareVideoStore } from './shareState';
import { loadEnglish, mockPlayer, resetPlayerState, seedPeers, toastTexts, type MockedPlayer } from './testing';
import { usePlayerTileMenuItems } from './usePlayerTileMenuItems';

const URL_A = 'https://cdn.example.org/a.mp4';
const tools = { t, translateError };

let api: MockedPlayer;
beforeEach(async () => {
  resetPlayerState();
  await loadEnglish();
  seedPeers('bob');
  api = mockPlayer();
  setPlayer(api);
});
afterEach(() => {
  cleanup();
  setPlayer(null);
  resetPlayerState();
});

describe('sharePlayerUrl', () => {
  it('trims, checks the link and sends it; never rejects', async () => {
    expect(await sharePlayerUrl(`  ${URL_A}  `, 'bob', api)).toEqual({ ok: true });
    expect(api.open).toHaveBeenCalledWith(URL_A, 'bob');
    api.open.mockRejectedValueOnce(new Error('boom'));
    expect(await sharePlayerUrl(URL_A, undefined, api)).toEqual({ ok: false, code: 'client.disconnected' });
  });

  it('an unsafe link answers player.invalid_url without a request', async () => {
    for (const bad of ['', 'http://cdn.example.org/a.mp4', 'https://localhost/a.mp4', 'ftp://x/y', 'https://cdn.example.org/ünï.mp4']) {
      expect(await sharePlayerUrl(bad, undefined, api)).toEqual({ ok: false, code: 'player.invalid_url' });
    }
    expect(api.open).not.toHaveBeenCalled();
  });

  it('uses the registered commands by default', async () => {
    await sharePlayerUrl(URL_A);
    expect(api.open).toHaveBeenCalledTimes(1);
  });
});

describe('shareVideoFromChat', () => {
  it('shares a link with the whole room at once and says so', async () => {
    expect(await shareVideoFromChat(URL_A, tools)).toBe(true);
    expect(api.open).toHaveBeenCalledWith(URL_A, undefined);
    expect(toastTexts()).toEqual(['Video shared with the room']);
  });

  it('an invalid link is the player.invalid_url toast, nothing is sent', async () => {
    expect(await shareVideoFromChat('http://cdn.example.org/a.mp4', tools)).toBe(false);
    expect(api.open).not.toHaveBeenCalled();
    expect(toastTexts()).toEqual(['That link cannot be shared in the player.']);
  });

  it('a refusal from the server is a localised toast', async () => {
    api.open.mockResolvedValue({ ok: false, code: 'rate.limited' });
    expect(await shareVideoFromChat(URL_A, tools)).toBe(false);
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).not.toBe('');
  });

  it('with no link at all the dialog opens so that one can be typed', async () => {
    expect(await shareVideoFromChat(undefined, tools)).toBe(false);
    expect(await shareVideoFromChat('   ', tools)).toBe(false);
    expect(shareVideoStore.getState().request).toEqual({});
    expect(api.open).not.toHaveBeenCalled();
  });

  it('does nothing when the server has the player off', async () => {
    roomStore.setState({ serverInfo: { features: { player: false } } as never });
    expect(playerSharingAvailable()).toBe(false);
    expect(await shareVideoFromChat(URL_A, tools)).toBe(false);
    expect(api.open).not.toHaveBeenCalled();
    expect(toastTexts()).toEqual([]);
  });
});

describe('playerTileMenuItems', () => {
  it('offers "Share a video with {{name}}…" for another participant and opens the dialog preselected on them', () => {
    const items = playerTileMenuItems({ peerId: 'bob', name: 'Bob' }, { t });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'player.share', label: 'Share a video with Bob…' });
    items[0]?.onSelect();
    expect(shareVideoStore.getState().request).toEqual({ targetPeerId: 'bob' });
  });

  it('nothing for the own tile, nothing when the server has the player off', () => {
    expect(playerTileMenuItems({ peerId: 'me', name: 'Me' }, { t })).toEqual([]);
    roomStore.setState({ serverInfo: { features: { player: false } } as never });
    expect(playerTileMenuItems({ peerId: 'bob', name: 'Bob' }, { t })).toEqual([]);
  });
});

describe('usePlayerTileMenuItems', () => {
  const tile = (over: Partial<TileDescriptor>): TileDescriptor => ({ id: 'bob:cam', peerId: 'bob', kind: 'cam', self: false, ...over });

  it('gives the camera tile of another participant one entry, and keeps the array while nothing it depends on changes', () => {
    const { result } = renderHook(() => usePlayerTileMenuItems());
    const first = result.current(tile({}));
    expect(first?.map((i) => i.id)).toEqual(['player.share']);
    expect(result.current(tile({}))).toBe(first);
  });

  it('no entry on the own tile, on a screen tile, or for a participant that is not there', () => {
    const { result } = renderHook(() => usePlayerTileMenuItems());
    expect(result.current(tile({ self: true, peerId: 'me', id: 'me:cam' }))).toBeUndefined();
    expect(result.current(tile({ kind: 'screen', id: 'bob:screen' }))).toBeUndefined();
    expect(result.current(tile({ peerId: 'ghost', id: 'ghost:cam' }))).toBeUndefined();
  });

  it('follows a rename (the label carries the name) and the server switching the player off', () => {
    const { result } = renderHook(() => usePlayerTileMenuItems());
    expect(result.current(tile({}))?.[0]?.label).toBe('Share a video with N-bob…');
    act(() => {
      peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('bob', { displayName: 'Robert' })]);
    });
    expect(result.current(tile({}))?.[0]?.label).toBe('Share a video with Robert…');
    act(() => {
      roomStore.setState({ serverInfo: { features: { player: false } } as never });
    });
    expect(result.current(tile({}))).toBeUndefined();
  });
});
