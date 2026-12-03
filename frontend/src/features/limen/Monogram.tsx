import { useI18n } from '../../i18n/react';
import { BrandMark } from '../../ui/BrandMark';

/** Limen: the Aedes symbol (28x28) and the "Aedes" wordmark (the symbol folds away on narrow headers). */
export function Monogram() {
  const { t } = useI18n();
  return (
    <span className="ae-limen__brand" role="img" aria-label={t('Aedes')}>
      <BrandMark className="ae-limen__mark" />
      <span className="ae-limen__wordmark" aria-hidden="true">
        Aedes
      </span>
    </span>
  );
}
