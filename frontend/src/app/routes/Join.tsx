import { useEffect, useMemo, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { Spinner } from '../../ui/Spinner';
import { Prejoin } from '../../features/prejoin';
import { roomStore, useRoomStore, type RejoinRefusal } from '../../store/roomStore';
import { parseJoinParams, stripTokenFromUrl, type JoinParams } from '../joinParams';
import { getJoinToken, setJoinToken } from '../joinToken';
import { Link } from '../Link';
import { navigate, SKIP_WAIT_STATE, useLocationKey } from '../navigation';
import { Page } from '../Page';
import { setRecentRoom } from '../recentRoom';
import { clavisService, getPagesApi, webrtcSupport } from '../services';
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
  const parsed = useMemo(() => {
    const result = parseJoinParams(pathRoomId, search);
    // P4-T18: the `#clavis` fragment leaves the address bar and goes into the key service before any phase, request or
    // render of the flow (idempotent: StrictMode and re-renders find no fragment and keep the key)
    if (result.ok) void clavisService.capture(result.params.roomId);
    return result;
  }, [pathRoomId, search]);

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
  const [refusal, setRefusal] = useState<RejoinRefusal | undefined>(undefined);
  // A "Use here" / "Join again" whose join was refused (the name is held by the session that took over): the room runtime has released
  // the visit, and the user is taken back to the prejoin with the reason instead of waiting on "Connecting..." for good.
  const rejoinRefusal = useRoomStore((s) => s.rejoinRefusal);
  useEffect(() => {
    if (rejoinRefusal === null) return;
    roomStore.getState().setRejoinRefusal(null);
    if (phase !== 'room') return; // a stale signal (it only means something while a room is on screen) is dropped, never kept for the next visit
    setRefusal(rejoinRefusal);
    setRequest(null);
    setPhase('prejoin');
  }, [rejoinRefusal, phase]);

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
    <PrejoinPage
      params={{ ...params, ...(token === undefined ? {} : { token }) }}
      {...(refusal === undefined ? {} : { refusal })}
      onJoin={(r) => {
        setRefusal(undefined);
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

function PrejoinPage({ params, onJoin, refusal }: { params: JoinParams; onJoin: (request: JoinParams) => void; refusal?: RejoinRefusal }) {
  const { t } = useI18n();
  return (
    <Page title={t('Join the room')} wide>
      <Prejoin params={params} onJoin={onJoin} {...(refusal === undefined ? {} : { refusal })} />
    </Page>
  );
}
