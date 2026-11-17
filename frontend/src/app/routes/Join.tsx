import { useEffect, useMemo, useState, type SyntheticEvent } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { DisplayNameMaxLen } from '../../core/signaling/protocol.gen';
import { parseJoinParams, sanitizeName, stripTokenFromUrl, type JoinParams } from '../joinParams';
import { getJoinToken, setJoinToken } from '../joinToken';
import { Link } from '../Link';
import { navigate, SKIP_WAIT_STATE, useLocationKey } from '../navigation';
import { Page, TextField } from '../Page';
import { setRecentRoom } from '../recentRoom';
import { getPagesApi, webrtcSupport } from '../services';
import { Room } from './Room';
import { Unsupported } from './Shell';
import { WaitingRoom } from './WaitingRoom';

const ACTIVITY_TIMEOUT_MS = 5000;

type Phase = 'checking' | 'waiting' | 'prejoin' | 'room';

function skipsWait(token: string | undefined): boolean {
  const state = window.history.state as Record<string, unknown> | null;
  return token !== undefined || state?.[SKIP_WAIT_STATE] === true;
}

/** `/join/:roomId` and `/join?room=...`: parameters, support check, activity check, prejoin, room. */
export function Join({ pathRoomId }: { pathRoomId: string | null }) {
  const { t } = useI18n();
  const key = useLocationKey();
  const search = key.includes('?') ? key.slice(key.indexOf('?')) : '';
  const parsed = useMemo(() => parseJoinParams(pathRoomId, search, window.location.hash), [pathRoomId, search]);

  // `/join` without a room: the server redirects to `/`; do the same for a client-side arrival.
  const missing = !parsed.ok && parsed.reason === 'missing_room';
  useEffect(() => {
    if (missing) navigate('/', { replace: true });
  }, [missing]);

  // Any `?token=` leaves the address bar, valid or not (JoinFlow keeps a valid one in memory for this room only).
  useEffect(() => {
    stripTokenFromUrl();
  }, [search]);

  const support = useMemo(() => webrtcSupport(), []);

  if (!parsed.ok) {
    return missing ? null : (
      <Page title={t('Invalid room link')}>
        <p className="ae-page__error" role="alert">
          {t('The room name in this link is not valid.')}
        </p>
        <Link to="/">{t('Back to start')}</Link>
      </Page>
    );
  }
  if (!support.ok) return <Unsupported missing={support.missing} />;
  return <JoinFlow key={parsed.params.roomId} params={parsed.params} />;
}

function JoinFlow({ params }: { params: JoinParams }) {
  const { roomId } = params;
  const token = params.token ?? getJoinToken(roomId);
  const [phase, setPhase] = useState<Phase>(() => (skipsWait(token) ? 'prejoin' : 'checking'));
  const [request, setRequest] = useState<JoinParams | null>(null);

  // The token lives in memory, bound to this room (entering another room discards it).
  useEffect(() => {
    if (params.token !== undefined) setJoinToken(roomId, params.token);
  }, [params.token, roomId]);

  useEffect(() => {
    if (phase !== 'checking') return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, ACTIVITY_TIMEOUT_MS);
    void getPagesApi()
      .isRoomActive(roomId, controller.signal)
      .then((result) => {
        setPhase(result.state === 'inactive' ? 'waiting' : 'prejoin');
      });
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [phase, roomId]);

  if (phase === 'checking') return <CheckingRoom />;
  if (phase === 'waiting') return <WaitingRoom roomId={roomId} onActive={() => { setPhase('prejoin'); }} />;
  if (phase === 'room' && request !== null) return <Room request={request} />;
  return (
    <Prejoin
      params={{ ...params, ...(token === undefined ? {} : { token }) }}
      onJoin={(r) => {
        setRecentRoom(r.roomId);
        setRequest(r);
        setPhase('room');
      }}
    />
  );
}

function CheckingRoom() {
  const { t } = useI18n();
  return (
    <Page title={t('Joining')}>
      <p className="ae-page__status" role="status">
        <Spinner /> {t('Checking the room...')}
      </p>
    </Page>
  );
}

function Prejoin({ params, onJoin }: { params: JoinParams; onJoin: (request: JoinParams) => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(params.name ?? '');
  const [error, setError] = useState<string | null>(null);

  const submit = (event: SyntheticEvent) => {
    event.preventDefault();
    const clean = sanitizeName(name);
    if (clean === undefined) {
      setError(t('Enter the name others will see.'));
      return;
    }
    onJoin({ ...params, name: clean });
  };

  return (
    <Page title={t('Join the room')}>
      <p>
        <span className="ae-page__mono">{params.roomId}</span>
      </p>
      <form className="ae-page__form" onSubmit={submit} noValidate>
        <TextField
          id="prejoin-name"
          label={t('Your name')}
          value={name}
          maxLength={DisplayNameMaxLen}
          autoComplete="nickname"
          error={error}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        <div className="ae-page__actions">
          <Button type="submit" variant="primary">
            {t('Join room', { ns: 'buttons' })}
          </Button>
        </div>
      </form>
    </Page>
  );
}
