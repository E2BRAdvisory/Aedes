import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GOOGLE_SCRIPT_URL, googleFallbackTarget, startGoogleFallback, stopGoogleFallback } from './googleFallback';

/** happy-dom runs the error path of a script load at once; capture the element instead so the test decides what the "network" does. */
function captureScripts(): HTMLScriptElement[] {
  const scripts: HTMLScriptElement[] = [];
  vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
    for (const n of nodes) if (n instanceof HTMLScriptElement) scripts.push(n);
  });
  return scripts;
}

const w = window as unknown as Record<string, unknown>;

afterEach(() => {
  document.getElementById('aedes-google-translate')?.remove();
  document.querySelectorAll('select.goog-te-combo').forEach((s) => {
    s.remove();
  });
  Reflect.deleteProperty(window, '__aedesGoogleTranslateInit');
  Reflect.deleteProperty(window, 'google');
  vi.restoreAllMocks();
});

describe('googleFallbackTarget', () => {
  const base = { mode: 'google' as const, navigatorLanguages: ['nl-NL', 'en'] };

  it('only the explicit mode turns it on; "none" (the default) never does', () => {
    expect(googleFallbackTarget(base)).toBe('nl');
    expect(googleFallbackTarget({ ...base, mode: 'none' })).toBeNull();
  });

  it('is for a visitor whose first language is not shipped: the primary subtag, lower case', () => {
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: ['pt-BR'] })).toBeNull(); // pt is shipped
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: ['fil-PH'] })).toBe('fil');
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: ['NL'] })).toBe('nl');
  });

  it('a language the visitor chose here (override, ?lang=) wins: no widget', () => {
    expect(googleFallbackTarget({ ...base, override: 'it' })).toBeNull();
    expect(googleFallbackTarget({ ...base, search: '?lang=de' })).toBeNull();
    expect(googleFallbackTarget({ ...base, override: 'xx' })).toBe('nl'); // not a shipped language: not a choice
  });

  it('a shipped first language, no language or an odd tag: no widget', () => {
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: ['it-IT', 'nl'] })).toBeNull();
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: [] })).toBeNull();
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: ['x'.repeat(40)] })).toBeNull();
    expect(googleFallbackTarget({ mode: 'google', navigatorLanguages: ['12'] })).toBeNull();
  });
});

describe('startGoogleFallback', () => {
  let scripts: HTMLScriptElement[] = [];
  beforeEach(() => {
    scripts = captureScripts();
  });
  const init = (): void => {
    (w['__aedesGoogleTranslateInit'] as () => void)();
  };

  it('adds the Google script (no referrer) only when called, with a callback and the target language', async () => {
    expect(scripts).toHaveLength(0);
    const started = startGoogleFallback('nl');
    expect(scripts[0]?.src).toBe(`${GOOGLE_SCRIPT_URL}?cb=__aedesGoogleTranslateInit`);
    expect(scripts[0]?.referrerPolicy).toBe('no-referrer');
    const created: Record<string, unknown>[] = [];
    w['google'] = {
      translate: {
        TranslateElement: vi.fn(function (options: Record<string, unknown>) {
          created.push(options);
        }),
      },
    };
    init();
    expect(await started).toBe('loaded');
    expect(created).toEqual([{ pageLanguage: 'en', includedLanguages: 'nl', autoDisplay: false }]);
    expect(w['__aedesGoogleTranslateInit']).toBeUndefined();
  });

  it('chooses the language on the widget as soon as its list appears', async () => {
    const started = startGoogleFallback('nl', { comboTimeoutMs: 1000 });
    w['google'] = {
      translate: {
        TranslateElement: vi.fn(function () {
          setTimeout(() => {
            const select = document.createElement('select');
            select.className = 'goog-te-combo';
            for (const value of ['', 'nl']) {
              const option = document.createElement('option');
              option.value = value;
              select.append(option);
            }
            select.addEventListener('change', () => {
              select.dataset['changed'] = 'yes';
            });
            document.body.append(select);
          }, 0);
        }),
      },
    };
    init();
    await started;
    await vi.waitFor(() => {
      const select = document.querySelector<HTMLSelectElement>('select.goog-te-combo');
      expect(select?.value).toBe('nl');
      expect(select?.dataset['changed']).toBe('yes');
    });
  });

  it('a stop before the script calls back cancels the start: nothing is built, and a late callback does nothing', async () => {
    const started = startGoogleFallback('nl');
    const Element = vi.fn();
    w['google'] = { translate: { TranslateElement: Element } };
    stopGoogleFallback();
    expect(await started).toBe('skipped');
    expect(document.getElementById('aedes-google-translate')).toBeNull();
    init(); // the script was already on its way
    expect(Element).not.toHaveBeenCalled();
    scripts[0]?.dispatchEvent(new Event('error')); // a late error does not matter either
    expect(document.getElementById('aedes-google-translate')).toBeNull();
  });

  it('a stop while the language list is awaited ends the wait: the language is never chosen', async () => {
    const started = startGoogleFallback('nl', { comboTimeoutMs: 1000 });
    w['google'] = { translate: { TranslateElement: vi.fn() } };
    init();
    expect(await started).toBe('loaded');
    stopGoogleFallback();
    const select = document.createElement('select');
    select.className = 'goog-te-combo';
    for (const value of ['', 'nl']) {
      const option = document.createElement('option');
      option.value = value;
      select.append(option);
    }
    document.body.append(select);
    await new Promise((r) => setTimeout(r, 10));
    expect(select.value).not.toBe('nl');
  });

  it('after a cancelled start a new one works', async () => {
    const first = startGoogleFallback('nl');
    stopGoogleFallback();
    expect(await first).toBe('skipped');
    const second = startGoogleFallback('nl');
    const Element = vi.fn();
    w['google'] = { translate: { TranslateElement: Element } };
    init();
    expect(await second).toBe('loaded');
    expect(Element).toHaveBeenCalledTimes(1);
  });

  it('a blocked script (CSP, ad blocker, network) leaves the page as it was and throws nothing', async () => {
    const remove = vi.spyOn(Element.prototype, 'remove');
    const started = startGoogleFallback('nl');
    scripts[0]?.dispatchEvent(new Event('error'));
    expect(await started).toBe('blocked');
    expect(remove).toHaveBeenCalledTimes(2); // the script and the holder
    expect(document.getElementById('aedes-google-translate')).toBeNull();
    expect(w['__aedesGoogleTranslateInit']).toBeUndefined();
  });

  it('a callback without the Google API is a blocked widget too', async () => {
    const started = startGoogleFallback('nl');
    init();
    expect(await started).toBe('blocked');
    expect(document.getElementById('aedes-google-translate')).toBeNull();
  });

  it('is idempotent and refuses a target that is not a language code', async () => {
    void startGoogleFallback('nl');
    expect(await startGoogleFallback('nl')).toBe('skipped');
    expect(scripts).toHaveLength(1);
    document.getElementById('aedes-google-translate')?.remove();
    expect(await startGoogleFallback('nl;alert(1)')).toBe('skipped');
    expect(await startGoogleFallback('')).toBe('skipped');
    expect(scripts).toHaveLength(1);
  });
});

describe('stopGoogleFallback', () => {
  it('resets the widget to the original language, drops the cookie and the container', () => {
    const holder = document.createElement('div');
    holder.id = 'aedes-google-translate';
    const select = document.createElement('select');
    select.className = 'goog-te-combo';
    for (const value of ['', 'nl']) {
      const option = document.createElement('option');
      option.value = value;
      select.append(option);
    }
    select.value = 'nl';
    const changed = vi.fn();
    select.addEventListener('change', () => {
      changed(select.value);
    });
    holder.append(select);
    document.body.append(holder);
    document.cookie = 'googtrans=/en/nl; path=/';
    stopGoogleFallback();
    expect(changed).toHaveBeenCalledWith('');
    expect(document.getElementById('aedes-google-translate')).toBeNull();
    expect(document.cookie).not.toContain('googtrans=/en/nl');
  });

  it('does nothing, and does not throw, when the widget was never started', () => {
    expect(() => {
      stopGoogleFallback();
    }).not.toThrow();
  });
});
