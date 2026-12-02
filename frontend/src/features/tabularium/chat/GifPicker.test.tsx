// P5-T03: the GIF panel over a fake chat engine and fake extras.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setChat, setChatExtras, type ChatApi, type GifItem } from '../../../app/services';
import type { ChatExtras, ExtraOutcome, GifPage } from '../../../core/webrtc/ChatExtras';
import { changeLanguage, resetI18n } from '../../../i18n';
import { roomStore } from '../../../store/roomStore';
import { toastQueue } from '../../../ui/toastQueue';
import { Composer } from './Composer';
import { GIF_DEBOUNCE_MS, GifPicker } from './GifPicker';

const item = (n: number): GifItem => ({ id: `g${String(n)}`, title: `Cat ${String(n)}`, url: `https://static.klipy.com/${n}.gif`, previewUrl: `https://static1.klipy.com/${n}-s.gif` });
const page = (from: number, count: number, nextPage: number | null): GifPage => ({ items: Array.from({ length: count }, (_, i) => item(from + i)), nextPage, attribution: 'Powered by KLIPY' });

let gifs: ReturnType<typeof vi.fn<ChatExtras['gifs']>>;
let send: ReturnType<typeof vi.fn<ChatApi['send']>>;

const features = (over: { gifSearch?: boolean } = {}): void => {
  roomStore.setState({ serverInfo: { features: { gifSearch: over.gifSearch ?? true, translation: { enabled: false, maxChars: 0, languages: [] } } } as never });
};

beforeEach(() => {
  features();
  gifs = vi.fn<ChatExtras['gifs']>(() => Promise.resolve({ ok: true, value: page(1, 12, 2) } as ExtraOutcome<GifPage>));
  send = vi.fn<ChatApi['send']>(() => Promise.resolve({ ok: true, msgId: 'm', missed: [] }));
  setChat({ active: true, send, edit: () => Promise.resolve({ ok: true, missed: [] }), remove: () => Promise.resolve({ ok: true, missed: [] }), react: () => Promise.resolve({ ok: true, missed: [] }), roomEmoji: () => ({ ok: true, missed: [] }) });
  setChatExtras({ gifs, translate: () => Promise.resolve({ ok: false, reason: 'failed', code: null }) });
});
afterEach(() => {
  cleanup();
  setChat(null);
  setChatExtras(null);
  toastQueue.clear();
  resetI18n();
  roomStore.setState({ serverInfo: null });
  vi.useRealTimers();
});

describe('GifPicker', () => {
  it('loads the trending page (at least 8 GIFs), shows the KLIPY attribution and sends the chosen one', async () => {
    const onClose = vi.fn();
    render(<GifPicker conversation="all" onClose={onClose} />);
    await waitFor(() => { expect(screen.getAllByRole('button', { name: /Cat/ }).length).toBe(12); });
    expect(gifs).toHaveBeenCalledWith('', 1, expect.any(AbortSignal));
    expect(screen.getByText('Powered by KLIPY')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Cat 3' }));
    expect(send).toHaveBeenCalledWith({ text: 'Cat 3', gifUrl: 'https://static.klipy.com/3.gif' });
    expect(onClose).toHaveBeenCalled();
  });

  it('sends to the private conversation it was opened from', async () => {
    render(<GifPicker conversation="p1" onClose={() => undefined} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Cat 1' }));
    expect(send).toHaveBeenCalledWith({ text: 'Cat 1', gifUrl: 'https://static.klipy.com/1.gif', to: 'p1' });
  });

  it('debounces the search and cancels the request of the previous text', async () => {
    vi.useFakeTimers();
    render(<GifPicker conversation="all" onClose={() => undefined} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); }); // the first page
    gifs.mockClear();
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: 'c' } });
    fireEvent.change(input, { target: { value: 'cat' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(GIF_DEBOUNCE_MS - 10); });
    expect(gifs).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(gifs).toHaveBeenCalledTimes(1);
    expect(gifs.mock.calls[0]?.slice(0, 2)).toEqual(['cat', 1]);
  });

  it('a change of language does not re-run the search', async () => {
    vi.useFakeTimers();
    render(<GifPicker conversation="all" onClose={() => undefined} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    gifs.mockClear();
    await act(async () => { await changeLanguage('it'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(GIF_DEBOUNCE_MS * 3); });
    expect(gifs).not.toHaveBeenCalled();
  });

  it('loads the next page and appends it', async () => {
    gifs.mockResolvedValueOnce({ ok: true, value: page(1, 10, 2) }).mockResolvedValueOnce({ ok: true, value: page(11, 3, null) });
    render(<GifPicker conversation="all" onClose={() => undefined} />);
    await screen.findByRole('button', { name: 'Cat 1' });
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('button', { name: 'Cat 13' });
    expect(gifs.mock.calls[1]?.slice(0, 2)).toEqual(['', 2]);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    render(<GifPicker conversation="all" onClose={onClose} />);
    await screen.findByRole('button', { name: 'Cat 1' });
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('a rate refusal is a toast with the retry time', async () => {
    gifs.mockResolvedValue({ ok: false, reason: 'rate', retryAfterMs: 4200 });
    render(<GifPicker conversation="all" onClose={() => undefined} />);
    await waitFor(() => { expect(toastQueue.getSnapshot().map((x) => x.message)).toEqual(['Too many requests. Try again in 5 s.']); });
  });

  it('renders nothing when the server turned the feature off', () => {
    features({ gifSearch: false });
    const { container } = render(<GifPicker conversation="all" onClose={() => undefined} />);
    expect(container.textContent).toBe('');
  });
});

describe('Composer GIF button', () => {
  it('is offered with gifSearch on and opens the panel; a "disabled" answer hides it for good', async () => {
    gifs.mockResolvedValue({ ok: false, reason: 'disabled' });
    render(<Composer conversation="all" />);
    const button = screen.getByRole('button', { name: 'GIF' });
    await userEvent.click(button);
    await waitFor(() => { expect(gifs).toHaveBeenCalled(); });
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'GIF' })).toBeNull(); });
    expect(screen.queryByRole('region', { name: 'GIF search' })).toBeNull();
  });

  it('is hidden when the server has no GIF search', () => {
    features({ gifSearch: false });
    render(<Composer conversation="all" />);
    expect(screen.queryByRole('button', { name: 'GIF' })).toBeNull();
  });
});
