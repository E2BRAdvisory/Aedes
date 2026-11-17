import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ToastViewport } from './Toast';
import { createToastQueue } from './toastQueue';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ToastViewport', () => {
  it('renders an always-present notifications region with a polite and an assertive live list', () => {
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="Notifications" dismissLabel="Dismiss" />);
    expect(screen.getByRole('region', { name: 'Notifications' })).toBeTruthy();
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('shows info and success in the status list, warning and error in the alert list', () => {
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="Notifications" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ kind: 'info', message: 'Link copied', duration: 0 });
      queue.push({ kind: 'success', message: 'File sent', duration: 0 });
      queue.push({ kind: 'warning', message: 'Using relay', duration: 0 });
      queue.push({ kind: 'error', message: 'Camera blocked', title: 'Device error', duration: 0 });
    });
    const status = screen.getByRole('status');
    const alert = screen.getByRole('alert');
    expect(within(status).getByText('Link copied')).toBeTruthy();
    expect(within(status).getByText('File sent')).toBeTruthy();
    expect(within(alert).getByText('Using relay')).toBeTruthy();
    expect(within(alert).getByText('Camera blocked')).toBeTruthy();
    expect(within(alert).getByText('Device error')).toBeTruthy();
  });

  it('renders the message as text, never as HTML', () => {
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ message: '<img src=x onerror=alert(1)>', duration: 0 });
    });
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });

  it('dismisses with the labelled button and with Escape', async () => {
    const user = userEvent.setup();
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ message: 'one', duration: 0 });
      queue.push({ message: 'two', duration: 0 });
    });
    const [first] = screen.getAllByRole('button', { name: 'Dismiss' });
    await user.click(first as HTMLElement);
    expect(screen.queryByText('one')).toBeNull();
    await user.tab();
    await user.keyboard('{Escape}');
    expect(screen.queryByText('two')).toBeNull();
  });

  it('runs the action and then dismisses the toast', async () => {
    const user = userEvent.setup();
    const queue = createToastQueue();
    const onAction = vi.fn();
    render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ message: 'Message deleted', actionLabel: 'Undo', onAction, duration: 0 });
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onAction).toHaveBeenCalledOnce();
    expect(screen.queryByText('Message deleted')).toBeNull();
  });

  it('expires on its own, but not while the pointer is on it', () => {
    vi.useFakeTimers();
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ message: 'hover me', duration: 1000 });
    });
    const text = screen.getByText('hover me');
    fireEvent.mouseOver(text);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByText('hover me')).not.toBeNull();
    fireEvent.mouseOut(text);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText('hover me')).toBeNull();
  });

  it('does not expire while keyboard focus is inside, and only resumes when pointer and focus are both gone', () => {
    vi.useFakeTimers();
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ message: 'focus me', duration: 1000 });
    });
    const button = screen.getByRole('button', { name: 'Dismiss' });
    const text = screen.getByText('focus me');
    fireEvent.focusIn(button);
    fireEvent.mouseOver(text);
    fireEvent.mouseOut(text); // pointer leaves, focus stays
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByText('focus me')).not.toBeNull();
    fireEvent.focusOut(button);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText('focus me')).toBeNull();
  });

  it('uses plain containers, not list items, inside the live regions (valid ARIA structure)', () => {
    const queue = createToastQueue();
    render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    act(() => {
      queue.push({ message: 'one', duration: 0 });
    });
    expect(document.querySelector('.ae-toast-viewport li, .ae-toast-viewport ol')).toBeNull();
  });

  it('lives outside the app root, so a modal that makes the root inert does not silence it', () => {
    const queue = createToastQueue();
    const { container } = render(<ToastViewport queue={queue} label="N" dismissLabel="Dismiss" />);
    const region = screen.getByRole('region');
    expect(container.contains(region)).toBe(false);
    expect(region.closest('[data-ae-persistent]')).not.toBeNull();
  });
});
