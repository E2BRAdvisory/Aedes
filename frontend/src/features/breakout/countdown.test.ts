import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WARNING_MS, formatRemaining, remainingMs, useRemaining } from './countdown';

describe('remainingMs: the end is in server time, the clock offset corrects the local clock', () => {
  it('endsAt minus (local now + offset), never negative; null for a session without an end', () => {
    expect(remainingMs(10_000, 0, 4_000)).toBe(6_000);
    expect(remainingMs(10_000, 2_000, 4_000)).toBe(4_000); // the server clock is 2 s ahead of ours
    expect(remainingMs(10_000, -2_000, 4_000)).toBe(8_000);
    expect(remainingMs(10_000, 0, 20_000)).toBe(0);
    expect(remainingMs(0, 0, 1)).toBeNull();
    expect(remainingMs(undefined, 0, 1)).toBeNull();
  });
  it('the warning is the last minute', () => {
    expect(WARNING_MS).toBe(60_000);
  });
});

describe('formatRemaining', () => {
  it.each([
    [0, '0:00'],
    [999, '0:01'],
    [1000, '0:01'],
    [59_000, '0:59'],
    [60_000, '1:00'],
    [754_000, '12:34'],
    [3_599_000, '59:59'],
    [3_600_000, '1:00:00'],
    [4 * 3_600_000, '4:00:00'],
    [-5, '0:00'],
  ])('%d ms is %s', (ms, text) => {
    expect(formatRemaining(ms)).toBe(text);
  });
});

describe('useRemaining', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks every second, stops at zero, and has nothing to tick without an end', () => {
    const { result, unmount } = renderHook(() => useRemaining(1_003_000, 0));
    expect(result.current).toBe(3_000);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBe(2_000);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(result.current).toBe(0);
    expect(vi.getTimerCount()).toBe(0); // done: the interval is gone
    unmount();
    const none = renderHook(() => useRemaining(0, 0));
    expect(none.result.current).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases its timer on unmount, and follows a new end', () => {
    const { result, rerender, unmount } = renderHook(({ end }) => useRemaining(end, 0), { initialProps: { end: 1_010_000 } });
    expect(vi.getTimerCount()).toBe(1);
    rerender({ end: 1_020_000 });
    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(result.current).toBe(20_000);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
