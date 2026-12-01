import { useEffect, useState, type SyntheticEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { Link } from '../Link';
import { navigate, useLocationKey } from '../navigation';
import { Page, TextField } from '../Page';
import { embed, type RoomStatus, type WidgetPageView } from '../services';
import './embedPages.css';

/**
 * `/widget`: the page of the support widget, for the iframe view and for the popup the widget opens (`?aedes_widget=1`).
 * It shows the support room of this server (`brand.widget`: title, texts, experts), whether somebody is online (the status
 * poll of the widget, every 30 s, only while the page is open) and a name field that leads to the normal join flow. The
 * texts of the operator are shown as text; the images of the experts are https only.
 */
export function WidgetView() {
  const { t } = useI18n();
  const key = useLocationKey();
  const [view, setView] = useState<WidgetPageView | null>(null);
  const [status, setStatus] = useState<RoomStatus>('unknown');
  const [name, setName] = useState('');

  useEffect(() => {
    const ctl = new AbortController();
    setView(null);
    void embed.loadWidgetPage(window.location.search, ctl.signal).then((v) => {
      if (!ctl.signal.aborted) setView(v);
    });
    return () => {
      ctl.abort();
    };
  }, [key]);

  const room = view?.room ?? null;
  const statusRoom = view?.statusRoom ?? null;
  const enabled = view?.config.enabled ?? true;
  const intervalMs = view?.config.statusIntervalMs;
  useEffect(() => {
    setStatus('unknown');
    if (statusRoom === null || !enabled) return undefined; // only the room of brand.widget.room_id has a status
    return embed.watchStatus(statusRoom, setStatus, intervalMs);
  }, [statusRoom, enabled, intervalMs]);

  if (view === null) {
    return (
      <Page title={t('Support')}>
        <p className="ae-page__status" role="status">
          <Spinner /> {t('Loading')}
        </p>
      </Page>
    );
  }
  const cfg = view.config;
  const title = cfg.title ?? t('Support');
  if (room === null || !cfg.enabled) {
    return (
      <Page title={title}>
        <p>{t('Live support is not available on this server.')}</p>
        <Link to="/">{t('Back to start')}</Link>
      </Page>
    );
  }
  const statusText = status === 'online' ? (cfg.onlineText ?? t('Online')) : status === 'offline' ? (cfg.offlineText ?? t('Offline')) : '';
  const onSubmit = (event: SyntheticEvent): void => {
    event.preventDefault();
    const path = embed.widgetJoinPath(view, name);
    if (path !== null) navigate(path);
  };
  return (
    <div className={view.popup ? 'ae-widget ae-widget--popup' : 'ae-widget'}>
      <Page title={title}>
        <p>{cfg.subtitle ?? t('Talk to us live')}</p>
        {cfg.experts.length > 0 && (
          <ul className="ae-widget__experts">
            {cfg.experts.map((ex) => (
              <li key={ex.image}>
                <img className="ae-widget__expert" src={ex.image} alt={ex.name} referrerPolicy="no-referrer" decoding="async" />
              </li>
            ))}
          </ul>
        )}
        <p className="ae-widget__status" role="status" data-status={status}>
          <span className="ae-widget__dot" data-status={status} aria-hidden="true" />
          {statusText}
        </p>
        <form className="ae-page__form" onSubmit={onSubmit}>
          <TextField
            id="ae-widget-name"
            label={t('Your name')}
            value={name}
            maxLength={64}
            autoComplete="name"
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <div className="ae-page__actions">
            <Button type="submit" variant="primary">
              {cfg.buttonLabel ?? t('Join the call')}
            </Button>
          </div>
        </form>
      </Page>
    </div>
  );
}
