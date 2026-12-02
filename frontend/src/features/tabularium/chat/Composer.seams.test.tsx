// W16 integration: the message box with every P5 control on at once (emoji P5-T02, GIF and translation P5-T03, @ai P5-T26), and the
// translation of a received message, whose only entry point is the message menu (P5-T02).
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NO_BUTTON_FLAGS, buttonFlagsStore } from '../../../app/features';
import { setChat, setChatExtras, type ChatApi } from '../../../app/services';
import { resetI18n } from '../../../i18n';
import { aiStore } from '../../../store/aiStore';
import { chatStore } from '../../../store/chatStore';
import { roomStore } from '../../../store/roomStore';
import { uiStore } from '../../../store/uiStore';
import { cleanupAI, resetAI, SSE_DONE, sseDelta, sseResponse } from '../../ai-assistant/testing';
import { shareToRoom } from '../../ai-assistant/runner';
import { Composer } from './Composer';
import { clearDrafts } from './drafts';

const SLOW = { timeout: 5000 };
const send = vi.fn(() => Promise.resolve({ ok: true as const, msgId: 'm', missed: [] }));

beforeEach(() => {
  localStorage.clear();
  resetAI();
  send.mockClear();
  clearDrafts();
  chatStore.getState().reset();
  roomStore.setState({
    selfPeerId: 'me',
    serverInfo: { features: { gifSearch: true, translation: { enabled: true, maxChars: 500, languages: [{ code: 'it', name: 'Italiano' }] } } } as never,
  });
  setChat({ active: true, send } as unknown as ChatApi);
  setChatExtras({ gifs: () => Promise.resolve({ ok: true, value: { items: [], next: null } } as never), translate: () => Promise.resolve({ ok: false, reason: 'failed', code: null }) });
  uiStore.getState().resetRoom();
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  setChat(null);
  setChatExtras(null);
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
  roomStore.setState({ serverInfo: null, selfPeerId: null });
  localStorage.clear();
});

const box = (): HTMLTextAreaElement => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' });
const before = (a: Node, b: Node): boolean => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('Composer: emoji, GIF, translation and @ai in one layout', () => {
  it('groups the tools (emoji, GIF, translate) before the note and the Send button', async () => {
    render(<Composer conversation="all" />);
    const bar = document.querySelector('.ae-chat__composer-bar');
    const emoji = await screen.findByRole('button', { name: 'Insert an emoji' });
    const gif = screen.getByRole('button', { name: 'GIF' });
    const translate = await screen.findByRole('button', { name: 'Translate your message' });
    const note = bar?.querySelector('.ae-chat__note');
    const sendButton = screen.getByRole('button', { name: 'Send' });
    expect(note).toBeTruthy();
    expect([emoji, gif, translate, note as Element, sendButton].every((el, i, all) => i === 0 || before(all[i - 1] as Node, el))).toBe(true);
  });

  it('opens one panel at a time, both under the message box', async () => {
    render(<Composer conversation="all" />);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    const emojiPanel = document.querySelector('.ae-chat__emoji-panel');
    expect(emojiPanel).toBeTruthy();
    expect(before(box(), emojiPanel as Node)).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'GIF' }));
    expect(document.querySelector('.ae-chat__emoji-panel')).toBeNull();
    const gifPanel = await waitFor(() => {
      const el = document.querySelector('.ae-chat__gif');
      if (el === null) throw new Error('no GIF panel yet');
      return el;
    });
    expect(before(box(), gifPanel)).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    expect(document.querySelector('.ae-chat__gif')).toBeNull();
    expect(document.querySelector('.ae-chat__emoji-panel')).toBeTruthy();
  });

  it('"@ai question" with an emoji in it is one question to the assistant and no chat message, whatever else is on', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(sseResponse([sseDelta('answer'), SSE_DONE])));
    vi.stubGlobal('fetch', fetchFn);
    render(<Composer conversation="all" />);
    const user = userEvent.setup();
    await user.type(box(), '@ai what is ICE');
    await user.click(screen.getByRole('button', { name: 'Insert an emoji' }));
    await user.click(screen.getByRole('button', { name: '\u{1F600}' }));
    await user.type(box(), '{Enter}');
    await waitFor(() => { expect(aiStore.getState().thread.map((m) => m.role)).toEqual(['user', 'assistant']); }, SLOW);
    expect(aiStore.getState().thread[0]?.content).toBe('what is ICE\u{1F600}');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('what the assistant shares in the chat', () => {
  it('is one ordinary chat message (no AI kind, no extra field) that carries its own label', async () => {
    const label = 'AI-generated answer (qwen), shared by Ada';
    await shareToRoom(`${label}\n\nICE finds a path.`);
    expect(send).toHaveBeenCalledTimes(1);
    const input = (send.mock.calls as unknown as [Record<string, unknown>][])[0]?.[0] ?? {};
    expect(Object.keys(input)).toEqual(['text']);
    expect(String(input['text']).startsWith(label)).toBe(true);
  });
});
