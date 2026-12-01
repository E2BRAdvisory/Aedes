import { afterEach, describe, expect, it, vi } from 'vitest';

import { CAPTION_LANGUAGES, CAPTION_LANGUAGE_COUNT, captionLanguageOptions, isBcp47Tag, isCaptionLanguage, matchCaptionLanguage } from './languages';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the 36-language catalogue', () => {
  it('has exactly 36 distinct entries, each a well-formed BCP-47 tag within the protocol limit', () => {
    expect(CAPTION_LANGUAGES).toHaveLength(CAPTION_LANGUAGE_COUNT);
    expect(CAPTION_LANGUAGE_COUNT).toBe(36);
    const tags = CAPTION_LANGUAGES.map((l) => l.tag);
    expect(new Set(tags.map((t) => t.toLowerCase())).size).toBe(36);
    for (const tag of tags) {
      expect(isBcp47Tag(tag), tag).toBe(true);
      expect(tag.length).toBeLessThanOrEqual(35);
    }
  });

  it('covers the ten languages of the voice commands (P5-T14)', () => {
    const primaries = new Set(CAPTION_LANGUAGES.map((l) => l.tag.split('-')[0]));
    for (const p of ['en', 'it', 'es', 'fr', 'de', 'pt', 'ru', 'ja', 'ar']) expect(primaries.has(p), p).toBe(true);
    expect(primaries.has('cmn')).toBe(true); // Chinese
  });

  it('every entry names the public list(s) that carry its tag', () => {
    for (const l of CAPTION_LANGUAGES) expect(['A', 'B', 'AB']).toContain(l.source);
  });

  it('isBcp47Tag is the twin of the hub IsBCP47Tag', () => {
    for (const ok of ['en', 'pt-BR', 'zh-Hant-TW', 'cmn-Hans-CN', 'es-419', 'ab-cdefgh12']) expect(isBcp47Tag(ok), ok).toBe(true);
    for (const bad of ['', 'e', '1a', 'en_US', 'en-', '-en', 'en--US', 'en-abcdefghi', 'abcdefghi', 'en-US ', 'a'.repeat(36), 'en-€', 7, null, undefined])
      expect(isBcp47Tag(bad), String(bad)).toBe(false);
    expect(isBcp47Tag('a'.repeat(35))).toBe(false); // a 35-byte single subtag is longer than 8
    expect(isBcp47Tag(`en-${'x'.repeat(8)}-${'y'.repeat(8)}-${'z'.repeat(8)}-abcde`)).toBe(true); // 35 bytes exactly
    expect(isBcp47Tag(`en-${'x'.repeat(8)}-${'y'.repeat(8)}-${'z'.repeat(8)}-abcdef`)).toBe(false); // 36
  });

  it('isCaptionLanguage compares case-insensitively', () => {
    expect(isCaptionLanguage('it-it')).toBe(true);
    expect(isCaptionLanguage('IT-IT')).toBe(true);
    expect(isCaptionLanguage('tlh-KX')).toBe(false);
  });
});

describe('matchCaptionLanguage', () => {
  it('prefers the exact tag, then the first entry of the same language, with Chinese through its script tags', () => {
    expect(matchCaptionLanguage('en-GB')).toBe('en-GB');
    expect(matchCaptionLanguage('en-gb')).toBe('en-GB');
    expect(matchCaptionLanguage('it')).toBe('it-IT');
    expect(matchCaptionLanguage('it-CH')).toBe('it-IT');
    expect(matchCaptionLanguage('pt')).toBe('pt-BR');
    expect(matchCaptionLanguage('zh')).toBe('cmn-Hans-CN');
    expect(matchCaptionLanguage('zh-CN')).toBe('cmn-Hans-CN');
    expect(matchCaptionLanguage('zh-TW')).toBe('cmn-Hant-TW');
    expect(matchCaptionLanguage('zh-Hant')).toBe('cmn-Hant-TW');
    expect(matchCaptionLanguage('tlh')).toBeNull();
    expect(matchCaptionLanguage(undefined)).toBeNull();
    expect(matchCaptionLanguage('not a tag')).toBeNull();
  });
});

describe('captionLanguageOptions', () => {
  it('names every tag in the interface language and sorts by that name', () => {
    const en = captionLanguageOptions('en');
    const it = captionLanguageOptions('it');
    expect(en).toHaveLength(36);
    expect(en.find((o) => o.tag === 'it-IT')?.label).toBe('Italian (Italy)');
    expect(it.find((o) => o.tag === 'it-IT')?.label).toBe('italiano (Italia)');
    for (const o of [...en, ...it]) expect(o.label).not.toBe('');
    const labels = en.map((o) => o.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b, 'en')));
    expect(new Set(en.map((o) => o.tag)).size).toBe(36);
  });

  it('falls back to the tag when the runtime has no display names, or throws', () => {
    const withDisplayNames = (DisplayNames: unknown): object => Object.create(Intl, { DisplayNames: { value: DisplayNames } }) as object;
    vi.stubGlobal('Intl', withDisplayNames(function ThrowingDisplayNames(): never { throw new RangeError('no'); }));
    const none = captionLanguageOptions('en');
    expect(none).toHaveLength(36);
    expect(none.every((o) => o.label === o.tag)).toBe(true);
    vi.stubGlobal('Intl', withDisplayNames(class { of(): string { throw new RangeError('no'); } }));
    expect(captionLanguageOptions('en').every((o) => o.label === o.tag)).toBe(true);
  });
});
