import { describe, expect, it } from 'vitest';

import {
  detectLanguage,
  LANGUAGE_OVERRIDE_KEY,
  matchSupported,
  readLanguageOverride,
  SUPPORTED_LANGUAGES,
  writeLanguageOverride,
  type LanguageStorage,
} from './detect';

const supported = ['en', 'it', 'pt-BR', 'zh-CN', 'ar', 'fa'];

function memoryStorage(initial: Record<string, string> = {}): LanguageStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe('matchSupported', () => {
  it('matches exactly, case-insensitively and with underscores', () => {
    expect(matchSupported('IT', supported)).toBe('it');
    expect(matchSupported('pt_br', supported)).toBe('pt-BR');
    expect(matchSupported('zh-cn', supported)).toBe('zh-CN');
  });

  it('falls back to the primary language, in both directions', () => {
    expect(matchSupported('it-CH', supported)).toBe('it');
    expect(matchSupported('pt', supported)).toBe('pt-BR');
    expect(matchSupported('zh-TW', supported)).toBe('zh-CN');
  });

  it('rejects unknown, malformed, oversized and empty tags', () => {
    expect(matchSupported('xx', supported)).toBeNull();
    expect(matchSupported('../../etc', supported)).toBeNull();
    expect(matchSupported('en/../x', supported)).toBeNull();
    expect(matchSupported('en'.repeat(30), supported)).toBeNull();
    expect(matchSupported('', supported)).toBeNull();
    expect(matchSupported(null, supported)).toBeNull();
    expect(matchSupported(undefined, supported)).toBeNull();
  });
});

describe('detectLanguage', () => {
  it('prefers the per-browser override over everything', () => {
    const result = detectLanguage({ override: 'it', search: '?lang=ar', navigatorLanguages: ['fa'], brandDefault: 'pt-BR', supported });
    expect(result).toEqual({ language: 'it', source: 'override' });
  });

  it('uses ?lang= when there is no usable override', () => {
    expect(detectLanguage({ override: 'xx', search: '?room=a&lang=ar', navigatorLanguages: ['fa'], supported })).toEqual({ language: 'ar', source: 'query' });
    expect(detectLanguage({ search: 'lang=it', supported })).toEqual({ language: 'it', source: 'query' });
  });

  it('walks navigator.languages in order and skips unsupported entries', () => {
    expect(detectLanguage({ search: '?lang=xx', navigatorLanguages: ['de-DE', 'pt', 'it'], brandDefault: 'fa', supported })).toEqual({
      language: 'pt-BR',
      source: 'navigator',
    });
  });

  it('uses the brand default, then English', () => {
    expect(detectLanguage({ navigatorLanguages: ['de'], brandDefault: 'fa', supported })).toEqual({ language: 'fa', source: 'brand' });
    expect(detectLanguage({ navigatorLanguages: ['de'], brandDefault: 'xx', supported })).toEqual({ language: 'en', source: 'fallback' });
    expect(detectLanguage({})).toEqual({ language: 'en', source: 'fallback' });
  });

  it('only ever returns shipped languages: English plus the 26 translations', () => {
    expect(SUPPORTED_LANGUAGES).toHaveLength(27);
    expect(SUPPORTED_LANGUAGES).toContain('en');
    expect([...SUPPORTED_LANGUAGES].sort()).toEqual([...SUPPORTED_LANGUAGES]);
    expect(detectLanguage({ search: '?lang=ar', navigatorLanguages: ['de'] })).toEqual({ language: 'ar', source: 'query' });
    expect(detectLanguage({ navigatorLanguages: ['pt-BR', 'en'] })).toEqual({ language: 'pt', source: 'navigator' });
    expect(detectLanguage({ navigatorLanguages: ['zh-Hant-TW'] })).toEqual({ language: 'zh', source: 'navigator' });
    // regional and script variants map to the one shipped language (to be listed in the CHANGELOG): zh-TW -> zh, pt-PT -> pt, sr-Latn -> sr (Cyrillic)
    expect(detectLanguage({ navigatorLanguages: ['zh-TW'] }).language).toBe('zh');
    expect(detectLanguage({ navigatorLanguages: ['pt-PT'] }).language).toBe('pt');
    expect(detectLanguage({ navigatorLanguages: ['sr-Latn'] }).language).toBe('sr');
    expect(detectLanguage({ search: '?lang=sr-Latn-RS' }).language).toBe('sr');
    // a language the build does not ship never reaches the loader, which builds URLs from the result
    expect(detectLanguage({ search: '?lang=xx', navigatorLanguages: ['xx', 'he'] })).toEqual({ language: 'en', source: 'fallback' });
  });
});

describe('language override storage', () => {
  it('round-trips and clears', () => {
    const storage = memoryStorage();
    expect(readLanguageOverride(storage)).toBeNull();
    expect(writeLanguageOverride('it', storage)).toBe(true);
    expect(storage.data.get(LANGUAGE_OVERRIDE_KEY)).toBe('it');
    expect(readLanguageOverride(storage)).toBe('it');
    expect(writeLanguageOverride(null, storage)).toBe(true);
    expect(readLanguageOverride(storage)).toBeNull();
  });

  it('survives storage that is missing or throws (Safari private mode)', () => {
    const broken: LanguageStorage = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
      removeItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
    };
    expect(readLanguageOverride(broken)).toBeNull();
    expect(writeLanguageOverride('it', broken)).toBe(false);
    expect(writeLanguageOverride(null, broken)).toBe(false);
    expect(readLanguageOverride(null)).toBeNull();
    expect(writeLanguageOverride('it', null)).toBe(false);
  });
});
