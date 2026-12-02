import { useEffect, useRef } from 'react';

import { useBrand } from './Page';
import { useLocationKey, useRoute } from './navigation';
import type { TelemetryHandle } from './telemetry';

/** The body of `GET /stats` (same origin, no credential), or `null` when the request fails: a failed or odd answer means "off". */
async function fetchStats(): Promise<unknown> {
  try {
    const res = await fetch('/stats', { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
    return res.ok ? ((await res.json()) as unknown) : null;
  } catch {
    return null;
  }
}

/** True when `/stats` asks for Umami (`enabled: true`) or for error reports (a `sentry` object); the module that validates is not loaded for anything else. */
function isOn(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as { enabled?: unknown; sentry?: unknown };
  return b.enabled === true || (typeof b.sentry === 'object' && b.sentry !== null);
}

/**
 * Renders nothing. Asks the server whether telemetry is on (`GET /stats`), starts it if so and counts each page change. The address handed to
 * the tracker is the pathname only (the key fragment is not in `location` anyway: it was taken out at start-up), and `telemetry.ts` reduces it
 * to a route template before anything leaves.
 */
export function Telemetry() {
  const key = useLocationKey();
  const handle = useRef<TelemetryHandle | null>(null);
  const latest = useRef(key);
  useEffect(() => {
    latest.current = key;
    handle.current?.page(key.split('?')[0] ?? '/');
  }, [key]);
  useEffect(() => {
    const run = { live: true };
    const alive = (): boolean => run.live; // read through a call: the cleanup flips it while the async body is suspended
    void (async () => {
      const body = await fetchStats();
      if (!alive() || !isOn(body)) return;
      const m = await import('./telemetry'); // third-party loaders and the scrubbing filter: a chunk of their own
      if (!alive()) return;
      handle.current = m.startTelemetry({ config: m.configFromStats(body) });
      handle.current.page(latest.current.split('?')[0] ?? '/');
    })().catch(() => undefined); // chunk blocked or offline: no telemetry, no error
    return () => {
      run.live = false;
      handle.current?.stop();
      handle.current = null;
    };
  }, []);
  return null;
}

/**
 * Renders nothing. When the brand asks for the Google Translate fallback and the visitor's language is not shipped, loads the widget
 * (`i18n/googleFallback`) on the entry pages. NOT on a room route (`/join`, `/join/<room>`: prejoin, room, breakout) and NOT on `/activeRooms` (a list of room
 * names): there the widget is never started, and one started or still loading before the visitor walked in is stopped.
 */
export function GoogleFallback() {
  const brand = useBrand();
  const page = useRoute().name;
  const inRoom = page === 'join' || page === 'activeRooms'; // /activeRooms lists room names: no more for Google than a room page
  const mode = brand.translationFallback;
  useEffect(() => {
    if (mode !== 'google') return;
    const run = { live: true };
    const alive = (): boolean => run.live;
    void import('../i18n/googleFallback')
      .then((m) => {
        if (!alive()) return;
        if (inRoom) {
          m.stopGoogleFallback();
          return;
        }
        const target = m.currentFallbackTarget(mode);
        if (target !== null) void m.startGoogleFallback(target);
      })
      .catch(() => undefined); // chunk blocked or offline: the page stays in its own language
    return () => {
      run.live = false;
    };
  }, [mode, inRoom]);
  return null;
}
