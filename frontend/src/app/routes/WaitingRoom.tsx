import { useEffect, useRef, useState } from 'react';

import { tNode } from '../../i18n/nodes';
import { useI18n } from '../../i18n/react';
import { Spinner } from '../../ui/Spinner';
import { Link } from '../Link';
import { Page } from '../Page';
import { setAutoJoin } from '../recentRoom';
import { getPagesApi } from '../services';

export const WAITING_POLL_MS = 5000;
export const WAITING_REDIRECT_MS = 800;
export const WAITING_REQUEST_TIMEOUT_MS = 5000;
export const WAITING_BACKOFF_MAX_MS = 60_000;

/** Delay before the next check after `failures` consecutive failures (0 = last check succeeded). */
export function nextDelayMs(failures: number, retryAfterSec?: number): number {
  const backoff = failures === 0 ? WAITING_POLL_MS : Math.min(WAITING_POLL_MS * 2 ** failures, WAITING_BACKOFF_MAX_MS);
  return retryAfterSec === undefined ? backoff : Math.min(Math.max(backoff, retryAfterSec * 1000), WAITING_BACKOFF_MAX_MS);
}

export interface WaitingRoomProps {
  roomId: string;
  /** Called once, 800 ms after the room became active. */
  onActive: () => void;
}

/**
 * Polls `POST /isRoomActive` every 5 s (paused while the tab is hidden) until the room exists. One request in flight
 * at most, each with a 5 s timeout; errors, 403 and 429 back off exponentially (capped) and honour `Retry-After`.
 */
export function WaitingRoom({ roomId, onActive }: WaitingRoomProps) {
  const { t } = useI18n();
  const [active, setActive] = useState(false);
  const onActiveRef = useRef(onActive);
  useEffect(() => {
    onActiveRef.current = onActive;
  }, [onActive]);

  useEffect(() => {
    let stopped = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | undefined;

    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!stopped) timer = setTimeout(check, delay);
    };
    function check() {
      if (stopped || inFlight !== undefined) return;
      if (document.hidden) {
        schedule(WAITING_POLL_MS); // paused: the visibility handler checks right away on return
        return;
      }
      const controller = new AbortController();
      inFlight = controller;
      let timedOut = false;
      const guard = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, WAITING_REQUEST_TIMEOUT_MS);
      void getPagesApi()
        .isRoomActive(roomId, controller.signal)
        .then((result) => {
          clearTimeout(guard);
          if (inFlight !== controller) return;
          inFlight = undefined;
          if (stopped || (controller.signal.aborted && !timedOut)) return; // superseded: whoever aborted rescheduled
          if (result.state === 'active') {
            stopped = true;
            setActive(true);
            timer = setTimeout(() => {
              onActiveRef.current();
            }, WAITING_REDIRECT_MS);
          } else {
            failures = result.state === 'unknown' || timedOut ? failures + 1 : 0;
            schedule(nextDelayMs(failures, result.retryAfterSec));
          }
        });
    }
    const onVisible = () => {
      if (document.hidden || stopped) return;
      clearTimeout(timer);
      inFlight?.abort();
      inFlight = undefined;
      check();
    };
    document.addEventListener('visibilitychange', onVisible);
    schedule(WAITING_POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
      inFlight?.abort();
      inFlight = undefined;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [roomId]);

  return (
    <Page title={t('Waiting for the room')}>
      <p>
        {tNode(t, 'The room {{slug}} has not started yet. You will join as soon as it opens.', {}, { slug: <span className="ae-page__mono">{roomId}</span> })}
      </p>
      <p className="ae-page__status" role="status">
        {active ? t('The room is open. Joining...') : <><Spinner /> {t('Checking every few seconds...')}</>}
      </p>
      <div className="ae-page__actions">
        <Link
          to="/login"
          onClick={() => {
            setAutoJoin(roomId);
          }}
        >
          {t('Sign in as host')}
        </Link>
      </div>
    </Page>
  );
}
