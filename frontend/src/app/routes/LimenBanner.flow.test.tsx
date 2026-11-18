// Flow test: the banner driven by the real bus -> store bindings (lives in app/ because it needs the event bus value).
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type EventBus } from '../../core/events/EventBus';
import { resetI18n } from '../../i18n';
import { bindStores } from '../../store/bindings';
import { roomStore } from '../../store/roomStore';
import { joined, peerInfo, srv } from '../../store/testing';
import { ConnectionBanner } from '../../features/limen/ConnectionBanner';
import { resetLimenState } from '../../features/limen/limenTesting';

let bus: EventBus;
let unbind: () => void;

beforeEach(() => {
  resetLimenState();
  bus = createEventBus();
  unbind = bindStores(bus);
  act(() => {
    bus.emit('room.joined', srv('room.joined', joined('r1', peerInfo('me'), [])));
  });
});
afterEach(() => {
  unbind();
  cleanup();
  resetI18n();
  vi.useRealTimers();
});

const shutdown = (ms: number) => {
  act(() => {
    bus.emit('session.shutdown', srv('session.shutdown', { reason: 'restart', message: 'x', reconnectAfterMs: ms }));
  });
};

describe('ConnectionBanner (driven by the real store flow)', () => {
  it('shows nothing while connected', () => {
    const { container } = render(<ConnectionBanner />);
    expect(container.textContent).toBe('');
  });

  it('network loss: a polite status, dismissible, back at the next episode', async () => {
    render(<ConnectionBanner />);
    act(() => {
      bus.emit('signaling.state', { state: 'reconnecting' });
    });
    expect(screen.getByRole('status').textContent).toContain('Connection to the server lost');
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    act(() => {
      roomStore.getState().setConnection('joined');
    });
    act(() => {
      roomStore.getState().setConnection('resuming');
    });
    expect(screen.getByRole('status')).not.toBeNull();
  });

  it('announced shutdown: says the server is restarting and counts down; the status text itself has no number', () => {
    vi.useFakeTimers();
    const { container } = render(<ConnectionBanner />);
    shutdown(3000);
    expect(screen.getByRole('status').textContent).toContain('The server is restarting');
    expect(screen.getByRole('status').textContent).not.toMatch(/\d/);
    expect(container.querySelector('.ae-limen__banner-count')?.textContent).toBe('in about 3 s');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.querySelector('.ae-limen__banner-count')?.textContent).toBe('in about 2 s');
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(container.querySelector('.ae-limen__banner-count')).toBeNull();
    expect(vi.getTimerCount()).toBe(0); // still resuming, but the countdown timer stopped at 0
  });

  it('clears the countdown timer when the session resumes and on unmount', () => {
    vi.useFakeTimers();
    const { unmount } = render(<ConnectionBanner />);
    shutdown(3000);
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      bus.emit('room.joined', srv('room.joined', joined('r1', peerInfo('me'), [], { resumed: true })));
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.queryByRole('status')).toBeNull();
    shutdown(2000);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a mangled hint shows the text without a number', () => {
    const { container } = render(<ConnectionBanner />);
    shutdown(Number.NaN);
    expect(screen.getByRole('status').textContent).toContain('The server is restarting');
    expect(container.querySelector('.ae-limen__banner-count')).toBeNull();
  });
});
