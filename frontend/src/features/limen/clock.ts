/**
 * Clock text of the Limen badges. Pure: no timers, no store.
 * `formatElapsed(65_000)` = `1:05`, `formatElapsed(3_725_000)` = `1:02:05`. Negative and non-finite values are 0.
 */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  if (h === 0) return `${m}:${ss}`;
  return `${h}:${String(m).padStart(2, '0')}:${ss}`;
}
