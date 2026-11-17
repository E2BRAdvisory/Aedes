import { describe, expect, it } from 'vitest';

import { applyDocumentLanguage, baseLanguage, directionOf, isRtl } from './rtl';

describe('rtl', () => {
  it.each(['ar', 'ur', 'fa', 'ar-EG', 'fa_IR', 'AR', 'ur-PK'])('%s is right-to-left', (tag) => {
    expect(isRtl(tag)).toBe(true);
    expect(directionOf(tag)).toBe('rtl');
  });

  it.each(['en', 'it', 'pt-BR', 'zh-CN', 'ara', 'he-IL', ''])('%s is left-to-right', (tag) => {
    expect(isRtl(tag)).toBe(false);
    expect(directionOf(tag)).toBe('ltr');
  });

  it('extracts the primary subtag', () => {
    expect(baseLanguage('PT_br')).toBe('pt');
    expect(baseLanguage('fa')).toBe('fa');
  });

  it('sets lang and dir on the given element and flips back for a left-to-right language', () => {
    const root = document.createElement('html');
    expect(applyDocumentLanguage('ar', root)).toBe('rtl');
    expect(root.getAttribute('lang')).toBe('ar');
    expect(root.getAttribute('dir')).toBe('rtl');
    expect(applyDocumentLanguage('en', root)).toBe('ltr');
    expect(root.getAttribute('lang')).toBe('en');
    expect(root.getAttribute('dir')).toBe('ltr');
  });

  it('defaults to <html> and tolerates a missing root', () => {
    applyDocumentLanguage('fa');
    expect(document.documentElement.getAttribute('dir')).toBe('rtl');
    applyDocumentLanguage('en');
    expect(document.documentElement.getAttribute('dir')).toBe('ltr');
    expect(applyDocumentLanguage('ur', null)).toBe('rtl');
  });
});
