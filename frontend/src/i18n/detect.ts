/**
 * Language detection. Order (05 P4-T03): per-browser override -> `?lang=` -> `navigator.languages` -> brand default.
 *
 * Every candidate is matched against the list of languages the build ships (`supported`): a candidate that is not
 * shipped is skipped, so an unknown `?lang=` never reaches the loader (which builds URLs from the result) and never
 * flips the document direction for a language we cannot render.
 */
import { baseLanguage } from './rtl';

/**
 * Languages with a `public/lang/<lng>/` directory (P5-T29: English plus 26 translations). Add a language here together
 * with its files; `scripts/i18n-extract.mjs --check --all-languages` fails when the two lists disagree.
 */
export const SUPPORTED_LANGUAGES: readonly string[] = [
  'ar', 'bn', 'de', 'en', 'es', 'fa', 'fr', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'mr', 'pl', 'pt', 'ru', 'sr', 'sw', 'ta', 'te', 'th', 'tr', 'uk', 'ur', 'vi', 'zh',
];

export const FALLBACK_LANGUAGE = 'en';

/** `localStorage` key of the per-browser override. The settings store (P4-T04) may later inject its own reader. */
export const LANGUAGE_OVERRIDE_KEY = 'aedes:language';

export type LanguageSource = 'override' | 'query' | 'navigator' | 'brand' | 'fallback';

export interface DetectedLanguage {
  language: string;
  source: LanguageSource;
}

export interface DetectInput {
  /** Per-browser override, already read from storage (see {@link readLanguageOverride}). */
  override?: string | null;
  /** `location.search`, with or without the leading `?`. */
  search?: string;
  /** `navigator.languages`, most preferred first. */
  navigatorLanguages?: readonly string[];
  /** Default of the deployment (brand config, injected: it arrives with a later task). */
  brandDefault?: string | null;
  supported?: readonly string[];
}

/** BCP 47-ish: letters, then up to a few alphanumeric subtags. Bounds the work done on untrusted input. */
const TAG = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/;

/**
 * Map a requested tag to an entry of `supported`: exact match first (case-insensitive, `_` = `-`), then the same
 * primary language (`pt-BR` finds `pt`; `pt` finds the first `pt-*`). Returns the supported spelling, or null.
 */
export function matchSupported(tag: string | null | undefined, supported: readonly string[]): string | null {
  if (tag === null || tag === undefined || tag.length > 35 || !TAG.test(tag)) return null;
  const wanted = tag.toLowerCase().replaceAll('_', '-');
  const exact = supported.find((s) => s.toLowerCase() === wanted);
  if (exact !== undefined) return exact;
  const base = baseLanguage(tag);
  return supported.find((s) => s.toLowerCase() === base) ?? supported.find((s) => baseLanguage(s) === base) ?? null;
}

export function detectLanguage(input: DetectInput = {}): DetectedLanguage {
  const supported = input.supported ?? SUPPORTED_LANGUAGES;

  const override = matchSupported(input.override, supported);
  if (override !== null) return { language: override, source: 'override' };

  const query = new URLSearchParams(input.search ?? '').get('lang');
  const fromQuery = matchSupported(query, supported);
  if (fromQuery !== null) return { language: fromQuery, source: 'query' };

  for (const candidate of input.navigatorLanguages ?? []) {
    const fromNavigator = matchSupported(candidate, supported);
    if (fromNavigator !== null) return { language: fromNavigator, source: 'navigator' };
  }

  const brand = matchSupported(input.brandDefault, supported);
  if (brand !== null) return { language: brand, source: 'brand' };

  return { language: matchSupported(FALLBACK_LANGUAGE, supported) ?? FALLBACK_LANGUAGE, source: 'fallback' };
}

/** The subset of `Storage` used here: lets tests and the settings store inject their own. */
export type LanguageStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** `localStorage`, or null when the browser denies it (Safari private mode, blocked cookies: access itself throws). */
export function browserStorage(): LanguageStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readLanguageOverride(storage: LanguageStorage | null = browserStorage()): string | null {
  try {
    return storage?.getItem(LANGUAGE_OVERRIDE_KEY) ?? null;
  } catch {
    return null;
  }
}

/** Persist (or, with null, clear) the override. Returns false when storage is unavailable: not an error. */
export function writeLanguageOverride(language: string | null, storage: LanguageStorage | null = browserStorage()): boolean {
  try {
    if (storage === null) return false;
    if (language === null) storage.removeItem(LANGUAGE_OVERRIDE_KEY);
    else storage.setItem(LANGUAGE_OVERRIDE_KEY, language);
    return true;
  } catch {
    return false;
  }
}
