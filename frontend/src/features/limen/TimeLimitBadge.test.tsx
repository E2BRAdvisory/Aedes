import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { announcer } from '../../ui/announcer';
import { TimeLimitBadge, timeLimitPhase } from './TimeLimitBadge';

let local = 5_000_000;
const now = () => local;
const advance = (ms: number) => {
  act(() => {
    local += ms;
    vi.advanceTimersByTime(ms);
  });
};
const badge = () => screen.queryByTestId('time-limit-badge');
const clock = () => screen.getByRole('timer').textContent;
const polite = () => announcer.getSnapshot().polite;
const assertive = () => announcer.getSnapshot().assertive;

/** The server clock is `offset` ms ahead of the local one. */
function setLimit(endsInMs: number, offset = 0, graceUntilInMs: number | null = null): void {
  act(() => {
    roomStore.setState({
      clockOffsetMs: offset,
      timeLimit: { endsAt: local + offset + endsInMs, graceUntil: graceUntilInMs === null ? null : local + offset + graceUntilInMs },
    });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  local = 5_000_000;
  announcer.clear();
  roomStore.getState().resetRoom();
  roomStore.setState({ clockOffsetMs: 0 });
});
afterEach(() => {
  cleanup();
  resetI18n();
  vi.useRealTimers();
});

describe('timeLimitPhase', () => {
  it('boundaries', () => {
    expect(timeLimitPhase(600_000, false)).toBe('running');
    expect(timeLimitPhase(300_001, false)).toBe('running');
    expect(timeLimitPhase(300_000, false)).toBe('warn5');
    expect(timeLimitPhase(60_001, false)).toBe('warn5');
    expect(timeLimitPhase(60_000, false)).toBe('warn1');
    expect(timeLimitPhase(0, false)).toBe('warn1');
    expect(timeLimitPhase(10_000, true)).toBe('grace');
  });
});

describe('TimeLimitBadge', () => {
  it('is hidden until the server starts a limit, and has no timer while hidden', () => {
    render(<TimeLimitBadge now={now} />);
    expect(badge()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts down to endsAt on the SERVER clock (the local clock may be wrong)', () => {
    render(<TimeLimitBadge now={now} />);
    setLimit(600_000, 7_200_000); // the server is two hours ahead of this machine
    expect(badge()?.getAttribute('data-phase')).toBe('running');
    expect(clock()).toBe('10:00');
    advance(1000);
    expect(clock()).toBe('9:59');
    advance(60_000);
    expect(clock()).toBe('8:59');
  });

  it('starts from the current time when a limit appears long after the page opened (timelimit.started)', () => {
    render(<TimeLimitBadge now={now} />);
    local += 3_600_000; // an hour with no limit and no timer
    setLimit(120_000);
    expect(clock()).toBe('2:00');
  });

  it('says it once at 5 minutes and once at 1 minute (polite); a reconnection does not repeat it', () => {
    render(<TimeLimitBadge now={now} />);
    const base = polite().sequence;
    setLimit(301_000);
    expect(polite().sequence).toBe(base);
    advance(1000);
    expect(badge()?.getAttribute('data-phase')).toBe('warn5');
    expect(polite().message).toBe('The time limit ends in 5 minutes.');
    const seq = polite().sequence;
    advance(30_000);
    expect(polite().sequence).toBe(seq);
    advance(210_000);
    expect(badge()?.getAttribute('data-phase')).toBe('warn1');
    expect(polite().message).toBe('The time limit ends in 1 minute.');
    // the same limit comes again with a new snapshot (resume): nothing more is said
    const again = polite().sequence;
    act(() => {
      const cur = roomStore.getState().timeLimit;
      roomStore.setState({ timeLimit: cur === null ? null : { endsAt: cur.endsAt, graceUntil: null } });
    });
    expect(polite().sequence).toBe(again);
  });

  it('the grace period counts down to graceUntil, is written out, is Terracotta, and is announced assertively', () => {
    render(<TimeLimitBadge now={now} />);
    setLimit(0, 0, 15_000);
    expect(badge()?.getAttribute('data-phase')).toBe('grace');
    expect(screen.getByText('Closing in')).toBeTruthy();
    expect(clock()).toBe('0:15');
    expect(assertive().message).toBe('The time limit has been reached. The room closes shortly.');
    advance(15_000);
    expect(clock()).toBe('0:00');
    advance(5000);
    expect(clock()).toBe('0:00'); // never negative
  });

  it('a new limit (another room) announces again; clearing it removes the badge and the timer', () => {
    const { unmount } = render(<TimeLimitBadge now={now} />);
    setLimit(30_000);
    expect(polite().message).toBe('The time limit ends in 1 minute.');
    const seq = polite().sequence;
    setLimit(31_000); // different endsAt = a different limit
    expect(polite().sequence).toBe(seq + 1);
    act(() => {
      roomStore.setState({ timeLimit: null });
    });
    expect(badge()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    setLimit(30_000);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a non-finite endsAt shows nothing', () => {
    render(<TimeLimitBadge now={now} />);
    act(() => {
      roomStore.setState({ timeLimit: { endsAt: Number.NaN, graceUntil: null } });
    });
    expect(badge()).toBeNull();
  });
});
