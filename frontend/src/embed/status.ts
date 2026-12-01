/**
 * Online status of the support room: `POST /isWidgetRoomActive {roomId}` -> `{message: boolean}`, polled every 30 s.
 *
 * One poller per (origin, room, interval) is shared by every subscriber, so several widgets of a page (or a widget and a
 * page) make one request per period. The poller starts with the first subscriber and stops, aborting a request in flight and
 * removing its listener, with the last one. It does not poll while the page is hidden and checks at once when it is shown
 * again. Any failure (network, CORS, 4xx/5xx, a body of another shape) is `unknown`: the caller shows nothing instead of a
 * wrong "offline".
 */
export type RoomStatus = 'online' | 'offline' | 'unknown';

export const STATUS_INTERVAL_MS = 30_000;
export const STATUS_INTERVAL_MIN_MS = 10_000;
export const STATUS_INTERVAL_MAX_MS = 600_000;

export interface StatusEnv {
  fetch?: typeof fetch;
  doc?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
}

interface Poller {
  listeners: Set<(s: RoomStatus) => void>;
  last: RoomStatus | null;
  stop(): void;
}

const pollers = new Map<string, Poller>();

export function clampInterval(ms: number): number {
  return Number.isFinite(ms) ? Math.min(STATUS_INTERVAL_MAX_MS, Math.max(STATUS_INTERVAL_MIN_MS, Math.round(ms))) : STATUS_INTERVAL_MS;
}

async function readStatus(response: Response): Promise<RoomStatus> {
  if (!response.ok) return 'unknown';
  try {
    const body: unknown = await response.json();
    const message = typeof body === 'object' && body !== null ? (body as { message?: unknown }).message : undefined;
    return typeof message === 'boolean' ? (message ? 'online' : 'offline') : 'unknown';
  } catch {
    return 'unknown';
  }
}

function start(key: string, origin: string, room: string, intervalMs: number, env: StatusEnv): Poller {
  const listeners = new Set<(s: RoomStatus) => void>();
  const doc = env.doc ?? (typeof document === 'undefined' ? undefined : document);
  const poller: Poller = { listeners, last: null, stop: () => undefined };
  let inFlight: AbortController | null = null;
  let stopped = false;

  const publish = (status: RoomStatus): void => {
    if (stopped) return;
    poller.last = status;
    for (const l of [...listeners]) l(status);
  };

  const tick = (): void => {
    if (stopped || inFlight !== null || doc?.hidden === true) return;
    const ctl = new AbortController();
    inFlight = ctl;
    const doFetch = env.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    doFetch(`${origin}/isWidgetRoomActive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ roomId: room }),
      credentials: origin === '' ? 'same-origin' : 'omit',
      cache: 'no-store',
      signal: ctl.signal,
    })
      .then(readStatus, (): RoomStatus => 'unknown')
      .then((status) => {
        if (inFlight === ctl) {
          inFlight = null;
          if (!ctl.signal.aborted) publish(status);
        }
      })
      .catch(() => {
        if (inFlight === ctl) inFlight = null;
      });
  };

  const onVisible = (): void => {
    if (doc?.hidden === false) tick();
  };
  const timer = setInterval(tick, intervalMs);
  doc?.addEventListener('visibilitychange', onVisible);
  tick();
  poller.stop = () => {
    stopped = true;
    clearInterval(timer);
    doc?.removeEventListener('visibilitychange', onVisible);
    inFlight?.abort();
    inFlight = null;
    pollers.delete(key);
  };
  return poller;
}

/**
 * Calls `listener` with every status change (and at once with the last known status). `origin` is `''` for the app's own
 * origin. Returns the unsubscribe function; calling it twice is harmless.
 */
export function subscribeStatus(
  origin: string,
  room: string,
  listener: (status: RoomStatus) => void,
  intervalMs: number = STATUS_INTERVAL_MS,
  env: StatusEnv = {},
): () => void {
  const interval = clampInterval(intervalMs);
  const key = `${origin}|${room}|${interval}`;
  let poller = pollers.get(key);
  if (poller === undefined) {
    poller = start(key, origin, room, interval, env);
    pollers.set(key, poller);
  }
  poller.listeners.add(listener);
  if (poller.last !== null) listener(poller.last);
  let active = true;
  const current = poller;
  return () => {
    if (!active) return;
    active = false;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) current.stop();
  };
}

/** Number of live pollers (tests). */
export function activePollers(): number {
  return pollers.size;
}
