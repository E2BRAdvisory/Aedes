import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { services } from '../../app/services';
import { resetI18n } from '../../i18n';
import { mediaStore } from '../../store/mediaStore';
import { roomStore } from '../../store/roomStore';
import { fakeStream, installMediaStubs } from '../spatium/testing';
import { WaitingScreen } from './WaitingScreen';
import { resetLobbyState } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SINCE = 1_700_000_000_000;
let stubs: ReturnType<typeof installMediaStubs>;

beforeEach(() => {
  resetLobbyState();
  stubs = installMediaStubs();
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.setSystemTime(SINCE + 5000);
  act(() => {
    roomStore.getState().setLobbyWait({ position: 3, since: SINCE });
  });
});
afterEach(() => {
  cleanup();
  stubs.restore();
  resetI18n();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('WaitingScreen', () => {
  it('names the wait, the room, the place in line and how long it has lasted', () => {
    render(<WaitingScreen slug="sala-prova" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Waiting for the host' })).toBeTruthy();
    expect(screen.getByText('sala-prova')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('The host will let you in shortly');
    expect(screen.getByText('Place in line when you arrived').nextElementSibling?.textContent).toBe('3');
    expect(screen.getByText('Waiting for').nextElementSibling?.textContent).toBe('0:05');
  });

  it('the heading takes the focus when the screen opens', () => {
    render(<WaitingScreen slug="r" />);
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it('the elapsed time ticks each second and the timer goes with the screen', () => {
    const { unmount } = render(<WaitingScreen slug="r" />);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('Waiting for').nextElementSibling?.textContent).toBe('0:08');
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('corrects the server time with the clock offset (a server ahead of this clock never reads as a negative wait)', () => {
    act(() => {
      roomStore.setState({ clockOffsetMs: 60_000 }); // the server is a minute ahead of this clock: 65 s of wait
    });
    render(<WaitingScreen slug="r" />);
    expect(screen.getByText('Waiting for').nextElementSibling?.textContent).toBe('1:05');
    cleanup();
    act(() => {
      roomStore.setState({ clockOffsetMs: -60_000 });
    });
    render(<WaitingScreen slug="r" />);
    expect(screen.getByText('Waiting for').nextElementSibling?.textContent).toBe('0:00');
  });

  it('a new lobby.waiting after a resume updates the place in line', () => {
    render(<WaitingScreen slug="r" />);
    act(() => {
      roomStore.getState().setLobbyWait({ position: 1, since: SINCE });
    });
    expect(screen.getByText('Place in line when you arrived').nextElementSibling?.textContent).toBe('1');
  });

  it('without a record of the wait it still says what it is doing and offers to leave, with no counters', () => {
    act(() => {
      roomStore.setState({ lobbyWait: null, connection: 'lobby' });
    });
    render(<WaitingScreen slug="r" />);
    expect(screen.queryByText('Waiting for')).toBeNull();
    expect(screen.getByRole('button', { name: 'Leave' })).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows the local camera without ever stopping its tracks, and the fallback when the camera is off', () => {
    const stream = fakeStream('cam');
    act(() => {
      mediaStore.getState().setLocalTrack('cam', stream, true);
    });
    const { unmount } = render(<WaitingScreen slug="r" />);
    const video = screen.getByLabelText<HTMLVideoElement>('Camera preview');
    expect(video.srcObject).toBe(stream);
    expect(video.muted).toBe(true);
    unmount();
    expect(video.srcObject).toBeNull();
    expect(stream.stopSpy).not.toHaveBeenCalled(); // the room reuses the stream after the admission
    act(() => {
      mediaStore.getState().setLocalTrack('cam', stream, false);
    });
    render(<WaitingScreen slug="r" />);
    expect(screen.queryByLabelText('Camera preview')).toBeNull();
    expect(screen.getByText('Camera off')).toBeTruthy();
  });

  it('Leave leaves the room and goes home', async () => {
    const leave = vi.spyOn(services.room, 'leave').mockImplementation(() => undefined);
    window.history.replaceState(null, '', '/join/r');
    render(<WaitingScreen slug="r" />);
    vi.useRealTimers();
    await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/');
  });

  it('the room name is shown as text', () => {
    render(<WaitingScreen slug={'<b>x</b>'} />);
    expect(document.querySelector('.ae-lobby-wait b')).toBeNull();
    expect(screen.getByText('<b>x</b>')).toBeTruthy();
  });
});
