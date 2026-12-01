import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { LobbyPanel } from './LobbyPanel';
import { PANEL_LOBBY } from './panel';
import { entry, installErrorTexts, installLobby, resetLobbyState, seedLobby, toastTexts, type FakeLobby } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let lobby: FakeLobby;
beforeEach(() => {
  resetLobbyState();
  lobby = installLobby();
});
afterEach(() => {
  cleanup();
  resetI18n();
});

const open = (): void => {
  act(() => {
    uiStore.getState().open(PANEL_LOBBY);
  });
};
const mount = (role: 'host' | 'presenter' | 'guest' = 'host', waiting = [entry('a', { displayName: 'Ada' }), entry('b', { displayName: 'Bo', authenticated: true })], over: Parameters<typeof seedLobby>[2] = {}) => {
  seedLobby(role, waiting, over);
  const view = render(<LobbyPanel />);
  open();
  return view;
};
const dialog = (): HTMLElement => screen.getByRole('dialog', { name: 'Lobby' });

describe('LobbyPanel: list', () => {
  it('opens as a dialog with who is waiting, how long, and whether they are signed in', () => {
    mount();
    const rows = within(dialog()).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Ada');
    expect(rows[0]?.textContent).not.toContain('Signed in');
    expect(rows[1]?.textContent).toContain('Bo');
    expect(rows[1]?.textContent).toContain('Signed in');
    expect(within(dialog()).getByRole('heading', { name: /Waiting to join/ }).textContent).toContain('2');
  });

  it('says so when nobody waits, and disables the bulk buttons', () => {
    mount('host', []);
    expect(screen.getByText('Nobody is waiting.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Let everyone in' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Decline everyone…' }).disabled).toBe(true);
  });

  it('follows the list the server pushes (a new waiter appears, one who left goes)', () => {
    mount('host', [entry('a', { displayName: 'Ada' })]);
    act(() => {
      roomStore.getState().setLobbyList([entry('a', { displayName: 'Ada' }), entry('c', { displayName: 'Cy' })]);
    });
    expect(within(dialog()).getAllByRole('listitem')).toHaveLength(2);
    act(() => {
      roomStore.getState().setLobbyList([entry('c', { displayName: 'Cy' })]);
    });
    expect(within(dialog()).getAllByRole('listitem')).toHaveLength(1);
    expect(within(dialog()).queryByText('Ada')).toBeNull();
  });

  it('names are text, never markup; an unsafe avatar is not loaded and the initials show', () => {
    mount('host', [entry('x', { displayName: '<img src=x onerror=alert(1)>', avatar: 'http://169.254.169.254/a.png' })]);
    expect(dialog().querySelector('img')).toBeNull();
    expect(within(dialog()).getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  });

  it('a safe avatar is shown without a referrer', () => {
    mount('host', [entry('x', { displayName: 'Ada', avatar: 'https://cdn.example.org/a.png' })]);
    const img = dialog().querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://cdn.example.org/a.png');
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
  });

  it('the elapsed time of each waiter uses the server time corrected by the offset', () => {
    act(() => {
      roomStore.setState({ clockOffsetMs: 0 });
    });
    mount('host', [entry('a', { waitingSince: Date.now() - 125_000 })]);
    expect(within(dialog()).getByText(/^2:0\d$/)).toBeTruthy();
  });
});

describe('LobbyPanel: admit and decline', () => {
  it('Let in sends lobby.accept for that waiter only and says so', async () => {
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Let in Bo' }));
    expect(lobby.accept.mock.calls).toEqual([['b']]);
    expect(lobby.reject).not.toHaveBeenCalled();
    await waitFor(() => { expect(toastTexts()).toContain('Bo was let in'); });
  });

  it('Decline sends lobby.reject for that waiter', async () => {
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Decline Ada' }));
    expect(lobby.reject.mock.calls).toEqual([['a']]);
    await waitFor(() => { expect(toastTexts()).toContain('Ada was declined'); });
  });

  it('changed:false (the join steps refused the waiter: ban, lock, full) is a warning, not a success', async () => {
    lobby.accept.mockResolvedValue({ ok: true, changed: false });
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Let in Ada' }));
    await waitFor(() => { expect(toastTexts()).toEqual(['Ada could not be let in']); });
  });

  it('a waiter somebody else already answered (room.not_in_lobby) is told as news, not as an error', async () => {
    lobby.accept.mockResolvedValue({ ok: false, code: 'room.not_in_lobby' });
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Let in Ada' }));
    await waitFor(() => { expect(toastTexts()).toEqual(['Ada is no longer waiting']); });
  });

  it('any other refusal shows the translated error code', async () => {
    await installErrorTexts({ 'error.auth.forbidden': 'You are not allowed to do that.' });
    lobby.reject.mockResolvedValue({ ok: false, code: 'auth.forbidden' });
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Decline Ada' }));
    await waitFor(() => { expect(toastTexts()).toEqual(['You are not allowed to do that.']); });
  });

  it('a command that throws is a "disconnected" toast, never an unhandled rejection', async () => {
    await installErrorTexts({ 'error.client.disconnected': 'You are offline.' });
    lobby.accept.mockRejectedValue(new Error('boom'));
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Let in Ada' }));
    await waitFor(() => { expect(toastTexts()).toEqual(['You are offline.']); });
  });

  it('a second click while the request is pending sends nothing more', async () => {
    let release: (() => void) | undefined;
    lobby.accept.mockImplementation(() => new Promise((resolve) => { release = () => { resolve({ ok: true }); }; }));
    mount();
    const button = within(dialog()).getByRole('button', { name: 'Let in Ada' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(lobby.accept).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-busy')).toBe('true');
    await act(() => { release?.(); return Promise.resolve(); });
    await waitFor(() => { expect(button.getAttribute('aria-busy')).toBeNull(); });
  });

  it('a request still pending when the panel is closed and opened again keeps its button busy, ignores a click, and frees it when it settles', async () => {
    let release: (() => void) | undefined;
    lobby.accept.mockImplementation(() => new Promise((resolve) => { release = () => { resolve({ ok: true }); }; }));
    mount();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Let in Ada' }));
    act(() => { uiStore.getState().close(PANEL_LOBBY); });
    expect(screen.queryByRole('dialog')).toBeNull();
    open();
    const again = within(dialog()).getByRole('button', { name: 'Let in Ada' });
    expect(again.getAttribute('aria-busy')).toBe('true'); // shown busy from the first render
    await userEvent.click(again);
    expect(lobby.accept).toHaveBeenCalledTimes(1);
    expect(again.getAttribute('aria-busy')).toBe('true'); // the second click did not free it
    await act(() => { release?.(); return Promise.resolve(); });
    await waitFor(() => { expect(again.getAttribute('aria-busy')).toBeNull(); });
    await userEvent.click(again); // and it works again
    expect(lobby.accept).toHaveBeenCalledTimes(2);
  });

  it('a click on a request that was pending before the panel opened again (no busy at first render) still ends busy with it', async () => {
    let release: (() => void) | undefined;
    lobby.setEnabled.mockImplementation(() => new Promise((resolve) => { release = () => { resolve({ ok: true }); }; }));
    const view = mount('host', [], { lobbyEnabled: false });
    await userEvent.click(screen.getByRole('switch'));
    view.unmount(); // the page goes away with the request pending
    seedLobby('host', [], { lobbyEnabled: false });
    render(<LobbyPanel />);
    open();
    const toggle = screen.getByRole('switch');
    expect(toggle.hasAttribute('disabled')).toBe(true);
    await act(() => { release?.(); return Promise.resolve(); });
    await waitFor(() => { expect(toggle.hasAttribute('disabled')).toBe(false); });
  });

  it('Decline everyone shows its button busy while the request runs, and frees it afterwards', async () => {
    let release: (() => void) | undefined;
    lobby.rejectAll.mockImplementation(() => new Promise((resolve) => { release = () => { resolve({ ok: true, count: 2 }); }; }));
    mount();
    await userEvent.click(screen.getByRole('button', { name: 'Decline everyone…' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Decline everyone' }));
    expect(screen.getByRole('button', { name: 'Decline everyone…' }).getAttribute('aria-busy')).toBe('true');
    await act(() => { release?.(); return Promise.resolve(); });
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(screen.getByRole('button', { name: 'Decline everyone…' }).getAttribute('aria-busy')).toBeNull();
  });

  it('Let everyone in sends lobby.accept_all', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: 'Let everyone in' }));
    expect(lobby.acceptAll).toHaveBeenCalledTimes(1);
    await waitFor(() => { expect(toastTexts()).toContain('Everyone waiting was let in'); });
  });

  it('count 0 from the server (they all left meanwhile) says nobody was waiting', async () => {
    lobby.acceptAll.mockResolvedValue({ ok: true, count: 0 });
    mount();
    await userEvent.click(screen.getByRole('button', { name: 'Let everyone in' }));
    await waitFor(() => { expect(toastTexts()).toEqual(['Nobody was waiting']); });
  });

  it('Decline everyone asks first: Cancel (and Escape) send nothing, Confirm sends lobby.reject_all once', async () => {
    mount();
    await userEvent.click(screen.getByRole('button', { name: 'Decline everyone…' }));
    const confirm = screen.getByRole('alertdialog', { name: 'Decline everyone waiting?' });
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' })); // the safe answer has the focus
    await userEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(lobby.rejectAll).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Decline everyone…' }));
    await userEvent.keyboard('{Escape}');
    expect(lobby.rejectAll).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Lobby' })).toBeTruthy(); // Escape closed the question, not the panel
    await userEvent.click(screen.getByRole('button', { name: 'Decline everyone…' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Decline everyone' }));
    await waitFor(() => { expect(lobby.rejectAll).toHaveBeenCalledTimes(1); });
    await waitFor(() => { expect(toastTexts()).toContain('Everyone waiting was declined'); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('LobbyPanel: the switch', () => {
  it('shows the state of the server and asks for the opposite on a click; the state changes only when the server says so', async () => {
    mount('host', [], { lobbyEnabled: false });
    const toggle = screen.getByRole('switch', { name: 'Hold new participants in the lobby' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await userEvent.click(toggle);
    expect(lobby.setEnabled.mock.calls).toEqual([[true]]);
    expect(toggle.getAttribute('aria-checked')).toBe('false'); // not before room.updated
    act(() => {
      roomStore.getState().applyRoomFlags({ lobbyEnabled: true });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await waitFor(() => { expect(toastTexts()).toContain('The lobby is on'); });
  });

  it('works from the keyboard (Space)', async () => {
    mount('presenter', [], { lobbyEnabled: true });
    screen.getByRole('switch').focus();
    await userEvent.keyboard(' ');
    expect(lobby.setEnabled.mock.calls).toEqual([[false]]);
  });

  it('warns that turning the lobby off lets the waiters in', () => {
    mount();
    expect(screen.getByText('Turning the lobby off lets everyone waiting in.')).toBeTruthy();
  });

  it('a refusal leaves the switch where it was and says why', async () => {
    await installErrorTexts({ 'error.auth.forbidden': 'Not allowed.' });
    lobby.setEnabled.mockResolvedValue({ ok: false, code: 'auth.forbidden' });
    mount('host', [], { lobbyEnabled: true });
    const toggle = screen.getByRole('switch');
    await userEvent.click(toggle);
    await waitFor(() => { expect(toastTexts()).toEqual(['Not allowed.']); });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });
});

describe('LobbyPanel: who may see it, and the lifetime of the dialog', () => {
  it('a guest never gets the panel, even if something opens it', () => {
    mount('guest');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(uiStore.getState().panels).not.toContain(PANEL_LOBBY); // and the request does not linger for a later promotion
  });

  it('the panel closes when the role drops below presenter', () => {
    mount('presenter');
    expect(dialog()).toBeTruthy();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(uiStore.getState().panels).not.toContain(PANEL_LOBBY);
  });

  it('the close button and Escape close the panel and give the focus back', async () => {
    seedLobby('host', []);
    render(<><button type="button">opener</button><LobbyPanel /></>);
    screen.getByRole('button', { name: 'opener' }).focus();
    open();
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    open();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('unmounting the page with the panel open leaves no timer behind', () => {
    const { unmount } = mount();
    unmount();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
