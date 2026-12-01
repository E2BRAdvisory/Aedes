import { useSyncExternalStore } from 'react';

import { getBrand, subscribeBrand } from '../../app/brand';
import { useI18n } from '../../i18n/react';
import { SettingsSection } from './fields';

/** Version stamped by the server in `<meta name="aedes-version">`; unknown (or not a plain version string) shows a dash. */
export function readAppVersion(): string {
  const raw = typeof document === 'undefined' ? null : document.querySelector('meta[name="aedes-version"]')?.getAttribute('content');
  return typeof raw === 'string' && /^[\w.+-]{1,32}$/.test(raw) ? raw : '-';
}

/**
 * Settings tab "About": the name, mark and description of this deployment (the brand the server sends), the version, the licence
 * and how the media travel. The brand strings are rendered as text only.
 */
export function AboutSettings() {
  const { t } = useI18n();
  const brand = useSyncExternalStore(subscribeBrand, getBrand, getBrand);
  return (
    <div className="st-panel">
      <SettingsSection id="about" title={t('About', { ns: 'labels' })}>
        <div className="st-about">
          <p className="st-about__name">{brand.name}</p>
          <p className="st-hint">{brand.title}</p>
          <p>{brand.description}</p>
          <dl className="st-about__list">
            <dt>{t('Version', { ns: 'labels' })}</dt>
            <dd>{readAppVersion()}</dd>
            <dt>{t('Licence', { ns: 'labels' })}</dt>
            <dd>MIT</dd>
          </dl>
          <p className="st-hint">{t('Audio, video and files travel directly between the participants. The server only introduces them to each other.', { ns: 'labels' })}</p>
          <p>
            <a className="st-link" href="/privacy" target="_blank" rel="noopener noreferrer">
              {t('Privacy notice', { ns: 'labels' })}
            </a>
          </p>
        </div>
      </SettingsSection>
    </div>
  );
}
