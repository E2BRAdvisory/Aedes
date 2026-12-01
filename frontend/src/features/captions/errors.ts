import type { CaptionsRefusal } from '../../app/services';
import type { UseI18n } from '../../i18n/react';

/** User text for a refusal of a captions command (a code of the registry goes through `translateError`). */
export function refusalText(i18n: Pick<UseI18n, 't' | 'translateError'>, code: CaptionsRefusal): string {
  const { t, translateError } = i18n;
  switch (code) {
    case 'unsupported':
      return t('This browser cannot recognise speech, so it cannot caption your voice.', { ns: 'dialogs' });
    case 'engine_unavailable':
      return t('This recognition engine is not available in this browser.', { ns: 'dialogs' });
    case 'engine_e2ee':
      return t('Server transcription is off in end-to-end encrypted rooms: its audio would reach the server unencrypted.', { ns: 'dialogs' });
    case 'invalid_language':
      return t('Choose a language from the list.', { ns: 'dialogs' });
    case 'forbidden':
      return translateError('auth.forbidden');
    case 'no_request':
      return t('There is no captions request to answer any more.', { ns: 'dialogs' });
    case 'mic_off':
      return t('Your microphone is off.', { ns: 'dialogs' });
    case 'disposed':
      return translateError('client.disconnected');
    default:
      return translateError(code);
  }
}
