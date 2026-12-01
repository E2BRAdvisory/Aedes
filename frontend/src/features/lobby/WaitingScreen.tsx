import { useEffect, useRef } from 'react';

import { navigate } from '../../app/navigation';
import { services } from '../../app/services';
import { useI18n } from '../../i18n/react';
import { useMediaStore } from '../../store/mediaStore';
import { useRoomStore } from '../../store/roomStore';
import { Button } from '../../ui/Button';
import { Spinner } from '../../ui/Spinner';
import { Preview } from '../prejoin/Preview';
import './lobby.css';
import { formatWait } from './time';
import { useNow } from './useNow';

export interface WaitingScreenProps {
  /** Room name from the URL (the store only knows it after the join). Shown in the mono font. */
  slug: string;
}

/**
 * The lobby seen by the participant who has to wait (02 section 5.4): the host lets them in, or not. Shows the place in line the server
 * gave (at the join and again after a resume: it is not pushed on every change, so it is said as "when you arrived"), how long the wait
 * has lasted (from the server's `since`, corrected by the clock offset) and the local camera, so the person can check how they look.
 * Admission, a rejection and the timeout are not decided here: the room page swaps this screen for the room, or for the end state.
 * Leaving is always possible.
 */
export function WaitingScreen({ slug }: WaitingScreenProps) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const wait = useRoomStore((s) => s.lobbyWait);
  const offset = useRoomStore((s) => s.clockOffsetMs);
  const camStream = useMediaStore((s) => s.local.cam.stream);
  const camOn = useMediaStore((s) => s.local.cam.enabled);
  const now = useNow(1000, wait !== null);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const elapsed = wait === null ? null : formatWait(now + offset - wait.since);

  return (
    <main id="main" className="ae-lobby-wait">
      <h1 ref={heading} tabIndex={-1} className="ae-lobby-wait__title">
        {t('Waiting for the host', { ns: 'dialogs' })}
      </h1>
      <p className="ae-lobby-wait__slug">{slug}</p>
      <p className="ae-lobby-wait__body" role="status">
        <Spinner /> {t('The host will let you in shortly. Keep this page open.', { ns: 'dialogs' })}
      </p>
      {wait !== null && elapsed !== null && (
        <dl className="ae-lobby-wait__facts">
          <div>
            <dt>{t('Place in line when you arrived', { ns: 'labels' })}</dt>
            <dd>{wait.position}</dd>
          </div>
          <div>
            <dt>{t('Waiting for', { ns: 'labels' })}</dt>
            <dd>{elapsed}</dd>
          </div>
        </dl>
      )}
      <div className="ae-lobby-wait__preview">
        <Preview stream={camOn ? camStream : null} label={t('Camera preview', { ns: 'labels' })} fallback={<p className="ae-lobby-wait__nocam">{t('Camera off', { ns: 'labels' })}</p>} />
      </div>
      <div className="ae-lobby-wait__actions">
        <Button
          variant="secondary"
          onClick={() => {
            services.room.leave();
            navigate('/');
          }}
        >
          {t('Leave', { ns: 'buttons' })}
        </Button>
      </div>
    </main>
  );
}
