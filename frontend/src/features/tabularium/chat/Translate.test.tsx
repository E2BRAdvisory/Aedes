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

describe('translating a received message', () => {
  it('offers the languages of the server, shows the result as plain text and lets the person go back to the original', async () => {
    render(<ChatTab />);
    add(msg('a'));
    await userEvent.click(await screen.findByRole('button', { name: 'Translate this message' }));
    const select = screen.getByRole('combobox', { name: 'Translate this message to' });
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

  it('is not offered on own messages, deleted ones or GIFs', () => {
    render(<ChatTab />);
    add(msg('own', { from: 'me' }), msg('del', { deleted: true }), msg('gif', { kind: 'gif', gifUrl: 'https://static.klipy.com/a.gif' }));
    expect(screen.queryByRole('button', { name: 'Translate this message' })).toBeNull();
  });

  it('is hidden when translation is off or has no languages', () => {
    server({ enabled: false });
    render(<ChatTab />);
    add(msg('a'));
    expect(screen.queryByRole('button', { name: 'Translate this message' })).toBeNull();
    cleanup();
    server({ languages: [] });
    render(<ChatTab />);
    expect(screen.queryByRole('button', { name: 'Translate this message' })).toBeNull();
  });

  it('hides the buttons for good when the server answers that the capability is disabled', async () => {
    translate.mockResolvedValue({ ok: false, reason: 'disabled' });
    render(<ChatTab />);
    add(msg('a'));
    await userEvent.click(await screen.findByRole('button', { name: 'Translate this message' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Translate this message to' }), 'it');
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Translate this message' })).toBeNull(); });
  });

  it('a rate refusal is a toast with the retry time and the controls stay', async () => {
    translate.mockResolvedValue({ ok: false, reason: 'rate', retryAfterMs: 2500 });
    render(<ChatTab />);
    add(msg('a'));
    await userEvent.click(await screen.findByRole('button', { name: 'Translate this message' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Translate this message to' }), 'fr');
    await waitFor(() => { expect(toastQueue.getSnapshot().map((x) => x.message)).toEqual(['Too many requests. Try again in 3 s.']); });
    expect(screen.getByRole('button', { name: 'Translate this message' })).toBeTruthy();
  });

  it('can translate again into the same language (the list keeps no chosen value)', async () => {
    render(<ChatTab />);
    add(msg('a'));
    for (let i = 1; i <= 2; i++) {
      await userEvent.click(await screen.findByRole('button', { name: 'Translate this message' }));
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Translate this message to' }), 'it');
      await waitFor(() => { expect(translate).toHaveBeenCalledTimes(i); });
      await waitFor(() => { expect(screen.queryByRole('combobox', { name: 'Translate this message to' })).toBeNull(); });
    }
    expect(translate.mock.calls.map((c) => c[1])).toEqual(['it', 'it']);
  });

  it('does not send a text longer than the server limit', async () => {
    render(<ChatTab />);
    add(msg('long', { text: 'x'.repeat(51) }));
    await userEvent.click(await screen.findByRole('button', { name: 'Translate this message' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Translate this message to' }), 'it');
    expect(translate).not.toHaveBeenCalled();
  });

  it('Escape closes the language list and returns the focus to the button', async () => {
    render(<ChatTab />);
    add(msg('a'));
    await userEvent.click(await screen.findByRole('button', { name: 'Translate this message' }));
    screen.getByRole('combobox', { name: 'Translate this message to' }).focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('combobox', { name: 'Translate this message to' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Translate this message' }));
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
