/**
 * Google Translate widget as a fallback for a visitor whose language the build does not ship (P6-T12).
 *
 * OFF unless the operator wrote `brand.translation_fallback: google`. Nothing from Google is requested otherwise: the script tag is created only
 * here, only when (1) the brand says so, (2) the visitor chose no language here (override, `?lang=`) and (3) the browser's first preferred language
 * is a real language we do not ship. The widget is a third-party script that reads the page text: the operator also has to open the CSP for it
 * (`http.csp.extra_script_src`, `extra_connect_src`, `extra_style_src`, `extra_frame_src`, `extra_img_src` for translate.googleapis.com,
 * translate.google.com, www.gstatic.com and translate-pa.googleapis.com). When the CSP, an ad blocker or the network stops the script, the page
 * stays as it is: no exception, no message.
 *
 * Never in a room: the room routes (`/join`, the prejoin and the room itself, breakout rooms included) are where people type their own words, and a
 * machine translation of live chat, names and shared text is not something to do behind their back. `TelemetryHost` does not mount the widget there
 * and calls `stopGoogleFallback` when the visitor walks into a room with it running or still loading (a start that has not heard from the script yet is cancelled); the room's own user text also carries `translate="no"`.
 *
 * The page language selector is the one choice the visitor already has; this adds none of its own UI.
 */
import { matchSupported, readLanguageOverride, SUPPORTED_LANGUAGES } from './detect';

export const GOOGLE_SCRIPT_URL = 'https://translate.google.com/translate_a/element.js';
const CALLBACK = '__aedesGoogleTranslateInit';
const TARGET = /^[a-z]{2,3}$/;

export interface FallbackInput {
  /** `brand.translationFallback`. */
  mode: 'google' | 'none';
  /** `navigator.languages`. */
  navigatorLanguages: readonly string[];
  /** `location.search`. */
  search?: string;
  /** The per-browser override, if any (the visitor chose a language here). */
  override?: string | null;
  supported?: readonly string[];
}

/**
 * The language to ask Google for (a primary language subtag such as `nl`), or `null` when the widget must not load.
 */
export function googleFallbackTarget(input: FallbackInput): string | null {
  if (input.mode !== 'google') return null;
  const supported = input.supported ?? SUPPORTED_LANGUAGES;
  if (matchSupported(input.override, supported) !== null) return null;
  if (matchSupported(new URLSearchParams(input.search ?? '').get('lang'), supported) !== null) return null;
  const first = input.navigatorLanguages[0];
  if (first === undefined || first.length > 35) return null;
  if (matchSupported(first, supported) !== null) return null; // we ship it
  const primary = first.split(/[-_]/)[0]?.toLowerCase() ?? '';
  return TARGET.test(primary) ? primary : null;
}

interface GoogleTranslateApi {
  translate?: { TranslateElement?: new (options: Record<string, unknown>, id: string) => unknown };
}

export type FallbackOutcome = 'loaded' | 'blocked' | 'skipped';

export interface StartOptions {
  doc?: Document;
  win?: Window;
  /** How long to wait for the widget's language list before giving up on choosing the language. */
  comboTimeoutMs?: number;
}

/** The start in flight or running; `stopGoogleFallback` cancels it, whatever stage it is at. */
let current: { cancel: () => void } | null = null;

/** Called by the app once the brand is known. Resolves with what happened; never rejects. Idempotent: a second call is `skipped`.
 * `stopGoogleFallback` before the script has called back cancels the start: nothing is built, the outcome is `skipped`. */
export function startGoogleFallback(target: string, options: StartOptions = {}): Promise<FallbackOutcome> {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  if (!TARGET.test(target) || doc.getElementById('aedes-google-translate') !== null) return Promise.resolve('skipped');
  return new Promise<FallbackOutcome>((resolve) => {
    const holder = doc.createElement('div');
    holder.id = 'aedes-google-translate';
    holder.hidden = true; // the language is chosen for the visitor; the widget's own picker stays out of sight
    doc.body.append(holder);
    const w = win as unknown as Record<string, unknown>;
    const script = doc.createElement('script');
    let settled = false;
    let cancelled = false;
    let stopPicking = (): void => undefined;
    const done = (outcome: FallbackOutcome) => {
      if (settled) return;
      settled = true;
      Reflect.deleteProperty(w, CALLBACK);
      resolve(outcome);
    };
    const run = {
      cancel: () => {
        cancelled = true;
        stopPicking();
        if (!settled) {
          // The script may still arrive (a script that is already loading runs even when its element is gone): it finds a callback that does nothing.
          script.remove();
          holder.remove();
          done('skipped');
          w[CALLBACK] = (): void => undefined;
        }
      },
    };
    current = run;
    const fail = () => {
      script.remove();
      holder.remove();
      done('blocked');
    };
    w[CALLBACK] = () => {
      if (cancelled || settled) return;
      try {
        const api = w['google'] as GoogleTranslateApi | undefined;
        const Element = api?.translate?.TranslateElement;
        if (Element === undefined) {
          fail();
          return;
        }
        new Element({ pageLanguage: 'en', includedLanguages: target, autoDisplay: false }, holder.id);
        stopPicking = chooseLanguage(doc, target, options.comboTimeoutMs ?? 8000, () => cancelled);
        done('loaded');
      } catch {
        fail();
      }
    };
    script.id = 'aedes-google-translate-script';
    script.async = true;
    script.src = `${GOOGLE_SCRIPT_URL}?cb=${CALLBACK}`;
    script.referrerPolicy = 'no-referrer';
    script.addEventListener('error', fail, { once: true });
    doc.head.append(script);
  });
}

/** The widget builds its language list a moment after it starts: wait for the `select` and set the visitor's language on it. */
function chooseLanguage(doc: Document, target: string, timeoutMs: number, cancelled: () => boolean): () => void {
  const pick = (): boolean => {
    if (cancelled()) return true; // nothing to choose any more: stop waiting
    const combo = doc.querySelector<HTMLSelectElement>('select.goog-te-combo');
    if (combo === null || ![...combo.options].some((o) => o.value === target)) return false;
    combo.value = target;
    combo.dispatchEvent(new Event('change'));
    return true;
  };
  if (pick()) return () => undefined;
  const observer = new MutationObserver(() => {
    if (pick()) observer.disconnect();
  });
  observer.observe(doc.body, { childList: true, subtree: true });
  const timer = setTimeout(() => {
    observer.disconnect();
  }, timeoutMs);
  return () => {
    observer.disconnect();
    clearTimeout(timer);
  };
}

/**
 * Puts the page back in its own language and takes the widget's container away. The widget cannot be unloaded: its script stays, but nothing
 * translates once the combo is reset. Best effort, never throws.
 */
export function stopGoogleFallback(doc: Document = document): void {
  const run = current;
  current = null;
  try {
    run?.cancel();
  } catch {
    /* nothing to undo */
  }
  try {
    const combo = doc.querySelector<HTMLSelectElement>('select.goog-te-combo');
    if (combo !== null) {
      combo.value = '';
      combo.dispatchEvent(new Event('change'));
    }
    doc.cookie = 'googtrans=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    doc.getElementById('aedes-google-translate')?.remove();
  } catch {
    /* nothing to undo */
  }
}

/** The inputs of `googleFallbackTarget` as the browser has them now. */
export function currentFallbackTarget(mode: 'google' | 'none'): string | null {
  return googleFallbackTarget({ mode, navigatorLanguages: navigator.languages, search: location.search, override: readLanguageOverride() });
}
