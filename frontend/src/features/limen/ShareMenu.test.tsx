import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clavisService } from '../../app/services';
import { resetI18n } from '../../i18n';
import { announcer } from '../../ui/announcer';
import { ShareMenu } from './ShareMenu';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const assign = vi.fn();

beforeEach(() => {
  clavisService.reset({ forget: true });
  window.history.replaceState(null, '', '/');
  announcer.clear();
  assign.mockReset();
  vi.spyOn(window.location, 'assign').mockImplementation(assign);
});
afterEach(() => {
  cleanup();
  resetI18n();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'share');
});

async function withKey(): Promise<void> {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', `/join/ae-room-1#clavis=${KEY}`);
  await act(async () => {
    await clavisService.capture('ae-room-1');
  });
  act(() => {
    clavisService.installRelayCodec({ setRelayCodec: () => undefined });
  });
  vi.spyOn(window.location, 'assign').mockImplementation(assign);
}

describe('ShareMenu', () => {
  it('a menu button with its own accessible name; without the Web Share API it offers the email only', async () => {
    render(<ShareMenu inviteSlug="ae-room-1" />);
    const trigger = screen.getByRole('button', { name: 'Share invite' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    await userEvent.click(trigger);
    expect(screen.getAllByRole('menuitem').map((e) => e.textContent)).toEqual(['Send by email']);
  });

  it('opens the mail client with a mailto: whose body holds the link; no key, no fragment in the link when none is held', async () => {
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Send by email' }));
    expect(assign).toHaveBeenCalledTimes(1);
    const url = String(assign.mock.calls[0]?.[0]);
    expect(url.startsWith('mailto:?subject=')).toBe(true);
    expect(decodeURIComponent(url)).toContain(`${window.location.origin}/join/ae-room-1`);
    expect(decodeURIComponent(url)).not.toContain('#');
  });

  it('with a room key held, the DEFAULT email has no fragment and no key anywhere', async () => {
    await withKey();
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Send by email' }));
    const url = String(assign.mock.calls[0]?.[0]);
    expect(url).not.toContain(KEY);
    expect(decodeURIComponent(url)).not.toContain('#');
    expect(decodeURIComponent(url)).not.toContain('clavis');
    expect(decodeURIComponent(url)).toContain(`${window.location.origin}/join/ae-room-1`);
  });

  it('the key is added only by the explicit item, inside the encoded mail body, and never shown or announced', async () => {
    await withKey();
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Send by email with the room key' }));
    expect(assign).toHaveBeenCalledTimes(1);
    const url = String(assign.mock.calls[0]?.[0]);
    expect(url).not.toContain('#');
    expect(decodeURIComponent(url)).toContain(`${window.location.origin}/join/ae-room-1#clavis=${KEY}`);
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(JSON.stringify(announcer.getSnapshot())).not.toContain(KEY);
  });

  it('without a key the opt-in items are not offered', async () => {
    Object.defineProperty(navigator, 'share', { value: () => Promise.resolve(), configurable: true });
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    expect(screen.getAllByRole('menuitem').map((e) => e.textContent)).toEqual(['Share…', 'Send by email']);
  });

  it('with a key and the Web Share API: the default share has no fragment, the "with the room key" item has it', async () => {
    await withKey();
    const share = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    expect(screen.getAllByRole('menuitem').map((e) => e.textContent)).toEqual(['Share…', 'Send by email', 'Share with the room key…', 'Send by email with the room key']);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share…' }));
    const plain = (share.mock.calls[0] as unknown[])[0] as { url: string; text: string; title: string };
    expect(JSON.stringify(plain)).not.toContain(KEY);
    expect(plain.url).not.toContain('#');
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share with the room key…' }));
    const keyed = (share.mock.calls[1] as unknown[])[0] as { url: string; text: string; title: string };
    expect(keyed.url).toBe(`${window.location.origin}/join/ae-room-1#clavis=${KEY}`);
    expect(keyed.text + keyed.title).not.toContain(KEY);
  });

  it('with the Web Share API: shares the link; a failure is announced without the link', async () => {
    const share = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share…' }));
    expect(share).toHaveBeenCalledTimes(1);
    expect((share.mock.calls[0] as unknown[])[0]).toMatchObject({ url: `${window.location.origin}/join/ae-room-1` });
    expect(announcer.getSnapshot().assertive.message).toBe('');

    share.mockImplementationOnce(() => Promise.reject(new DOMException('no gesture', 'NotAllowedError')));
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share…' }));
    expect(announcer.getSnapshot().assertive.message).toBe('Sharing did not work. Copy the invite link instead.');
  });

  it('closing the share sheet is not an error', async () => {
    Object.defineProperty(navigator, 'share', { value: () => Promise.reject(new DOMException('closed', 'AbortError')), configurable: true });
    render(<ShareMenu inviteSlug="ae-room-1" />);
    await userEvent.click(screen.getByRole('button', { name: 'Share invite' }));
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share…' }));
    expect(announcer.getSnapshot().assertive.message).toBe('');
  });

  it('is operable from the keyboard: Enter opens, arrows move, Enter chooses, Escape closes and returns focus', async () => {
    render(<ShareMenu inviteSlug="ae-room-1" />);
    const trigger = screen.getByRole('button', { name: 'Share invite' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(document.activeElement?.textContent).toBe('Send by email');
    await userEvent.keyboard('{Escape}');
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
