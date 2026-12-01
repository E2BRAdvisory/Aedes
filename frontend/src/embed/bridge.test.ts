import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REDIRECT_ACK_TIMEOUT_MS, requestRedirect, resolveEmbedOrigins, sanitizeRedirectUrl, type BridgeWindow } from './bridge';

interface Fake {
  win: BridgeWindow;
  parent: { postMessage: ReturnType<typeof vi.fn> };
  assign: ReturnType<typeof vi.fn>;
  listeners: Set<(e: MessageEvent) => void>;
  send(init: { source: unknown; origin: string; data: unknown }): void;
}

function makeWin(o: { framed?: boolean; ancestor?: string; referrer?: string } = {}): Fake {
  const listeners = new Set<(e: MessageEvent) => void>();
  const parent = { postMessage: vi.fn() };
  const assign = vi.fn();
  const win: Record<string, unknown> = {
    parent,
    location: { assign, ...(o.ancestor === undefined ? {} : { ancestorOrigins: [o.ancestor] }) },
    document: { referrer: o.referrer ?? '' },
    addEventListener: (type: string, l: (e: MessageEvent) => void) => {
      if (type === 'message') listeners.add(l);
    },
    removeEventListener: (type: string, l: (e: MessageEvent) => void) => {
      if (type === 'message') listeners.delete(l);
    },
  };
  if (o.framed === false) win['parent'] = win;
  return {
    win: win as unknown as BridgeWindow,
    parent,
    assign,
    listeners,
    send: (init) => {
      for (const l of [...listeners]) l(init as unknown as MessageEvent);
    },
  };
}

const URL_OK = 'https://survey.example/thanks';
const HOST = 'https://host.example';
const ACK = 'aedes:redirect-ack';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('sanitizeRedirectUrl', () => {
  it('accepts http(s) and nothing else', () => {
    expect(sanitizeRedirectUrl(URL_OK)).toBe(URL_OK);
    expect(sanitizeRedirectUrl('http://a.example/x')).toBe('http://a.example/x');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '/relative', '//a.example', 'https://u:p@a.example', '', 7, undefined]) {
      expect(sanitizeRedirectUrl(bad)).toBeNull();
    }
  });

  it('never carries a #clavis fragment, and keeps other fragments', () => {
    expect(sanitizeRedirectUrl('https://a.example/x#clavis=AAAA')).toBe('https://a.example/x');
    expect(sanitizeRedirectUrl('https://a.example/x#CLAVIS=AAAA')).toBe('https://a.example/x');
    expect(sanitizeRedirectUrl('https://a.example/x#part-2')).toBe('https://a.example/x#part-2');
  });
});

describe('resolveEmbedOrigins', () => {
  it('uses the origin the browser reports for the parent (ancestorOrigins), then the referrer', () => {
    expect(resolveEmbedOrigins(makeWin({ ancestor: HOST }).win)).toEqual([HOST]);
    expect(resolveEmbedOrigins(makeWin({ referrer: 'https://ref.example/page?x=1' }).win)).toEqual(['https://ref.example']);
    expect(resolveEmbedOrigins(makeWin().win)).toEqual([]);
  });

  it('ignores an opaque origin ("null") and a non-http referrer', () => {
    expect(resolveEmbedOrigins(makeWin({ ancestor: 'null' }).win)).toEqual([]);
    expect(resolveEmbedOrigins(makeWin({ referrer: 'android-app://x' }).win)).toEqual([]);
  });

  it('the configured list is an allow-list for what the browser reports, and the answer when it reports nothing', () => {
    const configured = [HOST, 'https://other.example/'];
    expect(resolveEmbedOrigins(makeWin({ ancestor: HOST }).win, configured)).toEqual([HOST]);
    expect(resolveEmbedOrigins(makeWin({ ancestor: 'https://evil.example' }).win, configured)).toEqual([]);
    expect(resolveEmbedOrigins(makeWin().win, configured)).toEqual([HOST, 'https://other.example']);
  });
});

describe('requestRedirect', () => {
  it('does nothing with a URL that is not http(s)', async () => {
    const f = makeWin({ ancestor: HOST });
    await expect(requestRedirect('javascript:alert(1)', { win: f.win })).resolves.toBe('rejected');
    expect(f.parent.postMessage).not.toHaveBeenCalled();
    expect(f.assign).not.toHaveBeenCalled();
  });

  it('a top-level page navigates itself at once and posts nothing', async () => {
    const f = makeWin({ framed: false, ancestor: HOST });
    await expect(requestRedirect(URL_OK, { win: f.win })).resolves.toBe('navigated');
    expect(f.assign).toHaveBeenCalledWith(URL_OK);
    expect(f.parent.postMessage).not.toHaveBeenCalled();
  });

  it('posts {type, url, id} to the parent origin, never to "*"', async () => {
    const f = makeWin({ ancestor: HOST });
    const p = requestRedirect(URL_OK, { win: f.win, newId: () => 'req-1' });
    expect(f.parent.postMessage).toHaveBeenCalledTimes(1);
    expect(f.parent.postMessage).toHaveBeenCalledWith({ type: 'aedes:redirect', url: URL_OK, id: 'req-1' }, HOST);
    for (const call of f.parent.postMessage.mock.calls) expect(call[1]).not.toBe('*');
    f.send({ source: f.parent, origin: HOST, data: { type: ACK, id: 'req-1' } });
    await expect(p).resolves.toBe('acknowledged');
  });

  it('an ack from the parent inside the timeout means the parent navigates: this page does not, and the listener and timer are gone', async () => {
    const f = makeWin({ ancestor: HOST });
    const p = requestRedirect(URL_OK, { win: f.win, newId: () => 'a' });
    expect(f.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(REDIRECT_ACK_TIMEOUT_MS - 1);
    f.send({ source: f.parent, origin: HOST, data: { type: ACK, id: 'a' } });
    await expect(p).resolves.toBe('acknowledged');
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.assign).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('without an ack it navigates itself after 500 ms, not before, and removes the listener', async () => {
    const f = makeWin({ ancestor: HOST });
    const p = requestRedirect(URL_OK, { win: f.win });
    await vi.advanceTimersByTimeAsync(499);
    expect(f.assign).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe('navigated');
    expect(f.assign).toHaveBeenCalledWith(URL_OK);
    expect(f.listeners.size).toBe(0);
  });

  it.each([
    ['another window', () => ({ source: {}, origin: HOST, data: { type: ACK, id: 'x' } })],
    ['another origin', (f: Fake) => ({ source: f.parent, origin: 'https://evil.example', data: { type: ACK, id: 'x' } })],
    ['another id', (f: Fake) => ({ source: f.parent, origin: HOST, data: { type: ACK, id: 'other' } })],
    ['another type', (f: Fake) => ({ source: f.parent, origin: HOST, data: { type: 'aedes:hello', id: 'x' } })],
    ['a non-object', (f: Fake) => ({ source: f.parent, origin: HOST, data: ACK })],
    ['the legacy alias', (f: Fake) => ({ source: f.parent, origin: HOST, data: { type: 'mirotalk:redirect-ack', id: 'x' } })],
  ])('an ack from %s does not count: the page navigates by itself', async (_label, make) => {
    const f = makeWin({ ancestor: HOST });
    const p = requestRedirect(URL_OK, { win: f.win, newId: () => 'x' });
    f.send(make(f));
    await vi.advanceTimersByTimeAsync(REDIRECT_ACK_TIMEOUT_MS);
    await expect(p).resolves.toBe('navigated');
    expect(f.assign).toHaveBeenCalledWith(URL_OK);
  });

  it('the posted URL has no #clavis', async () => {
    const f = makeWin({ ancestor: HOST });
    void requestRedirect('https://survey.example/t#clavis=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', { win: f.win, newId: () => 'c' });
    const sent = f.parent.postMessage.mock.calls[0]?.[0] as { url: string };
    expect(sent.url).toBe('https://survey.example/t');
    expect(JSON.stringify(f.parent.postMessage.mock.calls)).not.toContain('clavis');
    await vi.advanceTimersByTimeAsync(REDIRECT_ACK_TIMEOUT_MS);
    expect(f.assign).toHaveBeenCalledWith('https://survey.example/t');
  });

  it('a parent origin that the operator did not configure gets nothing: the page navigates itself', async () => {
    const f = makeWin({ ancestor: 'https://evil.example' });
    await expect(requestRedirect(URL_OK, { win: f.win, origins: [HOST] })).resolves.toBe('navigated');
    expect(f.parent.postMessage).not.toHaveBeenCalled();
    expect(f.assign).toHaveBeenCalledWith(URL_OK);
  });

  it('configured origins are each a target when the browser reports none (never "*")', async () => {
    const f = makeWin();
    void requestRedirect(URL_OK, { win: f.win, origins: ['https://a.example', 'https://b.example'], newId: () => 'm' });
    expect(f.parent.postMessage.mock.calls.map((c: unknown[]) => c[1])).toEqual(['https://a.example', 'https://b.example']);
    f.send({ source: f.parent, origin: 'https://b.example', data: { type: ACK, id: 'm' } });
    expect(f.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.assign).not.toHaveBeenCalled();
  });

  it('no known parent origin: no message, the page navigates at once', async () => {
    const f = makeWin();
    await expect(requestRedirect(URL_OK, { win: f.win })).resolves.toBe('navigated');
    expect(f.parent.postMessage).not.toHaveBeenCalled();
    expect(f.assign).toHaveBeenCalledWith(URL_OK);
  });

  it('a postMessage that throws is the same as no answer', async () => {
    const f = makeWin({ ancestor: HOST });
    f.parent.postMessage.mockImplementation(() => {
      throw new Error('DataCloneError');
    });
    const p = requestRedirect(URL_OK, { win: f.win });
    await vi.advanceTimersByTimeAsync(REDIRECT_ACK_TIMEOUT_MS);
    await expect(p).resolves.toBe('navigated');
    expect(f.assign).toHaveBeenCalledTimes(1);
  });

  it('two requests in flight settle on their own ack', async () => {
    const f = makeWin({ ancestor: HOST });
    const ids = ['one', 'two'];
    const a = requestRedirect('https://a.example/', { win: f.win, newId: () => ids[0] ?? '' });
    const b = requestRedirect('https://b.example/', { win: f.win, newId: () => ids[1] ?? '' });
    f.send({ source: f.parent, origin: HOST, data: { type: ACK, id: 'two' } });
    await expect(b).resolves.toBe('acknowledged');
    await vi.advanceTimersByTimeAsync(REDIRECT_ACK_TIMEOUT_MS);
    await expect(a).resolves.toBe('navigated');
    expect(f.assign).toHaveBeenCalledTimes(1);
    expect(f.assign).toHaveBeenCalledWith('https://a.example/');
  });

  it('a navigation that throws is a rejection (never a synchronous throw, never a promise that hangs)', async () => {
    const nav = vi.fn(() => {
      throw new Error('blocked');
    });
    const top = makeWin({ framed: false });
    await expect(requestRedirect(URL_OK, { win: top.win, navigate: nav })).rejects.toThrow('blocked');
    const framed = makeWin({ ancestor: HOST });
    const p = requestRedirect(URL_OK, { win: framed.win, navigate: nav });
    const settled = expect(p).rejects.toThrow('blocked');
    await vi.advanceTimersByTimeAsync(REDIRECT_ACK_TIMEOUT_MS);
    await settled;
    expect(framed.listeners.size).toBe(0);
  });
});
