import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../../app/features';
import { setChat, type ChatApi } from '../../../app/services';
import { resetI18n } from '../../../i18n';
import { aiStore } from '../../../store/aiStore';
import { uiStore } from '../../../store/uiStore';
import { cleanupAI, jsonResponse, resetAI, SSE_DONE, sseDelta, sseResponse } from '../../ai-assistant/testing';
import { Composer } from './Composer';
import { clearDrafts } from './drafts';

/** The first question loads the runner chunk: under a loaded machine that takes longer than the default second. */
const SLOW = { timeout: 5000 };
const send = vi.fn(() => Promise.resolve({ ok: true as const, missed: [] }));

beforeEach(() => {
  localStorage.clear();
  resetAI();
  send.mockClear();
  clearDrafts(); // a text given back to the box in one test must not be the start of the next
  setChat({ active: true, send } as unknown as ChatApi);
  uiStore.getState().resetRoom();
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  setChat(null);
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
  localStorage.clear();
});

const type = async (text: string): Promise<ReturnType<typeof userEvent.setup>> => {
  const user = userEvent.setup();
  await user.type(screen.getByRole('textbox', { name: 'Message' }), text + '{Enter}');
  return user;
};

describe('Composer: @ai goes to the assistant', () => {
  it('"@ai question" is asked privately, opens the Assistant tab and is NOT sent to the room', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(sseResponse([sseDelta('answer'), SSE_DONE])));
    vi.stubGlobal('fetch', fetchFn);
    render(<Composer conversation="all" />);
    await type('@ai What is ICE?');
    await waitFor(() => { expect(aiStore.getState().thread.map((m) => m.content)).toEqual(['What is ICE?', 'answer']); }, SLOW);
    expect(send).not.toHaveBeenCalled();
    expect(uiStore.getState().tabularium).toMatchObject({ open: true, tab: 'assistant' });
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('');
  });

  it('"/ai" works too, in any case', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(sseResponse([SSE_DONE]))));
    render(<Composer conversation="all" />);
    await type('/AI hello');
    await waitFor(() => { expect(aiStore.getState().thread[0]?.content).toBe('hello'); }, SLOW);
    expect(send).not.toHaveBeenCalled();
  });

  it('a bare "@ai" gives the text back with a hint, and sends nothing anywhere', async () => {
    const fetchFn = vi.fn();
    vi.stubGlobal('fetch', fetchFn);
    render(<Composer conversation="all" />);
    await type('@ai');
    await waitFor(() => { expect(screen.getByText('Write a question first')).toBeTruthy(); }, SLOW);
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('@ai');
    expect(send).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a refusal before anything was asked (no provider) puts the text back in the box with the reason', async () => {
    aiStore.setState({ providers: [] });
    aiStore.getState().setConfig({ defaultProviderId: null });
    vi.stubGlobal('fetch', vi.fn());
    render(<Composer conversation="all" />);
    await type('@ai hello');
    await waitFor(() => { expect(screen.getByText('Choose an AI provider in the assistant settings first')).toBeTruthy(); }, SLOW);
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('@ai hello');
    expect(send).not.toHaveBeenCalled();
  });

  it('a failed stream stays in the Assistant tab: the box is not refilled', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ code: 'ai.upstream_unavailable' }, { status: 502 }))));
    render(<Composer conversation="all" />);
    await type('@ai hello');
    await waitFor(() => { expect(aiStore.getState().thread[1]?.status).toBe('error'); }, SLOW);
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message' }).value).toBe('');
  });

  it('when the assistant is off it is plain chat: the text goes to the room as typed', async () => {
    aiStore.setState({ policy: null });
    aiStore.getState().setConfig({ enabled: false });
    const fetchFn = vi.fn();
    vi.stubGlobal('fetch', fetchFn);
    render(<Composer conversation="all" />);
    await type('@ai hello');
    await waitFor(() => { expect(send).toHaveBeenCalledWith({ text: '@ai hello' }); }, SLOW);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('with buttons.ai.chat off, in a private conversation, and for "@aizen" it is plain chat', async () => {
    vi.stubGlobal('fetch', vi.fn());
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ ai: { chat: false } }) });
    render(<Composer conversation="all" />);
    await type('@ai hello');
    await waitFor(() => { expect(send).toHaveBeenCalledWith({ text: '@ai hello' }); }, SLOW);
    cleanup();
    send.mockClear();

    buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
    render(<Composer conversation="p2" />);
    await type('@ai hello');
    await waitFor(() => { expect(send).toHaveBeenCalledWith({ text: '@ai hello', to: 'p2' }); }, SLOW);
    cleanup();
    send.mockClear();

    render(<Composer conversation="all" />);
    await type('@aizen is late');
    await waitFor(() => { expect(send).toHaveBeenCalledWith({ text: '@aizen is late' }); }, SLOW);
  });
});
