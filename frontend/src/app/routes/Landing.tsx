import { useState, type SyntheticEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { isValidRoomId } from '../joinParams';
import { Link } from '../Link';
import { navigate } from '../navigation';
import { Page, TextField, useBrand } from '../Page';
import { getRecentRoom } from '../recentRoom';

export function Landing() {
  const { t } = useI18n();
  const brand = useBrand();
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
    </Page>
  );
}
