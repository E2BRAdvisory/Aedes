/**
 * One position fix from the browser's Geolocation API, as the wire `GeoPosition` (02 section 5.14). Plain TypeScript: the API is
 * injected (`GeolocationLike`), so the tests drive it and nothing here touches `navigator` unless the caller passes it.
 *
 * Errors map to the deny reasons of the protocol: PERMISSION_DENIED -> `denied`, POSITION_UNAVAILABLE -> `unavailable`,
 * TIMEOUT -> `timeout`. A missing API (no `navigator.geolocation`, an insecure context) is `unavailable`. An aborted fix
 * (the request ended while the permission prompt was open) is `timeout` and its result is discarded by the caller.
 * The coordinates are never logged and never leave the returned value.
 */
import { GeoAccuracyMaxMeters, type GeoDenyReason, type GeoPosition } from '../../signaling/protocol.gen';

/** The part of `GeolocationPosition` that is read. */
export interface GeoFix {
  readonly coords: { readonly latitude: number; readonly longitude: number; readonly accuracy: number; readonly altitude: number | null };
  readonly timestamp: number;
}

export interface GeoFixError {
  readonly code: number;
}

/** The part of `navigator.geolocation` that is used. */
export interface GeolocationLike {
  getCurrentPosition(
    success: (fix: GeoFix) => void,
    failure: (error: GeoFixError) => void,
    options?: { enableHighAccuracy?: boolean; timeout?: number; maximumAge?: number },
  ): void;
}

export type LocateOutcome = { readonly ok: true; readonly position: GeoPosition } | { readonly ok: false; readonly reason: GeoDenyReason };

/** Asks for ONE fix. Never rejects. */
export type Locate = (signal: AbortSignal) => Promise<LocateOutcome>;

/** The browser's own timeout of a fix (it does not count the time the permission prompt is open: the request expiry covers that). */
export const LOCATE_TIMEOUT_MS = 15_000;

const PERMISSION_DENIED = 1;
const TIMEOUT = 3;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** The wire position of a fix, or `null` when the fix is not a position the protocol accepts. Accuracy is capped at the protocol maximum. */
export function positionOf(fix: GeoFix): GeoPosition | null {
  const { latitude, longitude, accuracy, altitude } = fix.coords;
  if (!finite(latitude) || !finite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  const timestamp = finite(fix.timestamp) ? Math.trunc(fix.timestamp) : -1;
  if (timestamp < 0 || timestamp > Number.MAX_SAFE_INTEGER) return null;
  const position: GeoPosition = {
    lat: latitude,
    lon: longitude,
    accuracy: finite(accuracy) ? Math.min(Math.max(accuracy, 0), GeoAccuracyMaxMeters) : GeoAccuracyMaxMeters,
    timestamp,
  };
  return finite(altitude) ? { ...position, altitude } : position;
}

export function createLocate(geolocation: GeolocationLike | null | undefined): Locate {
  return (signal) =>
    new Promise<LocateOutcome>((resolve) => {
      if (geolocation === null || geolocation === undefined) {
        resolve({ ok: false, reason: 'unavailable' });
        return;
      }
      let settled = false;
      const settle = (outcome: LocateOutcome): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(outcome);
      };
      const onAbort = (): void => {
        settle({ ok: false, reason: 'timeout' });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        geolocation.getCurrentPosition(
          (fix) => {
            const position = positionOf(fix);
            settle(position === null ? { ok: false, reason: 'unavailable' } : { ok: true, position });
          },
          (error) => {
            settle({ ok: false, reason: error.code === PERMISSION_DENIED ? 'denied' : error.code === TIMEOUT ? 'timeout' : 'unavailable' });
          },
          { enableHighAccuracy: true, timeout: LOCATE_TIMEOUT_MS, maximumAge: 0 },
        );
      } catch {
        // a browser that refuses the call outright (a policy, an insecure context)
        settle({ ok: false, reason: 'denied' });
      }
    });
}
