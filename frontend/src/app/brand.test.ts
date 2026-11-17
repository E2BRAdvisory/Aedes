import { afterEach, describe, expect, it, vi } from 'vitest';

import { BRAND_READY_EVENT, BRAND_STORAGE_KEY, DEFAULT_BRAND, loadBrand, normalizeBrand } from './brand';

function store(initial?: string) {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(BRAND_STORAGE_KEY, initial);
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data };
}
const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

describe('brand', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches /brand, caches it and dispatches brand:ready', async () => {
    const storage = store();
    const fetchMock = vi.fn(() => ok({ message: { app: { name: 'Acme', title: 'Acme Calls', description: 'd' } } }));
    const ready = vi.fn();
    window.addEventListener(BRAND_READY_EVENT, ready);
    const brand = await loadBrand({ fetch: fetchMock as unknown as typeof fetch, storage });
    window.removeEventListener(BRAND_READY_EVENT, ready);
    expect(brand.name).toBe('Acme');
    expect(fetchMock).toHaveBeenCalledWith('/brand', expect.anything());
    expect(storage.data.has(BRAND_STORAGE_KEY)).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('uses the sessionStorage cache without a request', async () => {
    const fetchMock = vi.fn();
    const storage = store(JSON.stringify({ app: { name: 'Cached' } }));
    const brand = await loadBrand({ fetch: fetchMock as unknown as typeof fetch, storage });
    expect(brand.name).toBe('Cached');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to the defaults on `false`, errors and garbage, still signalling readiness', async () => {
    const ready = vi.fn();
    window.addEventListener(BRAND_READY_EVENT, ready);
    expect(await loadBrand({ fetch: (() => ok({ message: false })), storage: store() })).toEqual(DEFAULT_BRAND);
    expect(await loadBrand({ fetch: (() => Promise.reject(new Error('down'))), storage: store() })).toEqual(DEFAULT_BRAND);
    expect(await loadBrand({ fetch: (() => ok(7)), storage: store('{not json') })).toEqual(DEFAULT_BRAND);
    window.removeEventListener(BRAND_READY_EVENT, ready);
    expect(ready).toHaveBeenCalledTimes(3);
  });

  it('ignores unknown fields such as a waiting-room tune', () => {
    expect(normalizeBrand({ app: { name: 'X', waitingMusic: '/a.ogg' } })).toEqual({ ...DEFAULT_BRAND, name: 'X' });
  });
});
