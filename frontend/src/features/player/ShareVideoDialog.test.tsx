// P5-T09: the share dialog and its form (validation, recipient, clipboard, outcomes).
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { openShareVideoDialog } from './commands';
import { shareVideoStore } from './shareState';
import { ShareVideoDialog } from './ShareVideoDialog';
import { loadEnglish, mockPlayer, resetPlayerState, seedPeers, toastTexts, type MockedPlayer } from './testing';

const URL_A = 'https://cdn.example.org/a.mp4';
const field = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Video or audio link');
const shareButton = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Share' });

function setClipboard(readText: (() => Promise<string>) | null): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: readText === null ? undefined : { readText } });
}

let api: MockedPlayer;
beforeEach(async () => {
  resetPlayerState();
  await loadEnglish();
  seedPeers('bob', 'cy');
  api = mockPlayer();
  setClipboard(null);
});
afterEach(() => {
  cleanup();
  resetPlayerState();
});

const mount = (): void => {
  render(<ShareVideoDialog api={api} />);
};

describe('ShareVideoDialog: opening and closing', () => {
  it('is not rendered until something opens it; the field is focused and the dialog is named', () => {
    mount();
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      openShareVideoDialog();
    });
    expect(screen.getByRole('dialog', { name: 'Share a video' })).toBeTruthy();
    expect(document.activeElement).toBe(field());
  });

  it('Escape and the close button dismiss it without sharing anything', async () => {
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.open).not.toHaveBeenCalled();
  });

  it('opens with a prefilled link (from the chat) and with one participant preselected (tile menu)', () => {
    mount();
    act(() => {
      openShareVideoDialog({ url: URL_A, targetPeerId: 'bob' });
    });
    expect(field().value).toBe(URL_A);
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Share with' }).value).toBe('bob');
  });

  it('a second open starts from its own prefill', () => {
    mount();
    act(() => {
      openShareVideoDialog({ url: URL_A });
    });
    act(() => {
      openShareVideoDialog({ url: 'https://cdn.example.org/b.mp4', targetPeerId: 'cy' });
    });
    expect(field().value).toBe('https://cdn.example.org/b.mp4');
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Share with' }).value).toBe('cy');
  });

  it('does not open when the server has the player off', () => {
    roomStore.setState({ serverInfo: { features: { player: false } } as never });
    mount();
    act(() => {
      openShareVideoDialog();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(shareVideoStore.getState().request).toBeNull();
  });
});

describe('ShareVideoDialog: leaving', () => {
  it('unmounting (the room page goes away) drops an open request: the next room does not start with a dialog', () => {
    const { unmount } = render(<ShareVideoDialog api={api} />);
    act(() => {
      openShareVideoDialog({ url: URL_A });
    });
    expect(shareVideoStore.getState().request).not.toBeNull();
    unmount();
    expect(shareVideoStore.getState().request).toBeNull();
  });
});

describe('ShareVideoDialog: sharing', () => {
  it('shares with the whole room, tells the user and closes', async () => {
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), `  ${URL_A}  `);
    await userEvent.click(shareButton());
    expect(api.open).toHaveBeenCalledWith(URL_A, undefined);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(toastTexts()).toEqual(['Video shared with the room']);
  });

  it('shares with one participant: the target peer id travels and the toast names them', async () => {
    mount();
    act(() => {
      openShareVideoDialog({ targetPeerId: 'bob' });
    });
    await userEvent.type(field(), URL_A);
    await userEvent.click(shareButton());
    expect(api.open).toHaveBeenCalledWith(URL_A, 'bob');
    expect(toastTexts()).toEqual(['Video shared with N-bob']);
  });

  it('the Share button waits for a link; Enter in the field submits', async () => {
    mount();
    act(() => {
      openShareVideoDialog();
    });
    expect(shareButton().disabled).toBe(true);
    await userEvent.type(field(), `${URL_A}{Enter}`);
    expect(api.open).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['http', 'http://cdn.example.org/a.mp4'],
    ['a private host', 'https://192.168.0.5/a.mp4'],
    ['not a link', 'hello'],
    ['a javascript: link', 'javascript:alert(1)'],
    ['an invite link with the room key', `https://aedes.example.org/room-1#clavis=${'a'.repeat(43)}`],
  ])('%s never leaves the browser: inline alert, toast, focus back on the field', async (_n, value) => {
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), value);
    await userEvent.click(shareButton());
    expect(api.open).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('That link cannot be shared in the player.');
    expect(toastTexts()).toEqual(['That link cannot be shared in the player.']);
    expect(field().getAttribute('aria-invalid')).toBe('true');
    expect(field().getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
    expect(document.activeElement).toBe(field());
    expect(screen.getByRole('dialog')).toBeTruthy(); // stays open to correct it
  });

  it('a server refusal (player.invalid_url) is shown the same way and keeps the dialog open; typing clears it', async () => {
    api.open.mockResolvedValue({ ok: false, code: 'player.invalid_url' });
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), URL_A);
    await userEvent.click(shareButton());
    await screen.findByRole('alert');
    expect(toastTexts()).toEqual(['That link cannot be shared in the player.']);
    expect(shareButton().disabled).toBe(false); // not stuck busy
    await userEvent.type(field(), 'x');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a lost connection is a localised error, never an exception', async () => {
    api.open.mockResolvedValue({ ok: false, code: 'client.disconnected' });
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), URL_A);
    await userEvent.click(shareButton());
    expect((await screen.findByRole('alert')).textContent).not.toBe('');
  });

  it('a double submit while the request is in flight sends one request', async () => {
    let finish!: (v: { ok: true }) => void;
    api.open.mockImplementation(() => new Promise((res) => { finish = res; }));
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), URL_A);
    await userEvent.type(field(), '{Enter}{Enter}');
    await userEvent.click(shareButton());
    expect(api.open).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ ok: true });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('closing the dialog while the request is in flight leaves nothing behind (no state update after unmount)', async () => {
    let finish!: (v: { ok: true }) => void;
    api.open.mockImplementation(() => new Promise((res) => { finish = res; }));
    const errors = vi.spyOn(console, 'error');
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), `${URL_A}{Enter}`);
    await userEvent.keyboard('{Escape}');
    await act(async () => {
      finish({ ok: true });
      await Promise.resolve();
    });
    expect(errors).not.toHaveBeenCalled();
    expect(toastTexts()).toEqual([]); // the toast belongs to a form that is gone
  });
});

describe('ShareVideoDialog: recipient that leaves', () => {
  it('says so, disables Share and does NOT fall back to the whole room', async () => {
    mount();
    act(() => {
      openShareVideoDialog({ url: URL_A, targetPeerId: 'bob' });
    });
    act(() => {
      peersStore.getState().removePeer('bob');
    });
    expect(screen.getByRole('alert').textContent).toBe('That participant left the room. Choose who should see it.');
    expect(shareButton().disabled).toBe(true);
    expect(screen.getByRole('option', { name: 'N-bob (left the room)' })).toBeTruthy();
    await userEvent.click(shareButton());
    await userEvent.type(field(), '{Enter}'); // the keyboard path must not widen it either
    expect(api.open).not.toHaveBeenCalled();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Share with' }), '');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(shareButton().disabled).toBe(false);
  });

  it('lists the others, not the participant themselves', () => {
    peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('bob', { displayName: 'Bob' })]);
    mount();
    act(() => {
      openShareVideoDialog();
    });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Everyone in the room', 'Bob']);
  });
});

describe('ShareVideoDialog: clipboard', () => {
  it('reads the clipboard only on the explicit button, never on opening', async () => {
    const readText = vi.fn(() => Promise.resolve(URL_A));
    setClipboard(readText);
    mount();
    act(() => {
      openShareVideoDialog();
    });
    expect(readText).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Paste from clipboard' }));
    await waitFor(() => {
      expect(field().value).toBe(URL_A);
    });
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it('a clipboard that does not hold a valid link leaves the field alone and says so', async () => {
    setClipboard(() => Promise.resolve('some text'));
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.type(field(), 'keep');
    await userEvent.click(screen.getByRole('button', { name: 'Paste from clipboard' }));
    expect((await screen.findByText('The clipboard does not hold a valid link.')).getAttribute('role')).toBe('status');
    expect(field().value).toBe('keep');
  });

  it('a denied permission is not an error', async () => {
    setClipboard(() => Promise.reject(new DOMException('denied', 'NotAllowedError')));
    mount();
    act(() => {
      openShareVideoDialog();
    });
    await userEvent.click(screen.getByRole('button', { name: 'Paste from clipboard' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toastTexts()).toEqual([]);
    expect(field().value).toBe('');
  });

  it('without a clipboard API there is no paste button', () => {
    mount();
    act(() => {
      openShareVideoDialog();
    });
    expect(screen.queryByRole('button', { name: 'Paste from clipboard' })).toBeNull();
  });
});
