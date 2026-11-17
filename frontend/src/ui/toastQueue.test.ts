import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createToastQueue, DEFAULT_DURATION_MS } from './toastQueue';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('toast queue', () => {
  it('pushes toasts oldest first, with kind defaults, and returns the id', () => {
    const queue = createToastQueue();
    const id = queue.push({ message: 'Hello' });
    expect(queue.getSnapshot()).toEqual([{ id, kind: 'info', message: 'Hello', duration: DEFAULT_DURATION_MS.info }]);
    queue.push({ kind: 'error', message: 'Boom', title: 'Failed' });
    expect(queue.getSnapshot().map((t) => t.kind)).toEqual(['info', 'error']);
    expect(queue.getSnapshot()[1]?.duration).toBe(DEFAULT_DURATION_MS.error);
  });

  it('auto-dismisses after the duration', () => {
    const queue = createToastQueue();
    queue.push({ message: 'bye', duration: 1000 });
    vi.advanceTimersByTime(999);
    expect(queue.getSnapshot()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(queue.getSnapshot()).toHaveLength(0);
  });

  it('keeps a toast with duration 0 until it is dismissed', () => {
    const queue = createToastQueue();
    const id = queue.push({ message: 'sticky', duration: 0 });
    vi.advanceTimersByTime(60_000);
    expect(queue.getSnapshot()).toHaveLength(1);
    queue.dismiss(id);
    expect(queue.getSnapshot()).toHaveLength(0);
  });

  it('caps the visible toasts and promotes waiting ones in FIFO order as slots free up', () => {
    const queue = createToastQueue({ maxVisible: 2 });
    const a = queue.push({ message: 'a', duration: 0 });
    queue.push({ message: 'b', duration: 0 });
    queue.push({ message: 'c', duration: 0 });
    queue.push({ message: 'd', duration: 0 });
    expect(queue.getSnapshot().map((t) => t.message)).toEqual(['a', 'b']);
    expect(queue.getPendingCount()).toBe(2);
    queue.dismiss(a);
    expect(queue.getSnapshot().map((t) => t.message)).toEqual(['b', 'c']);
    expect(queue.getPendingCount()).toBe(1);
  });

  it('starts the timer of a waiting toast only when it becomes visible', () => {
    const queue = createToastQueue({ maxVisible: 1 });
    const first = queue.push({ message: 'a', duration: 0 });
    queue.push({ message: 'b', duration: 1000 });
    vi.advanceTimersByTime(5000);
    expect(queue.getSnapshot().map((t) => t.message)).toEqual(['a']);
    queue.dismiss(first);
    vi.advanceTimersByTime(999);
    expect(queue.getSnapshot().map((t) => t.message)).toEqual(['b']);
    vi.advanceTimersByTime(1);
    expect(queue.getSnapshot()).toHaveLength(0);
  });

  it('updates a toast with the same id in place and restarts its timer (no duplicates)', () => {
    const queue = createToastQueue();
    queue.push({ id: 'net', message: 'Reconnecting', duration: 1000 });
    vi.advanceTimersByTime(800);
    queue.push({ id: 'net', message: 'Reconnecting (2)', duration: 1000 });
    expect(queue.getSnapshot().map((t) => t.message)).toEqual(['Reconnecting (2)']);
    vi.advanceTimersByTime(800);
    expect(queue.getSnapshot()).toHaveLength(1);
    vi.advanceTimersByTime(200);
    expect(queue.getSnapshot()).toHaveLength(0);
  });

  it('updates a waiting toast with the same id without duplicating it', () => {
    const queue = createToastQueue({ maxVisible: 1 });
    queue.push({ message: 'a', duration: 0 });
    queue.push({ id: 'w', message: 'old', duration: 0 });
    queue.push({ id: 'w', message: 'new', duration: 0 });
    expect(queue.getPendingCount()).toBe(1);
    queue.dismiss(queue.getSnapshot()[0]?.id ?? '');
    expect(queue.getSnapshot().map((t) => t.message)).toEqual(['new']);
  });

  it('pauses the timer and resumes with the remaining time', () => {
    const queue = createToastQueue();
    const id = queue.push({ message: 'x', duration: 1000 });
    vi.advanceTimersByTime(600);
    queue.pause(id);
    vi.advanceTimersByTime(10_000);
    expect(queue.getSnapshot()).toHaveLength(1);
    queue.resume(id);
    vi.advanceTimersByTime(399);
    expect(queue.getSnapshot()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(queue.getSnapshot()).toHaveLength(0);
  });

  it('clear drops visible and waiting toasts and cancels their timers', () => {
    const queue = createToastQueue({ maxVisible: 1 });
    queue.push({ message: 'a', duration: 1000 });
    queue.push({ message: 'b', duration: 1000 });
    queue.clear();
    expect(queue.getSnapshot()).toHaveLength(0);
    expect(queue.getPendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('notifies subscribers on change only, and unsubscribes', () => {
    const queue = createToastQueue();
    const listener = vi.fn();
    const off = queue.subscribe(listener);
    const id = queue.push({ message: 'a', duration: 0 });
    expect(listener).toHaveBeenCalledTimes(1);
    queue.dismiss('unknown');
    expect(listener).toHaveBeenCalledTimes(1);
    const snapshot = queue.getSnapshot();
    expect(queue.getSnapshot()).toBe(snapshot);
    off();
    queue.dismiss(id);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('leaves no timers behind once everything has expired', () => {
    const queue = createToastQueue();
    queue.push({ message: 'a' });
    queue.push({ kind: 'error', message: 'b' });
    vi.advanceTimersByTime(60_000);
    expect(queue.getSnapshot()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
