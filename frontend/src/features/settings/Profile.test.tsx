// P5-T22: the Profile tab (rename and picture through peer.rename).
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { translateError } from '../../i18n';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { settingsStore } from '../../store/settingsStore';
import { peerInfo } from '../../store/testing';
import { ProfileSettings } from './Profile';
import { featuresOf, installRoomCommands, loadEnglish, resetSettingsState, seedRoom, toastTexts } from './testing';

beforeEach(async () => {
  resetSettingsState();
  await loadEnglish();
  seedRoom('guest', featuresOf(), 'Ada');
});
afterEach(() => {
  cleanup();
  resetSettingsState();
});

const nameField = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Your name');
const save = (): HTMLElement => screen.getByRole('button', { name: 'Save profile' });

describe('ProfileSettings: the name', () => {
  it('starts with the current name and offers saving only once something changed', async () => {
    installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    expect(nameField().value).toBe('Ada');
    expect(save().hasAttribute('disabled')).toBe(true);
    await user.type(nameField(), 'x');
    expect(save().hasAttribute('disabled')).toBe(false);
    await user.type(nameField(), '{Backspace}');
    expect(save().hasAttribute('disabled')).toBe(true);
  });

  it('renames with the trimmed name and no picture, then remembers it for the next visit', async () => {
    const { rename } = installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.clear(nameField());
    await user.type(nameField(), '  Ada Lovelace  ');
    await user.click(save());
    expect(rename).toHaveBeenCalledTimes(1);
    expect(rename.mock.calls[0]).toEqual(['Ada Lovelace', undefined]);
    await waitFor(() => {
      expect(toastTexts()).toEqual(['Profile updated']);
    });
    expect(settingsStore.getState().displayName).toBe('Ada Lovelace');
  });

  it.each([
    ['room.name_taken'],
    ['peer.name_locked'],
    ['rate.limited'],
  ])('a refusal (%s) is shown under the field as the translated code and nothing is remembered', async (code) => {
    installRoomCommands(() => Promise.resolve({ ok: false, code }));
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.type(nameField(), '2');
    await user.click(save());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(translateError(code));
    expect(settingsStore.getState().displayName).toBe('');
    expect(toastTexts()).toEqual([]);
    await user.type(nameField(), '3'); // typing clears the old answer
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a rename that cannot reach the server is a disconnected error, not an exception', async () => {
    installRoomCommands(() => Promise.reject(new Error('socket')));
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.type(nameField(), '!');
    await user.click(save());
    expect((await screen.findByRole('alert')).textContent).toBe(translateError('client.disconnected'));
  });

  it('refuses an empty name and a name over 64 characters before asking the server', async () => {
    const { rename } = installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.clear(nameField());
    await user.click(save());
    expect(screen.getByRole('alert').textContent).toBe('Write a name first.');
    await user.type(nameField(), 'x'.repeat(65));
    await user.click(save());
    expect(screen.getByRole('alert').textContent).toBe('That name is too long.');
    expect(rename).not.toHaveBeenCalled();
  });

  it('counts the length of a name in characters, not UTF-16 units', async () => {
    const { rename } = installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.clear(nameField());
    await user.click(nameField());
    await user.paste('😀'.repeat(64)); // 128 UTF-16 units, 64 characters
    await user.click(save());
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('while the request is out the button is busy and a second press does nothing', async () => {
    let finish: (v: { ok: true }) => void = () => undefined;
    const { rename } = installRoomCommands(() => new Promise((resolve) => { finish = resolve; }));
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.type(nameField(), '2');
    await user.click(save());
    await user.click(save());
    expect(rename).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ ok: true });
      await Promise.resolve();
    });
  });
});

describe('ProfileSettings: a name that comes from the sign-in', () => {
  it('is shown read-only, with no way to save and no picture picker', () => {
    act(() => {
      roomStore.setState({ serverInfo: { features: featuresOf(), limits: {}, server: {}, identity: { authenticated: true, kind: 'oidc', nameLocked: true, presenterHint: false } } as never });
    });
    installRoomCommands();
    render(<ProfileSettings />);
    expect(nameField().readOnly).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save profile' })).toBeNull();
    expect(screen.queryByText('Profile picture')).toBeNull();
    expect(screen.getByText('Your name comes from your sign-in and cannot be changed.')).toBeTruthy();
  });
});

describe('ProfileSettings: the picture', () => {
  it('a new picture address is sent with the name that stays the same; initials clear it with an empty string', async () => {
    const { rename } = installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.click(screen.getByRole('radio', { name: 'Image link' }));
    await user.type(screen.getByLabelText('Image address'), 'https://img.example/a.png');
    await user.click(screen.getByRole('button', { name: 'Use image' }));
    await user.click(save());
    expect(rename.mock.calls[0]).toEqual(['Ada', 'https://img.example/a.png']);
    // the server reports the new picture; going back to initials clears it
    act(() => {
      peersStore.getState().setPeers(peerInfo('me', { displayName: 'Ada', role: 'guest', avatar: 'https://img.example/a.png' }), []);
    });
    await user.click(screen.getByRole('radio', { name: 'Initials' }));
    await user.click(save());
    expect(rename.mock.calls[1]).toEqual(['Ada', '']);
  });

  it('an address that is not allowed is refused by the picker and nothing changes', async () => {
    const { rename } = installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    await user.click(screen.getByRole('radio', { name: 'Image link' }));
    await user.type(screen.getByLabelText('Image address'), 'http://img.example/a.png');
    await user.click(screen.getByRole('button', { name: 'Use image' }));
    expect(save().hasAttribute('disabled')).toBe(true);
    expect(rename).not.toHaveBeenCalled();
  });

  it('shows the picture the server has as the starting choice and sends nothing for it', async () => {
    act(() => {
      peersStore.getState().setPeers(peerInfo('me', { displayName: 'Ada', role: 'guest', avatar: 'https://img.example/a.png' }), []);
    });
    const { rename } = installRoomCommands();
    const user = userEvent.setup();
    render(<ProfileSettings />);
    expect(screen.getByRole('radio', { name: 'Image link', checked: true })).toBeTruthy();
    await user.type(nameField(), 'x');
    await user.click(save());
    expect(rename.mock.calls[0]).toEqual(['Adax', undefined]); // the picture is untouched
  });
});
