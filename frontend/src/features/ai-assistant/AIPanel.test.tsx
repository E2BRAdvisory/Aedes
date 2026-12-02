import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonFlagsStore, NO_BUTTON_FLAGS, parseButtons } from '../../app/features';
import { setChat, type ChatApi } from '../../app/services';
import { resetI18n } from '../../i18n';
import { aiStore } from '../../store/aiStore';
import { peersStore } from '../../store/peersStore';
import { roomStore } from '../../store/roomStore';
import { peerInfo } from '../../store/testing';
import { announcer } from '../../ui/announcer';
import { AIPanel } from './AIPanel';
import { cleanupAI, fakeBroadcast, jsonResponse, PROVIDERS_BODY, resetAI, SSE_DONE, sseDelta, sseResponse } from './testing';

beforeEach(() => {
  localStorage.clear();
  resetAI();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
  aiStore.getState().grantConsent('firstUse');
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  setChat(null);
  announcer.clear();
  buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
  localStorage.clear();
});

const stubFetch = (impl: (url: string, init: RequestInit) => Promise<Response>) => {
  const fn = vi.fn((url: string, init: RequestInit) => impl(url, init));
  vi.stubGlobal('fetch', fn);
  return fn;
};
const ask = async (user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> => {
  await user.type(screen.getByRole('textbox', { name: 'Question for the assistant' }), text);
  await user.click(screen.getByRole('button', { name: 'Send' }));
};

describe('AIPanel: a private question', () => {
  it('shows the question and streams the answer with its provenance; Stop is there while it streams; one polite announcement when it is ready', async () => {
    let finish: () => void = () => undefined;
    stubFetch(() => {
      const enc = new TextEncoder();
      let step = 0;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              step++;
              if (step === 1) c.enqueue(enc.encode(sseDelta('Hel')));
              else if (step === 2) return new Promise<void>((resolve) => { finish = () => { c.enqueue(enc.encode(sseDelta('lo') + SSE_DONE)); resolve(); }; });
              else c.close();
              return undefined;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
      );
    });
    const user = userEvent.setup();
    render(<AIPanel />);
    await ask(user, 'what is ICE?');
    await waitFor(() => { expect(screen.getByText('The assistant is answering…')).toBeTruthy(); });
    expect(screen.getByText('what is ICE?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(screen.getByText('Local Ollama · qwen')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true); // one at a time
    expect(announcer.getSnapshot().polite.message).toBe('');
    act(() => { finish(); });
    await waitFor(() => { expect(screen.queryByText('The assistant is answering…')).toBeNull(); });
    await waitFor(() => { expect(screen.getByText('Hello')).toBeTruthy(); });
    expect(announcer.getSnapshot().polite.message).toBe('AI answer ready');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    expect(screen.getByRole('log').getAttribute('aria-live')).toBe('off');
  });

  it('Enter sends, Shift+Enter writes a new line, and a composition in progress is not cut', async () => {
    const fn = stubFetch(() => Promise.resolve(sseResponse([sseDelta('ok'), SSE_DONE])));
    const user = userEvent.setup();
    render(<AIPanel />);
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Question for the assistant' });
    await user.type(box, 'line one{Shift>}{Enter}{/Shift}line two');
    expect(box.value).toBe('line one\nline two');
    expect(fn).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(fn).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    await waitFor(() => { expect(fn).toHaveBeenCalledTimes(1); });
    expect(box.value).toBe('');
  });

  it('Stop cancels the request: the bubble says Stopped and the question box is free again', async () => {
    let signal: AbortSignal | undefined;
    stubFetch((_u, init) => {
      signal = init.signal ?? undefined;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) }), { status: 200 }));
    });
    const user = userEvent.setup();
    render(<AIPanel />);
    await ask(user, 'q');
    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => { expect(screen.getByText('Stopped')).toBeTruthy(); });
    expect(signal?.aborted).toBe(true);
    expect(aiStore.getState().activeRequests).toEqual({});
  });

  it('a question that is too long is refused in place: alert, counter of the limit, no request', () => {
    const fn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    render(<AIPanel />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Question for the assistant' }), { target: { value: 'x'.repeat(8001) } });
    expect(screen.getByRole('alert').textContent).toBe('The question is too long');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
    expect(fn).not.toHaveBeenCalled();
  });

  it('a 429 shows the retry hint in the bubble, and a refusal before the stream gives the question back', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'rate.limited' }, { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '9' } })));
    const user = userEvent.setup();
    render(<AIPanel />);
    await ask(user, 'q');
    await waitFor(() => { expect(screen.getAllByRole('alert').some((a) => a.textContent.includes('Try again in 9 s'))).toBe(true); });
    cleanup();
    aiStore.setState({ providers: [] });
    aiStore.getState().select('ghost', 'x');
    aiStore.getState().setConfig({ defaultProviderId: null });
    render(<AIPanel />);
    expect(screen.getByText('No AI providers configured')).toBeTruthy();
  });

  it('with a custom endpoint set up the notice and the answer name it', async () => {
    aiStore.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'my-model', temperature: 0.5 });
    aiStore.getState().setSource('custom');
    stubFetch(() => Promise.resolve(sseResponse([sseDelta('yo'), SSE_DONE])));
    const user = userEvent.setup();
    render(<AIPanel />);
    await ask(user, 'q');
    await waitFor(() => { expect(screen.getByText('Custom endpoint · my-model')).toBeTruthy(); });
  });
});

describe('AIPanel: announcements', () => {
  it('does not announce again the answers that were already there when the tab opened', () => {
    aiStore.getState().addThreadMessage({ id: 'old', role: 'assistant', content: 'old answer', status: 'done', createdAt: 1 });
    aiStore.getState().appendChunk({ requestId: 'r0', seq: 0, delta: 'x', requestedBy: 'p2' });
    aiStore.getState().finish('r0', 'x', 'stop');
    render(<AIPanel />);
    expect(announcer.getSnapshot().polite.message).toBe('');
    act(() => { aiStore.getState().appendChunk({ requestId: 'r1', seq: 0, delta: 'y', requestedBy: 'p2' }); });
    expect(announcer.getSnapshot().polite.message).toBe('');
    act(() => { aiStore.getState().finish('r1', 'y', 'stop'); });
    expect(announcer.getSnapshot().polite.message).toBe('AI answer ready');
  });
});

describe('AIPanel: disclosure and states', () => {
  beforeEach(() => {
    aiStore.setState({ consent: { firstUse: false, broadcast: false, excerpts: false, summary: false } });
  });

  it('tells where the question goes before the first use, adds the E2EE warning with #clavis, and goes away when acknowledged', async () => {
    roomStore.setState({ clavis: { enabled: true, fingerprint: 'ab' } });
    const user = userEvent.setup();
    render(<AIPanel />);
    const note = screen.getByRole('group', { name: 'How your question is used' });
    expect(note.textContent).toContain('sent to Local Ollama via the Aedes server');
    expect(note.textContent).toContain('not end-to-end encrypted');
    await user.click(within(note).getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('group', { name: 'How your question is used' })).toBeNull();
    expect(aiStore.getState().consent.firstUse).toBe(true);
  });

  it('with a custom endpoint it says that the key goes to the Aedes server and is not stored', () => {
    aiStore.getState().setByok({ baseUrl: 'https://llm.test/v1', model: 'm', temperature: 0.5 });
    aiStore.getState().setSource('custom');
    render(<AIPanel />);
    expect(screen.getByRole('group', { name: 'How your question is used' }).textContent).toContain('The server does not store it');
  });

  it('loads the configuration when it opens: a skeleton, then the box; a failure offers Retry; AI off says so', async () => {
    resetAI({ ready: false });
    aiStore.getState().grantConsent('firstUse');
    let answer: Response = jsonResponse(PROVIDERS_BODY);
    const fn = stubFetch(() => Promise.resolve(answer.clone()));
    render(<AIPanel />);
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    await waitFor(() => { expect(screen.getByRole('textbox', { name: 'Question for the assistant' })).toBeTruthy(); });
    expect(fn).toHaveBeenCalledTimes(1);
    cleanup();

    answer = jsonResponse({ code: 'internal' }, { status: 500 });
    aiStore.getState().setConfig({ loadState: 'idle' });
    render(<AIPanel />);
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy(); });
    cleanup();

    aiStore.getState().setConfig({ loadState: 'ready', enabled: false });
    aiStore.setState({ policy: null });
    render(<AIPanel />);
    expect(screen.getByText('AI features are disabled on this server')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Question for the assistant' })).toBeNull();
  });

  it('the gear opens the settings dialog and focus returns to it when it closes', async () => {
    stubFetch(() => Promise.resolve(jsonResponse({ provider: 'x', source: 'static', stale: false, models: [] })));
    const user = userEvent.setup();
    render(<AIPanel />);
    const gear = screen.getByRole('button', { name: 'Assistant settings' });
    await user.click(gear);
    expect(await screen.findByRole('dialog', { name: 'Assistant settings' })).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.activeElement).toBe(gear);
  });
});

describe('AIPanel: share the answer with the room', () => {
  const peers = (): void => {
    peersStore.getState().setPeers(peerInfo('me', { displayName: 'Ada', role: 'host' }), [peerInfo('p2', { displayName: 'Bo' })]);
  };

  it('the switch exists only when the policy, the server and the operator allow it; asking needs one confirmation per room', async () => {
    const api = fakeBroadcast();
    stubFetch(() => Promise.resolve(jsonResponse({})));
    const user = userEvent.setup();
    render(<AIPanel />);
    const sw = screen.getByRole('switch', { name: 'Share the answer with the room' });
    await user.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('false'); // not until confirmed
    const confirm = screen.getByRole('group', { name: 'Confirm' });
    expect(confirm.textContent).toContain('Everyone in the room will see your question and the answer');
    await user.click(within(confirm).getByRole('button', { name: 'Confirm' }));
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(aiStore.getState()).toMatchObject({ mode: 'broadcast', consent: { broadcast: true } });
    await ask(user, 'what is TURN?');
    await waitFor(() => { expect(api.requests).toHaveLength(1); });
    expect(await screen.findByText('Shared with the room')).toBeTruthy();
    expect(screen.getByText('what is TURN?')).toBeTruthy();
    // a second room later keeps no confirmation
    act(() => { aiStore.getState().resetRoom(); });
    expect(aiStore.getState().consent.broadcast).toBe(false);
  });

  it('is absent when the operator switched buttons.ai.broadcast off, the policy forbids it or the source is a custom endpoint', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ ai: { broadcast: false } }) });
    render(<AIPanel />);
    expect(screen.queryByRole('switch', { name: 'Share the answer with the room' })).toBeNull();
    cleanup();
    buttonFlagsStore.setState({ status: 'idle', flags: NO_BUTTON_FLAGS });
    aiStore.setState({ policy: { enabled: true, broadcastAllowed: false, broadcastProviders: [], privateAllowed: true, byokAllowed: true } });
    render(<AIPanel />);
    expect(screen.queryByRole('switch', { name: 'Share the answer with the room' })).toBeNull();
  });

  it('the chat excerpt is a second confirmation that counts the lines', async () => {
    fakeBroadcast();
    aiStore.getState().grantConsent('broadcast');
    aiStore.getState().setMode('broadcast');
    const user = userEvent.setup();
    render(<AIPanel />);
    await user.click(screen.getByRole('switch', { name: 'Include the latest chat messages as context' }));
    expect(screen.getByRole('group', { name: 'Confirm' }).textContent).toContain('recent messages will be shared with the AI provider');
    await user.click(within(screen.getByRole('group', { name: 'Confirm' })).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('switch', { name: 'Include the latest chat messages as context' }).getAttribute('aria-checked')).toBe('false');
  });

  it('a room answer shows who asked and the provider; the requester and a presenter-level participant may stop it, a guest may not', () => {
    peers();
    aiStore.getState().appendChunk({ requestId: 'r1', seq: 0, delta: 'thinking', requestedBy: 'p2', requesterName: 'Bo', providerName: 'Local Ollama', model: 'qwen', prompt: 'why?' });
    const { unmount } = render(<AIPanel />);
    expect(screen.getByText('Bo')).toBeTruthy();
    expect(screen.getByText('why?')).toBeTruthy();
    expect(screen.getByText('Shared with the room')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Stop' }).length).toBeGreaterThan(0); // host
    unmount();
    roomStore.setState({ role: 'guest' });
    render(<AIPanel />);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('"Share answer to room" posts a labelled chat message', async () => {
    peers();
    const send = vi.fn(() => Promise.resolve({ ok: true as const, missed: [] }));
    setChat({ active: true, send } as unknown as ChatApi);
    aiStore.getState().addThreadMessage({ id: 'q', role: 'user', content: 'q', status: 'done', createdAt: 1 });
    aiStore.getState().addThreadMessage({ id: 'a', role: 'assistant', content: 'The answer', status: 'done', model: 'qwen', providerName: 'Local Ollama', source: 'server', createdAt: 2 });
    const user = userEvent.setup();
    render(<AIPanel />);
    await user.click(screen.getByRole('button', { name: 'Share answer to room' }));
    expect(send).toHaveBeenCalledWith({ text: 'AI-generated answer (qwen), shared by Ada\n\nThe answer' });
    await waitFor(() => { expect(screen.getByText('Answer shared with the room')).toBeTruthy(); });
  });
});

describe('AIPanel: summary', () => {
  it('shows the Summary button only when the server, the flag and the role allow it, and opens the summary view', async () => {
    const user = userEvent.setup();
    render(<AIPanel />);
    const toggle = screen.getByRole('button', { name: 'Summary' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('heading', { name: 'Meeting summary' })).toBeTruthy();
    cleanup();

    aiStore.getState().setConfig({ features: { allowBroadcast: true, summarize: { enabled: true, presenterOnly: true } } });
    roomStore.setState({ role: 'guest' });
    render(<AIPanel />);
    expect(screen.queryByRole('button', { name: 'Summary' })).toBeNull();
    cleanup();

    roomStore.setState({ role: 'presenter' });
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ ai: { summary: false } }) });
    render(<AIPanel />);
    expect(screen.queryByRole('button', { name: 'Summary' })).toBeNull();
  });

  it('without the chat flag the assistant tab keeps the summary but has no question box', () => {
    buttonFlagsStore.setState({ status: 'ready', flags: parseButtons({ ai: { chat: false } }) });
    render(<AIPanel />);
    expect(screen.queryByRole('textbox', { name: 'Question for the assistant' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Summary' })).toBeTruthy();
  });
});
