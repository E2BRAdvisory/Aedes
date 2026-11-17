import { useI18n } from '../../i18n/react';
import { Link } from '../Link';
import { Page } from '../Page';

export function NotFound() {
  const { t } = useI18n();
  return (
    <Page title={t('Page not found')}>
      <p>{t('This address does not lead to a page.')}</p>
      <div className="ae-page__actions">
        <Link to="/" className="ae-button ae-button--primary">
          {t('Back to start')}
        </Link>
      </div>
    </Page>
  );
}
