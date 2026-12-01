// P5-T11: breakout rooms mounted in the room page over the real runtime (More menu entry for managers, the manager's dialog, the strip of the
// session, the migration between rooms on the same connection, return to the main room).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OTHER_PEER, SELF_PEER, roomJoinedPayload, type MockSocket } from '../../core/signaling/testing/MockSignalingBus';
import { resetI18n } from '../../i18n';
import { installMediaStubs } from '../../features/spatium/testing';
import { resetRoomScopedStores } from '../../store/bindings';
import { breakoutStore } from '../../store/breakoutStore';
import { mediaStore } from '../../store/mediaStore';
import { moderationStore } from '../../store/moderationStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { TS, bootRig, otherPeer, settle, ROOM, type Rig } from '../roomTesting';
import { clavisService, installRoomRuntime, uninstallRoomRuntime } from '../services';
import type * as editorFeature from '../../features/editor';
import { Room } from './Room';

vi.mock('../../features/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof editorFeature>();
  return { ...actual, needsSavePrompt: vi.fn(() => false) };
});

const request = { roomId: ROOM, name: 'Ada' };
const SUB = `${ROOM}~b1-0123456789ab`;
const THIRD = '0190a5c2-7e00-7000-8000-00000000f003';
const TICKET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwIn0.c2lnbmF0dXJl';
const MAIN_TICKET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJtIn0.bWFpbg';
const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };

const subState = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ active: true, isManager: false, now: TS, isMain: false, room: { index: 0, name: 'Room 1' }, endsAt: TS + 10 * 60_000, allowReturn: true, helpRequested: false, ...over });
const mainState = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  active: true,
  isManager: true,
  now: TS,
  isMain: true,
  endsAt: TS + 10 * 60_000,
  allowReturn: true,
  helpRequested: false,
  mainMembers: [{ peerId: SELF_PEER, displayName: 'Ada', presenter: true }],
  rooms: [{ index: 0, name: 'Room 1', members: [{ peerId: OTHER_PEER, displayName: 'Bo', presenter: false }] }],
  ...over,
});

let rig: Rig;
let stubs: { restore: () => void };

async function mountRoom(role: 'guest' | 'presenter' | 'host' = 'guest'): Promise<Rig> {
  const r = bootRig([otherPeer()]);
  const base = r.mock.onFrame;
  const self = { peerId: SELF_PEER, displayName: 'Ada', role, media, joinedAt: TS, connection: 'online', authenticated: false, nameVerified: false };
  r.mock.onFrame = (socket, frame) => {
    if (frame.type === 'room.join') {
      if (frame.roomId === SUB) {
        r.mock.push(socket, 'room.joined', roomJoinedPayload(SUB, { mainRoomId: ROOM, peers: [otherPeer(THIRD)], self, breakout: subState({ isManager: role !== 'guest' }) }), { ackOf: frame.id, roomId: SUB });
      } else {
        r.mock.push(socket, 'room.joined', roomJoinedPayload(ROOM, { peers: [otherPeer()], self, ...(frame.payload['breakoutTicket'] === undefined ? {} : { breakout: mainState({ isManager: role !== 'guest' }) }) }), { ackOf: frame.id, roomId: ROOM });
      }
      return true;
    }
    if (frame.type === 'breakout.return') {
      r.mock.push(socket, 'breakout.move', { roomId: ROOM, roomName: ROOM, isMain: true, reason: 'self', ticket: MAIN_TICKET, expiresAt: TS + 3_600_000 }, { roomId: SUB });
      r.mock.ack(socket, frame.id, true);
      return true;
    }
    if (frame.type.startsWith('breakout.')) {
      r.mock.ack(socket, frame.id, true, frame.type === 'breakout.open' ? { sessionId: 's1', rooms: [{ index: 0, name: 'Room 1' }] } : undefined);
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
const serverSends = async (type: string, payload: Record<string, unknown>, roomId = ROOM): Promise<void> => {
  await act(async () => {
    rig.mock.push(sock(), type, payload, { roomId });
    await settle(1200); // the client paces room.join (one a second)
  });
};
const toasts = (): string[] => uiStore.getState().toasts.map((x) => x.message);
const user = (): ReturnType<typeof userEvent.setup> => userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
const openMore = async (u: ReturnType<typeof userEvent.setup>): Promise<void> => {
  await u.click(screen.getByTestId('dock-more'));
};

beforeEach(() => {
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(TS);
  window.sessionStorage.clear();
  resetRoomScopedStores();
  mediaStore.getState().reset();
  moderationStore.getState().reset();
  breakoutStore.getState().reset();
  uiStore.setState({ toasts: [], panels: [] });
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  stubs.restore();
  await uninstallRoomRuntime();
  clavisService.reset({ forget: true });
  resetI18n();
  vi.useRealTimers();
});

describe('Room: the breakout button is for managers', () => {
  it('a guest has no "Breakout rooms" entry; the strip of the session is an empty live region', async () => {
    await mountRoom('guest');
    await openMore(user());
    expect(screen.queryByRole('menuitem', { name: 'Breakout rooms' })).toBeNull();
    expect(document.querySelector('.ae-bo-banner')).toBeNull();
  });

  it('a presenter has it, and it opens the manager: open the rooms with someone assigned, and the dialog turns into the list of rooms', async () => {
    await mountRoom('presenter');
    const u = user();
    await openMore(u);
    await u.click(screen.getByRole('menuitem', { name: 'Breakout rooms' }));
    const dialog = screen.getByRole('dialog', { name: 'Breakout rooms' });
    await u.selectOptions(within(dialog).getByRole('combobox', { name: 'Room for Bo' }), 'Room 1');
    await u.click(within(dialog).getByRole('button', { name: 'Open breakout rooms' }));
    await act(async () => {
      await settle(50);
    });
    const open = framesOf('breakout.open');
    expect(open).toHaveLength(1);
    expect(open[0]?.payload).toEqual({ rooms: ['Room 1', 'Room 2'], durationMin: 30, allowReturn: true, assignments: { [OTHER_PEER]: 0 } });
    await serverSends('breakout.state', { state: mainState(), reason: 'opened' });
    expect(toasts()).toContain('Breakout rooms are open.');
    expect(within(screen.getByRole('dialog', { name: 'Breakout rooms' })).getByRole('button', { name: 'Close breakout rooms' })).toBeTruthy();
    expect(within(screen.getByRole('dialog', { name: 'Breakout rooms' })).getByText('Bo')).toBeTruthy();
    // the strip says the session is open, and offers the manager
    expect(within(document.querySelector('.ae-bo-banner') as HTMLElement).getByText('Breakout rooms are open')).toBeTruthy();
  });
});

describe('Room: moving between rooms on the same connection', () => {
  it('breakout.move: the join with the ticket, the new room on screen with its strip and countdown, nothing reloaded, and back with "Return to main room"', async () => {
    await mountRoom('guest');
    const sockets = rig.mock.sockets.length;
    await serverSends('breakout.move', { roomId: SUB, roomName: 'Room 1', isMain: false, reason: 'host', ticket: TICKET, expiresAt: TS + 12 * 3_600_000 });
    const joins = framesOf('room.join');
    expect(joins).toHaveLength(2);
    expect(joins[1]?.roomId).toBe(SUB);
    expect(joins[1]?.payload['breakoutTicket']).toBe(TICKET);
    expect(rig.mock.sockets).toHaveLength(sockets);
    expect(roomStore.getState().roomId).toBe(SUB);
    expect(roomStore.getState().connection).toBe('joined');
    expect(toasts()).toContain('You moved to Room 1.');
    const banner = document.querySelector('.ae-bo-banner') as HTMLElement;
    expect(within(banner).getByText('Breakout room: Room 1')).toBeTruthy();
    expect(within(banner).getByRole('timer').textContent).toMatch(/9:5\d|10:00/); // the end is 10 minutes after the hub's clock; a moment has passed
    expect(document.querySelector(`[data-tile-id="${THIRD}:cam"]`)).not.toBeNull(); // the mesh of the new room
    expect(document.querySelector(`[data-tile-id="${OTHER_PEER}:cam"]`)).toBeNull(); // the tile of the old room is gone
    expect(rig.pcs.created.slice(0, 1).every((pc) => pc.connectionState === 'closed')).toBe(true);

    const u = user();
    await u.click(within(banner).getByRole('button', { name: 'Return to main room' }));
    await act(async () => {
      await settle(1500);
    });
    expect(framesOf('breakout.return')).toHaveLength(1);
    const joins2 = framesOf('room.join');
    expect(joins2).toHaveLength(3);
    expect(joins2[2]?.roomId).toBe(ROOM);
    expect(joins2[2]?.payload['breakoutTicket']).toBe(MAIN_TICKET);
    expect(roomStore.getState().roomId).toBe(ROOM);
    expect(toasts()).toContain('You are back in the main room.');
    expect(within(document.querySelector('.ae-bo-banner') as HTMLElement).getByText('Breakout rooms are open')).toBeTruthy();
  });

  it('a room page that unmounts mid-session releases everything: no listener, no timer, no ticket left behind', async () => {
    await mountRoom('guest');
    await serverSends('breakout.move', { roomId: SUB, roomName: 'Room 1', isMain: false, reason: 'host', ticket: TICKET, expiresAt: TS + 12 * 3_600_000 });
    const fake = rig.env.signaling?.storage as { getItem(k: string): string | null };
    expect(fake.getItem(`aedes.bo.${ROOM}`)).not.toBeNull();
    cleanup();
    await uninstallRoomRuntime();
    expect(fake.getItem(`aedes.bo.${ROOM}`)).toBeNull();
    expect(rig.runtime.bus.listenerCount()).toBe(0);
    expect(rig.pcs.created.every((pc) => pc.connectionState === 'closed')).toBe(true);
  });
});

// W15 integration (P5-T11 ↔ P5-T30): leaving from a breakout room ends the visit (it is not a move), and a move is not a leave.
describe('Room: breakout rooms and the leave flow', () => {
  const setRedirect = (url: string): void => {
    const info = roomStore.getState().serverInfo;
    if (info === null) throw new Error('no welcome yet');
    act(() => {
      roomStore.setState({ serverInfo: { ...info, features: { ...info.features, survey: { active: false }, redirect: { active: true, url } } } });
    });
  };

  it('Leave in a breakout room sends room.leave once, forgets the ticket, does not go back to the main room, then follows the redirect', async () => {
    await mountRoom('guest');
    await serverSends('breakout.move', { roomId: SUB, roomName: 'Room 1', isMain: false, reason: 'host', ticket: TICKET, expiresAt: TS + 12 * 3_600_000 });
    expect(roomStore.getState().roomId).toBe(SUB);
    setRedirect('https://bye.test/thanks');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    const fake = rig.env.signaling?.storage as { getItem(k: string): string | null };
    await user().click(screen.getByRole('button', { name: 'Leave room' }));
    await act(async () => {
      await settle(10);
      await rig.runtime.whenExited();
      await settle(10);
    });
    expect(framesOf('room.leave')).toHaveLength(1);
    expect(framesOf('breakout.return')).toHaveLength(0);
    expect(framesOf('room.join')).toHaveLength(2); // the first join and the move: no join back to the main room
    expect(fake.getItem(`aedes.bo.${ROOM}`)).toBeNull();
    expect(assign).toHaveBeenCalledExactlyOnceWith('https://bye.test/thanks');
  });

  it('a move between rooms is not a leave: no redirect, no leaving screen', async () => {
    await mountRoom('guest');
    setRedirect('https://bye.test/thanks');
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);
    await serverSends('breakout.move', { roomId: SUB, roomName: 'Room 1', isMain: false, reason: 'host', ticket: TICKET, expiresAt: TS + 12 * 3_600_000 });
    expect(roomStore.getState().roomId).toBe(SUB);
    expect(framesOf('room.leave')).toHaveLength(0);
    expect(screen.queryByTestId('leaving-wait')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });
});
