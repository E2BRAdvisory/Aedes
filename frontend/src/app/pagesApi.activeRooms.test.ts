import { describe, expect, it, vi } from 'vitest';

import { ACTIVE_ROOMS_PAGE, createActiveRoomsApi } from './pagesApi';

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' }, ...init });
const api = (fn: () => Promise<Response>) => createActiveRoomsApi(vi.fn(fn));

describe('createActiveRoomsApi', () => {
  it('GETs /api/v1/activeRooms with a page size and an offset, same origin, no body', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ activeRooms: [] })));
    await createActiveRoomsApi(fetchImpl).list({ offset: 200 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/v1/activeRooms?limit=${ACTIVE_ROOMS_PAGE}&offset=200`);
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBeUndefined();
  });

  it('keeps id and peers, takes the total from X-Total-Count and never uses the join URL of the answer', async () => {
    const r = await api(() =>
      Promise.resolve(json({ activeRooms: [{ id: 'alpha', peers: 3, join: 'https://evil.test/alpha' }, { id: 'beta', peers: 0, join: 'x' }] }, { headers: { 'X-Total-Count': '7' } })),
    ).list();
    expect(r).toEqual({ ok: true, rooms: [{ id: 'alpha', peers: 3 }, { id: 'beta', peers: 0 }], received: 2, total: 7 });
    expect(JSON.stringify(r)).not.toContain('evil');
  });

  it('drops entries that are not a valid room id with a whole peer count, but counts every entry received (the offset of the next page); a bad total falls back to that count', async () => {
    const r = await api(() =>
      Promise.resolve(json({ activeRooms: [{ id: 'ok-room', peers: 2 }, { id: 'a/b', peers: 1 }, { id: 'login', peers: 1 }, { id: 'x', peers: -1 }, { id: 'y', peers: 1.5 }, { id: 'z', peers: '3' }, null, 5, { peers: 1 }] }, { headers: { 'X-Total-Count': '0' } })),
    ).list();
    expect(r).toEqual({ ok: true, rooms: [{ id: 'ok-room', peers: 2 }], received: 9, total: 9 });
  });

  it('a negative or fractional offset is zero', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ activeRooms: [] })));
    await createActiveRoomsApi(fetchImpl).list({ offset: -5 });
    await createActiveRoomsApi(fetchImpl).list({ offset: 1.5 });
    for (const call of fetchImpl.mock.calls as unknown as [string][]) expect(call[0]).toMatch(/offset=0$/);
  });

  it.each([
    [403, { code: 'api.endpoint_disabled', error: 'x' }, { ok: false, reason: 'disabled' }],
    [403, { code: 'auth.forbidden' }, { ok: false, reason: 'auth' }],
    [401, { code: 'auth.unauthorized' }, { ok: false, reason: 'auth' }],
    [500, { code: 'server.error' }, { ok: false, reason: 'error' }],
  ])('%i %j', async (status, body, expected) => {
    expect(await api(() => Promise.resolve(json(body, { status }))).list()).toEqual(expected);
  });

  it('429 carries Retry-After', async () => {
    const r = await api(() => Promise.resolve(json({ code: 'rate_limit.exceeded' }, { status: 429, headers: { 'Retry-After': '12' } }))).list();
    expect(r).toEqual({ ok: false, reason: 'rate_limited', retryAfterSec: 12 });
  });

  it('a network failure, an abort, a non-JSON body and a wrong shape are "error", never a throw', async () => {
    expect(await api(() => Promise.reject(new TypeError('offline'))).list()).toEqual({ ok: false, reason: 'error' });
    expect(await api(() => Promise.reject(new DOMException('x', 'AbortError'))).list()).toEqual({ ok: false, reason: 'error' });
    expect(await api(() => Promise.resolve(new Response('<html>', { status: 200 }))).list()).toEqual({ ok: false, reason: 'error' });
    expect(await api(() => Promise.resolve(json({ rooms: [] }))).list()).toEqual({ ok: false, reason: 'error' });
    expect(await api(() => Promise.resolve(new Response('oops', { status: 502 }))).list()).toEqual({ ok: false, reason: 'error' });
  });
});
