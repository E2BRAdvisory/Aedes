import { afterEach, describe, expect, it, vi } from 'vitest';

import { LANGUAGE_OVERRIDE_KEY, type LanguageStorage } from './detect';
import {
  changeLanguage,
  createI18n,
  fetchLoader,
  getI18n,
  initI18n,
  NAMESPACES,
  resetI18n,
  parseBundle,
  subscribeI18n,
  t,
  type CreateI18nOptions,
  type I18n,
  type Namespace,
  type NamespaceLoader,
} from './index';

const supported = ['en', 'it', 'ar'];

const BUNDLES: Record<string, Partial<Record<Namespace, unknown>>> = {
  en: { toasts: { 'error.room.full': 'This room is full.' } },
  it: {
    labels: { 'Join room': 'Entra nella stanza', 'Hello {{name}}': 'Ciao {{name}}', 'Only empty': '' },
    buttons: { Mute: 'Silenzia' },
    tooltips: { 'Raise hand': 'Alza la mano' },
    toasts: { 'error.room.full': 'La stanza è piena.' },
  },
  ar: { labels: { 'Join room': 'انضم إلى الغرفة' } },
};

function fakeLoader(overrides: Record<string, unknown> = {}): NamespaceLoader & { calls: string[] } {
  const calls: string[] = [];
  const loader: NamespaceLoader = (language, namespace) => {
    const id = `${language}/${namespace}`;
    calls.push(id);
    if (id in overrides) {
      const value = overrides[id];
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    }
    const bundle = BUNDLES[language]?.[namespace];
    return bundle === undefined ? Promise.reject(new Error(`404 ${id}`)) : Promise.resolve(bundle);
  };
  return Object.assign(loader, { calls });
}

function memoryStorage(initial: Record<string, string> = {}): LanguageStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

async function make(options: CreateI18nOptions = {}): Promise<I18n> {
  return createI18n({
    supported,
    storage: memoryStorage(),
    search: '',
    languages: [],
    root: document.createElement('html'),
    onLoadError: () => undefined,
    ...options,
  });
}

describe('createI18n', () => {
  it('uses the detected language, loads the start-up namespaces and translates with the English source as key', async () => {
    const loader = fakeLoader();
    const i18n = await make({ loader, languages: ['it-IT'] });

    expect(i18n.language).toBe('it');
    expect(i18n.detected).toEqual({ language: 'it', source: 'navigator' });
    expect(loader.calls.sort()).toEqual(['en/toasts', 'it/buttons', 'it/labels', 'it/toasts']); // en/toasts: error-code fallback
    expect(i18n.t('Join room')).toBe('Entra nella stanza');
    expect(i18n.t('Mute', { ns: 'buttons' })).toBe('Silenzia');
    expect(i18n.t('Hello {{name}}', { vars: { name: 'Ada' } })).toBe('Ciao Ada');
  });

  it('applies the override, ?lang= and the brand default in that order', async () => {
    const storage = memoryStorage({ [LANGUAGE_OVERRIDE_KEY]: 'ar' });
    expect((await make({ loader: fakeLoader(), storage, search: '?lang=it' })).language).toBe('ar');
    expect((await make({ loader: fakeLoader(), search: '?lang=it' })).language).toBe('it');
    expect((await make({ loader: fakeLoader(), brandDefault: 'ar' })).language).toBe('ar');
    expect((await make({ loader: fakeLoader() })).language).toBe('en');
  });

  it('sets <html lang dir>, right-to-left for Arabic', async () => {
    const root = document.createElement('html');
    const i18n = await make({ loader: fakeLoader(), search: '?lang=ar', root });
    expect(root.getAttribute('lang')).toBe('ar');
    expect(root.getAttribute('dir')).toBe('rtl');
    expect(i18n.dir).toBe('rtl');
    await i18n.changeLanguage('en');
    expect(root.getAttribute('lang')).toBe('en');
    expect(root.getAttribute('dir')).toBe('ltr');
    expect(i18n.dir).toBe('ltr');
  });

  it('falls back to the English source for a missing key, an empty translation and an unknown namespace argument', async () => {
    const i18n = await make({ loader: fakeLoader(), search: '?lang=it' });
    expect(i18n.t('Never translated')).toBe('Never translated');
    expect(i18n.t('Never {{what}}', { vars: { what: 'seen' } })).toBe('Never seen');
    expect(i18n.t('Only empty')).toBe('Only empty');
    // key with dots and colons is a plain key, not a path or a namespace prefix
    expect(i18n.t('Error: file.txt is too big')).toBe('Error: file.txt is too big');
    // @ts-expect-error a bogus namespace from untyped code must not break translation
    expect(i18n.t('Join room', { ns: 'nope' })).toBe('Entra nella stanza');
  });

  it('keeps working when a namespace fails to load (HTTP error, bad JSON shape) and reports each failure once', async () => {
    const failures: string[] = [];
    const loader = fakeLoader({ 'it/buttons': new Error('HTTP 500'), 'it/toasts': ['not', 'an', 'object'] });
    const i18n = await make({ loader, search: '?lang=it', onLoadError: (lng, ns) => failures.push(`${lng}/${ns}`) });

    expect(failures.sort()).toEqual(['it/buttons', 'it/toasts']);
    expect(i18n.isLoaded('labels')).toBe(true);
    expect(i18n.isLoaded('buttons')).toBe(false);
    expect(i18n.t('Join room')).toBe('Entra nella stanza');
    expect(i18n.t('Mute', { ns: 'buttons' })).toBe('Mute');
    expect(i18n.t('Mute', { ns: 'buttons' })).toBe('Mute');
    expect(failures).toHaveLength(2); // no retry storm from repeated t() calls
    expect(loader.calls.filter((c) => c === 'it/buttons')).toHaveLength(1);
  });

  it('survives a loader that throws synchronously-looking failures for every namespace', async () => {
    const i18n = await make({ loader: () => Promise.reject(new Error('offline')), search: '?lang=it' });
    expect(i18n.language).toBe('it');
    expect(i18n.t('Join room')).toBe('Join room');
  });

  it('loads tooltips and dialogs lazily on first use and notifies subscribers when they arrive', async () => {
    const loader = fakeLoader();
    const i18n = await make({ loader, search: '?lang=it' });
    expect(loader.calls).not.toContain('it/tooltips');

    const listener = vi.fn();
    i18n.subscribe(listener);
    expect(i18n.t('Raise hand', { ns: 'tooltips' })).toBe('Raise hand'); // not there yet: English source
    await i18n.loadNamespaces(['tooltips']);
    expect(loader.calls.filter((c) => c === 'it/tooltips')).toHaveLength(1);
    expect(listener).toHaveBeenCalled();
    expect(i18n.t('Raise hand', { ns: 'tooltips' })).toBe('Alza la mano');
  });

  it('changeLanguage preloads what the UI uses before switching, persists on request and ignores unsupported languages', async () => {
    const loader = fakeLoader();
    const storage = memoryStorage();
    const i18n = await make({ loader, storage });
    await i18n.loadNamespaces(['tooltips']);

    expect(await i18n.changeLanguage('it', { persist: true })).toBe('it');
    expect(loader.calls).toEqual(expect.arrayContaining(['it/labels', 'it/buttons', 'it/toasts', 'it/tooltips']));
    expect(i18n.t('Raise hand', { ns: 'tooltips' })).toBe('Alza la mano');
    expect(storage.data.get(LANGUAGE_OVERRIDE_KEY)).toBe('it');

    expect(await i18n.changeLanguage('xx')).toBe('it');
    expect(await i18n.changeLanguage('../../etc')).toBe('it');
    expect(i18n.language).toBe('it');

    expect(i18n.clearOverride()).toBe(true);
    expect(storage.data.has(LANGUAGE_OVERRIDE_KEY)).toBe(false);
  });

  it('does not persist unless asked, and does not fail without storage', async () => {
    const storage = memoryStorage();
    const withStorage = await make({ loader: fakeLoader(), storage });
    await withStorage.changeLanguage('it');
    expect(storage.data.size).toBe(0);

    const without = await make({ loader: fakeLoader(), storage: null });
    expect(await without.changeLanguage('it', { persist: true })).toBe('it');
    expect(without.clearOverride()).toBe(false);
  });

  it('last changeLanguage wins when calls overlap', async () => {
    let releaseIt: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseIt = resolve;
    });
    const loader: NamespaceLoader = async (language, namespace) => {
      if (language === 'it') await gate;
      return BUNDLES[language]?.[namespace] ?? {};
    };
    const i18n = await make({ loader });
    const slow = i18n.changeLanguage('it');
    const fast = i18n.changeLanguage('ar');
    expect(await fast).toBe('ar');
    releaseIt();
    expect(await slow).toBe('ar'); // superseded: reports the language in effect
    expect(i18n.language).toBe('ar');
  });

  it('retries namespaces that failed when the language is selected again', async () => {
    let healthy = false;
    const loader: NamespaceLoader = (language, namespace) =>
      language === 'it' && !healthy ? Promise.reject(new Error('down')) : Promise.resolve(BUNDLES[language]?.[namespace] ?? {});
    const i18n = await make({ loader, search: '?lang=it' });
    expect(i18n.t('Join room')).toBe('Join room');
    healthy = true;
    await i18n.changeLanguage('it');
    expect(i18n.t('Join room')).toBe('Entra nella stanza');
  });

  it('has() is true only for a translation of the current language, without throwing for unloaded namespaces', async () => {
    const i18n = await make({ loader: fakeLoader(), search: '?lang=it' });
    expect(i18n.has('Mute', 'buttons')).toBe(true);
    expect(i18n.has('Nope', 'buttons')).toBe(false);
    expect(i18n.has('Raise hand', 'tooltips')).toBe(false); // lazy namespace still loading
  });

  it('stops notifying and loading after dispose', async () => {
    const loader = fakeLoader();
    const i18n = await make({ loader, search: '?lang=it' });
    const listener = vi.fn();
    i18n.subscribe(listener);
    i18n.dispose();
    const calls = loader.calls.length;
    expect(await i18n.changeLanguage('ar')).toBe('it');
    i18n.t('Raise hand', { ns: 'tooltips' });
    await Promise.resolve();
    expect(loader.calls).toHaveLength(calls);
    expect(listener).not.toHaveBeenCalled();
    expect(i18n.t('Join room')).toBe('Entra nella stanza'); // still translates
  });

  describe('variables, plurals and formats', () => {
    const plurals = {
      en: { labels: { '{{count}} guest_one': '{{count}} guest', '{{count}} guest_other': '{{count}} guests' } },
      it: { labels: { '{{count}} guest_one': '{{count}} ospite', '{{count}} guest_other': '{{count}} ospiti' } },
    };
    const pluralLoader: NamespaceLoader = (language, namespace) =>
      Promise.resolve((plurals as Record<string, Record<string, unknown>>)[language]?.[namespace] ?? {});

    it('variables are values only: names that equal i18next options neither change the lookup nor are replaced by it', async () => {
      const i18n = await make({ loader: fakeLoader(), search: '?lang=it' });
      expect(i18n.t('Language: {{lng}}', { vars: { lng: 'fr' } })).toBe('Language: fr');
      expect(i18n.language).toBe('it');
      expect(i18n.t('Namespace: {{ns}}', { ns: 'buttons', vars: { ns: 'custom' } })).toBe('Namespace: custom');
      expect(i18n.t('Context: {{context}}', { vars: { context: 'x' } })).toBe('Context: x');
      expect(i18n.t('Default: {{defaultValue}}', { vars: { defaultValue: 'v' } })).toBe('Default: v');
      expect(i18n.t('Join room', { vars: { ns: 'buttons' } })).toBe('Entra nella stanza'); // lookup stays in labels
    });

    it('does not interpolate twice: a value that looks like a placeholder or a nested call is shown as is', async () => {
      const i18n = await make({ loader: fakeLoader() });
      expect(i18n.t('Hello {{name}}', { vars: { name: '{{name}} $t(Join room)' } })).toBe('Hello {{name}} $t(Join room)');
    });

    it('selects plural forms from the language files with count, which is also {{count}}', async () => {
      const i18n = await make({ loader: pluralLoader, search: '?lang=it' });
      expect(i18n.t('{{count}} guest', { count: 1 })).toBe('1 ospite');
      expect(i18n.t('{{count}} guest', { count: 5 })).toBe('5 ospiti');
      await i18n.changeLanguage('en');
      expect(i18n.t('{{count}} guest', { count: 1 })).toBe('1 guest');
      expect(i18n.t('{{count}} guest', { count: 0 })).toBe('0 guests');
    });

    it('without plural entries the English source is shown with the count filled in', async () => {
      const i18n = await make({ loader: fakeLoader() });
      expect(i18n.t('{{count}} guest', { count: 3 })).toBe('3 guest');
    });

    it('formats numbers the same way before and after initI18n', async () => {
      resetI18n();
      const before = t('Total: {{n, number}}', { vars: { n: 1234.5 } });
      const before2 = t('{{count}} guest', { count: 2 });
      await initI18n({ supported, storage: memoryStorage(), search: '', languages: [], root: null, loader: fakeLoader(), onLoadError: () => undefined });
      expect(t('Total: {{n, number}}', { vars: { n: 1234.5 } })).toBe(before);
      expect(t('{{count}} guest', { count: 2 })).toBe(before2);
      expect(before).toBe('Total: 1,234.5');
      expect(before2).toBe('2 guest');
      resetI18n();
    });
  });

  it('falls back to the English text for keys the translation lacks (error codes), loading en/toasts next to another language', async () => {
    const loader = fakeLoader();
    const i18n = await make({ loader, search: '?lang=it' });
    expect(loader.calls).toContain('en/toasts');
    expect(loader.calls).not.toContain('en/labels');
    expect(i18n.has('error.room.full', 'toasts')).toBe(true); // Italian has it
    expect(i18n.t('error.room.full', { ns: 'toasts' })).toBe('La stanza è piena.');
    expect(i18n.has('error.only.english', 'toasts')).toBe(false);

    const withEnglish = await make({
      loader: fakeLoader({ 'it/toasts': { 'error.a': 'A in italiano' }, 'en/toasts': { 'error.a': 'A in English', 'error.b': 'B in English' } }),
      search: '?lang=it',
    });
    expect(withEnglish.t('error.a', { ns: 'toasts' })).toBe('A in italiano');
    expect(withEnglish.has('error.b', 'toasts')).toBe(true);
    expect(withEnglish.t('error.b', { ns: 'toasts' })).toBe('B in English');
  });

  it('declares exactly the five namespaces of the spec', () => {
    expect(NAMESPACES).toEqual(['tooltips', 'buttons', 'labels', 'dialogs', 'toasts']);
  });
});

describe('parseBundle', () => {
  it('keeps string entries and drops the rest', () => {
    expect(parseBundle({ a: 'x', b: 1, c: null, d: { e: 'f' } })).toEqual({ a: 'x' });
  });

  it('refuses non-objects and never installs __proto__', () => {
    expect(() => parseBundle(null)).toThrow();
    expect(() => parseBundle('text')).toThrow();
    expect(() => parseBundle([])).toThrow();
    const parsed = parseBundle(JSON.parse('{"__proto__": "polluted", "ok": "yes"}'));
    expect(parsed).toEqual({ ok: 'yes' });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});

describe('fetchLoader', () => {
  const okResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it('requests /lang/<lng>/<ns>.json and returns the parsed body', async () => {
    const doFetch = vi.fn<typeof fetch>(() => Promise.resolve(okResponse({ a: 'b' })));
    const load = fetchLoader('/lang', { fetch: doFetch });
    expect(await load('it', 'buttons')).toEqual({ a: 'b' });
    expect(doFetch.mock.calls[0]?.[0]).toBe('/lang/it/buttons.json');
  });

  it('rejects on HTTP errors and invalid JSON', async () => {
    const notFound = fetchLoader('/lang', { fetch: () => Promise.resolve(okResponse({}, 404)) });
    await expect(notFound('it', 'labels')).rejects.toThrow('HTTP 404');
    const broken = fetchLoader('/lang', { fetch: () => Promise.resolve(new Response('<html>', { status: 200 })) });
    await expect(broken('it', 'labels')).rejects.toThrow();
  });

  it('refuses language or namespace values that could escape the directory', async () => {
    const doFetch = vi.fn<typeof fetch>(() => Promise.resolve(okResponse({})));
    const load = fetchLoader('/lang', { fetch: doFetch });
    await expect(load('../secret', 'labels')).rejects.toThrow('refusing');
    await expect(load('it', '../x' as Namespace)).rejects.toThrow('refusing');
    expect(doFetch).not.toHaveBeenCalled();
  });
});

describe('application singleton', () => {
  afterEach(() => {
    resetI18n();
  });

  it('two overlapping initI18n calls: the last wins, the superseded instance is disposed and the document is left consistent', async () => {
    const root = document.createElement('html');
    const gate = (ms: number): NamespaceLoader => async (language, namespace) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return BUNDLES[language]?.[namespace] ?? {};
    };
    const base = { supported, storage: memoryStorage(), languages: [], root, onLoadError: () => undefined };
    const watcher = vi.fn();
    const stop = subscribeI18n(watcher);

    const slow = initI18n({ ...base, search: '?lang=ar', loader: gate(30) });
    const fast = initI18n({ ...base, search: '?lang=it', loader: gate(1) });
    const [slowResult, fastResult] = await Promise.all([slow, fast]);

    expect(getI18n()).toBe(fastResult);
    expect(slowResult).toBe(fastResult); // the superseded call resolves with the instance in effect
    expect(fastResult.language).toBe('it');
    expect(root.getAttribute('lang')).toBe('it');
    expect(root.getAttribute('dir')).toBe('ltr');
    expect(t('Join room')).toBe('Entra nella stanza');

    // the instance built by the superseded call is gone: nothing of it is still subscribed to the singleton
    watcher.mockClear();
    await fastResult.changeLanguage('en');
    expect(watcher.mock.calls.length).toBeGreaterThan(0);
    const epochBefore = watcher.mock.calls.length;
    await Promise.resolve();
    expect(watcher.mock.calls.length).toBe(epochBefore);
    stop();
  });

  it('a superseded init leaves no live instance behind (loser disposed even when it finishes first)', async () => {
    const root = document.createElement('html');
    const delay = (ms: number): NamespaceLoader => async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return {};
    };
    const base = { supported, storage: null, languages: [], root, onLoadError: () => undefined };
    const first = initI18n({ ...base, search: '?lang=ar', loader: delay(1) });
    const second = initI18n({ ...base, search: '?lang=it', loader: delay(30) });
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(getI18n()).toBe(b);
    expect(root.getAttribute('lang')).toBe('it');
    expect(root.getAttribute('dir')).toBe('ltr');
  });

  it('resetI18n during an init in flight keeps the late instance from installing itself', async () => {
    const pending = initI18n({ supported, storage: null, search: '', languages: [], root: null, loader: () => new Promise((resolve) => {
        setTimeout(() => {
          resolve({});
        }, 10);
      }), onLoadError: () => undefined });
    resetI18n();
    const result = await pending;
    expect(getI18n()).toBeNull();
    expect(await result.changeLanguage('it')).toBe('en'); // disposed: inert
  });

  it('t() returns the interpolated English source before initI18n', () => {
    expect(t('Hello {{name}}', { vars: { name: 'Ada' } })).toBe('Hello Ada');
    expect(t('Plain')).toBe('Plain');
  });

  it('initI18n installs the instance, notifies subscribers and replaces a previous instance', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeI18n(listener);
    const base = { supported, storage: memoryStorage(), search: '', languages: [], root: document.createElement('html'), onLoadError: () => undefined };

    const first = await initI18n({ ...base, loader: fakeLoader(), search: '?lang=it' });
    expect(getI18n()).toBe(first);
    expect(t('Join room')).toBe('Entra nella stanza');
    expect(listener).toHaveBeenCalled();

    const second = await initI18n({ ...base, loader: fakeLoader() });
    expect(getI18n()).toBe(second);
    expect(t('Join room')).toBe('Join room');

    listener.mockClear();
    await changeLanguage('it');
    expect(t('Join room')).toBe('Entra nella stanza');
    expect(listener).toHaveBeenCalled();

    unsubscribe();
    listener.mockClear();
    await changeLanguage('en');
    expect(listener).not.toHaveBeenCalled();
  });
});
