import { useEffect, useRef, useState } from 'react';

import { useI18n } from '../../i18n/react';
import { useRoomStore } from '../../store/roomStore';
import { announce } from '../../ui/announcer';
import { formatElapsed } from './clock';
import './TimeBadges.css';

export interface TimeLimitBadgeProps {
  /** Local wall clock (ms). Injectable for tests. */
  now?: () => number;
}

/** Announced thresholds of the remaining time, in ms (the grace period has its own announcement). */
export const TIME_LIMIT_WARN_MS = [300_000, 60_000] as const;

type Phase = 'running' | 'warn5' | 'warn1' | 'grace';

/** Pure: where a countdown is. `graceUntil` set = the limit was reached and the room closes at that moment. */
export function timeLimitPhase(remainingMs: number, inGrace: boolean): Phase {
  if (inGrace) return 'grace';
  if (remainingMs <= TIME_LIMIT_WARN_MS[1]) return 'warn1';
  if (remainingMs <= TIME_LIMIT_WARN_MS[0]) return 'warn5';
  return 'running';
}

/**
 * Limen: the room time limit, with its countdown. Hidden until the server says a limit runs (`room.joined.room.timeLimit` or
 * `room.timelimit.started`, which the first presenter's join triggers). `endsAt` is on the server clock: the local clock plus
 * `clockOffsetMs` (measured at `session.welcome`) gives the server time, so a wrong local clock does not move the countdown.
 *
 * After `room.timelimit.ended` the badge counts down the grace period to `graceUntil` (the server closes the room then) and turns
 * Terracotta: the exit is imminent. The state is also written out. The clock is a `timer` (not live); the screen reader hears the
 * state through a separate live region only when it changes (5 min, 1 min, grace), once per limit, so a reconnection does not repeat it.
 */
export function TimeLimitBadge({ now = Date.now }: TimeLimitBadgeProps) {
  const { t } = useI18n();
  const limit = useRoomStore((s) => s.timeLimit);
  const offset = useRoomStore((s) => s.clockOffsetMs);
  const [local, setLocal] = useState(now);
  const active = limit !== null && Number.isFinite(limit.endsAt);

  // a countdown that has just appeared starts from the current time, not from the one of the last tick (adjusted while rendering)
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) {
    setWasActive(active);
    if (active) setLocal(now());
  }

  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => {
      setLocal(now());
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, [active, now]);

  const inGrace = limit !== null && limit.graceUntil !== null;
  const target = limit === null ? 0 : (limit.graceUntil ?? limit.endsAt);
  const remaining = Math.max(0, target - (local + (Number.isFinite(offset) ? offset : 0)));
  const phase = timeLimitPhase(remaining, inGrace);

  // one announcement per (limit, phase)
  const said = useRef<string>('');
  const key = active ? `${limit.endsAt}|${phase}` : '';
  useEffect(() => {
    if (key === '' || key === said.current || phase === 'running') return;
    said.current = key;
    const text =
      phase === 'warn5' ? t('The time limit ends in 5 minutes.', { ns: 'toasts' })
      : phase === 'warn1' ? t('The time limit ends in 1 minute.', { ns: 'toasts' })
      : t('The time limit has been reached. The room closes shortly.', { ns: 'toasts' });
    announce(text, phase === 'grace' ? 'assertive' : 'polite');
  }, [key, phase, t]);
  useEffect(() => {
    if (!active) said.current = '';
  }, [active]);

  if (!active) return null;
  const label = inGrace ? t('Closing in', { ns: 'labels' }) : t('Time left', { ns: 'labels' });
  return (
    <span className="ae-timelimit" data-phase={phase} data-testid="time-limit-badge">
      <span className="ae-timelimit__label">{label}</span>
      <span className="ae-timelimit__clock" role="timer" aria-label={label}>
        {formatElapsed(remaining)}
      </span>
    </span>
  );
}
