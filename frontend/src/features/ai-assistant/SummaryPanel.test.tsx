import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setChat, type ChatApi } from '../../app/services';
import { resetI18n } from '../../i18n';
import { aiStore } from '../../store/aiStore';
import { chatStore } from '../../store/chatStore';
import { collabStore } from '../../store/collabStore';
import { roomStore } from '../../store/roomStore';
import { announcer } from '../../ui/announcer';
import { SummaryPanel, summaryFileName } from './SummaryPanel';
import { cleanupAI, jsonResponse, resetAI, SSE_DONE, sseDelta, sseResponse, bodyText } from './testing';

beforeEach(() => {
  resetAI();
  collabStore.getState().addCaption({ peerId: 'p1', text: 'we ship on friday', final: true, lang: null, at: 5, name: 'Ada' });
});
afterEach(() => {
  cleanup();
  resetI18n();
  cleanupAI();
  setChat(null);
  announcer.clear();
  vi.restoreAllMocks();
});

const stubFetch = (impl: (url: string, init: RequestInit) => Promise<Response>) => {
  const fn = vi.fn((url: string, init: RequestInit) => impl(url, init));
  vi.stubGlobal('fetch', fn);
  return fn;
};
const SUMMARY = '## Executive summary\nShip on Friday.\n\n## Decisions\n- Ship\n\n## Action items\n- Ada: deploy\n\n## Open questions\n- None';

describe('SummaryPanel', () => {
  it('says where the text goes and asks for one confirmation before the first summary of a room', async () => {
    roomStore.setState({ clavis: { enabled: true, fingerprint: 'ab' } });
    const fn = stubFetch(() => Promise.resolve(sseResponse([sseDelta(SUMMARY), SSE_DONE])));
    const user = userEvent.setup();
    render(<SummaryPanel />);
    const notice = screen.getByRole('group', { name: 'Before the first summary' });
    expect(notice.textContent).toContain('sent to Local Ollama through the Aedes server');
    expect(notice.textContent).toContain('not end-to-end encrypted');
    expect(fn).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm and summarize' }));
    await waitFor(() => { expect(screen.getByRole('heading', { name: 'Executive summary' })).toBeTruthy(); });
    expect(aiStore.getState().consent.summary).toBe(true);
    expect(screen.queryByRole('group', { name: 'Before the first summary' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Summarize meeting' })).toBeTruthy();
    expect(announcer.getSnapshot().polite.message).toBe('Summary ready');
  });

  it('streams the Markdown with its four headings and offers Copy, Download .md and Share to chat', async () => {
    aiStore.getState().grantConsent('summary');
    stubFetch(() => Promise.resolve(sseResponse([sseDelta(SUMMARY.slice(0, 30)), sseDelta(SUMMARY.slice(30)), SSE_DONE])));
    const user = userEvent.setup();
    render(<SummaryPanel />);
    await user.click(screen.getByRole('button', { name: 'Summarize meeting' }));
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Download .md' })).toBeTruthy(); });
    for (const h of ['Executive summary', 'Decisions', 'Action items', 'Open questions']) expect(screen.getByRole('heading', { name: h })).toBeTruthy();

    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(SUMMARY);

    const blobs: Blob[] = [];
    vi.stubGlobal('URL', { ...URL, createObjectURL: (b: Blob) => { blobs.push(b); return 'blob:summary'; }, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await user.click(screen.getByRole('button', { name: 'Download .md' }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(blobs[0]?.type).toBe('text/markdown;charset=utf-8');
    expect(await blobs[0]?.text()).toBe(SUMMARY);
    expect(document.querySelector('a[download]')).toBeNull(); // the temporary link is removed
    vi.unstubAllGlobals();

    const send = vi.fn(() => Promise.resolve({ ok: true as const, missed: [] }));
    setChat({ active: true, send } as unknown as ChatApi);
    await user.click(screen.getByRole('button', { name: 'Share to chat' }));
    expect(send).toHaveBeenCalledTimes(1);
    const sent = (send.mock.calls[0] as unknown as [{ text: string }])[0].text;
    expect(sent.startsWith('AI-generated meeting summary\n\n## Executive summary')).toBe(true);
    await waitFor(() => { expect(screen.getByText('Summary shared with the room')).toBeTruthy(); });
  });

  it('the file name carries the date', () => {
    expect(summaryFileName(new Date('2026-12-02T10:00:00Z'))).toBe('meeting-summary-2026-12-02.md');
  });

  it('includes the chat only while the switch is on', async () => {
    aiStore.getState().grantConsent('summary');
    chatStore.getState().addMessage({ id: 'c', conversation: 'all', from: 'p2', fromName: 'Bo', kind: 'text', text: 'a chat line', ts: 9, editedTs: null, deleted: false, reactions: {} });
    const fn = stubFetch(() => Promise.resolve(sseResponse([SSE_DONE])));
    const user = userEvent.setup();
    render(<SummaryPanel />);
    await user.click(screen.getByRole('switch', { name: 'Include the chat messages' }));
    await user.click(screen.getByRole('button', { name: 'Summarize meeting' }));
    await waitFor(() => { expect(fn).toHaveBeenCalledTimes(1); });
    expect((JSON.parse(bodyText(fn.mock.calls[0]?.[1])) as { chat: unknown[] }).chat).toEqual([]);
  });

  it('says there is nothing to summarise, and offers Stop while it runs', async () => {
    aiStore.getState().grantConsent('summary');
    collabStore.getState().clearCaptionLines();
    const user = userEvent.setup();
    render(<SummaryPanel />);
    await user.click(screen.getByRole('button', { name: 'Summarize meeting' }));
    expect((await screen.findByRole('status')).textContent).toBe('There are no captions or messages to summarise yet');

    collabStore.getState().addCaption({ peerId: 'p1', text: 'x', final: true, lang: null, at: 1 });
    let signal: AbortSignal | undefined;
    stubFetch((_u, init) => { signal = init.signal ?? undefined; return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => undefined) }), { status: 200 })); });
    await user.click(screen.getByRole('button', { name: 'Summarize meeting' }));
    await user.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => { expect(screen.getByText('Stopped')).toBeTruthy(); });
    expect(signal?.aborted).toBe(true);
  });

  it('a summary that is too long names the limit; a rate refusal counts down', async () => {
    aiStore.getState().grantConsent('summary');
    stubFetch(() => Promise.resolve(jsonResponse({ code: 'api.payload_too_large', details: { max_input_chars: 500 } }, { status: 413 })));
    const user = userEvent.setup();
    render(<SummaryPanel />);
    await user.click(screen.getByRole('button', { name: 'Summarize meeting' }));
    await waitFor(() => { expect(screen.getByText('The meeting is too long to summarise (limit 500 characters)')).toBeTruthy(); });

    stubFetch(() => Promise.resolve(jsonResponse({ code: 'rate.limited' }, { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '30' } })));
    await user.click(screen.getByRole('button', { name: 'Summarize meeting' }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => { expect(within(alert).getByText(/Try again in/)).toBeTruthy(); });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Summarize meeting' }).disabled).toBe(true); // the hint is respected
  });
});
