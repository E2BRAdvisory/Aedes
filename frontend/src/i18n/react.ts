/**
 * React bindings of the i18n singleton. Components re-render when the language changes or a lazy namespace
 * arrives, so a string shown in English during the first paint is replaced without any component code.
 */
import { useMemo, useSyncExternalStore } from 'react';

import { changeLanguage, getI18n, getI18nSnapshot, subscribeI18n, t, translateError, type TextDirection, type TranslateOptions } from './index';
import { directionOf } from './rtl';

export interface UseI18n {
  /** New identity whenever translations change: safe in `useMemo`/`React.memo` dependency lists. */
  t: (key: string, options?: TranslateOptions) => string;
  translateError: (code: string, fallback?: string) => string;
  language: string;
  dir: TextDirection;
  changeLanguage: (language: string, options?: { persist?: boolean }) => Promise<string>;
  /** Changes with every translation update (debugging and memo keys). */
  epoch: number;
}

export function useI18n(): UseI18n {
  const epoch = useSyncExternalStore(subscribeI18n, getI18nSnapshot, getI18nSnapshot);
  const language = getI18n()?.language ?? 'en';
  // `epoch` is the invalidation signal: a new `t` identity tells memoised consumers that translations changed.
  return useMemo(
    () => ({
      t: (key: string, options?: TranslateOptions) => t(key, options),
      translateError,
      language,
      dir: directionOf(language),
      changeLanguage,
      epoch,
    }),
    [epoch, language],
  );
}
