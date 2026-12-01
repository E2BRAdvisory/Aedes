// P5-T24: room background, themes and button flags mounted in the room page over the real runtime.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER, SELF_PEER, roomJoinedPayload } from '../../core/signaling/testing/MockSignalingBus';
import { resetI18n } from '../../i18n';
import { fakeRoomBackground, type FakeRoomBackground } from '../../features/settings/roomBackgroundTesting';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { settingsStore } from '../../store/settingsStore';
import { uiStore } from '../../store/uiStore';
import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../features';
import { TS, bootRig, otherPeer, settle, ROOM, type Rig } from '../roomTesting';
import { clavisService, installRoomRuntime, setRoomBackground, uninstallRoomRuntime } from '../services';
import { themesStore, EMPTY_CATALOG } from '../themes';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };

let rig: Rig;
let stubs: { restore: () => void };
let fake: FakeRoomBackground;

async function mountRoom(role: 'guest' | 'presenter' | 'host' = 'guest'): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join') {
      const self = { peerId: SELF_PEER, displayName: 'Ada', role, media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false }, joinedAt: TS, connection: 'online', authenticated: false, nameVerified: false };
      r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], self }), { ackOf: frame.id, roomId: ROOM });
      return true;
    }
    return base?.(socket, frame) ?? false;
  };
  await r.runtime.dispose();
  const installed = installRoomRuntime(r.env);
  rig = { ...r, runtime: installed, baseline: installed.bus.listenerCount() };
  render(<Room request={request} />);
  await act(async () => {
    await settle(100);
  });
  return rig;
}

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  uiStore.setState({ toasts: [], panels: [] });
  settingsStore.getState().resetAll();
  buttonFlagsStore.setState({ status: 'ready', flags: NO_BUTTON_FLAGS });
  themesStore.setState({ status: 'ready', catalog: EMPTY_CATALOG });
  fake = fakeRoomBackground();
  setRoomBackground(fake.api);
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  setRoomBackground(null);
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

const user = (): ReturnType<typeof userEvent.setup> => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
const camTile = (): HTMLElement => document.querySelector<HTMLElement>(`[data-tile-id="${OTHER_PEER}:cam"]`) as HTMLElement;
const settleUi = async (): Promise<void> => {
  await act(async () => {
    await settle(30);
  });
};

describe('Room: the background', () => {
  it('has no wallpaper until a picture is chosen', async () => {
    await mountRoom();
    expect(document.querySelector('[data-testid="room-background"]')).toBeNull();
  });

  it('puts the wallpaper at the back of the room element, behind every zone', async () => {
    settingsStore.getState().set('roomBackgroundImage', 'preset-ardesia');
    await mountRoom();
    await settleUi();
    const room = document.querySelector('.ae-room') as HTMLElement;
    const bg = room.querySelector('[data-testid="room-background"]');
    expect(bg).not.toBeNull();
    expect(room.firstElementChild).toBe(bg);
    expect(bg?.getAttribute('aria-hidden')).toBe('true');
  });

  it('the settings panel has the theme and the room background sections', async () => {
    await mountRoom();
    act(() => {
      uiStore.getState().open('settings');
    });
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await user().click(within(dialog).getByRole('tab', { name: 'Styling' })); // P5-T22 tabs: Styling arrives through `extraTabs`
    expect(within(dialog).getByRole('heading', { name: 'Theme' })).toBeTruthy();
    expect(within(dialog).getByRole('heading', { name: 'Room background' })).toBeTruthy();
  });

  it('choosing a picture in the settings shows it behind the room at once', async () => {
    await mountRoom();
    act(() => {
      uiStore.getState().open('settings');
    });
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await user().click(within(dialog).getByRole('tab', { name: 'Styling' })); // P5-T22 tabs: Styling arrives through `extraTabs`
    await user().click(within(dialog).getByRole('radio', { name: 'Lava stone' }));
    await settleUi();
    expect(document.querySelector('[data-testid="room-background"] img')?.getAttribute('src')).toBe('/images/room-background/lava.webp');
  });
});

describe('Room: button flags', () => {
  it('show every control when nothing is configured', async () => {
    await mountRoom();
    expect(screen.getByRole('toolbar', { name: 'Call controls' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'More' })).toBeTruthy();
    expect(within(screen.getByRole('toolbar', { name: 'Call controls' })).getAllByRole('button').length).toBeGreaterThan(4);
  });

  it('hide the dock buttons that are off', async () => {
    const before = await mountRoom();
    const toolbar = screen.getByRole('toolbar', { name: 'Call controls' });
    const names = within(toolbar).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? '');
    expect(names).toContain('Unmute microphone');
    expect(names).toContain('Raise hand');
    cleanup();
    await before.runtime.dispose();
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ main: { mic: false, hand: false } }) });
    await mountRoom();
    const after = within(screen.getByRole('toolbar', { name: 'Call controls' })).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? '');
    expect(after.length).toBeLessThan(names.length);
    expect(after).not.toContain('Unmute microphone');
    expect(after).not.toContain('Raise hand');
    expect(after.some((n) => /camera/i.test(n))).toBe(true);
  });

  it('hide the More menu entries that are off', async () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ main: { settings: false, network: false } }) });
    await mountRoom();
    await user().click(screen.getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('menuitem', { name: 'Settings' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Network' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Recording' })).toBeTruthy();
  });

  it('hide the tile menu entries that are off, and keep the others', async () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ remote: { audio_click_allowed: false } }) });
    await mountRoom('presenter');
    const u = user();
    await u.click(within(camTile()).getByRole('button', { name: /^Actions for/ }));
    expect(screen.queryByRole('menuitem', { name: 'Mute' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'Turn off camera' })).toBeTruthy();
  });

  it('with every flag on the tile menu has the entry', async () => {
    await mountRoom('presenter');
    await user().click(within(camTile()).getByRole('button', { name: /^Actions for/ }));
    expect(screen.getByRole('menuitem', { name: 'Mute' })).toBeTruthy();
  });

  it('a flag that turns the whole More menu off removes the button', async () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ main: { more: false } }) });
    await mountRoom();
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
  });

  it('a control that is off has no keyboard shortcut either', async () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ main: { settings: false } }) });
    await mountRoom();
    const u = user();
    await u.keyboard('o');
    expect(uiStore.getState().panels).not.toContain('settings');
  });

  it('with the flag on the same key opens the settings', async () => {
    await mountRoom();
    await user().keyboard('o');
    expect(uiStore.getState().panels).toContain('settings');
  });

  it('the Styling section is not in the settings when its flag is off', async () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ settings: { styling: false } }) });
    await mountRoom();
    act(() => {
      uiStore.getState().open('settings');
    });
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await user().click(within(dialog).getByRole('tab', { name: 'Styling' })); // P5-T22 tabs: Styling arrives through `extraTabs`
    expect(within(dialog).queryByRole('heading', { name: 'Theme' })).toBeNull();
    expect(within(dialog).getByRole('heading', { name: 'Room background' })).toBeTruthy();
  });
});
