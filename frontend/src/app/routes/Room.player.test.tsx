// P5-T09: the shared player mounted in the room page over the real runtime (panel, share dialog, tile menu, settings card, engine lifetime).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER, roomJoinedPayload } from '../../core/signaling/testing/MockSignalingBus';
import { loadEnglish, stubFramePages, stubMedia } from '../../features/player/testing';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { uiStore } from '../../store/uiStore';
import { bootRig, otherPeer, ROOM, settle, TS, type Rig } from '../roomTesting';
import { clavisService, getPlayer, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
const URL_A = 'https://cdn.example.org/a.mp4';
let rig: Rig;
let stubs: { restore: () => void };
let restoreFrames: () => void;

interface MountOptions {
  /** The player of the snapshot (`room.joined.player`). */
  player?: { url: string; openedBy: string; openedAt: number };
  playerFeature?: boolean;
}

/** Boots the fakes (the server acks the player requests), installs the runtime the page uses and renders the room. */
async function mountRoom(options: MountOptions = {}): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  await r.runtime.dispose();
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'player.open' || frame.type === 'player.close') {
      r.mock.ack(socket, frame.id, true);
      return true;
    }
    if (frame.type === 'room.join' && options.player !== undefined) {
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], player: options.player }), { ackOf: frame.id, roomId: ROOM });
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  r.mock.welcomeOver = { features: { ...(r.mock.welcomeOver.features as Record<string, unknown>), player: options.playerFeature !== false } };
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

const openMore = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
  await user.click(screen.getByTestId('dock-more'));
};

beforeEach(async () => {
  stubs = installMediaStubs();
  restoreFrames = stubFramePages();
  stubMedia();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  await loadEnglish();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  restoreFrames();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

describe('Room: shared player', () => {
  it('a late joiner opens the player that the room.joined snapshot carries', async () => {
    await mountRoom({ player: { url: URL_A, openedBy: OTHER_PEER, openedAt: TS } });
    const region = screen.getByRole('region', { name: 'Shared video' });
    expect(within(region).getByText('Shared by Bo')).toBeTruthy();
    expect(document.querySelector('.ae-room__spatium video[src="' + URL_A + '"]')).not.toBeNull();
  });

  it('a player.open from a peer appears inside the room (Spatium) and player.close removes it', async () => {
    const r = await mountRoom();
    expect(screen.queryByRole('region', { name: 'Shared video' })).toBeNull();
    act(() => {
      r.mock.push(r.mock.socket, 'player.open', { url: URL_A }, { senderId: OTHER_PEER, roomId: ROOM });
    });
    expect(screen.getByRole('main').contains(screen.getByRole('region', { name: 'Shared video' }))).toBe(true);
    act(() => {
      r.mock.push(r.mock.socket, 'player.close', {}, { senderId: OTHER_PEER, roomId: ROOM });
    });
    expect(screen.queryByRole('region', { name: 'Shared video' })).toBeNull();
    expect(document.querySelector('video[src]')).toBeNull(); // the media was released
  });

  it('More > Share a video opens the dialog; the share is a player.open request and the sender sees the player once it is acked', async () => {
    const r = await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await openMore(user);
    await user.click(screen.getByRole('menuitem', { name: 'Share a video' }));
    const dialog = screen.getByRole('dialog', { name: 'Share a video' });
    await user.type(within(dialog).getByLabelText('Video or audio link'), URL_A);
    await user.click(within(dialog).getByRole('button', { name: 'Share' }));
    await act(async () => {
      await settle(20);
    });
    const frames = r.frames('player.open');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload).toEqual({ url: URL_A });
    expect(frames[0]).not.toHaveProperty('targetPeerId');
    expect(screen.queryByRole('dialog', { name: 'Share a video' })).toBeNull();
    expect(screen.getByText('Shared by you')).toBeTruthy();
    // closing for everybody is a request too, and clears the player
    await user.click(screen.getByRole('button', { name: 'Close for everyone' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('player.close')).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Shared video' })).toBeNull();
  });

  it('the tile menu of a camera tile shares with that participant only: the request is addressed to them and no room player opens here', async () => {
    const r = await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const tile = document.querySelector<HTMLElement>(`[data-tile-id="${OTHER_PEER}:cam"]`) as HTMLElement;
    await user.click(within(tile).getByRole('button', { name: /^Actions for/ }));
    await user.click(screen.getByRole('menuitem', { name: 'Share a video with Bo…' }));
    const dialog = screen.getByRole('dialog', { name: 'Share a video' });
    expect(within(dialog).getByRole<HTMLSelectElement>('combobox', { name: 'Share with' }).value).toBe(OTHER_PEER);
    await user.type(within(dialog).getByLabelText('Video or audio link'), `${URL_A}{Enter}`);
    await act(async () => {
      await settle(20);
    });
    const frames = r.frames('player.open');
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ payload: { url: URL_A }, targetPeerId: OTHER_PEER });
    expect(collabStore.getState().player.open).toBe(false);
  });

  it('the settings dialog hosts the share card', async () => {
    await mountRoom();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    act(() => {
      uiStore.getState().open('settings');
    });
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    await user.click(within(dialog).getByRole('tab', { name: 'Shared video' })); // P5-T22: the settings are tabs
    expect(within(dialog).getByRole('region', { name: 'Share a video' })).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
  });

  it('with the player off on the server there is no menu entry and no tile entry', async () => {
    await mountRoom({ playerFeature: false });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await openMore(user);
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeTruthy(); // the menu is open, only this entry is gone
    expect(screen.queryByRole('menuitem', { name: 'Share a video' })).toBeNull();
    await user.keyboard('{Escape}');
    const tile = document.querySelector<HTMLElement>(`[data-tile-id="${OTHER_PEER}:cam"]`) as HTMLElement;
    await user.click(within(tile).getByRole('button', { name: /^Actions for/ }));
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0); // the tile menu is open, only this entry is gone
    expect(screen.queryByRole('menuitem', { name: /^Share a video with/ })).toBeNull();
  });

  it('leaving the room releases the commands, the listeners and the player state', async () => {
    const r = await mountRoom({ player: { url: URL_A, openedBy: OTHER_PEER, openedAt: TS } });
    expect(getPlayer().active).toBe(true);
    cleanup();
    await act(async () => {
      await settle(10);
      await r.runtime.whenExited();
    });
    expect(getPlayer().active).toBe(false);
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline);
    expect(collabStore.getState().player.open).toBe(false);
  });
});
