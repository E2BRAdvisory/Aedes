import { useEffect, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { formatElapsed } from './clock';
import './TimeBadges.css';

/** Wall clock of the timer. Injectable so a test can drive the time without waiting. */
export interface SessionTimerProps {
  now?: () => number;
}

/**
 * Limen: how long the user has been in this room (`h:mm:ss`, JetBrains Mono). It starts when the room is first joined and keeps
 * counting through a signaling reconnection (`resuming`); a change of room (breakout) or leaving the room starts it over. The value is
 * recomputed from the wall clock on a 1 s tick, so a throttled background tab shows the right time when it wakes up. The tick only runs
 * while the room is joined and is cleared on unmount. Neutral colour: the timer is information, not a state. It is a `timer` role
 * (not live): it is never announced every second.
 */
export function SessionTimer({ now = Date.now }: SessionTimerProps) {
  const { t } = useI18n();
  const connection = useRoomStore((s) => s.connection);
  const roomId = useRoomStore((s) => s.roomId);
  const inRoom = connection === 'joined' || connection === 'resuming';
  const [started, setStarted] = useState<{ roomId: string | null; at: number } | null>(null);
  const [current, setCurrent] = useState(now);

  // adjusted while rendering (the documented way to derive state from props/store): start on entering a room, start over on another one
  if (!inRoom) {
    if (started !== null) setStarted(null);
  } else if (started === null || started.roomId !== roomId) {
    const at = now();
    setStarted({ roomId, at });
    setCurrent(at);
  }

  useEffect(() => {
    if (!inRoom) return undefined;
    const id = setInterval(() => {
      setCurrent(now());
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, [inRoom, now]);

  if (!inRoom || started === null) return null;
  return (
    <span className="ae-timer" data-testid="session-timer">
      <span className="ae-timer__clock" role="timer" aria-label={t('Time in the room', { ns: 'labels' })}>
        {formatElapsed(current - started.at)}
      </span>
    </span>
  );
}
