/**
 * i18n entry point (01 section 5.11).
 *
 *  - The KEY IS THE ENGLISH SOURCE STRING: `t('Mute microphone', { ns: 'buttons' })`. A missing key, a missing
 *    namespace file or an empty translation therefore degrades to readable English, never to an identifier.
 *    Keys are literal strings (scripts/i18n-extract.mjs reads them from the sources) and the namespace is always
 *    given explicitly with `ns`; without it the call belongs to `labels`.
 *  - Five namespaces, lazily loaded from `public/lang/<lng>/<ns>.json` (served as `/lang/<lng>/<ns>.json`):
 *    `labels`, `buttons` and `toasts` at start-up, the others on first use. A failed load is non-fatal (see `createI18n`).
 *  - Variables and plurals. Interpolation variables go in a dedicated field, so that no variable name can collide with
 *    an option: `t('Hello {{name}}', { vars: { name } })`. Formats of i18next work (`{{n, number}}`). Plurals: pass
 *    `count` (it is also available as `{{count}}`) and write the plural forms in the language files as extra keys
 *    `<English source>_one`, `<English source>_other` (plus `_zero`, `_two`, `_few`, `_many` where the language has them),
 *    e.g. `"{{count}} guest_one": "{{count}} guest"` and `"{{count}} guest_other": "{{count}} guests"` in
 *    `public/lang/en/labels.json`. The source key itself (`"{{count}} guest"`) is then optional for the English
 *    file: `i18n-extract.mjs --check` accepts the variants in its place, never reports them as errors and never removes
 *    them. Without any variant the English source is shown with the count filled in (`3 guest`): add the variants
 *    to the English file as soon as a counted string is written.
 *  - Language: per-browser override -> `?lang=` -> `navigator.languages` -> brand default (see `detect.ts`);
 *    `<html lang dir>` follows the language (`rtl.ts`).
 *  - English fallback: texts whose English value differs from the key (the `error.<code>` messages of `toasts`) are
 *    looked up in `en/toasts.json` when the active language lacks them; that file is therefore loaded next to the
 *    translated `toasts` of any non-English language.
 *
 * This module is plain TypeScript (no React); the hooks live in `react.ts`.
 */
import i18next, { type i18n as I18nextInstance, type InitOptions, type TOptions } from 'i18next';

import {
  browserStorage,
  detectLanguage,
  FALLBACK_LANGUAGE,
  matchSupported,
  readLanguageOverride,
  SUPPORTED_LANGUAGES,
  writeLanguageOverride,
  type DetectedLanguage,
  type LanguageStorage,
} from './detect';
import { GENERIC_ERROR_MESSAGE, translateErrorCode } from './errors';
import { applyDocumentLanguage, directionOf, type TextDirection } from './rtl';

export { LANGUAGE_OVERRIDE_KEY, SUPPORTED_LANGUAGES, detectLanguage, matchSupported, readLanguageOverride, writeLanguageOverride } from './detect';
export type { DetectInput, DetectedLanguage, LanguageSource, LanguageStorage } from './detect';
export { errorToastKey, translateErrorCode, GENERIC_ERROR_MESSAGE } from './errors';
export { RTL_LANGUAGES, applyDocumentLanguage, directionOf, isRtl } from './rtl';
export type { TextDirection } from './rtl';

export const NAMESPACES = ['tooltips', 'buttons', 'labels', 'dialogs', 'toasts'] as const;
export type Namespace = (typeof NAMESPACES)[number];

/** Namespace of a `t()` call without `ns`. The extractor script applies the same default. */
export const DEFAULT_NAMESPACE: Namespace = 'labels';

/**
 * Loaded before `createI18n` resolves: UI chrome, plus `toasts` because an error toast must be translated the first
 * time it appears. `tooltips` and `dialogs` are fetched the first time they are used.
 */
export const PRELOAD_NAMESPACES: readonly Namespace[] = ['labels', 'buttons', 'toasts'];

export function isNamespace(value: unknown): value is Namespace {
  return typeof value === 'string' && (NAMESPACES as readonly string[]).includes(value);
}

export interface TranslateOptions {
  /** Namespace of the key (default `labels`). Must be a string literal: the extractor reads it from the source. */
  ns?: Namespace;
  /** Returned (interpolated) when the key has no translation. Rarely needed: the key is already the English text. */
  defaultValue?: string;
  /** Selects the plural form (`<key>_one`, `<key>_other`, ...) and is available as `{{count}}`. */
  count?: number;
  /** Values for `{{name}}` placeholders. Kept apart from the options above: `vars: { lng: 'fr' }` is just a value. */
  vars?: Readonly<Record<string, unknown>>;
}

/** Fetches the raw (unvalidated) JSON of one namespace of one language; rejects on any failure. */
export type NamespaceLoader = (language: string, namespace: Namespace) => Promise<unknown>;

/** `LANGUAGE`/`NAMESPACE` come from closed lists, but the URL is built here, so the shape is enforced again. */
const SAFE_SEGMENT = /^[A-Za-z0-9-]+$/;

/** Default loader: `GET <baseUrl>/<lng>/<ns>.json` with a timeout. Network, HTTP and JSON errors reject. */
export function fetchLoader(baseUrl = '/lang', options: { timeoutMs?: number; fetch?: typeof fetch } = {}): NamespaceLoader {
  const timeoutMs = options.timeoutMs ?? 5000;
  return async (language, namespace) => {
    if (!SAFE_SEGMENT.test(language) || !isNamespace(namespace)) throw new Error(`i18n: refusing to load ${language}/${namespace}`);
    const doFetch = options.fetch ?? fetch;
    const response = await doFetch(`${baseUrl}/${language}/${namespace}.json`, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`i18n: ${language}/${namespace}.json answered HTTP ${String(response.status)}`);
    return (await response.json()) as unknown;
  };
}

/** Validate a namespace file: a flat object; entries that are not strings (or are `__proto__`) are dropped. */
export function parseBundle(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('i18n: a namespace file must be a JSON object');
  const entries = Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== '__proto__');
  return Object.fromEntries(entries);
}

export interface CreateI18nOptions {
  /** Languages shipped by this build (default {@link SUPPORTED_LANGUAGES}). */
  supported?: readonly string[];
  /** Deployment default language, last resort before `en`. Brand config arrives later: injected. */
  brandDefault?: string | null;
  /** Default `location.search`. */
  search?: string;
  /** Default `navigator.languages`. */
  languages?: readonly string[];
  /** Default `localStorage` (null = no persistence). */
  storage?: LanguageStorage | null;
  loader?: NamespaceLoader;
  /** Element receiving `lang`/`dir`; default `<html>`, null to leave the document alone. */
  root?: HTMLElement | null;
  /** Called once per namespace that failed to load (default: `console.warn`). */
  onLoadError?: (language: string, namespace: Namespace, error: unknown) => void;
}

export interface I18n {
  readonly language: string;
  readonly dir: TextDirection;
  /** Why `language` was chosen at start-up. */
  readonly detected: DetectedLanguage;
  /** Translate. Never throws: any miss returns the (interpolated) English source key. Kicks off a lazy namespace load. */
  t(key: string, options?: TranslateOptions): string;
  /** True when the CURRENT language has a non-empty translation. Kicks off a lazy namespace load too. */
  has(key: string, namespace?: Namespace): boolean;
  /** Load namespaces for the current language; resolves when settled (a failure is not an error, see `isLoaded`). */
  loadNamespaces(namespaces: readonly Namespace[]): Promise<void>;
  isLoaded(namespace: Namespace): boolean;
  /**
   * Switch language: loads what the UI already uses first (no flash of English), then flips `<html lang dir>`.
   * Unsupported languages are ignored. `persist` stores the per-browser override. Returns the language in effect.
   * Concurrent calls: the last one wins.
   */
  changeLanguage(language: string, options?: { persist?: boolean }): Promise<string>;
  /** Drop the per-browser override (takes effect at the next start). */
  clearOverride(): boolean;
  /** Called after language changes and after namespaces arrive. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /** Detaches every listener; the instance stays usable for `t` but never loads or notifies again. */
  dispose(): void;
}

function defaultLoadError(language: string, namespace: Namespace, error: unknown): void {
  console.warn(`i18n: could not load ${language}/${namespace}; falling back to English source strings`, error);
}

/** i18next settings shared by the application instances and the source-only instance used before `initI18n`. */
function baseInit(language: string): InitOptions {
  return {
    lng: language,
    // Only toasts are ever loaded for English next to another language (see `loadNamespace`): elsewhere the key is the text.
    fallbackLng: FALLBACK_LANGUAGE,
    supportedLngs: false,
    ns: [...NAMESPACES],
    defaultNS: DEFAULT_NAMESPACE,
    // Keys are whole English sentences: no namespace prefix and no nesting by dots or colons.
    keySeparator: false,
    nsSeparator: false,
    // React escapes on render; escaping here would double-encode.
    interpolation: { escapeValue: false },
    // An empty translation is "not translated yet": fall back to the source key.
    returnEmptyString: false,
    returnNull: false,
    partialBundledLanguages: true,
    resources: {},
    initAsync: false,
  };
}

/**
 * Our options -> i18next options. Variables travel in `replace`, which i18next uses INSTEAD of the options object for
 * interpolation, so a variable called `lng`, `ns` or `context` can neither change the lookup nor be replaced by it.
 */
function toI18nextOptions(options?: TranslateOptions): TOptions {
  const ns = isNamespace(options?.ns) ? options.ns : DEFAULT_NAMESPACE;
  const replace: Record<string, unknown> = { ...options?.vars };
  if (options?.count !== undefined) replace['count'] = options.count;
  return {
    ns,
    replace,
    ...(options?.count === undefined ? {} : { count: options.count }),
    ...(options?.defaultValue === undefined ? {} : { defaultValue: options.defaultValue }),
  };
}

/** Empty English instance: `t` before `initI18n` goes through the very same i18next code path as afterwards. */
let sourceOnly: I18nextInstance | null = null;
function sourceInstance(): I18nextInstance {
  if (sourceOnly === null) {
    sourceOnly = i18next.createInstance();
    void sourceOnly.init(baseInit(FALLBACK_LANGUAGE)); // initAsync: false, no resources to fetch: ready on return
  }
  return sourceOnly;
}

export async function createI18n(options: CreateI18nOptions = {}): Promise<I18n> {
  const supported = options.supported ?? SUPPORTED_LANGUAGES;
  const storage = options.storage === undefined ? browserStorage() : options.storage;
  const loader = options.loader ?? fetchLoader();
  const onLoadError = options.onLoadError ?? defaultLoadError;
  const root = options.root;

  const detected = detectLanguage({
    override: readLanguageOverride(storage),
    search: options.search ?? (typeof location === 'undefined' ? '' : location.search),
    navigatorLanguages: options.languages ?? (typeof navigator === 'undefined' ? [] : navigator.languages),
    brandDefault: options.brandDefault ?? null,
    supported,
  });
  let language = detected.language;

  const instance: I18nextInstance = i18next.createInstance();
  await instance.init(baseInit(language));

  const listeners = new Set<() => void>();
  const state = { disposed: false };
  /** A function, not a flag read: TypeScript would keep the narrowing from before an `await`. */
  const isDisposed = (): boolean => state.disposed;
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  instance.store.on('added', notify);
  instance.on('languageChanged', notify);

  /** `<lng>/<ns>` -> settled promise (true = bundle added). Failures stay cached: `t` must not hammer the network. */
  const loads = new Map<string, Promise<boolean>>();
  const loaded = new Set<string>();
  /** Namespaces the UI has asked for: they are preloaded for the next language too. */
  const used = new Set<Namespace>(PRELOAD_NAMESPACES);

  const ensure = (lng: string, namespace: Namespace): Promise<boolean> => {
    const id = `${lng}/${namespace}`;
    const existing = loads.get(id);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      try {
        const bundle = parseBundle(await loader(lng, namespace));
        if (state.disposed) return false;
        instance.addResourceBundle(lng, namespace, bundle, true, true);
        loaded.add(id);
        return true;
      } catch (error) {
        if (!state.disposed) onLoadError(lng, namespace, error);
        return false;
      }
    })();
    loads.set(id, pending);
    return pending;
  };

  /**
   * `ensure` plus the English fallback: for another language than English the `toasts` bundle of English is loaded
   * too, because `error.<code>` texts are keyed by code and only English has all of them. Resolves with the result
   * for `lng` itself.
   */
  const load = async (lng: string, namespace: Namespace): Promise<boolean> => {
    const [own] = await Promise.all([ensure(lng, namespace), lng !== FALLBACK_LANGUAGE && namespace === 'toasts' ? ensure(FALLBACK_LANGUAGE, namespace) : true]);
    return own;
  };

  const touch = (namespace: Namespace): void => {
    if (state.disposed) return;
    used.add(namespace);
    void load(language, namespace);
  };

  let switchToken = 0;

  const api: I18n = {
    get language() {
      return language;
    },
    get dir() {
      return directionOf(language);
    },
    detected,
    t(key, opts) {
      const options = toI18nextOptions(opts);
      touch(isNamespace(opts?.ns) ? opts.ns : DEFAULT_NAMESPACE);
      return instance.t(key, options);
    },
    has(key, namespace = DEFAULT_NAMESPACE) {
      touch(namespace);
      return instance.exists(key, { ns: namespace });
    },
    async loadNamespaces(namespaces) {
      for (const namespace of namespaces) used.add(namespace);
      await Promise.all(namespaces.map((namespace) => load(language, namespace)));
    },
    isLoaded(namespace) {
      return loaded.has(`${language}/${namespace}`);
    },
    async changeLanguage(requested, changeOptions = {}) {
      const target = matchSupported(requested, supported);
      if (target === null || state.disposed) return language;
      const token = ++switchToken;
      // an explicit switch is a retry for namespaces that failed earlier
      for (const id of [...loads.keys()]) if ((id.startsWith(`${target}/`) || id === `${FALLBACK_LANGUAGE}/toasts`) && !loaded.has(id)) loads.delete(id);
      await Promise.all([...used].map((namespace) => load(target, namespace)));
      if (token !== switchToken || isDisposed()) return language; // superseded by a newer call
      // state first: i18next emits `languageChanged` from inside changeLanguage and subscribers read `language`
      language = target;
      applyDocumentLanguage(language, root);
      await instance.changeLanguage(target);
      if (changeOptions.persist === true) writeLanguageOverride(language, storage);
      return language;
    },
    clearOverride() {
      return writeLanguageOverride(null, storage);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      state.disposed = true;
      switchToken += 1;
      listeners.clear();
      instance.store.off('added', notify);
      instance.off('languageChanged', notify);
    },
  };

  await Promise.all([...used].map((namespace) => load(language, namespace)));
  applyDocumentLanguage(language, root);
  return api;
}

// ---- Application singleton -------------------------------------------------------------------------------------

let current: I18n | null = null;
let detach: (() => void) | null = null;
let epoch = 0;
const watchers = new Set<() => void>();

function bump(): void {
  epoch += 1;
  for (const watcher of [...watchers]) watcher();
}

let initGeneration = 0;
let newestInit: Promise<I18n> | null = null;

/**
 * Create the application instance (replacing and disposing a previous one). Call once, before rendering.
 * Overlapping calls: the last call wins. An instance created by a superseded call is disposed as soon as it exists, and
 * that call resolves with the instance that is (or will be) in effect.
 */
export function initI18n(options: CreateI18nOptions = {}): Promise<I18n> {
  const generation = ++initGeneration;
  const run: Promise<I18n> = (async () => {
    const next = await createI18n(options);
    if (generation !== initGeneration) {
      next.dispose();
      // createI18n already wrote <html lang dir> for its own language: restore the one in effect
      if (current !== null) applyDocumentLanguage(current.language, options.root);
      return newestInit ?? next;
    }
    detach?.();
    current?.dispose();
    current = next;
    detach = next.subscribe(bump);
    bump();
    return next;
  })();
  newestInit = run;
  return run;
}

/** Dispose the application instance and go back to the English-source behaviour (tests, hot reload). */
export function resetI18n(): void {
  initGeneration += 1; // an init still in flight must not install itself afterwards
  newestInit = null;
  detach?.();
  detach = null;
  current?.dispose();
  current = null;
  bump();
}

export function getI18n(): I18n | null {
  return current;
}

/** Translate with the application instance; before `initI18n` it returns the English source. */
export function t(key: string, options?: TranslateOptions): string {
  return current === null ? sourceInstance().t(key, toI18nextOptions(options)) : current.t(key, options);
}

/** Message for a registry error code (`toasts` namespace, key `error.<code>`), see `errors.ts`. */
export function translateError(code: string, fallback?: string): string {
  return current === null ? (fallback !== undefined && fallback !== '' ? fallback : GENERIC_ERROR_MESSAGE) : translateErrorCode(current, code, fallback);
}

/** Change language on the application instance. Without an instance it is a no-op returning `en`. */
export async function changeLanguage(language: string, options?: { persist?: boolean }): Promise<string> {
  return current === null ? 'en' : current.changeLanguage(language, options);
}

/** For `useSyncExternalStore`: changes whenever the instance, the language or the loaded bundles change. */
export function subscribeI18n(listener: () => void): () => void {
  watchers.add(listener);
  return () => {
    watchers.delete(listener);
  };
}

export function getI18nSnapshot(): number {
  return epoch;
}
