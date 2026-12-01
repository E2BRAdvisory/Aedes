import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { Link } from '../Link';
import { Page, TextField } from '../Page';
import type { ActiveRoomRow, ActiveRoomsResult } from '../pagesApi';
import { getActiveRoomsApi } from '../services';

type Failure = Extract<ActiveRoomsResult, { ok: false }>['reason'];

type View =
  | { kind: 'loading' }
  | { kind: 'failed'; reason: Failure }
  /**
   * `offset` = entries received so far, valid or not (the server pages over all of them); `error` = the last Refresh / "Load more"
   * that failed: the list stays and the error is shown next to it.
   */
  | { kind: 'ready'; rooms: ActiveRoomRow[]; offset: number; total: number; error: Failure | null };

/** Case-insensitive substring match on the room id; an empty query keeps every room. */
export function filterRooms(rooms: readonly ActiveRoomRow[], query: string): ActiveRoomRow[] {
  const q = query.trim().toLowerCase();
  return q === '' ? [...rooms] : rooms.filter((r) => r.id.toLowerCase().includes(q));
}

/**
 * `/activeRooms`: the rooms that have people in them now, with a search box (`GET /api/v1/activeRooms`, which the operator gates:
 * `api.show_active_rooms`, and optionally a sign-in). Each row links to `/join/<id>` of this origin; the `join` URL of the answer is
 * never used. When the page is off, or needs a sign-in, it says so instead of showing an empty list. One request per visit and per
 * click on "Refresh" (no polling: a 429 must not become a loop). Navigating away aborts the request in flight.
 */
export function ActiveRooms() {
  const { t } = useI18n();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const load = useCallback((append: { rooms: ActiveRoomRow[]; offset: number } | null) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    void getActiveRoomsApi()
      .list({ offset: append?.offset ?? 0, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setBusy(false);
        if (!result.ok) {
          // a list on screen is kept: the failure is shown next to it, not instead of it
          setView((v) => (v.kind === 'ready' ? { ...v, error: result.reason } : { kind: 'failed', reason: result.reason }));
          return;
        }
        const seen = new Set((append?.rooms ?? []).map((r) => r.id));
        const rooms = [...(append?.rooms ?? []), ...result.rooms.filter((r) => !seen.has(r.id))];
        const offset = (append?.offset ?? 0) + result.received;
        // an empty page ends the list, whatever the total says (no button that asks for the same nothing again)
        const total = append !== null && result.received === 0 ? offset : Math.max(result.total, rooms.length, offset);
        setView({ kind: 'ready', rooms, offset, total, error: null });
      });
  }, []);

  useEffect(() => {
    load(null);
    return () => {
      abort.current?.abort();
    };
  }, [load]);

  const shown = useMemo(() => (view.kind === 'ready' ? filterRooms(view.rooms, query) : []), [view, query]);

  return (
    <Page title={t('Active rooms')} wide>
      {view.kind === 'loading' ? (
        <p className="ae-page__status" role="status">
          <Spinner /> {t('Loading rooms…')}
        </p>
      ) : view.kind === 'failed' ? (
        <Failed reason={view.reason} onRetry={() => { load(null); }} busy={busy} />
      ) : (
        <>
          <form
            className="ae-page__form"
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
            }}
          >
            <div className="ae-page__row">
              <TextField
                id="activerooms-search"
                label={t('Search rooms')}
                type="search"
                value={query}
                mono
                maxLength={64}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => {
                  setQuery(e.target.value);
                }}
              />
              <Button
                disabled={busy}
                onClick={() => {
                  load(null);
                }}
              >
                {t('Refresh', { ns: 'buttons' })}
              </Button>
            </div>
          </form>
          <p className="ae-page__hint" role="status">
            {view.rooms.length === 0
              ? t('No active rooms right now.')
              : shown.length === 0
                ? t('No room matches your search.')
                : t('{{count}} of {{total}} rooms', { vars: { count: shown.length, total: view.total } })}
          </p>
          {shown.length === 0 ? null : (
            <ul className="ae-rooms" aria-label={t('Active rooms')}>
              {shown.map((room) => (
                <li key={room.id} className="ae-rooms__row">
                  <span className="ae-page__mono ae-rooms__id">{room.id}</span>
                  <span className="ae-rooms__peers">{t('{{count}} in the room', { vars: { count: room.peers }, count: room.peers })}</span>
                  <Link to={`/join/${encodeURIComponent(room.id)}`} className="ae-button ae-button--secondary" aria-label={t('Join room {{room}}', { vars: { room: room.id } })}>
                    {t('Join room', { ns: 'buttons' })}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {view.error === null ? null : (
            <p className="ae-page__error" role="alert">
              {view.error === 'rate_limited'
                ? t('Too many requests. Try again in a moment.')
                : view.error === 'disabled' || view.error === 'auth'
                  ? t('The list of active rooms is no longer available.')
                  : t('The list of active rooms could not be loaded.')}
            </p>
          )}
          {view.total > view.offset ? (
            <div className="ae-page__actions">
              <Button
                disabled={busy}
                onClick={() => {
                  load({ rooms: view.rooms, offset: view.offset });
                }}
              >
                {t('Load more', { ns: 'buttons' })}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <p className="ae-page__hint">
        <Link to="/">{t('Back to start')}</Link>
      </p>
    </Page>
  );
}

function Failed({ reason, onRetry, busy }: { reason: Failure; onRetry: () => void; busy: boolean }) {
  const { t } = useI18n();
  if (reason === 'disabled') {
    return <p role="status">{t('The list of active rooms is switched off on this server. Ask the operator if you need it.')}</p>;
  }
  if (reason === 'auth') {
    return (
      <>
        <p role="status">{t('The list of active rooms is only available to signed-in users.')}</p>
        <div className="ae-page__actions">
          <Link to="/login" className="ae-button ae-button--primary">
            {t('Sign in')}
          </Link>
        </div>
      </>
    );
  }
  return (
    <>
      <p className="ae-page__error" role="alert">
        {reason === 'rate_limited' ? t('Too many requests. Try again in a moment.') : t('The list of active rooms could not be loaded.')}
      </p>
      <div className="ae-page__actions">
        <Button disabled={busy} onClick={onRetry}>
          {t('Try again', { ns: 'buttons' })}
        </Button>
      </div>
    </>
  );
}
