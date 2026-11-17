import { useEffect } from 'react';

import { useI18n } from '../../i18n/react';
import { Link } from '../Link';
import { navigate } from '../navigation';
import { Page, useBrand } from '../Page';

export function About() {
  const { t } = useI18n();
  const brand = useBrand();
  return (
    <Page title={t('About')}>
      <p>{brand.description}</p>
      <Link to="/">{t('Back to start')}</Link>
    </Page>
  );
}

/** Routes the server serves with the shell whose page is delivered by a later task. */
export function Pending() {
  const { t } = useI18n();
  return (
    <Page title={t('Page not available')}>
      <p>{t('This page is not available in this version.')}</p>
      <Link to="/">{t('Back to start')}</Link>
    </Page>
  );
}

/** `/logged`: login finished, continue to the new-call page. */
export function Logged() {
  const { t } = useI18n();
  useEffect(() => {
    navigate('/newcall', { replace: true });
  }, []);
  return (
    <Page title={t('Signed in')}>
      <Link to="/newcall">{t('Continue')}</Link>
    </Page>
  );
}

export function Unsupported({ missing }: { missing: readonly string[] }) {
  const { t } = useI18n();
  const labels: Record<string, string> = {
    RTCPeerConnection: t('Real-time connections (WebRTC) are not available in this browser.'),
    getUserMedia: t('Camera and microphone access is not available in this browser.'),
    secureContext: t('This page must be opened over HTTPS (or on localhost).'),
  };
  return (
    <Page title={t('This browser cannot join calls')}>
      <p>{t('Aedes needs the following features to run a call:')}</p>
      <ul className="ae-page__list">
        {missing.map((m) => (
          <li key={m}>{labels[m] ?? m}</li>
        ))}
      </ul>
      <p>{t('Open the link in a current version of Chrome, Edge, Firefox or Safari.')}</p>
    </Page>
  );
}
