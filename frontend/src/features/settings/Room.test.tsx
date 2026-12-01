// P5-T22: the Room tab (access, room-wide actions, invitation, active rooms).
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clavisService, setCaptions, type CaptionsApi } from '../../app/services';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { moderationDialogStore } from '../moderation/dialogState';
import { RoomSettings, buildMailto } from './Room';
import { featuresOf, installLobbyService, installModeration, installSettingsCommands, loadEnglish, resetSettingsState, seedRoom, toastTexts } from './testing';

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetSettingsState();
  clavisService.reset({ forget: true });
});

const mount = (openMail = vi.fn()) => {
  render(<RoomSettings openMail={openMail} />);
  return openMail;
};

describe('RoomSettings: who may see it', () => {
  it('a guest gets a sentence and no control', () => {
    seedRoom('guest');
    mount();
    expect(screen.getByRole('status').textContent).toBe('Only the host and the presenters can change these settings.');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });

  it('the controls vanish when the role drops while the tab is open', () => {
    seedRoom('presenter');
    mount();
    expect(screen.getByRole('switch', { name: 'Lock joining' })).toBeTruthy();
    act(() => {
      roomStore.getState().setRole('guest');
    });
    expect(screen.queryByRole('switch', { name: 'Lock joining' })).toBeNull();
  });
});

describe('RoomSettings: access', () => {
  it('the room lock button opens the lock dialog of the moderation, and says what the lock is now', () => {
    seedRoom('host');
    installModeration();
    mount();
    expect(screen.getByText('Anyone with the link can join.')).toBeTruthy();
    act(() => {
      screen.getByRole('button', { name: 'Lock room…' }).click();
    });
    expect(moderationDialogStore.getState().current).toEqual({ kind: 'roomLock' });
    act(() => {
      roomStore.setState({ locked: true });
    });
    expect(screen.getByRole('button', { name: 'Room lock…' })).toBeTruthy();
    expect(screen.getByText('A password is needed to join.')).toBeTruthy();
  });

  it('the join lock switch asks the server, says so, and shows the state the server reports (not the click)', async () => {
    seedRoom('presenter');
    const mod = installModeration();
    const user = userEvent.setup();
    mount();
    const sw = screen.getByRole('switch', { name: 'Lock joining' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await user.click(sw);
    expect(mod.setJoinLock).toHaveBeenCalledWith(true);
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Joining is locked']);
    });
    expect(screen.getByRole('switch', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('false'); // room.updated has not come
    act(() => {
      roomStore.setState({ joinLocked: true });
    });
    expect(screen.getByRole('switch', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('true');
  });

  it('a refused join lock is an error toast and the switch stays as it was', async () => {
    seedRoom('presenter');
    installModeration({ ok: false, code: 'auth.forbidden' });
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('switch', { name: 'Lock joining' }));
    await waitFor(() => {
      expect(toastTexts()).toHaveLength(1);
    });
    expect(toastTexts()[0]).not.toBe('Joining is locked');
    expect(screen.getByRole('switch', { name: 'Lock joining' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('switch', { name: 'Lock joining' }).hasAttribute('disabled')).toBe(false); // usable again
  });

  it('ignores a second click while the first request is in flight', async () => {
    seedRoom('presenter');
    const mod = installModeration();
    let release: (v: { ok: true }) => void = () => undefined;
    mod.setJoinLock.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const user = userEvent.setup();
    mount();
    const sw = screen.getByRole('switch', { name: 'Lock joining' });
    await user.click(sw);
    await user.click(sw);
    await user.click(screen.getByRole('switch', { name: 'Lobby' }));
    expect(mod.setJoinLock).toHaveBeenCalledTimes(1);
    await act(async () => {
      release({ ok: true });
      await Promise.resolve();
    });
  });

  it('the lobby switch follows the server state, calls lobby.set and is absent when the server has no lobby', async () => {
    seedRoom('host', featuresOf({ lobby: true }));
    installSettingsCommands();
    const lobbyFacade = installLobbyService();
    const user = userEvent.setup();
    mount();
    const sw = screen.getByRole('switch', { name: 'Lobby' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await user.click(sw);
    expect(lobbyFacade.setEnabled).toHaveBeenCalledWith(true); // the P5-T12 facade, not a settings command
    await waitFor(() => {
      expect(toastTexts()).toEqual(['The lobby is on']);
    });
    act(() => {
      roomStore.setState({ lobbyEnabled: true });
    });
    expect(screen.getByRole('switch', { name: 'Lobby' }).getAttribute('aria-checked')).toBe('true');
    await user.click(screen.getByRole('switch', { name: 'Lobby' }));
    expect(lobbyFacade.setEnabled).toHaveBeenLastCalledWith(false);
    cleanup();
    seedRoom('host', featuresOf({ lobby: false }));
    mount();
    expect(screen.queryByRole('switch', { name: 'Lobby' })).toBeNull();
  });
});

describe('RoomSettings: everyone in the room', () => {
  it.each([
    ['Mute everyone', 'mute', 'Muted everyone'],
    ['Turn off every camera', 'hide', 'Turned off every camera'],
    ['Stop every screen share', 'stopScreen', 'Stopped every screen share'],
  ] as const)('%s calls the room-wide moderation request (no target) and confirms after the ack', async (label, method, toast) => {
    seedRoom('presenter');
    const mod = installModeration();
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: label }));
    expect(mod[method]).toHaveBeenCalledTimes(1);
    expect(mod[method].mock.calls[0]?.[0]).toBeUndefined(); // no target: everyone
    await waitFor(() => {
      expect(toastTexts()).toEqual([toast]);
    });
  });

  it.each([
    [true, 'Turn on for everyone', 'Noise suppression asked on for everyone'],
    [false, 'Turn off for everyone', 'Noise suppression asked off for everyone'],
  ])('noise suppression for everyone (enabled=%s)', async (enabled, label, toast) => {
    seedRoom('presenter');
    const cmd = installSettingsCommands();
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: label }));
    expect(cmd.setNoiseSuppressionForAll).toHaveBeenCalledWith(enabled);
    await waitFor(() => {
      expect(toastTexts()).toEqual([toast]);
    });
  });

  it('a refused room-wide request is an error toast with the translated code', async () => {
    seedRoom('presenter');
    installSettingsCommands({ ok: false, code: 'rate.limited' });
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: 'Turn on for everyone' }));
    await waitFor(() => {
      expect(toastTexts()).toHaveLength(1);
    });
    expect(toastTexts()[0]).not.toMatch(/Noise suppression asked/);
  });

  it('remove everyone opens its confirmation instead of acting at once', async () => {
    seedRoom('host');
    const mod = installModeration();
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: 'Remove everyone…' }));
    expect(moderationDialogStore.getState().current).toEqual({ kind: 'ejectAll' });
    expect(mod.ejectAll).not.toHaveBeenCalled();
  });
});

describe('RoomSettings: captions for everyone', () => {
  const captionsApi = (stop: CaptionsApi['stopForEveryone']): CaptionsApi =>
    ({ active: true, stopForEveryone: stop, supported: () => true, engines: () => ({ webspeech: true, whisper: false }) }) as unknown as CaptionsApi;

  it('starts through the start dialog while the room has no captions', async () => {
    seedRoom('presenter');
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: 'Start captions for everyone…' }));
    expect(collabStore.getState().captions.startOpen).toBe(true);
  });

  it('offers to stop them once they run, and a refusal is a toast', async () => {
    seedRoom('presenter');
    const stop = vi.fn<CaptionsApi['stopForEveryone']>(() => Promise.resolve({ ok: false, code: 'forbidden' }));
    setCaptions(captionsApi(stop));
    act(() => {
      collabStore.getState().setCaptionsState({ running: true });
    });
    const user = userEvent.setup();
    mount();
    expect(screen.queryByRole('button', { name: 'Start captions for everyone…' })).toBeNull();
    expect(screen.getByText('Captions are on for the room.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Stop captions for everyone' }));
    expect(stop).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(toastTexts()).toHaveLength(1);
    });
  });

  it('is offered when the welcome carries no captions block (an older or partial server)', () => {
    seedRoom('presenter', featuresOf({ captions: undefined as never }));
    mount();
    expect(screen.getByRole('button', { name: 'Start captions for everyone…' })).toBeTruthy();
  });

  it('is absent when the server has Web Speech off', () => {
    seedRoom('presenter', featuresOf({ captions: { webSpeech: false, whisper: { enabled: false } } as never }));
    mount();
    expect(screen.queryByText('Live captions')).toBeNull();
  });
});

describe('RoomSettings: invitation', () => {
  it('builds the mailto from the room link without any key, and hands it to the mail program', async () => {
    seedRoom('presenter');
    vi.spyOn(clavisService, 'shareFragment').mockReturnValue('#clavis=SECRET'); // even a key that is somehow held never goes into a mail
    const user = userEvent.setup();
    const openMail = mount();
    await user.type(screen.getByLabelText('Email address (optional)'), 'ada@example.org');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(openMail).toHaveBeenCalledTimes(1);
    const url = String(openMail.mock.calls[0]?.[0]);
    expect(url.startsWith('mailto:ada@example.org?subject=')).toBe(true);
    const body = decodeURIComponent(url.split('&body=')[1] ?? '');
    expect(body).toBe(`Join me in the room room-1:\n${window.location.origin}/join/room-1`);
    expect(url).not.toContain('clavis');
    expect(url).not.toContain('SECRET');
  });

  it('the address is optional', async () => {
    seedRoom('presenter');
    const user = userEvent.setup();
    const openMail = mount();
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(String(openMail.mock.calls[0]?.[0]).startsWith('mailto:?subject=')).toBe(true);
  });

  it('an address that is not one is refused in place and nothing is opened', async () => {
    seedRoom('presenter');
    const user = userEvent.setup();
    const openMail = mount();
    const input = screen.getByLabelText('Email address (optional)');
    await user.type(input, 'not an address');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(openMail).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('That email address does not look right.');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await user.type(input, '!');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('with an end-to-end key the invitation is copied, never put in a mail', async () => {
    seedRoom('presenter');
    act(() => {
      roomStore.setState({ clavis: { enabled: true, fingerprint: null } });
    });
    vi.spyOn(clavisService, 'shareFragment').mockReturnValue('#clavis=SECRET');
    const writeText = vi.fn(() => Promise.resolve());
    const user = userEvent.setup(); // installs its own clipboard: ours goes in after it
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const openMail = mount();
    expect(screen.queryByRole('button', { name: 'Send invitation' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Copy invite link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/join/room-1#clavis=SECRET`);
    expect(openMail).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Invite link copied']);
    });
    expect(document.body.innerHTML).not.toContain('SECRET'); // not in the page either
  });

  it('a clipboard that refuses is told so without the link in the message', async () => {
    seedRoom('presenter');
    act(() => {
      roomStore.setState({ clavis: { enabled: true, fingerprint: null } });
    });
    vi.spyOn(clavisService, 'shareFragment').mockReturnValue('#clavis=SECRET');
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true });
    mount();
    await user.click(screen.getByRole('button', { name: 'Copy invite link' }));
    await waitFor(() => {
      expect(toastTexts()).toHaveLength(1);
    });
    expect(toastTexts()[0]).not.toContain('SECRET');
  });

  it('a browser without a clipboard (insecure context) gets the same message, not an exception', async () => {
    seedRoom('presenter');
    act(() => {
      roomStore.setState({ clavis: { enabled: true, fingerprint: null } });
    });
    vi.spyOn(clavisService, 'shareFragment').mockReturnValue('#clavis=SECRET');
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    mount();
    await user.click(screen.getByRole('button', { name: 'Copy invite link' }));
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Copying did not work. Use the room name at the top of the page.']);
    });
  });

  it('buildMailto encodes the subject and the body and keeps the at sign of the address', () => {
    const url = buildMailto('a+b@example.org', 'Hi & bye?', 'line 1\nhttps://x.test/join/r');
    expect(url).toBe('mailto:a%2Bb@example.org?subject=Hi%20%26%20bye%3F&body=line%201%0Ahttps%3A%2F%2Fx.test%2Fjoin%2Fr');
  });
});

describe('RoomSettings: active rooms', () => {
  it('links to the list in a new tab without giving the opener to it', () => {
    seedRoom('presenter');
    mount();
    const link = screen.getByRole('link', { name: 'Open the list of active rooms' });
    expect(link.getAttribute('href')).toBe('/activeRooms');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
