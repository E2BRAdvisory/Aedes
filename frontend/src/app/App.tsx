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
import { ThemeSync } from './ThemeSync'; // P5-T24
import { buttonFlagsStore } from './features'; // P5-T24

export function App() {
  const { t } = useI18n();
  useEffect(() => {
    void loadBrand();
    void buttonFlagsStore.load(); // P5-T24: the operator's button flags (`GET /buttons`), before the room needs them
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
      <ThemeSync /> {/* P5-T24 */}
      <Router />
      <LiveAnnouncer />
      <ToastViewport label={t('Notifications')} dismissLabel={t('Dismiss', { ns: 'buttons' })} />
    </>
  );
}
