import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setPrejoinJoin, setPrejoinMedia, type PrejoinJoin } from '../services';
import { roomStore } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { installMediaStubs } from '../../features/spatium/testing';
import { fakeMedia } from '../../features/prejoin/testing';
import { SKIP_WAIT_STATE } from '../navigation';
import { Join } from './Join';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The room page is heavy and has its own suites: here it is a marker, so that what is tested is the hand-over between the prejoin and the room.
vi.mock('./Room', () => ({ Room: () => <div data-testid="room-page" /> }));

let stubs: ReturnType<typeof installMediaStubs>;
beforeEach(() => {
  stubs = installMediaStubs();
  vi.stubGlobal('RTCPeerConnection', vi.fn());
  vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn(), enumerateDevices: vi.fn(() => Promise.resolve([])), addEventListener: vi.fn(), removeEventListener: vi.fn() }, configurable: true });
  window.localStorage.clear();
  window.sessionStorage.clear();
  settingsStore.getState().resetAll();
  window.history.replaceState({ [SKIP_WAIT_STATE]: true }, '', '/join/demo');
  setPrejoinMedia(fakeMedia());
  const join: PrejoinJoin = { submit: () => Promise.resolve({ kind: 'accepted' }) };
  setPrejoinJoin(join);
});
afterEach(() => {
  cleanup();
  stubs.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'mediaDevices');
  setPrejoinMedia(null);
  setPrejoinJoin(null);
  roomStore.getState().setRejoinRefusal(null);
});

const enterRoom = async (): Promise<void> => {
  render(<Join pathRoomId="demo" />);
  fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Ada' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Join room' }));
    await Promise.resolve();
  });
  expect(screen.getByTestId('room-page')).toBeTruthy();
};

describe('Join: a "Use here" that the server refused', () => {
  it('name_taken takes the user from the room back to the prejoin with the name error, and the signal is consumed', async () => {
    await enterRoom();
    await act(async () => {
      roomStore.getState().setRejoinRefusal('name_taken');
      await Promise.resolve();
    });
    expect(screen.queryByTestId('room-page')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('That name is already used in this room. Choose another.');
    expect(roomStore.getState().rejoinRefusal).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Your name').value).toBe('Ada'); // the remembered name is still there to be changed
  });

  it('after a new name the user is back in the room, and the next visit does not show the old error', async () => {
    await enterRoom();
    await act(async () => {
      roomStore.getState().setRejoinRefusal('name_taken');
      await Promise.resolve();
    });
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Ada 2' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Join room' }));
      await Promise.resolve();
    });
    expect(screen.getByTestId('room-page')).toBeTruthy();
  });

  it('a stale refusal signal while the prejoin is showing is dropped, and the next visit is not bounced by it', async () => {
    render(<Join pathRoomId="demo" />);
    await act(async () => {
      roomStore.getState().setRejoinRefusal('name_taken');
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(roomStore.getState().rejoinRefusal).toBeNull(); // consumed, not kept
    fireEvent.change(screen.getByLabelText('Your name'), { target: { value: 'Ada' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Join room' }));
      await Promise.resolve();
    });
    expect(screen.getByTestId('room-page')).toBeTruthy(); // in the room, not sent back to the prejoin
  });

  it('a signal already pending when the join page mounts is dropped', async () => {
    roomStore.getState().setRejoinRefusal('error');
    render(<Join pathRoomId="demo" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(roomStore.getState().rejoinRefusal).toBeNull();
    expect(screen.queryByText('Could not join the room. Try again.')).toBeNull();
  });
});
