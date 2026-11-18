import { useI18n } from '../../i18n/react';
import { Connectivity } from '../../features/settings/Connectivity';
import { Link } from '../Link';
import { Page } from '../Page';

/**
 * `/icetest`: the connectivity test as a page. Anonymous only when the server allows it (`turn.icetest_public`); on a
 * 401/403 the test itself shows the sign-in link. No request is made until the user presses the button.
 */
export function IceTest() {
  const { t } = useI18n();
  return (
    <Page title={t('Connection test')}>
      <Connectivity />
      <Link to="/">{t('Back to start')}</Link>
    </Page>
  );
}
