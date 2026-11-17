/**
 * Error codes -> user text. The registry of 02 section 2.9 is a single list of stable dotted codes (`room.full`,
 * `auth.forbidden`, ...); the UI text for a code is the `toasts` entry `error.<code>`, whose English text is
 * maintained in `public/lang/en/toasts.json` (these keys are not literal `t()` calls, so the extractor leaves them
 * alone and keeps them: the files are append-only).
 */
import type { I18n } from './index';

export const ERROR_KEY_PREFIX = 'error.';

/**
 * Shown when a code has no `toasts` entry and the caller has no better text (for example the server's `message`).
 * `translateErrorCode` spells the same string as a literal `t()` argument so that the extractor can see it.
 */
export const GENERIC_ERROR_MESSAGE = 'Something went wrong.';

/** `room.full` -> `error.room.full`. */
export function errorToastKey(code: string): string {
  return `${ERROR_KEY_PREFIX}${code}`;
}

/**
 * Text for an error code in the current language. A code without a translation (a newer server, a client-only
 * code) yields `fallback` verbatim (typically the English `message` of the error body), else the generic message.
 * Never throws.
 */
export function translateErrorCode(i18n: Pick<I18n, 't' | 'has'>, code: string, fallback?: string): string {
  const key = errorToastKey(code);
  if (i18n.has(key, 'toasts')) return i18n.t(key, { ns: 'toasts' });
  return fallback !== undefined && fallback !== '' ? fallback : i18n.t('Something went wrong.', { ns: 'toasts' });
}
