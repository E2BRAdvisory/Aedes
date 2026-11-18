import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clavisService } from '../../app/services';
import { resetI18n } from '../../i18n';
import { announcer } from '../../ui/announcer';
import { toastQueue } from '../../ui/toastQueue';
import { RoomSlugPill } from './RoomSlugPill';
import { resetLimenState } from './limenTesting';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const ROOM = 'ae-room-1';

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

beforeEach(() => {
  resetLimenState();
  announcer.clear();
  toastQueue.clear();
});
afterEach(() => {
  cleanup();
  resetI18n();
  setClipboard(undefined);
  vi.useRealTimers();
});

async function withKey(): Promise<void> {
  window.history.replaceState(null, '', `/join/${ROOM}#clavis=${KEY}`);
  await act(async () => {
    await clavisService.capture(ROOM);
  });
}

describe('RoomSlugPill', () => {
  it('renders the slug as text (never as markup) in a button', () => {
    setClipboard({ writeText: vi.fn() });
    render(<RoomSlugPill slug={'<b>x</b>'} />);
    const btn = screen.getByRole('button');
    expect(btn.textContent).toBe('<b>x</b>');
    expect(btn.querySelector('b')).toBeNull();
    expect(btn.getAttribute('aria-pressed')).toBeNull();
  });

  it('one click copies <origin>/join/<slug> and announces', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ writeText });
    render(<RoomSlugPill slug={ROOM} />);
    await userEvent.click(screen.getByRole('button'));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(`${window.location.origin}/join/${ROOM}`);
    expect(announcer.getSnapshot().polite.message).toBe('Invite link copied');
  });

  it('with a key the copied link carries #clavis, which stays out of the DOM, labels, toasts and the URL', async () => {
    await withKey();
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ writeText });
    // after the capture the key is no longer in the address bar
    expect(window.location.hash).toBe('');
    const { container } = render(<RoomSlugPill slug={ROOM} />);
    await userEvent.click(screen.getByRole('button'));
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toBe(`${window.location.origin}/join/${ROOM}#clavis=${KEY}`);
    expect(container.outerHTML).not.toContain(KEY);
    expect(document.body.outerHTML).not.toContain(KEY);
    expect(announcer.getSnapshot().polite.message).not.toContain(KEY);
    expect(JSON.stringify(toastQueue.getSnapshot())).not.toContain(KEY);
    expect(window.location.href).not.toContain(KEY);
  });

  it('copies the main-room link when the slug shown is a breakout room', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ writeText });
    render(<RoomSlugPill slug="breakout-1" inviteSlug={ROOM} />);
    await userEvent.click(screen.getByRole('button'));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/join/${ROOM}`);
  });

  it('falls back to a read-only selected field when the Clipboard API is missing', async () => {
    await withKey();
    setClipboard(undefined);
    const { container } = render(<RoomSlugPill slug={ROOM} />);
    await userEvent.click(screen.getByRole('button'));
    const field = screen.getByRole<HTMLInputElement>('textbox');
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe(`${window.location.origin}/join/${ROOM}#clavis=${KEY}`);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(field.value.length);
    expect(document.activeElement).toBe(field);
    // property only: the key is not in any attribute nor in the serialised markup
    expect(field.getAttribute('value')).toBeNull();
    expect(container.outerHTML).not.toContain(KEY);
    expect(announcer.getSnapshot().polite.message).toBe('');
  });

  it('falls back when the clipboard rejects, without an unhandled rejection; Escape closes and clears the field', async () => {
    setClipboard({ writeText: vi.fn(() => Promise.reject(new DOMException('denied', 'NotAllowedError'))) });
    render(<RoomSlugPill slug={ROOM} />);
    const btn = screen.getByRole('button', { name: /Copy invite link/ });
    await userEvent.click(btn);
    const field = screen.getByRole<HTMLInputElement>('textbox');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(btn);
    expect(field.value).toBe('');
  });

  it('the copied tick goes away after a moment and the timer is cleared on unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setClipboard({ writeText: vi.fn(() => Promise.resolve()) });
    const { unmount } = render(<RoomSlugPill slug={ROOM} />);
    await act(() => {
      screen.getByRole('button').click();
      return Promise.resolve();
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('percent-encodes a slug with #, / and spaces so it cannot add a path or a fragment', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    setClipboard({ writeText });
    render(<RoomSlugPill slug="a b/c#d?e" />);
    await userEvent.click(screen.getByRole('button'));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/join/a%20b%2Fc%23d%3Fe`);
  });

  it('a clipboard write that settles after unmount touches nothing (no state update, no announcement)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolve: () => void = () => undefined;
    setClipboard({ writeText: vi.fn(() => new Promise<void>((r) => (resolve = r))) });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = render(<RoomSlugPill slug={ROOM} />);
    await userEvent.click(screen.getByRole('button'));
    unmount();
    await act(async () => {
      resolve();
      await Promise.resolve();
    });
    expect(announcer.getSnapshot().polite.message).toBe('');
    expect(vi.getTimerCount()).toBe(0);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('the manual-copy popover closes and empties the field on a press outside', async () => {
    setClipboard(undefined);
    render(
      <div>
        <RoomSlugPill slug={ROOM} />
        <button type="button">elsewhere</button>
      </div>,
    );
    await userEvent.click(screen.getByRole('button', { name: /Copy invite link/ }));
    const field = screen.getByRole<HTMLInputElement>('textbox');
    expect(field.value).not.toBe('');
    await userEvent.click(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(field.value).toBe('');
  });
});
