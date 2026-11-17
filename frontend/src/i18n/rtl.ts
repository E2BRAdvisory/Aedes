/**
 * Text direction. Right-to-left UI languages (01 section 5.11): Arabic, Urdu, Persian. The document direction is the
 * only thing the app has to flip: layouts use CSS logical properties (P4-T02), so no per-component mirroring.
 */

export const RTL_LANGUAGES: readonly string[] = ['ar', 'ur', 'fa'];

export type TextDirection = 'ltr' | 'rtl';

/** Primary language subtag, lowercased: `ar-EG` and `fa_IR` give `ar` and `fa`. */
export function baseLanguage(tag: string): string {
  return (tag.split(/[-_]/, 1)[0] ?? '').toLowerCase();
}

export function isRtl(language: string): boolean {
  return RTL_LANGUAGES.includes(baseLanguage(language));
}

export function directionOf(language: string): TextDirection {
  return isRtl(language) ? 'rtl' : 'ltr';
}

/** The element whose `lang` and `dir` attributes are managed: `<html>`, absent outside a browser. */
export function defaultRoot(): HTMLElement | null {
  return typeof document === 'undefined' ? null : document.documentElement;
}

/** Set `<html lang>` and `<html dir>` for `language`. Returns the direction applied. */
export function applyDocumentLanguage(language: string, root: HTMLElement | null = defaultRoot()): TextDirection {
  const dir = directionOf(language);
  if (root !== null) {
    root.setAttribute('lang', language);
    root.setAttribute('dir', dir);
  }
  return dir;
}
