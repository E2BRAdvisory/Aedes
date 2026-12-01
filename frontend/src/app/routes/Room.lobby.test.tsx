// P5-T12: the lobby in the room page over the real runtime: the waiting screen, the end screens, the admission, and the presenter's panel with its requests.
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER, SELF_PEER, roomJoinedPayload, type MockSocket } from '../../core/signaling/testing/MockSignalingBus';
import { resetI18n } from '../../i18n';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { toastQueue } from '../../ui/toastQueue';
import { TS, bootRig, otherPeer, settle, ROOM, type Rig } from '../roomTesting';
import { installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
const WAITER = '0190a5c2-7e00-7000-8000-00000000f0a1';
const WAITER_2 = '0190a5c2-7e00-7000-8000-00000000f0a2';

let rig: Rig;
let stubs: { restore: () => void };

const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };
const selfAs = (role: string) => ({ peerId: SELF_PEER, displayName: 'Ada', role, media, joinedAt: TS, connection: 'online', authenticated: false, nameVerified: false });
const waiter = (peerId: string, displayName: string) => ({ peerId, displayName, waitingSince: TS, authenticated: false });

interface MountOptions {
  /** What the server answers to room.join. */
  as: 'waiter' | 'host' | 'presenter' | 'guest';
  lobby?: ReturnType<typeof waiter>[];
  lobbyEnabled?: boolean;
  position?: number;
}

async function mountRoom({ as, lobby = [], lobbyEnabled = true, position = 2 }: MountOptions): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  const base = r.mock.onFrame;
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join') {
      if (as === 'waiter') {
        r.mock.push(socket, 'lobby.waiting', { position, since: TS - 7000 }, { ackOf: frame.id, roomId: ROOM });
      } else {
        const payload = roomJoinedPayload(ROOM, {
          peers: [otherPeer()],
          self: selfAs(as),
          room: { locked: false, joinLocked: false, lobbyEnabled, maxParticipants: 8, createdAt: TS },
          ...(as === 'guest' || lobby.length === 0 ? {} : { lobby }),
        });
        r.mock.push(socket, 'room.joined', payload, { ackOf: frame.id, roomId: ROOM });
      }
      return true;
    }
    if (frame.type.startsWith('lobby.')) {
      r.mock.ack(socket, frame.id, true, frame.type === 'lobby.accept_all' || frame.type === 'lobby.reject_all' ? { count: 2 } : frame.type === 'lobby.set' ? undefined : { changed: true });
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

const sock = (): MockSocket => rig.mock.sockets[rig.mock.sockets.length - 1] as MockSocket;
const framesOf = (type: string) => rig.mock.sockets.flatMap((s) => s.framesOf(type));
const serverPushes = async (type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> => {
  await act(async () => {
    rig.mock.push(sock(), type, payload, { roomId: ROOM, ...extra });
    await settle(20);
  });
};
const admitMe = async (): Promise<void> => {
  await serverPushes('lobby.admitted', { by: OTHER_PEER });
  await serverPushes('room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], self: selfAs('guest') }));
};
const user = (): ReturnType<typeof userEvent.setup> => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  roomStore.getState().resetRoom();
  uiStore.setState({ toasts: [], panels: [] });
  toastQueue.clear();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  await uninstallRoomRuntime();
  resetI18n();
  vi.useRealTimers();
});

describe('Room: the participant who waits in the lobby', () => {
  it('shows the waiting screen with the place in line and the time spent, and no room around it', async () => {
    await mountRoom({ as: 'waiter', position: 2 });
    expect(screen.getByRole('heading', { level: 1, name: 'Waiting for the host' })).toBeTruthy();
    expect(screen.getByText('Place in line when you arrived').nextElementSibling?.textContent).toBe('2');
    expect(screen.queryByRole('button', { name: 'Lobby' })).toBeNull();
    expect(document.querySelector('.ae-room')).toBeNull();
    expect(roomStore.getState().connection).toBe('lobby');
    await act(async () => {
      await settle(3000);
    });
    expect(screen.getByText('Waiting for').nextElementSibling?.textContent).toMatch(/^0:\d\d$/);
  });

  it('being let in (lobby.admitted, then room.joined with no ackOf) opens the room and focuses it', async () => {
    await mountRoom({ as: 'waiter' });
    await admitMe();
    expect(screen.queryByRole('heading', { level: 1, name: 'Waiting for the host' })).toBeNull();
    expect(document.querySelector('.ae-room')).not.toBeNull();
    expect(roomStore.getState().connection).toBe('joined');
    expect(roomStore.getState().lobbyWait).toBeNull();
  });

  it('the lobby switched off while waiting: the hub admits everybody and the page opens the room the same way', async () => {
    await mountRoom({ as: 'waiter' });
    await serverPushes('room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], self: selfAs('guest'), room: { locked: false, joinLocked: false, lobbyEnabled: false, maxParticipants: 8, createdAt: TS } }));
    expect(document.querySelector('.ae-room')).not.toBeNull();
    expect(roomStore.getState().lobbyEnabled).toBe(false);
  });

  it('admitted while the tab is in the background: the tab title says so until the user comes back', async () => {
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    await mountRoom({ as: 'waiter' });
    hidden = true;
    await admitMe();
    expect(document.title).toBe(`You were let in · ${ROOM}`);
    hidden = false;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(document.title).toBe(ROOM);
  });

  it('the connection is lost while waiting: after the resume, room.joined with no lobby.admitted opens the room and the admission is noticed', async () => {
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    await mountRoom({ as: 'waiter' });
    expect(roomStore.getState().connection).toBe('lobby');
    const first = sock();
    await act(async () => {
      first.serverClose(1006);
      await settle(2000);
    });
    expect(rig.mock.sockets).toHaveLength(2);
    expect(sock().framesOf('session.resume')).toHaveLength(1);
    // still waiting (the hub says so again after a resume), then it is let in while the connection was down: no lobby.admitted
    await serverPushes('lobby.waiting', { position: 1, since: TS - 7000 });
    expect(screen.getByRole('heading', { level: 1, name: 'Waiting for the host' })).toBeTruthy();
    await act(async () => {
      sock().serverClose(1006);
      await settle(2000);
    });
    expect(rig.mock.sockets).toHaveLength(3); // resumed twice, never a new join
    expect(roomStore.getState().connection).toBe('lobby');
    hidden = true;
    await serverPushes('room.joined', roomJoinedPayload(ROOM, { resumed: true, peers: [otherPeer()], self: selfAs('guest') }));
    expect(roomStore.getState().connection).toBe('joined');
    expect(document.querySelector('.ae-room')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: 'Waiting for the host' })).toBeNull();
    expect(roomStore.getState().lobbyWait).toBeNull();
    expect(document.title).toBe(`You were let in · ${ROOM}`); // the notification of the admission
    expect(framesOf('room.join')).toHaveLength(1); // the join was not repeated
  });

  it.each([
    ['rejected', 'The host did not let you in'],
    ['timeout', 'Nobody let you in'],
    ['room_closed', 'This room is closed'],
  ])('lobby.rejected (%s) replaces the waiting screen with its own end screen', async (reason, title) => {
    await mountRoom({ as: 'waiter' });
    await serverPushes('lobby.rejected', { reason, by: OTHER_PEER });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Waiting for the host' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to start' })).toBeTruthy();
    expect(roomStore.getState().lobbyWait).toBeNull();
  });

  it('Leave sends room.leave and goes home', async () => {
    await mountRoom({ as: 'waiter' });
    window.history.replaceState(null, '', '/join/room-1');
    await user().click(screen.getByRole('button', { name: 'Leave' }));
    await act(async () => {
      await settle(50);
    });
    expect(framesOf('room.leave').length).toBeGreaterThanOrEqual(1);
    expect(window.location.pathname).toBe('/');
  });

  it('the page leaves no listener of the lobby behind when it unmounts', async () => {
    const r = await mountRoom({ as: 'waiter' });
    cleanup();
    await act(async () => {
      await settle(2000);
    });
    expect(r.runtime.bus.listenerCount()).toBe(r.baseline); // what the visit bound (stores, flow) is gone: the same count as before the page mounted
    expect(vi.getTimerCount()).toBeLessThan(8); // no per-second tick of the screen survives
  });
});

describe('Room: the lobby of a presenter', () => {
  const two = [waiter(WAITER, 'Cy'), waiter(WAITER_2, 'Di')];

  it('shows the Lobby button with the number of waiters (host and presenter), and not to a guest', async () => {
    await mountRoom({ as: 'host', lobby: two });
    expect(screen.getByRole('button', { name: 'Lobby: 2 waiting' })).toBeTruthy();
    cleanup();
    await uninstallRoomRuntime();
    await mountRoom({ as: 'presenter', lobby: [waiter(WAITER, 'Cy')] });
    expect(screen.getByRole('button', { name: 'Lobby: 1 waiting' })).toBeTruthy();
    cleanup();
    await uninstallRoomRuntime();
    await mountRoom({ as: 'guest' });
    expect(screen.queryByRole('button', { name: /^Lobby/ })).toBeNull();
  });

  it('Let in sends lobby.accept to that waiter; the list the server pushes next empties the row', async () => {
    await mountRoom({ as: 'host', lobby: two });
    const u = user();
    await u.click(screen.getByRole('button', { name: 'Lobby: 2 waiting' }));
    const dialog = screen.getByRole('dialog', { name: 'Lobby' });
    await u.click(within(dialog).getByRole('button', { name: 'Let in Cy' }));
    await act(async () => {
      await settle(20);
    });
    const sent = framesOf('lobby.accept');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.targetPeerId).toBe(WAITER);
    await serverPushes('lobby.list', { entries: [waiter(WAITER_2, 'Di')] });
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog).getByText('Di')).toBeTruthy();
    expect(toastQueue.getSnapshot().map((x) => x.message)).toContain('Cy was let in');
  });

  it('Decline sends lobby.reject; Let everyone in sends lobby.accept_all', async () => {
    await mountRoom({ as: 'host', lobby: two });
    const u = user();
    await u.click(screen.getByRole('button', { name: 'Lobby: 2 waiting' }));
    const dialog = screen.getByRole('dialog', { name: 'Lobby' });
    await u.click(within(dialog).getByRole('button', { name: 'Decline Di' }));
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('lobby.reject')[0]?.targetPeerId).toBe(WAITER_2);
    await u.click(within(dialog).getByRole('button', { name: 'Let everyone in' }));
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('lobby.accept_all')).toHaveLength(1);
  });

  it('Decline everyone needs a confirmation, then sends lobby.reject_all once', async () => {
    await mountRoom({ as: 'host', lobby: two });
    const u = user();
    await u.click(screen.getByRole('button', { name: 'Lobby: 2 waiting' }));
    await u.click(screen.getByRole('button', { name: 'Decline everyone…' }));
    expect(framesOf('lobby.reject_all')).toHaveLength(0);
    await u.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Decline everyone' }));
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('lobby.reject_all')).toHaveLength(1);
  });

  it('the switch sends lobby.set with the opposite of what the server says, and follows room.updated', async () => {
    await mountRoom({ as: 'host', lobbyEnabled: false });
    const u = user();
    await u.click(screen.getByRole('button', { name: 'Lobby' }));
    const toggle = screen.getByRole('switch', { name: 'Hold new participants in the lobby' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await u.click(toggle);
    await act(async () => {
      await settle(20);
    });
    expect(framesOf('lobby.set').map((f) => f.payload)).toEqual([{ enabled: true }]);
    await serverPushes('room.updated', { lobbyEnabled: true });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('a new waiter makes a toast and raises the badge; the Review action opens the panel', async () => {
    await mountRoom({ as: 'host' });
    await serverPushes('lobby.list', { entries: [waiter(WAITER, 'Cy')] });
    expect(screen.getByRole('button', { name: 'Lobby: 1 waiting' })).toBeTruthy();
    const toast = toastQueue.getSnapshot().find((x) => x.message === 'Cy is waiting to join');
    expect(toast).toBeTruthy();
    act(() => {
      toast?.onAction?.();
    });
    expect(screen.getByRole('dialog', { name: 'Lobby' })).toBeTruthy();
  });

  it('the toast of a new waiter goes with the page', async () => {
    await mountRoom({ as: 'host' });
    await serverPushes('lobby.list', { entries: [waiter(WAITER, 'Cy')] });
    cleanup();
    expect(toastQueue.getSnapshot().find((x) => x.id === 'lobby-waiting')).toBeUndefined();
  });
});
