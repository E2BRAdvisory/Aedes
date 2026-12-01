import { useI18n } from '../../i18n/react';
import type { GeoOutgoing } from '../../app/services';
import { GlobeIcon, IconButton, XIcon } from '../../ui';
import { Spinner } from '../../ui/Spinner';
import './geo.css';
import { osmUrl } from './osm';
import { useGeoApi, useGeoSnapshot } from './useGeo';

/**
 * The cards of the location requests the local user made: one per request, newest first, in a polite live region that is always
 * mounted (so a new card and an answer are announced). A card shows the state of the request; once the participant shared, it shows the
 * coordinates (in the mono font) and a link to OpenStreetMap. The link is an ordinary anchor: nothing is loaded and nothing is sent to
 * OpenStreetMap until the user follows it, and it opens in a new tab with `noopener noreferrer`. The names come from other participants
 * and are rendered as text. A card is dismissed by its button, which also forgets the position.
 */
export function GeoLocationCards() {
  const { outgoing } = useGeoSnapshot();
  const cards = [...outgoing].reverse();
  return (
    <div className="ae-geo-cards" role="status" aria-live="polite">
      {cards.map((card) => (
        <LocationCard key={card.requestId} card={card} />
      ))}
    </div>
  );
}

/** The time of the fix on the device of the participant, or `null` when the timestamp is not a date a browser can show (never "Invalid Date"). */
function timeOf(timestamp: number, language: string): string | null {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });
}

export function LocationCard({ card }: { card: GeoOutgoing }) {
  const { t, language } = useI18n();
  const api = useGeoApi();
  const name = card.targetName;
  const position = card.status === 'granted' ? card.position : undefined;
  const url = position === undefined ? null : osmUrl(position);
  const taken = position === undefined ? null : timeOf(position.timestamp, language);

  const dismiss = (): void => {
    document.getElementById('main')?.focus(); // the button is about to go: keep the focus in the room
    api.dismiss(card.requestId);
  };

  const message = (): string | null => {
    switch (card.status) {
      case 'waiting':
        return t('Waiting for {{name}} to answer…', { ns: 'labels', vars: { name } });
      case 'denied':
        return t('{{name}} declined to share a location.', { ns: 'labels', vars: { name } });
      case 'unavailable':
        return t('The location of {{name}} is not available.', { ns: 'labels', vars: { name } });
      case 'timeout':
        return t('The device of {{name}} could not get a location in time.', { ns: 'labels', vars: { name } });
      case 'expired':
        return t('{{name}} did not answer in time.', { ns: 'labels', vars: { name } });
      case 'left':
        return t('{{name}} left the room.', { ns: 'labels', vars: { name } });
      case 'unreadable':
        return t('The location sent by {{name}} could not be read.', { ns: 'labels', vars: { name } });
      case 'granted':
        return null;
    }
  };
  const text = message();

  return (
    <article className="ae-geo-card" data-status={card.status} aria-label={t('Location of {{name}}', { ns: 'labels', vars: { name } })}>
      <header className="ae-geo-card__header">
        <GlobeIcon className="ae-geo-card__icon" size={16} />
        <h3 className="ae-geo-card__title">{t('Location of {{name}}', { ns: 'labels', vars: { name } })}</h3>
        <IconButton label={t('Dismiss', { ns: 'buttons' })} icon={<XIcon />} size="sm" disabled={card.status === 'waiting'} onClick={dismiss} />
      </header>
      {text !== null && (
        <p className="ae-geo-card__text">
          {card.status === 'waiting' && <Spinner />} {text}
        </p>
      )}
      {position !== undefined && (
        <>
          <p className="ae-geo-card__coords">
            {position.lat.toFixed(6)}, {position.lon.toFixed(6)}
          </p>
          <p className="ae-geo-card__meta">
            {t('Accuracy about {{meters}} m', { ns: 'labels', vars: { meters: Math.round(position.accuracy) } })}
            {taken !== null && (
              <>
                {' · '}
                {t('Taken at {{time}}', { ns: 'labels', vars: { time: taken } })}
              </>
            )}
          </p>
          {url !== null && (
            <>
              <a className="ae-geo-card__link" href={url} target="_blank" rel="noopener noreferrer">
                {t('Open in OpenStreetMap', { ns: 'buttons' })}
              </a>
              <p className="ae-geo-card__hint">{t('Opens openstreetmap.org in a new tab. Nothing is sent there until you follow the link.', { ns: 'labels' })}</p>
            </>
          )}
        </>
      )}
    </article>
  );
}
