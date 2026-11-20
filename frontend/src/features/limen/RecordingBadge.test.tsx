import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { fakeRecording, resetRecordingState, setRecordingState, type FakeRecording } from '../recording/testing';
import { LimenHeader } from './LimenHeader';
import { RecordingBadge } from './RecordingBadge';
import { seedLimen } from './limenTesting';

let api: FakeRecording;
beforeEach(() => {
  vi.useFakeTimers();
  resetRecordingState();
  api = fakeRecording();
});
afterEach(() => {
  cleanup();
  resetI18n();
  resetRecordingState();
  vi.useRealTimers();
});

describe('RecordingBadge', () => {
  it('shows no badge while idle, but keeps an empty live region mounted', () => {
    const { container } = render(<RecordingBadge />);
    expect(container.querySelector('.ae-rec')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the live region survives from idle to recording (same node, text inserted: the first appearance is announced)', () => {
    const { container } = render(<RecordingBadge />);
    const region = screen.getByRole('status');
    setRecordingState('recording');
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe('Recording');
    expect(container.querySelector('.ae-rec')).not.toBeNull();
    setRecordingState('idle');
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe('');
  });

  it('shows the state as text and the clock in a timer role, apart from the live region', () => {
    api.elapsed = 65_000;
    setRecordingState('recording');
    const { container } = render(<RecordingBadge />);
    expect(screen.getByRole('status').textContent).toBe('Recording');
    const timer = screen.getByRole('timer');
    expect(timer.textContent).toBe('1:05');
    expect(timer.getAttribute('aria-label')).toBe('Recording time');
    expect(screen.getByRole('status').contains(timer)).toBe(false); // the clock never speaks every second
    expect(container.querySelector('.ae-rec')?.getAttribute('data-state')).toBe('recording');
  });

  it('ticks once a second while recording and stops when the component unmounts', () => {
    setRecordingState('recording');
    const { unmount } = render(<RecordingBadge />);
    expect(screen.getByRole('timer').textContent).toBe('0:00');
    api.elapsed = 1000;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('timer').textContent).toBe('0:01');
    api.elapsed = 3000;
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByRole('timer').textContent).toBe('0:03');
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('paused: the word changes, the clock is frozen, no timer runs', () => {
    api.elapsed = 5000;
    setRecordingState('recording');
    render(<RecordingBadge />);
    api.elapsed = 5000;
    setRecordingState('paused');
    expect(screen.getByRole('status').textContent).toBe('Recording paused');
    expect(screen.getByRole('timer').textContent).toBe('0:05');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('saving: says so, keeps the final time and runs no timer', () => {
    api.elapsed = 61_000;
    setRecordingState('recording');
    render(<RecordingBadge />);
    setRecordingState('stopping');
    expect(screen.getByRole('status').textContent).toBe('Saving the recording');
    expect(screen.getByRole('timer').textContent).toBe('1:01');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('disappears when the recording ends and the interval goes with it', () => {
    setRecordingState('recording');
    const { container } = render(<RecordingBadge />);
    expect(vi.getTimerCount()).toBe(1);
    setRecordingState('idle');
    expect(container.querySelector('.ae-rec')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is part of the Limen header, after the ICE status, and is not a tab stop', () => {
    seedLimen();
    setRecordingState('recording');
    const { container } = render(<LimenHeader slug="ae-room-1" />);
    const header = container.querySelector('header');
    const badge = header?.querySelector('.ae-rec');
    expect(badge).not.toBeNull();
    const kids = [...(header?.children ?? [])];
    expect(kids.indexOf(badge as Element)).toBeGreaterThan(kids.findIndex((el) => el.classList.contains('ae-ice')));
    expect(badge?.querySelectorAll('button, [tabindex]')).toHaveLength(0);
  });
});
