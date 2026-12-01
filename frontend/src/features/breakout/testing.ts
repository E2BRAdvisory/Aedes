/** Test helpers of the breakout suites (not imported by production code). */
import { act } from '@testing-library/react';
import { vi, type Mock } from 'vitest';

import { setBreakoutService, type BreakoutOutcome, type BreakoutService } from '../../app/services';
import type { BreakoutMember, BreakoutRoomView, BreakoutState } from '../../core/signaling/protocol.gen';
import { breakoutStore } from '../../store/breakoutStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { uiStore } from '../../store/uiStore';

export type FakeBreakout = { [K in keyof BreakoutService]: Mock<BreakoutService[K]> };

const ok = <T,>(value: T): Promise<BreakoutOutcome<T>> => Promise.resolve({ ok: true, value });

/** A breakout service under the test's control: every command succeeds unless the test says otherwise. */
export function installFakeBreakout(): FakeBreakout {
  const fake: FakeBreakout = {
    open: vi.fn(() => ok({ sessionId: 's1', rooms: [{ index: 0, name: 'Room 1' }] })),
    close: vi.fn(() => ok(undefined)),
    move: vi.fn(() => ok({ moved: true })),
    join: vi.fn(() => ok(undefined)),
    returnToMain: vi.fn(() => ok(undefined)),
    broadcast: vi.fn(() => ok({ delivered: 3 })),
    help: vi.fn(() => ok({ pending: true })),
    refresh: vi.fn(() => ok(undefined)),
  };
  setBreakoutService(fake);
  return fake;
}

export function resetBreakoutState(): void {
  setBreakoutService(null);
  breakoutStore.getState().reset();
  uiStore.setState({ toasts: [], panels: [] });
  peersStore.getState().reset();
  roomStore.getState().resetRoom();
  roomStore.setState({ selfPeerId: null, serverInfo: null });
}

export const member = (peerId: string, displayName = `N-${peerId}`, presenter = false): BreakoutMember => ({ peerId, displayName, presenter });

export const roomView = (index: number, name: string, members: BreakoutMember[] = [], help?: { peerName: string; at: number }): BreakoutRoomView => ({
  index,
  name,
  members,
  ...(help === undefined ? {} : { help }),
});

export const NOW = 1_794_825_600_000;

type StateOver = { [K in keyof BreakoutState]?: BreakoutState[K] | undefined };

/** A `breakout.state` for the tests: an open session, seen by a guest of room 1 unless the test says otherwise. A member set to `undefined` is absent. */
export function stateOf(over: StateOver = {}): BreakoutState {
  const merged: StateOver = { active: true, isManager: false, now: NOW, isMain: false, room: { index: 0, name: 'Room 1' }, endsAt: NOW + 10 * 60_000, allowReturn: true, helpRequested: false, ...over };
  return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)) as unknown as BreakoutState;
}

/** Puts the state in the store as the bindings do (`now - localNow` is the clock offset). */
export function setState(state: BreakoutState | null, localNow = NOW): void {
  act(() => {
    roomStore.getState().setBreakoutState(state, state === null ? 0 : state.now - localNow);
  });
}

export function seedSelf(role: 'host' | 'presenter' | 'guest', others: { id: string; name: string; role?: 'host' | 'presenter' | 'guest' }[] = []): void {
  act(() => {
    roomStore.setState({ connection: 'joined', role, selfPeerId: 'me', roomId: 'room-1', mainRoomId: 'room-1' });
    peersStore.getState().setPeers(
      peerInfo('me', { displayName: 'Me', role }),
      others.map((o) => peerInfo(o.id, { displayName: o.name, role: o.role ?? 'guest' })),
    );
  });
}

export const toasts = (): string[] => uiStore.getState().toasts.map((t) => t.message);
