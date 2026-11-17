import { describe, expect, it, vi } from 'vitest';

import { createPagesApi } from './pagesApi';

const json = (body: unknown, init?: ResponseInit) => Promise.resolve(new Response(JSON.stringify(body), init));

describe('createPagesApi', () => {
  it('isRoomActive posts the room id and maps the boolean message', async () => {
    const f = vi.fn(() => json({ message: false }));
    expect(await createPagesApi(f).isRoomActive('demo')).toEqual({ state: 'inactive' });
    expect(f).toHaveBeenCalledWith('/isRoomActive', expect.objectContaining({ method: 'POST', body: '{"roomId":"demo"}' }));
    expect(await createPagesApi(() => json({ message: true })).isRoomActive('demo')).toEqual({ state: 'active' });
  });
  it('isRoomActive is unknown on 403, 429, garbage and network errors', async () => {
    expect(await createPagesApi(() => json({ code: 'api.endpoint_disabled' }, { status: 403 })).isRoomActive('d')).toEqual({ state: 'unknown' });
    expect(await createPagesApi(() => json({}, { status: 429, headers: { 'Retry-After': '12' } })).isRoomActive('d')).toEqual({ state: 'unknown', retryAfterSec: 12 });
    expect(await createPagesApi(() => json({ message: 'yes' })).isRoomActive('d')).toEqual({ state: 'unknown' });
    expect(await createPagesApi(() => Promise.reject(new Error('x'))).isRoomActive('d')).toEqual({ state: 'unknown' });
  });
  it('login maps success and the failure code, with Retry-After', async () => {
    const ok = await createPagesApi(() => json({ message: 'tok', displayname: 'Al', allowedRooms: ['*', 3] })).login('al', 'pw');
    expect(ok).toEqual({ ok: true, token: 'tok', displayName: 'Al', allowedRooms: ['*'] });
    const bad = await createPagesApi(() => json({ code: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '30' } })).login('al', 'pw');
    expect(bad).toEqual({ ok: false, status: 429, code: 'rate_limited', retryAfterSec: 30 });
    expect(await createPagesApi(() => Promise.reject(new Error('x'))).login('a', 'b')).toEqual({ ok: false, code: 'network', status: 0 });
  });
});
