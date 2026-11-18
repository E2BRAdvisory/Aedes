import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { announcer } from '../../ui';
import { PasswordDialog, type PasswordDialogProps } from './PasswordDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setup(props: Partial<PasswordDialogProps> = {}) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const onUnblocked = vi.fn();
  const view = render(<PasswordDialog open mode="required" onSubmit={onSubmit} onCancel={onCancel} onUnblocked={onUnblocked} {...props} />);
  return { onSubmit, onCancel, onUnblocked, view };
}

afterEach(() => {
  cleanup();
  announcer.clear();
  vi.useRealTimers();
});

describe('PasswordDialog', () => {
  it('is a labelled modal dialog with the field focused', () => {
    setup();
    const dialog = screen.getByRole('dialog', { name: 'This room is protected' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const input = screen.getByLabelText<HTMLInputElement>('Room password');
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('off');
    expect(document.activeElement).toBe(input);
  });

  it('hands the password to the callback once and forgets it', async () => {
    const user = userEvent.setup();
    const { onSubmit } = setup();
    await user.type(screen.getByLabelText('Room password'), 's3cret{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('s3cret');
    expect(screen.getByLabelText<HTMLInputElement>('Room password').value).toBe('');
  });

  it('does not submit an empty password', async () => {
    const user = userEvent.setup();
    const { onSubmit } = setup();
    await user.type(screen.getByLabelText('Room password'), '{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('refuses a password over 128 bytes without sending it', () => {
    const { onSubmit } = setup();
    const input = screen.getByLabelText('Room password');
    fireEvent.change(input, { target: { value: 'é'.repeat(65) } }); // 130 bytes
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('That password is too long.');
  });

  it('shows a wrong password as an alert, never echoing it', () => {
    setup({ mode: 'invalid' });
    expect(screen.getByRole('alert').textContent).toBe('Wrong password. Try again.');
  });

  it('closes on Escape and on Cancel', async () => {
    const user = userEvent.setup();
    const { onCancel } = setup();
    await user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it('keeps focus inside the dialog (Tab wraps)', async () => {
    const user = userEvent.setup();
    setup();
    const dialog = screen.getByRole('dialog');
    for (let i = 0; i < 8; i++) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it('while busy it cannot be dismissed and the field is disabled', () => {
    const { onCancel } = setup({ busy: true });
    expect(screen.getByLabelText<HTMLInputElement>('Room password').disabled).toBe(true);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('forgets the typed text when it is closed and reopened', () => {
    const { view, onSubmit, onCancel, onUnblocked } = setup();
    fireEvent.change(screen.getByLabelText('Room password'), { target: { value: 'leftover' } });
    view.rerender(<PasswordDialog open={false} mode="required" onSubmit={onSubmit} onCancel={onCancel} onUnblocked={onUnblocked} />);
    view.rerender(<PasswordDialog open mode="required" onSubmit={onSubmit} onCancel={onCancel} onUnblocked={onUnblocked} />);
    expect(screen.getByLabelText<HTMLInputElement>('Room password').value).toBe('');
  });
});

describe('password_blocked countdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('counts down in mm:ss, disables the form and announces coarsely', () => {
    const { onUnblocked } = setup({ mode: 'blocked', retryAfterMs: 125_000 });
    expect(screen.queryByLabelText('Room password')).toBeNull();
    expect(screen.getByTestId('pj-countdown').textContent).toContain('2:05');
    expect(screen.getByRole('button', { name: 'Join room' }).hasAttribute('disabled')).toBe(true);
    // announced once at the start, in the polite region only
    expect(announcer.getSnapshot().polite.message).toBe('Too many wrong passwords. Try again in 2:05.');
    expect(announcer.getSnapshot().assertive.message).toBe('');
    const seq = announcer.getSnapshot().polite.sequence;

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByTestId('pj-countdown').textContent).toContain('1:35');
    expect(announcer.getSnapshot().polite.sequence).toBe(seq); // no per-second chatter

    act(() => {
      vi.advanceTimersByTime(35_000); // reaches 1:00 -> the minute mark
    });
    expect(screen.getByTestId('pj-countdown').textContent).toContain('1:00');
    expect(announcer.getSnapshot().polite.message).toBe('Too many wrong passwords. Try again in 1:00.');
    expect(onUnblocked).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId('pj-countdown').textContent).toContain('0:00');
    expect(onUnblocked).toHaveBeenCalledTimes(1);
    expect(announcer.getSnapshot().polite.message).toBe('You can try the password again now.');
  });

  it('stops its timer when closed', () => {
    const { view, onSubmit, onCancel } = setup({ mode: 'blocked', retryAfterMs: 60_000 });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.rerender(<PasswordDialog open={false} mode="blocked" retryAfterMs={60_000} onSubmit={onSubmit} onCancel={onCancel} />);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to the 15 minute window without retryAfterMs', () => {
    setup({ mode: 'blocked' });
    expect(screen.getByTestId('pj-countdown').textContent).toContain('15:00');
  });
});

describe('hardening', () => {
  it('never reflects the typed password in the DOM value attribute or outerHTML', async () => {
    const user = userEvent.setup();
    setup();
    const input = screen.getByLabelText<HTMLInputElement>('Room password');
    await user.type(input, 'topsecret-xyz');
    expect(input.value).toBe('topsecret-xyz');
    expect(input.getAttribute('value')).toBeNull();
    expect(document.documentElement.outerHTML).not.toContain('topsecret-xyz');
  });

  it.each([Infinity, NaN, -5, 0, 1e300])('retryAfterMs %s gives a finite countdown', (ms) => {
    vi.useFakeTimers();
    setup({ mode: 'blocked', retryAfterMs: ms });
    const text = screen.getByTestId('pj-countdown').textContent;
    expect(text).not.toMatch(/NaN|Infinity/);
    expect(text).toMatch(/(15|1440):00/);
  });
});
