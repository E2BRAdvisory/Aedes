import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { SessionTimer } from './SessionTimer';
import { resetLimenState, seedLimen } from './limenTesting';

let t = 1_000_000;
const now = () => t;
const advance = (ms: number) => {
  act(() => {
    t += ms;
    vi.advanceTimersByTime(ms);
  });
};
const clock = () => screen.getByRole('timer', { name: 'Time in the room' }).textContent;

beforeEach(() => {
  vi.useFakeTimers();
  t = 1_000_000;
  resetLimenState();
});
afterEach(() => {
  cleanup();
  resetI18n();
  vi.useRealTimers();
});

describe('SessionTimer', () => {
  it('shows nothing before the room is joined', () => {
    render(<SessionTimer now={now} />);
    expect(screen.queryByTestId('session-timer')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts from the join, in a timer role that is not live', () => {
    seedLimen();
    render(<SessionTimer now={now} />);
    expect(clock()).toBe('0:00');
    advance(65_000);
    expect(clock()).toBe('1:05');
    advance(3_600_000);
    expect(clock()).toBe('1:01:05');
    expect(screen.getByRole('timer').getAttribute('aria-live')).toBeNull();
  });

  it('keeps counting through a signaling reconnection and restarts in another room', () => {
    seedLimen();
    render(<SessionTimer now={now} />);
    advance(10_000);
    seedLimen('resuming');
    advance(5000);
    expect(clock()).toBe('0:15');
    seedLimen('joined');
    advance(1000);
    expect(clock()).toBe('0:16');
    seedLimen('joined', 'breakout-1');
    expect(clock()).toBe('0:00');
  });

  it('is gone, with its timer, when the room is left; a new visit starts at zero', () => {
    seedLimen();
    const { unmount } = render(<SessionTimer now={now} />);
    advance(30_000);
    act(() => {
      roomStore.setState({ connection: 'idle' });
    });
    expect(screen.queryByTestId('session-timer')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    advance(60_000);
    seedLimen();
    expect(clock()).toBe('0:00');
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
