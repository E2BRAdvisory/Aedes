import { describe, expect, it, vi } from 'vitest';

import { SignalingRequestError } from '../signaling/ack';
import { createChatExtras, GIF_PAGE_SIZE, isGifCdnUrl } from './ChatExtras';

const OK = 'https://static.klipy.com/a/b.gif';
const PREVIEW = 'https://static1.klipy.com/a/b-small.gif';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function rig(response: () => Response | Promise<Response>, auth: string | undefined = 'Bearer tok') {
  const fetchFn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() => Promise.resolve(response()));
  const request = vi.fn();
  const extras = createChatExtras({ client: { request } as never, authorization: () => auth, fetch: fetchFn as never });
  return { extras, fetchFn, request };
}

describe('isGifCdnUrl', () => {
  it.each([
    [OK, true],
    ['https://static2.klipy.com/x.gif', true],
    ['http://static.klipy.com/x.gif', false],
    ['https://evil.example/x.gif', false],
    ['https://static.klipy.com.evil.example/x.gif', false],
    ['https://user:pw@static.klipy.com/x.gif', false],
    ['https://static.klipy.com:8443/x.gif', false],
    ['javascript:alert(1)', false],
    ['', false],
    [42, false],
  ])('%s -> %s', (url, expected) => {
    expect(isGifCdnUrl(url)).toBe(expected);
  });
});

describe('ChatExtras.gifs', () => {
  it('asks for the trending page without a query, with the api token, and keeps only CDN items', async () => {
    const r = rig(() => json({ results: [{ id: '1', title: 'Hi', url: OK, preview_url: PREVIEW }, { id: '2', url: 'https://evil.example/x.gif', preview_url: PREVIEW }, { id: '3', url: OK, preview_url: 'http://static.klipy.com/p.gif' }], next_page: 2, attribution: 'Powered by KLIPY' }));
    const out = await r.extras.gifs(null, 1);
    expect(out).toEqual({ ok: true, value: { items: [{ id: '1', title: 'Hi', url: OK, previewUrl: PREVIEW }], nextPage: 2, attribution: 'Powered by KLIPY' } });
    const [url, init] = r.fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(`/api/v1/gif/trending?limit=${String(GIF_PAGE_SIZE)}&page=1`);
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
    expect(init?.referrerPolicy).toBe('no-referrer');
  });

  it('searches with the trimmed query, 100 characters at most', async () => {
    const r = rig(() => json({ results: [], next_page: null, attribution: '' }));
    await r.extras.gifs('  cats ' + 'x'.repeat(200), 3);
    const url = new URL(String(r.fetchFn.mock.calls[0]?.[0]), 'http://h');
    expect(url.pathname).toBe('/api/v1/gif/search');
    expect(url.searchParams.get('q')?.length).toBe(100);
    expect(url.searchParams.get('page')).toBe('3');
  });

  it('has a default attribution and a null next page when the server sends neither', async () => {
    const r = rig(() => json({ results: [] }));
    expect(await r.extras.gifs('a', 1)).toEqual({ ok: true, value: { items: [], nextPage: null, attribution: 'Powered by KLIPY' } });
  });

  it.each([
    [503, { code: 'gif.disabled' }, 'disabled'],
    [503, { code: 'ai.capability_disabled' }, 'disabled'],
    [503, { code: 'ai.disabled' }, 'disabled'],
  ])('%s %j means the feature is off', async (status, body, reason) => {
    const r = rig(() => json(body, status));
    expect(await r.extras.gifs('a', 1)).toEqual({ ok: false, reason });
  });

  it('reads the retry hint of a 429 from the body, else from Retry-After', async () => {
    expect(await rig(() => json({ code: 'rate.limited', details: { retryAfterMs: 7000 } }, 429)).extras.gifs('a', 1)).toEqual({ ok: false, reason: 'rate', retryAfterMs: 7000 });
    expect(await rig(() => json({}, 429, { 'Retry-After': '4' })).extras.gifs('a', 1)).toEqual({ ok: false, reason: 'rate', retryAfterMs: 4000 });
    expect(await rig(() => json({}, 429)).extras.gifs('a', 1)).toEqual({ ok: false, reason: 'rate', retryAfterMs: null });
  });

  it('fails without a token, on a network error, on a bad body and on an upstream error', async () => {
    const noToken = createChatExtras({ client: { request: vi.fn() } as never, authorization: () => undefined, fetch: vi.fn() as never });
    expect(await noToken.gifs('a', 1)).toEqual({ ok: false, reason: 'failed', code: 'auth.unauthorized' });
    const down = createChatExtras({ client: { request: vi.fn() } as never, authorization: () => 'Bearer t', fetch: () => Promise.reject(new TypeError('x')) });
    expect(await down.gifs('a', 1)).toEqual({ ok: false, reason: 'failed', code: null });
    expect(await rig(() => new Response('<html>', { status: 200 })).extras.gifs('a', 1)).toEqual({ ok: false, reason: 'failed', code: null });
    expect(await rig(() => json({ code: 'gif.upstream_error' }, 502)).extras.gifs('a', 1)).toEqual({ ok: false, reason: 'failed', code: 'gif.upstream_error' });
  });

  it('aborts with the caller signal', async () => {
    const abort = new AbortController();
    const fetchFn = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => { init?.signal?.addEventListener('abort', () => { rej(new DOMException('a', 'AbortError')); }); }));
    const extras = createChatExtras({ client: { request: vi.fn() } as never, authorization: () => 'Bearer t', fetch: fetchFn as never });
    const pending = extras.gifs('a', 1, abort.signal);
    abort.abort();
    expect((await pending).ok).toBe(false);
  });
});

describe('ChatExtras.translate', () => {
  it('sends translate.request and returns the text', async () => {
    const r = rig(() => json({}));
    r.request.mockResolvedValue({ kind: 'ack', result: { text: 'ciao', targetLanguage: 'it' } });
    expect(await r.extras.translate('hello', 'it')).toEqual({ ok: true, value: 'ciao' });
    expect(r.request).toHaveBeenCalledWith('translate.request', { text: 'hello', targetLanguage: 'it' });
  });

  it('refuses an empty text or a malformed language code before sending', async () => {
    const r = rig(() => json({}));
    expect((await r.extras.translate('  ', 'it')).ok).toBe(false);
    expect((await r.extras.translate('hi', 'it; drop')).ok).toBe(false);
    expect(r.request).not.toHaveBeenCalled();
  });

  it.each(['translate.disabled', 'ai.disabled', 'ai.capability_disabled'] as const)('%s -> disabled', async (code) => {
    const r = rig(() => json({}));
    r.request.mockRejectedValue(new SignalingRequestError(code, code));
    expect(await r.extras.translate('hi', 'it')).toEqual({ ok: false, reason: 'disabled' });
  });

  it('turns rate.limited into a retry hint', async () => {
    const r = rig(() => json({}));
    r.request.mockRejectedValue(new SignalingRequestError('rate.limited', 'x', { code: 'rate.limited', message: 'x', retryAfterMs: 3000 }));
    expect(await r.extras.translate('hi', 'it')).toEqual({ ok: false, reason: 'rate', retryAfterMs: 3000 });
  });

  it('fails softly on an unsupported language or an empty result', async () => {
    const r = rig(() => json({}));
    r.request.mockRejectedValueOnce(new SignalingRequestError('translate.unsupported_language', 'x'));
    expect(await r.extras.translate('hi', 'xx')).toEqual({ ok: false, reason: 'failed', code: 'translate.unsupported_language' });
    r.request.mockResolvedValueOnce({ kind: 'ack', result: { text: '' } });
    expect((await r.extras.translate('hi', 'it')).ok).toBe(false);
  });
});
