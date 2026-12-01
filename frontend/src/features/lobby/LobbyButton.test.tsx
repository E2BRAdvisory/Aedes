import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetI18n } from '../../i18n';
import { roomStore } from '../../store/roomStore';
import { uiStore } from '../../store/uiStore';
import { toastQueue } from '../../ui/toastQueue';
import { LOBBY_TOAST_ID } from './alerts';
import { LobbyButton } from './LobbyButton';
import { PANEL_LOBBY } from './panel';
import { entry, resetLobbyState, seedLobby, toastTexts } from './testing';

const play = vi.hoisted(() => vi.fn(() => Promise.resolve(true)));
vi.mock('../../ui/sounds', () => ({ playSound: play }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  resetLobbyState();
  play.mockClear();
});
afterEach(() => {
  cleanup();
  resetI18n();
});

const list = (...ids: string[]): void => {
  act(() => {
    roomStore.getState().setLobbyList(ids.map((id) => entry(id, { displayName: `P-${id}` })));
  });
};

describe('LobbyButton: the entry of the header', () => {
  it('is there for a host and a presenter, with the lobby feature on', () => {
    seedLobby('host');
    render(<LobbyButton />);
    expect(screen.getByRole('button', { name: 'Lobby' })).toBeTruthy();
    cleanup();
    seedLobby('presenter');
    render(<LobbyButton />);
    expect(screen.getByRole('button', { name: 'Lobby' })).toBeTruthy();
  });

  it('is absent for a guest, and for everybody when the server has no lobby', () => {
    seedLobby('guest');
    const { container } = render(<LobbyButton />);
    expect(container.textContent).toBe('');
    cleanup();
    seedLobby('host', [], { feature: false });
    const second = render(<LobbyButton />);
    expect(second.container.textContent).toBe('');
  });

  it('carries the number of people waiting in the badge and in its accessible name', () => {
    seedLobby('host', [entry('a'), entry('b')]);
    render(<LobbyButton />);
    const button = screen.getByRole('button', { name: 'Lobby: 2 waiting' });
    expect(button.textContent).toContain('2');
    expect(button.getAttribute('data-waiting')).toBe('true');
    list();
    expect(screen.getByRole('button', { name: 'Lobby' }).getAttribute('data-waiting')).toBeNull();
  });

  it('opens the lobby panel', async () => {
    seedLobby('host');
    render(<LobbyButton />);
    await userEvent.click(screen.getByRole('button', { name: 'Lobby' }));
    expect(uiStore.getState().panels).toContain(PANEL_LOBBY);
  });
});

describe('LobbyButton: alerts for a new waiter', () => {
  it('a waiter who arrives raises a sound and a toast with the name and a Review action that opens the panel', () => {
    seedLobby('host');
    render(<LobbyButton />);
    list('a');
    expect(play).toHaveBeenCalledTimes(1);
    expect(play).toHaveBeenCalledWith('join');
    expect(toastTexts()).toEqual(['P-a is waiting to join']);
    const toast = toastQueue.getSnapshot()[0];
    expect(toast?.id).toBe(LOBBY_TOAST_ID);
    expect(toast?.actionLabel).toBe('Review');
    act(() => {
      toast?.onAction?.();
    });
    expect(uiStore.getState().panels).toContain(PANEL_LOBBY);
  });

  it('more than one waiting says how many, in the same toast (no stack)', () => {
    seedLobby('host');
    render(<LobbyButton />);
    list('a');
    list('a', 'b');
    list('a', 'b', 'c');
    expect(toastQueue.getSnapshot()).toHaveLength(1);
    expect(toastTexts()).toEqual(['3 people are waiting to join']);
    expect(play).toHaveBeenCalledTimes(3);
  });

  it('who is already waiting when the button first shows is counted by the badge but not announced', () => {
    seedLobby('host', [entry('a'), entry('b')]);
    render(<LobbyButton />);
    expect(play).not.toHaveBeenCalled();
    expect(toastTexts()).toEqual([]);
    list('a', 'b', 'c');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('a waiter who leaves raises nothing; the same person coming back counts again', () => {
    seedLobby('host');
    render(<LobbyButton />);
    list('a', 'b');
    play.mockClear();
    toastQueue.clear();
    list('a');
    expect(play).not.toHaveBeenCalled();
    expect(toastTexts()).toEqual([]);
    list('a', 'b');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('a guest hears nothing, but promoted to presenter with people waiting is told once', () => {
    seedLobby('guest');
    render(<LobbyButton />);
    list('a');
    expect(play).not.toHaveBeenCalled();
    act(() => {
      roomStore.getState().setRole('presenter');
      roomStore.getState().setLobbyList([entry('a', { displayName: 'P-a' }), entry('z', { displayName: 'P-z' })]);
    });
    expect(play).toHaveBeenCalledTimes(1);
    expect(toastTexts()).toEqual(['2 people are waiting to join']);
  });

  it('the toast goes with the room page', () => {
    seedLobby('host');
    const { unmount } = render(<LobbyButton />);
    list('a');
    expect(toastQueue.getSnapshot()).toHaveLength(1);
    unmount();
    expect(toastQueue.getSnapshot()).toHaveLength(0);
  });

  it('the name of the waiter is text in the toast', () => {
    seedLobby('host');
    render(<LobbyButton />);
    act(() => {
      roomStore.getState().setLobbyList([entry('a', { displayName: '<b>x</b>' })]);
    });
    expect(toastTexts()).toEqual(['<b>x</b> is waiting to join']);
  });
});
