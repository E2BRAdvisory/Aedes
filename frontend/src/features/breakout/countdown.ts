import { useEffect, useState } from 'react';

/** The last minute: the banner turns Terracotta (always with its text) and the hub sends `breakout.warning`. */
export const WARNING_MS = 60_000;

/**
 * Milliseconds left until `endsAt` (server time), or `null` when the session has no end (`endsAt` 0). `clockOffset` is
 * `serverNow - localNow` measured when the state arrived (`roomStore.breakout.clockOffset`), so the countdown does not depend on the
 * local clock being right.
 */
export function remainingMs(endsAt: number | undefined, clockOffset: number, localNow: number): number | null {
  if (endsAt === undefined || endsAt <= 0) return null;
  return Math.max(0, endsAt - (localNow + clockOffset));
}

/** `m:ss`, or `h:mm:ss` from one hour on. Never negative. */
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${String(h)}:${two(m)}:${two(s)}` : `${String(m)}:${two(s)}`;
}

/** Time left, re-read every second while the session has an end that has not come; the timer goes with the component. */
export function useRemaining(endsAt: number | undefined, clockOffset: number): number | null {
  const [now, setNow] = useState(() => Date.now());
  const left = remainingMs(endsAt, clockOffset, now);
  const running = left !== null && left > 0;
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const id = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(id);
    };
  }, [running, endsAt]);
  return left;
}
