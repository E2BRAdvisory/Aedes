// P5-T03: translation of a received message and of the text in the box.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setChat, setChatExtras, type ChatApi } from '../../../app/services';
import type { ChatExtras, ExtraOutcome } from '../../../core/webrtc/ChatExtras';
import { resetI18n } from '../../../i18n';
import { chatStore, type ChatMessage } from '../../../store/chatStore';
import { peersStore } from '../../../store/peersStore';
import { roomStore } from '../../../store/roomStore';
import { peerInfo } from '../../../store/testing';
import { toastQueue } from '../../../ui/toastQueue';
import { preloadMarkdownBody } from './useMarkdownBody';
import { ChatTab } from './ChatTab';
import { clearDrafts } from './drafts';

const LANGS = [{ code: 'it', name: 'Italiano' }, { code: 'fr', name: 'Français' }];
let translate: ReturnType<typeof vi.fn<ChatExtras['translate']>>;

const server = (over: { enabled?: boolean; languages?: typeof LANGS } = {}): void => {
  roomStore.setState({ selfPeerId: 'me', serverInfo: { features: { gifSearch: false, translation: { enabled: over.enabled ?? true, maxChars: 50, languages: over.languages ?? LANGS } } } as never });
};
const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({ id, conversation: 'all', from: 'p1', kind: 'text', text: 'hello there', ts: 1_700_000_000_000, editedTs: null, deleted: false, reactions: {}, ...over });
const add = (...m: ChatMessage[]): void => { act(() => { for (const x of m) chatStore.getState().addMessage(x); }); };

beforeEach(async () => {
  await preloadMarkdownBody();
  chatStore.getState().reset();
  clearDrafts();
  peersStore.getState().reset();
  peersStore.getState().setPeers(peerInfo('me', { displayName: 'Me' }), [peerInfo('p1', { displayName: 'Ada' })]);
  server();
  translate = vi.fn<ChatExtras['translate']>(() => Promise.resolve({ ok: true, value: 'ciao <b>là</b>' } as ExtraOutcome<string>));
  setChat({ active: true, send: vi.fn<ChatApi['send']>(() => Promise.resolve({ ok: true, msgId: 'm', missed: [] })), edit: () => Promise.resolve({ ok: true, missed: [] }), remove: () => Promise.resolve({ ok: true, missed: [] }), react: () => Promise.resolve({ ok: true, missed: [] }), roomEmoji: () => ({ ok: true, missed: [] }) });
  setChatExtras({ gifs: () => Promise.resolve({ ok: false, reason: 'failed', code: null }), translate });
});
afterEach(() => {
  cleanup();
  setChat(null);
  setChatExtras(null);
  toastQueue.clear();
  resetI18n();
  roomStore.setState({ serverInfo: null, selfPeerId: null });
});

/** The one entry point: the "Translate" item of the message menu. */
const openTranslate = async (): Promise<void> => {
  await userEvent.click(await screen.findByRole('button', { name: 'Message actions' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Translate' }));
};
const LIST = { name: 'Translate this message to' };
const menuHasTranslate = async (): Promise<boolean> => {
  await userEvent.click(await screen.findByRole('button', { name: 'Message actions' }));
  const found = screen.queryByRole('menuitem', { name: 'Translate' }) !== null;
  expect(screen.getByRole('menuitem', { name: 'Copy text' })).toBeTruthy(); // the menu is there, with the other actions
  await userEvent.keyboard('{Escape}');
  return found;
};

describe('translating a received message (from the message menu)', () => {
  it('has no button under the message: the menu item opens the languages of the server, the result is plain text, with a way back to the original', async () => {
    render(<ChatTab />);
    add(msg('a'));
    expect(screen.queryByRole('button', { name: 'Translate this message' })).toBeNull();
    await openTranslate();
    const select = await screen.findByRole('combobox', LIST);
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toContain('Italiano');
    await userEvent.selectOptions(select, 'it');
    expect(translate).toHaveBeenCalledWith('hello there', 'it');
    await waitFor(() => { expect(screen.getByText('Translated to Italiano')).toBeTruthy(); });
    // markup in the translation is text, never elements
    expect(screen.getByText(/ciao <b>là<\/b>/)).toBeTruthy();
    expect(document.querySelector('.ae-chat__translated b')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show original' }));
    expect(screen.queryByText(/ciao/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show translation' }));
    expect(screen.getByText(/ciao/)).toBeTruthy();
  });

  it('is not in the menu of own messages or GIFs, and a deleted message has no menu', async () => {
    render(<ChatTab />);
    add(msg('own', { from: 'me' }));
    expect(await menuHasTranslate()).toBe(false);
    cleanup();
    chatStore.getState().reset();
    render(<ChatTab />);
    add(msg('gif', { kind: 'gif', gifUrl: 'https://static.klipy.com/a.gif' }));
    expect(await menuHasTranslate()).toBe(false);
    cleanup();
    chatStore.getState().reset();
    render(<ChatTab />);
    add(msg('del', { deleted: true }));
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull();
  });

  it('is in the menu of a message of somebody else', async () => {
    render(<ChatTab />);
    add(msg('a'));
    expect(await menuHasTranslate()).toBe(true);
  });

  it('is hidden when translation is off or has no languages', async () => {
    server({ enabled: false });
    render(<ChatTab />);
    add(msg('a'));
    expect(await menuHasTranslate()).toBe(false);
    cleanup();
    server({ languages: [] });
    render(<ChatTab />);
    expect(await menuHasTranslate()).toBe(false);
  });

  it('leaves the menu for good when the server answers that the capability is disabled', async () => {
    translate.mockResolvedValue({ ok: false, reason: 'disabled' });
    render(<ChatTab />);
    add(msg('a'));
    await openTranslate();
    await userEvent.selectOptions(await screen.findByRole('combobox', LIST), 'it');
    await waitFor(() => { expect(screen.queryByRole('combobox', LIST)).toBeNull(); });
    expect(await menuHasTranslate()).toBe(false);
  });

  it('a rate refusal is a toast with the retry time and the list stays', async () => {
    translate.mockResolvedValue({ ok: false, reason: 'rate', retryAfterMs: 2500 });
    render(<ChatTab />);
    add(msg('a'));
    await openTranslate();
    await userEvent.selectOptions(await screen.findByRole('combobox', LIST), 'fr');
    await waitFor(() => { expect(toastQueue.getSnapshot().map((x) => x.message)).toEqual(['Too many requests. Try again in 3 s.']); });
    expect(await screen.findByRole('combobox', LIST)).toBeTruthy();
  });

  it('can translate again into the same language (the list keeps no chosen value)', async () => {
    render(<ChatTab />);
    add(msg('a'));
    for (let i = 1; i <= 2; i++) {
      await openTranslate();
      await userEvent.selectOptions(await screen.findByRole('combobox', LIST), 'it');
      await waitFor(() => { expect(translate).toHaveBeenCalledTimes(i); });
      await waitFor(() => { expect(screen.queryByRole('combobox', LIST)).toBeNull(); });
    }
    expect(translate.mock.calls.map((c) => c[1])).toEqual(['it', 'it']);
  });

  it('does not send a text longer than the server limit', async () => {
    render(<ChatTab />);
    add(msg('long', { text: 'x'.repeat(51) }));
    await openTranslate();
    await userEvent.selectOptions(await screen.findByRole('combobox', LIST), 'it');
    expect(translate).not.toHaveBeenCalled();
  });

  it('Escape closes the language list and returns the focus to the message menu button', async () => {
    render(<ChatTab />);
    add(msg('a'));
    await openTranslate();
    (await screen.findByRole('combobox', LIST)).focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('combobox', LIST)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Message actions' }));
  });
});

describe('translating the text in the box before sending', () => {
  it('replaces the text with the translation and does not send it', async () => {
    render(<ChatTab />);
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Translate your message' });
    expect(button.disabled).toBe(true); // nothing to translate yet
    await userEvent.type(box, 'good morning');
    await userEvent.click(screen.getByRole('button', { name: 'Translate your message' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Translate your message to' }), 'it');
    expect(translate).toHaveBeenCalledWith('good morning', 'it');
    await waitFor(() => { expect(box.value).toBe('ciao <b>là</b>'); });
    expect(screen.queryByRole('combobox', { name: 'Translate your message to' })).toBeNull();
  });
});
