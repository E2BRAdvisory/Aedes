import type { UseI18n } from '../../i18n/react';

/** User text for a failure of the assistant: the local reasons first, then the registry text of the server's stable error code. */
export function failureText(i18n: Pick<UseI18n, 't' | 'translateError'>, code: string, retryAfterSeconds?: number): string {
  const { t, translateError } = i18n;
  switch (code) {
    case 'disabled':
      return translateError('ai.disabled');
    case 'empty':
      return t('Write a question first', { ns: 'labels' });
    case 'too_long':
      return t('The question is too long', { ns: 'labels' });
    case 'no_provider':
      return t('Choose an AI provider in the assistant settings first', { ns: 'labels' });
    case 'no_endpoint':
      return t('Set up your own endpoint in the assistant settings first', { ns: 'labels' });
    case 'consent_required':
      return t('Confirm the sharing in the assistant tab first', { ns: 'labels' });
    case 'busy':
      return t('Wait for the current answer to finish', { ns: 'labels' });
    case 'nothing_to_summarize':
      return t('There are no captions or messages to summarise yet', { ns: 'labels' });
    default: {
      const text = translateError(code);
      return retryAfterSeconds !== undefined && (code === 'rate.limited' || code === 'ai.quota_exceeded' || code === 'ai.upstream_rate_limited')
        ? `${text} ${t('Try again in {{seconds}} s', { ns: 'labels', vars: { seconds: retryAfterSeconds } })}`
        : text;
    }
  }
}
