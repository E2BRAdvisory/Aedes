/**
 * Application root: skip link, routing, toasts. The room zones (Limen, Spatium, Instrumenta, Tabularium) are mounted by
 * the room page (`routes/Room.tsx`).
 */
import { useEffect } from 'react';

import { useI18n } from '../i18n/react';
import { LiveAnnouncer } from '../ui/LiveRegion';
import { ToastViewport } from '../ui/Toast';
import { loadBrand } from './brand';
import { Router } from './router';

export function App() {
  const { t } = useI18n();
  useEffect(() => {
    void loadBrand();
  }, []);
  return (
    <>
      <a
        className="ae-skip-link"
        href="#main"
        onClick={(event) => {
          // Move focus without touching location.hash: a `#clavis=` fragment must survive the skip link.
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        {t('Skip to content')}
      </a>
      <Router />
      <LiveAnnouncer />
      <ToastViewport label={t('Notifications')} dismissLabel={t('Dismiss', { ns: 'buttons' })} />
    </>
  );
}
