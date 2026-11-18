import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DenyReason, KickKind, LobbyRejectReason } from '../../core/signaling/protocol.gen';
import { isSafeLoginUrl, setSessionRestart } from '../../app/services';
import { moderationStore } from '../../store/moderationStore';
import { roomStore } from '../../store/roomStore';
import { EndState, deniedCopy, endedCopy, type EndedReason } from './EndState';
import { resetModerationState } from './testing';

beforeEach(resetModerationState);
afterEach(() => {
  cleanup();
  setSessionRestart(null);
  vi.restoreAllMocks();
});

// Records keyed by the generated unions: a reason added to the protocol fails the typecheck here until it has a screen.
const DENIED: Record<DenyReason | LobbyRejectReason, { title: string; actions: string[] }> = {
  full: { title: 'This room is full', actions: ['Back to start'] },
  locked: { title: 'This room is locked', actions: ['Back to start'] },
  join_locked: { title: 'Joining is closed', actions: ['Back to start'] },
  banned: { title: 'You cannot join this room', actions: ['Back to start'] },
  not_allowed: { title: 'You are not allowed in this room', actions: ['Back to start'] },
  unauthorized: { title: 'Sign in to join', actions: ['Back to start'] },
  time_limit_reached: { title: 'The time limit was reached', actions: ['Back to start'] },
  invalid_room: { title: 'This room does not exist', actions: ['Back to start'] },
  rejected: { title: 'The host did not let you in', actions: ['Back to start'] },
  timeout: { title: 'Nobody let you in', actions: ['Back to start'] },
  room_closed: { title: 'This room is closed', actions: ['Back to start'] },
};

const ENDED: Record<KickKind | EndedReason, { title: string; actions: string[] }> = {
  kick: { title: 'You were removed from the room', actions: ['Back to start'] },
  ban: { title: 'You were banned from the room', actions: ['Back to start'] },
  eject_all: { title: 'The room was cleared', actions: ['Back to start'] },
  duplicate: { title: 'Signed in elsewhere', actions: ['Back to start'] },
  room_closed: { title: 'The room has ended', actions: ['Join again', 'Back to start'] },
  superseded: { title: 'Session opened elsewhere', actions: ['Use here', 'Back to start'] },
  shutdown: { title: 'Disconnected', actions: ['Join again', 'Back to start'] },
};

const buttons = () => screen.getAllByRole('button').map((b) => b.textContent);

describe('EndState: room.denied and lobby rejection', () => {
  it.each(Object.entries(DENIED))('shows a dedicated screen for %s', (reason, expected) => {
    act(() => {
      roomStore.getState().setDenied(reason as DenyReason);
    });
    render(<EndState />);
    expect(screen.getByRole('heading', { level: 1, name: expected.title })).toBeTruthy();
    expect(buttons()).toEqual(expected.actions);
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });

  it('every denial has its own title (no two reasons share a screen)', () => {
    const titles = Object.keys(DENIED).map((r) => deniedCopy(r as DenyReason, {}, (k) => k).title);
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('tells apart the password cases of a locked room by the detail code, never printing the code', () => {
    const t = (k: string) => k;
    expect(deniedCopy('locked', { detail: 'password_invalid' }, t).body).toBe('The password is not correct.');
    expect(deniedCopy('locked', { detail: 'password_blocked' }, t).body).toBe('Too many wrong passwords. Wait a while before trying again.');
    expect(deniedCopy('locked', { detail: '<script>alert(1)</script>' }, t).body).toBe('This room is locked with a password.');
  });

  it('offers sign-in only for a same-origin login URL and navigates through location.assign', async () => {
    const user = userEvent.setup();
    const assign = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ assign } as unknown as Location);
    act(() => {
      roomStore.getState().setDenied('unauthorized');
      moderationStore.getState().setEnd({ loginUrl: '/login?next=%2Fjoin%2Fabc' });
    });
    render(<EndState />);
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(assign).toHaveBeenCalledWith('/login?next=%2Fjoin%2Fabc');
  });

  it.each(['https://evil.example/login', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/ok\nx', ''])('does not offer sign-in for %j', (loginUrl) => {
    expect(isSafeLoginUrl(loginUrl)).toBe(false);
    act(() => {
      roomStore.getState().setDenied('unauthorized');
      moderationStore.getState().setEnd({ loginUrl });
    });
    render(<EndState />);
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });
});

describe('EndState: password_blocked wait time', () => {
  const body = (retryAfterMs: number | undefined) => deniedCopy('locked', { detail: 'password_blocked', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }, (k, o) => (o?.count === undefined ? k : `${k}|${String(o.count)}`)).body;
  it('shows the wait in minutes, rounded up, at least 1 and at most 24 h', () => {
    expect(body(90_000)).toMatch(/\|2$/);
    expect(body(1)).toMatch(/\|1$/);
    expect(body(Number.MAX_SAFE_INTEGER)).toMatch(/\|1440$/);
  });
  it.each([Infinity, -Infinity, NaN, -5, 0, undefined])('falls back to the generic text for %s', (v) => {
    expect(body(v)).toBe('Too many wrong passwords. Wait a while before trying again.');
  });
});

describe('EndState: session ended', () => {
  it.each(Object.entries(ENDED))('shows a dedicated screen for %s', (reason, expected) => {
    act(() => {
      roomStore.getState().setEnded(reason as EndedReason);
    });
    render(<EndState />);
    expect(screen.getByRole('heading', { level: 1, name: expected.title })).toBeTruthy();
    expect(buttons()).toEqual(expected.actions);
  });

  it('names the moderator and shows the reason of a kick as text', () => {
    const evil = '<img src=x onerror=alert(1)>';
    act(() => {
      roomStore.getState().setEnded('kick');
      moderationStore.getState().setEnd({ byName: evil, reason: evil, banned: false });
    });
    const { container } = render(<EndState />);
    expect(screen.getByText(`${evil} removed you from the room.`)).toBeTruthy();
    expect(screen.getByText(`Reason: ${evil}`)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
  });

  it('clips a server reason that is longer than the protocol allows', () => {
    act(() => {
      roomStore.getState().setEnded('ban');
      moderationStore.getState().setEnd({ reason: 'r'.repeat(500) });
    });
    render(<EndState />);
    expect(screen.getByText(/^Reason: r+…$/).textContent.length).toBeLessThan(230);
  });

  it('"Use here" after 4007 starts a fresh session through the services', async () => {
    const user = userEvent.setup();
    const restart = vi.fn();
    setSessionRestart(restart);
    act(() => {
      roomStore.getState().setEnded('superseded');
    });
    render(<EndState />);
    await user.click(screen.getByRole('button', { name: 'Use here' }));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('"Join again" after 4006 restarts too', async () => {
    const user = userEvent.setup();
    const restart = vi.fn();
    setSessionRestart(restart);
    act(() => {
      roomStore.getState().setEnded('room_closed');
    });
    render(<EndState />);
    await user.click(screen.getByRole('button', { name: 'Join again' }));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('endedCopy never offers the auto-rejoin after a kick or a ban', () => {
    for (const r of ['kick', 'ban', 'eject_all', 'duplicate'] as const) {
      expect(endedCopy(r, {}, (k) => k).actions).toEqual(['home']);
    }
  });

  it('renders nothing while the room is joined', () => {
    act(() => {
      roomStore.setState({ connection: 'joined' });
    });
    const { container } = render(<EndState />);
    expect(container.innerHTML).toBe('');
  });
});
