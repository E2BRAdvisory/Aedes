import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { STATUS_INTERVAL_MS, activePollers, clampInterval, subscribeStatus, type RoomStatus, type StatusEnv } from './status';

const ORIGIN = 'https://meet.example.org';

function reply(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
}

function fakeDoc(hidden = false) {
  const listeners = new Set<() => void>();
  const doc = {
    hidden,
    addEventListener: (_t: string, l: () => void) => listeners.add(l),
    removeEventListener: (_t: string, l: () => void) => listeners.delete(l),
  };
  return { doc: doc as unknown as NonNullable<StatusEnv['doc']>, listeners, show: () => {
    doc.hidden = false;
    for (const l of [...listeners]) l();
  } };
}

const unsubs: (() => void)[] = [];
function sub(room: string, listener: (s: RoomStatus) => void, env: StatusEnv, interval?: number, origin = ORIGIN): () => void {
  const u = subscribeStatus(origin, room, listener, interval, env);
  unsubs.push(u);
  return u;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const u of unsubs.splice(0)) u();
  vi.useRealTimers();
  expect(activePollers()).toBe(0);
});

describe('status poll', () => {
  it('asks POST /isWidgetRoomActive with the room, without credentials, at once and then every 30 s', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(reply({ message: true })));
    const seen: RoomStatus[] = [];
    sub('support', (s) => seen.push(s), { fetch: fetchMock, doc: fakeDoc().doc });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${ORIGIN}/isWidgetRoomActive`);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ roomId: 'support' }));
    expect(init.credentials).toBe('omit');
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['online']);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('the app origin (empty) uses same-origin credentials and a relative URL', () => {
    const fetchMock = vi.fn(() => Promise.resolve(reply({ message: false })));
    sub('support', () => undefined, { fetch: fetchMock, doc: fakeDoc().doc }, undefined, '');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/isWidgetRoomActive');
    expect(init.credentials).toBe('same-origin');
  });

  it('reports offline for false and publishes only what changed per poll', async () => {
    const answers = [true, false];
    const fetchMock = vi.fn(() => Promise.resolve(reply({ message: answers.shift() ?? false })));
    const seen: RoomStatus[] = [];
    sub('support', (s) => seen.push(s), { fetch: fetchMock, doc: fakeDoc().doc });
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(seen).toEqual(['online', 'offline']);
  });

  it('one poller per (origin, room): two subscribers make one request per period, a late one gets the last status at once', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(reply({ message: true })));
    const env = { fetch: fetchMock as unknown as typeof fetch, doc: fakeDoc().doc };
    const a: RoomStatus[] = [];
    const b: RoomStatus[] = [];
    sub('support', (s) => a.push(s), env);
    await vi.advanceTimersByTimeAsync(0);
    sub('support', (s) => b.push(s), env);
    expect(b).toEqual(['online']);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(activePollers()).toBe(1);
    sub('other', () => undefined, env);
    expect(activePollers()).toBe(2);
  });

  it('stops with the last subscriber: no timer, no listener, the request in flight is aborted', () => {
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn((_u: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    });
    const d = fakeDoc();
    const u1 = sub('support', () => undefined, { fetch: fetchMock as unknown as typeof fetch, doc: d.doc });
    const u2 = sub('support', () => undefined, { fetch: fetchMock as unknown as typeof fetch, doc: d.doc });
    u1();
    expect(activePollers()).toBe(1);
    expect(signal?.aborted).toBe(false);
    u2();
    u2(); // twice is harmless
    expect(activePollers()).toBe(0);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(d.listeners.size).toBe(0);
  });

  it('a slow answer is never overlapped by the next tick', async () => {
    let resolve: (r: Response) => void = () => undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => { resolve = r; }));
    const seen: RoomStatus[] = [];
    sub('support', (s) => seen.push(s), { fetch: fetchMock, doc: fakeDoc().doc });
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(reply({ message: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['online']);
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(reply('boom', 500))],
    ['a 429', () => Promise.resolve(reply({ message: true }, 429))],
    ['a body that is not JSON', () => Promise.resolve(reply('<html>'))],
    ['a message that is not a boolean', () => Promise.resolve(reply({ message: 'yes' }))],
    ['no message', () => Promise.resolve(reply({}))],
  ])('%s is "unknown" (never a wrong "offline")', async (_label, answer) => {
    const seen: RoomStatus[] = [];
    sub('support', (s) => seen.push(s), { fetch: vi.fn(answer), doc: fakeDoc().doc });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['unknown']);
  });

  it('does not ask while the page is hidden, and asks at once when it is shown', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(reply({ message: true })));
    const d = fakeDoc(true);
    sub('support', () => undefined, { fetch: fetchMock, doc: d.doc });
    await vi.advanceTimersByTimeAsync(STATUS_INTERVAL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
    d.show();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('the period is bounded: 1 s becomes 10 s, a huge one 10 min, nonsense 30 s', () => {
    expect(clampInterval(1000)).toBe(10_000);
    expect(clampInterval(10 ** 9)).toBe(600_000);
    expect(clampInterval(Number.NaN)).toBe(30_000);
    expect(clampInterval(45_000)).toBe(45_000);
  });
});
