import { afterEach, describe, expect, it, vi } from 'vitest';

import { BRAND_READY_EVENT, BRAND_STORAGE_KEY, DEFAULT_BRAND, loadBrand, normalizeBrand, parseAppSwitcher } from './brand';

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

  it('keeps the canonical http(s) embedOrigins of /brand and drops the rest, with or without an app section', () => {
    const brand = normalizeBrand({ app: { name: 'X' }, embedOrigins: ['https://host.test', 'https://host.test', 'http://a.test:8080', 'https://b.test/', 'javascript:x', 'ftp://c.test', 7, 'not a url'] });
    expect(brand.embedOrigins).toEqual(['https://host.test', 'http://a.test:8080']);
    expect(normalizeBrand({ embedOrigins: ['https://only.test'] })).toEqual({ ...DEFAULT_BRAND, embedOrigins: ['https://only.test'] });
    expect(normalizeBrand({ app: { name: 'X' }, embedOrigins: 'https://host.test' }).embedOrigins).toEqual([]);
  });

  it('ignores unknown fields such as a waiting-room tune', () => {
    expect(normalizeBrand({ app: { name: 'X', waitingMusic: '/a.ogg' } })).toEqual({ ...DEFAULT_BRAND, name: 'X' });
  });

  describe('app switcher (brand.app_switcher)', () => {
    it('is empty unless enabled is the word true', () => {
      expect(parseAppSwitcher(undefined)).toEqual([]);
      expect(parseAppSwitcher({ url: 'https://a.test' })).toEqual([]);
      expect(parseAppSwitcher({ enabled: 'false', url: 'https://a.test' })).toEqual([]);
      expect(parseAppSwitcher({ enabled: 'true', url: 'https://a.test', label: 'Docs' })).toEqual([{ label: 'Docs', url: 'https://a.test/' }]);
      expect(parseAppSwitcher({ enabled: true, url: 'https://a.test' })).toEqual([{ label: 'a.test', url: 'https://a.test/' }]);
    });

    it('reads <id>_url / <id>_label pairs after the plain entry, sorted by id, and drops unsafe URLs', () => {
      const entries = parseAppSwitcher({
        enabled: 'TRUE',
        zeta_url: 'https://z.test',
        alpha_url: 'http://alpha.test:8080/x',
        alpha_label: 'Alpha',
        url: 'https://main.test',
        js_url: 'javascript:alert(1)',
        cred_url: 'https://user:pw@c.test',
        bad_url: 'not a url',
        'UPPER_url': 'https://u.test',
        label: 'Main',
      });
      expect(entries).toEqual([
        { label: 'Main', url: 'https://main.test/' },
        { label: 'Alpha', url: 'http://alpha.test:8080/x' },
        { label: 'z.test', url: 'https://z.test/' },
      ]);
    });

    it('caps the number of entries and the label length, and flows through normalizeBrand', () => {
      const many: Record<string, string> = { enabled: 'true' };
      for (let i = 0; i < 20; i++) many[`a${String(i).padStart(2, '0')}_url`] = `https://h${i}.test`;
      expect(parseAppSwitcher(many)).toHaveLength(8);
      expect(parseAppSwitcher({ enabled: 'true', url: 'https://a.test', label: 'x'.repeat(100) })[0]?.label).toHaveLength(40);
      const brand = normalizeBrand({ app: { name: 'X' }, appSwitcher: { enabled: 'true', url: 'https://a.test' } });
      expect(brand.appSwitcher).toEqual([{ label: 'a.test', url: 'https://a.test/' }]);
      expect(normalizeBrand({ appSwitcher: { enabled: 'true', url: 'https://a.test' } }).appSwitcher).toHaveLength(1);
    });
  });

  describe('translation fallback (brand.translation_fallback)', () => {
    it('is on only for the explicit word google', () => {
      expect(normalizeBrand({ app: { name: 'X' }, translationFallback: 'google' }).translationFallback).toBe('google');
      expect(normalizeBrand({ translationFallback: ' Google ' }).translationFallback).toBe('google');
      for (const v of ['auto', '', 'none', true, 1, null, undefined]) expect(normalizeBrand({ app: { name: 'X' }, translationFallback: v }).translationFallback).toBe('none');
    });
  });
});
