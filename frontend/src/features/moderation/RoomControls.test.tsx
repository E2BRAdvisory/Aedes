import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PasswordMaxBytes } from '../../core/signaling/protocol.gen';
import { setRoomSession } from '../../app/services';
import { resetI18n } from '../../i18n';
import { aiStore } from '../../store/aiStore';
import { chatStore } from '../../store/chatStore';
import { moderationStore } from '../../store/moderationStore';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { settingsStore } from '../../store/settingsStore';
import { collabStore } from '../../store/collabStore';
import { mediaStore } from '../../store/mediaStore';
import { peersStore } from '../../store/peersStore';
import { ModerationControls } from './ModerationControls';
import { ModerationDialogs } from './ModerationDialogs';
import { installErrorTexts, installService, other, resetModerationState, seedRoom, toastTexts } from './testing';

beforeEach(resetModerationState);
afterEach(() => {
  cleanup();
  resetI18n();
  setRoomSession(null);
  localStorage.clear();
  sessionStorage.clear();
});

const mount = () =>
  render(
    <>
      <ModerationControls />
      <ModerationDialogs />
    </>,
  );
const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('button', { name: 'Moderation' }));
};

describe('ModerationControls', () => {
  it('is absent for a guest and disappears, open menu included, when the role drops', async () => {
    const user = userEvent.setup();
    seedRoom('guest', []);
    const { container } = mount();
    expect(container.innerHTML).toBe('');
    act(() => {
      roomStore.getState().setRole('presenter');
    });
    await openMenu(user);
    expect(screen.getByRole('menu', { name: 'Moderation' })).toBeTruthy();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Moderation' })).toBeNull();
  });

  it.each([
    ['Mute everyone', 'mute'],
    ['Turn off every camera', 'hide'],
    ['Stop every screen share', 'stopScreen'],
  ] as const)('"%s" sends the room-wide command without a target', async (label, method) => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('host', [other('p1', 'guest')]);
    mount();
    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: label }));
    expect(service[method]).toHaveBeenCalledWith(undefined); // no target = every other member
  });

  it('shows the join lock as the server state and only requests the change', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', []);
    mount();
    await openMenu(user);
    const item = screen.getByRole('menuitemcheckbox', { name: 'Lock joining' });
    expect(item.getAttribute('aria-checked')).toBe('false');
    await user.click(item);
    expect(service.setJoinLock).toHaveBeenCalledWith(true);
    // the state flips only when the server says so (room.updated)
    expect(screen.getByRole('menuitemcheckbox', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('false');
    act(() => {
      roomStore.getState().applyRoomFlags({ joinLocked: true });
    });
    expect(screen.getByRole('menuitemcheckbox', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the join lock unchanged and reports the error when the server refuses', async () => {
    await installErrorTexts({ 'error.auth.forbidden': 'You do not have permission to do that.' });
    const user = userEvent.setup();
    installService({ ok: false, code: 'auth.forbidden' });
    seedRoom('presenter', []);
    mount();
    await openMenu(user);
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Lock joining' }));
    await waitFor(() => {
      expect(toastTexts()).toEqual(['You do not have permission to do that.']);
    });
    expect(roomStore.getState().joinLocked).toBe(false);
  });
});

describe('RoomLock', () => {
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: /Lock room|Room lock/ }));
    return screen.getByRole('dialog');
  };

  it('sends the password once, wipes it, and keeps it out of stores, storage and the URL', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', []);
    mount();
    const dialog = await open(user);
    const field = within(dialog).getByLabelText('Room password');
    expect(document.activeElement).toBe(field);
    expect((field as HTMLInputElement).type).toBe('password');
    await user.type(field, 's3cret-pass');
    await user.click(within(dialog).getByRole('button', { name: 'Lock room' }));
    expect(service.setRoomLock).toHaveBeenCalledTimes(1);
    expect(service.setRoomLock).toHaveBeenCalledWith('s3cret-pass');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const everywhere = JSON.stringify([
      roomStore.getState(),
      moderationStore.getState(),
      uiStore.getState(),
      settingsStore.getState(),
      chatStore.getState().messages,
      collabStore.getState(),
      mediaStore.getState(),
      aiStore.getState(),
      Object.fromEntries(peersStore.getState().peers),
      Object.entries(localStorage),
      Object.entries(sessionStorage),
      toastTexts(),
      window.location.href,
      document.body.innerHTML,
    ]);
    expect(everywhere).not.toContain('s3cret-pass');
  });

  it('keeps the typed password out of the DOM attribute and outerHTML, and empties the field after send and on close', async () => {
    const user = userEvent.setup();
    installService();
    seedRoom('presenter', []);
    mount();
    let dialog = await open(user);
    const field = within(dialog).getByLabelText<HTMLInputElement>('Room password');
    await user.type(field, 'hunter2-secret');
    expect(field.value).toBe('hunter2-secret');
    expect(field.getAttribute('value')).toBeNull();
    expect(document.body.outerHTML).not.toContain('hunter2-secret');
    await user.click(within(dialog).getByRole('button', { name: 'Lock room' }));
    expect(field.value).toBe('');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    dialog = await open(user);
    const again = within(dialog).getByLabelText<HTMLInputElement>('Room password');
    await user.type(again, 'second-secret');
    await user.keyboard('{Escape}');
    expect(again.value).toBe('');
    expect(document.body.outerHTML).not.toContain('second-secret');
  });

  it('refuses an empty password and one over the byte limit (counted in UTF-8 bytes)', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', []);
    mount();
    const dialog = await open(user);
    const lock = within(dialog).getByRole('button', { name: 'Lock room' });
    expect(lock.hasAttribute('disabled')).toBe(true);
    await user.click(within(dialog).getByLabelText('Room password'));
    await user.paste('é'.repeat(PasswordMaxBytes / 2 + 1)); // 2 bytes each: 130 bytes, 65 characters
    expect(within(dialog).getByRole('alert').textContent).toBe('The password is too long.');
    expect(lock.hasAttribute('disabled')).toBe(true);
    await user.keyboard('{Enter}');
    expect(service.setRoomLock).not.toHaveBeenCalled();
  });

  it('wipes the password and stays open with the error when the server refuses', async () => {
    await installErrorTexts({ 'error.client.timeout': 'The server did not answer in time.' });
    const user = userEvent.setup();
    installService({ ok: false, code: 'client.timeout' });
    seedRoom('presenter', []);
    mount();
    const dialog = await open(user);
    await user.type(within(dialog).getByLabelText('Room password'), 'abc');
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(toastTexts()).toEqual(['The server did not answer in time.']);
    });
    expect(within(screen.getByRole('dialog')).getByLabelText<HTMLInputElement>('Room password').value).toBe('');
    const field = within(screen.getByRole('dialog')).getByLabelText<HTMLInputElement>('Room password');
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    const error = within(screen.getByRole('dialog')).getByRole('alert');
    expect(error.textContent).toBe('The server did not answer in time.');
    expect(field.getAttribute('aria-describedby')).toBe(error.id);
    expect(error.textContent).not.toContain('abc');
    await user.type(field, 'x');
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull();
  });

  it('offers to remove the lock when the room is locked (server state) and sends null', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', []);
    act(() => {
      roomStore.getState().applyRoomFlags({ locked: true });
    });
    mount();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'Remove lock' }));
    expect(service.setRoomLock).toHaveBeenCalledWith(null);
  });

  it('closes when the role drops while the dialog is open, discarding the typed password', async () => {
    const user = userEvent.setup();
    installService();
    seedRoom('presenter', []);
    mount();
    const dialog = await open(user);
    await user.type(within(dialog).getByLabelText('Room password'), 'typed');
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain('typed');
  });

  it('Escape cancels without sending', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('presenter', []);
    mount();
    await open(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(service.setRoomLock).not.toHaveBeenCalled();
  });
});

describe('EjectAll and leave for all', () => {
  it('"Remove everyone" confirms first and sends eject_all once', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('host', [other('p1', 'guest')]);
    mount();
    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Remove everyone…' }));
    const dialog = screen.getByRole('alertdialog');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(service.ejectAll).not.toHaveBeenCalled();
    await user.type(within(dialog).getByLabelText('Reason (optional)'), 'end of class');
    await user.click(within(dialog).getByRole('button', { name: 'Remove everyone' }));
    expect(service.ejectAll).toHaveBeenCalledWith('end of class');
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Removed everyone from the room']);
    });
  });

  it('"Leave for everyone" leaves only after the server confirmed the ejection', async () => {
    const user = userEvent.setup();
    const service = installService();
    const leave = vi.fn();
    setRoomSession({ start: vi.fn(), leave });
    seedRoom('host', [other('p1', 'guest')]);
    mount();
    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Leave for everyone…' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Leave for everyone' }));
    await waitFor(() => {
      expect(leave).toHaveBeenCalledTimes(1);
    });
    expect(service.ejectAll).toHaveBeenCalledTimes(1);
  });

  it('"Leave for everyone" does not leave when the server refuses', async () => {
    await installErrorTexts({ 'error.auth.forbidden': 'You do not have permission to do that.' });
    const user = userEvent.setup();
    installService({ ok: false, code: 'auth.forbidden' });
    const leave = vi.fn();
    setRoomSession({ start: vi.fn(), leave });
    seedRoom('presenter', []);
    mount();
    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Leave for everyone…' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Leave for everyone' }));
    await waitFor(() => {
      expect(toastTexts()).toEqual(['You do not have permission to do that.']);
    });
    expect(leave).not.toHaveBeenCalled();
  });

  it('Cancel sends nothing', async () => {
    const user = userEvent.setup();
    const service = installService();
    seedRoom('host', []);
    mount();
    await openMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Remove everyone…' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(service.ejectAll).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
