// P5-T22: the tabbed settings dialog mounted in the room page over the real runtime (tabs by role, the Room tab's requests on the wire,
// the lock dialog over the settings, the profile rename, the quality of the live camera).
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SELF_PEER, roomJoinedPayload } from '../../core/signaling/testing/MockSignalingBus';
import { loadEnglish, stubFramePages, stubMedia } from '../../features/player/testing';
import { settingsTabStore } from '../../features/settings';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetI18n } from '../../i18n';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { DEFAULT_SETTINGS, settingsStore } from '../../store/settingsStore';
import { uiStore } from '../../store/uiStore';
import { bootRig, otherPeer, ROOM, settle, TS, type Rig } from '../roomTesting';
import { clavisService, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
let rig: Rig;
let stubs: { restore: () => void };
let restoreFrames: () => void;

const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };

/** Boots the fakes (the server acks what these tests ask), installs the runtime the page uses and renders the room as `role`. */
async function mountRoom(role: 'guest' | 'host'): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  await r.runtime.dispose();
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join') {
      const self = { peerId: SELF_PEER, displayName: 'Ada', role, media, joinedAt: TS, connection: 'online', authenticated: false, nameVerified: false };
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], self }), { ackOf: frame.id, roomId: ROOM });
      return true;
    }
    if (frame.type === 'peer.rename' || frame.type === 'room.joinlock.set' || frame.type === 'room.lock' || frame.type === 'moderation.noise_suppression' || frame.type === 'lobby.set') {
      r.mock.ack(socket, frame.id, true, frame.type === 'moderation.noise_suppression' ? { affected: [] } : undefined);
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

const openSettingsFromMore = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  await user.click(screen.getByTestId('dock-more'));
  await user.click(screen.getByRole('menuitem', { name: 'Settings' }));
  return screen.getByRole('dialog', { name: 'Settings' });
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
  settingsStore.setState({ ...DEFAULT_SETTINGS, devices: { ...DEFAULT_SETTINGS.devices }, disabledShortcuts: [] });
  settingsTabStore.setState({ tab: 'video' });
  await loadEnglish();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  restoreFrames();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  settingsStore.setState({ ...DEFAULT_SETTINGS, devices: { ...DEFAULT_SETTINGS.devices }, disabledShortcuts: [] });
  resetI18n();
  vi.useRealTimers();
});

describe('Room: settings dialog', () => {
  it('a guest opens it from the More menu with every tab but Room; Escape closes it', async () => {
    await mountRoom('guest');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openSettingsFromMore(user);
    const tabs = within(dialog).getAllByRole('tab').map((t) => t.textContent);
    expect(tabs).toContain('Video');
    expect(tabs).toContain('About');
    expect(tabs).not.toContain('Room');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    expect(uiStore.getState().panels).not.toContain('settings');
  });

  it('the o shortcut (Options) opens it too', async () => {
    await mountRoom('guest');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.keyboard('o');
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
  });

  it('a host has the Room tab: the join lock goes out as room.joinlock.set and the switch follows room.updated', async () => {
    const r = await mountRoom('host');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openSettingsFromMore(user);
    await user.click(within(dialog).getByRole('tab', { name: 'Room' }));
    await user.click(within(dialog).getByRole('switch', { name: 'Lock joining' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('room.joinlock.set')[0]?.payload).toEqual({ enabled: true });
    expect(within(dialog).getByRole('switch', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('false');
    act(() => {
      r.mock.push(r.mock.socket, 'room.updated', { joinLocked: true }, { roomId: ROOM });
    });
    expect(within(dialog).getByRole('switch', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('true');
  });

  it('noise suppression for everyone and the lobby go out as the protocol requests', async () => {
    const r = await mountRoom('host');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openSettingsFromMore(user);
    await user.click(within(dialog).getByRole('tab', { name: 'Room' }));
    await user.click(within(dialog).getByRole('button', { name: 'Turn on for everyone' }));
    await user.click(within(dialog).getByRole('switch', { name: 'Lobby' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('moderation.noise_suppression')[0]?.payload).toEqual({ enabled: true });
    expect(r.frames('lobby.set')[0]?.payload).toEqual({ enabled: true });
  });

  it('the lock dialog opens over the settings; Escape closes the lock dialog only', async () => {
    await mountRoom('host');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openSettingsFromMore(user);
    await user.click(within(dialog).getByRole('tab', { name: 'Room' }));
    await user.click(within(dialog).getByRole('button', { name: 'Lock room…' }));
    expect(screen.getAllByRole('dialog').length).toBe(2);
    await user.keyboard('{Escape}');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
  });

  it('the profile rename goes out as peer.rename and is remembered once the server accepts it', async () => {
    const r = await mountRoom('guest');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openSettingsFromMore(user);
    await user.click(within(dialog).getByRole('tab', { name: 'Profile' }));
    const field = within(dialog).getByLabelText('Your name');
    await user.clear(field);
    await user.type(field, 'Ada L');
    await user.click(within(dialog).getByRole('button', { name: 'Save profile' }));
    await act(async () => {
      await settle(20);
    });
    expect(r.frames('peer.rename')[0]?.payload).toEqual({ displayName: 'Ada L' });
    await waitFor(() => {
      expect(settingsStore.getState().displayName).toBe('Ada L');
    });
  });

  it('a quality chosen with the camera on re-constrains the live track and opens no new capture', async () => {
    const r = await mountRoom('guest');
    await act(async () => {
      await r.runtime.prejoinMedia.startCam();
      await settle(20);
    });
    const captures = r.devices.calls.length;
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const dialog = await openSettingsFromMore(user);
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Resolution' }), 'fhd');
    await act(async () => {
      await settle(20);
    });
    const track = r.devices.tracks.find((t) => t.kind === 'video');
    expect(track?.applied.at(-1)).toMatchObject({ width: { ideal: 1920 }, height: { ideal: 1080 } });
    expect(r.devices.calls.length).toBe(captures);
  });

  it('leaving the room closes the dialog with the page (nothing of it survives the exit)', async () => {
    const r = await mountRoom('guest');
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await openSettingsFromMore(user);
    cleanup();
    await r.runtime.dispose();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
