import { getCaptions } from '../../app/services';
import type { UseI18n } from '../../i18n/react';

/**
 * Why the recogniser stopped for good, in words (`code` is a speech engine failure code; anything else gets the general reason).
 * `captionsLang` is the language the recogniser was running in when it was the captions' and not the commands' own: the failure is then
 * THEIR language's, and the message names it, so that nobody looks for the fault in the command language they chose.
 */
export function voiceErrorText(i18n: UseI18n, code: string, captionsLang: string | null = null): string {
  const { t } = i18n;
  switch (code) {
    case 'not-allowed':
      return t('the microphone or speech recognition is blocked for this page', { ns: 'toasts' });
    case 'service-not-allowed':
      return t('the speech recognition service is not allowed', { ns: 'toasts' });
    case 'language-not-supported': {
      if (captionsLang === null) return t('this browser cannot recognise this language', { ns: 'toasts' });
      const known = getCaptions().languages(i18n.language).find((l) => l.tag.toLowerCase() === captionsLang.toLowerCase());
      return t('the live captions are using {{language}}, which this browser cannot recognise', { ns: 'toasts', vars: { language: known?.label ?? captionsLang } });
    }
    default:
      return t('the speech recogniser is not available', { ns: 'toasts' });
  }
}
