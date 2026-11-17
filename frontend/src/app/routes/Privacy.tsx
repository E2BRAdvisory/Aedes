import { useI18n } from '../../i18n/react';
import { Link } from '../Link';
import { Page, useBrand } from '../Page';

export function Privacy() {
  const { t } = useI18n();
  const brand = useBrand();
  return (
    <Page title={t('Privacy')}>
      <p>{t('Audio, video and data travel directly between participants. The server only coordinates the connection.')}</p>
      <p>{t('Room names and display names are held in memory while a room is open. Chat and files are not stored by the server.')}</p>
      <p>{t('An end-to-end key in the link (after the hash sign) never leaves your browser.')}</p>
      <p className="ae-page__hint">{brand.name}</p>
      <Link to="/">{t('Back to start')}</Link>
    </Page>
  );
}
