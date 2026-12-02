import { lazy, Suspense, useState, type SyntheticEvent } from 'react';

import { AppSwitcher } from '../../features/limen'; // P6-T12
import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/Switch'; // P6-T12
import { isSnowSeason, useEffectsPolicy, useSnow, writeSnow } from '../landingEffects'; // P6-T12
import { isValidRoomId } from '../joinParams';
import { Link } from '../Link';
import { navigate } from '../navigation';
import { Page, TextField, useBrand } from '../Page';
import { getRecentRoom } from '../recentRoom';

// P6-T12: spotlight, cursor light and snow are a chunk of their own, fetched only when the device and the settings allow one of them
const LandingEffects = lazy(() => import('./LandingEffects').then((m) => ({ default: m.LandingEffects })));

export function Landing() {
  const { t } = useI18n();
  const brand = useBrand();
  const effects = useEffectsPolicy();
  const snowOn = useSnow();
  const snowOffered = effects.snowAllowed && isSnowSeason();
  const snow = snowOffered && snowOn;
  const [room, setRoom] = useState('');
  const [error, setError] = useState<string | null>(null);
  const recent = getRecentRoom();

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const id = room.trim();
    if (!isValidRoomId(id)) {
      setError(t('Use letters, digits, dot, underscore or dash (up to 64 characters).'));
      return;
    }
    navigate(`/join/${encodeURIComponent(id)}`);
  };

  return (
    <Page title={brand.name} display>
      {effects.spotlight || effects.cursorLight || snow ? (
        <Suspense fallback={null}>
          <LandingEffects spotlight={effects.spotlight} cursorLight={effects.cursorLight} snow={snow} />
        </Suspense>
      ) : null}
      <p>{brand.description}</p>
      <div className="ae-page__actions">
        <Link to="/newcall" className="ae-button ae-button--primary ae-button--lg">
          {t('Start a call', { ns: 'buttons' })}
        </Link>
      </div>
      <form className="ae-page__form" onSubmit={submit} noValidate>
        <div className="ae-page__row">
          <TextField
            id="landing-room"
            label={t('Room name')}
            value={room}
            mono
            maxLength={64}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            error={error}
            onChange={(e) => {
              setRoom(e.target.value);
              setError(null);
            }}
          />
          <Button type="submit">{t('Join room', { ns: 'buttons' })}</Button>
        </div>
      </form>
      {recent === null ? null : (
        <p>
          {t('Recent room')}: <Link to={`/join/${encodeURIComponent(recent)}`} className="ae-page__mono">{recent}</Link>
        </p>
      )}
      <p className="ae-page__hint">
        <Link to="/customizeRoom">{t('Customize room')}</Link> · <Link to="/activeRooms">{t('Active rooms')}</Link> · <Link to="/privacy">{t('Privacy')}</Link>
      </p>
      {snowOffered || brand.appSwitcher.length > 0 ? (
        <div className="ae-page__actions">
          <AppSwitcher />
          {snowOffered ? <Switch checked={snowOn} onCheckedChange={writeSnow} label={t('Snow', { ns: 'buttons' })} /> : null}
        </div>
      ) : null}
    </Page>
  );
}
