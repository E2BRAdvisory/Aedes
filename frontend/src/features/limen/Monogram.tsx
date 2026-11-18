import { useI18n } from '../../i18n/react';

/** Limen: the Æ seal (28x28) and the "Aedes" wordmark (the wordmark folds away on narrow headers). */
export function Monogram() {
  const { t } = useI18n();
  return (
    <span className="ae-limen__brand" role="img" aria-label={t('Aedes')}>
      <span className="ae-limen__seal" aria-hidden="true">
        Æ
      </span>
      <span className="ae-limen__wordmark" aria-hidden="true">
        Aedes
      </span>
    </span>
  );
}
