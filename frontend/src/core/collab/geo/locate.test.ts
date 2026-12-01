import { describe, expect, it, vi } from 'vitest';

import { GeoAccuracyMaxMeters } from '../../signaling/protocol.gen';
import { LOCATE_TIMEOUT_MS, createLocate, positionOf, type GeoFix, type GeoFixError, type GeolocationLike } from './locate';

const fix = (over: Partial<GeoFix['coords']> = {}, timestamp = 1_700_000_000_000): GeoFix => ({
  coords: { latitude: 45.5, longitude: 9.1, accuracy: 12.4, altitude: 120, ...over },
  timestamp,
});

/** A geolocation that answers when the test says so. */
function fake(): { api: GeolocationLike; succeed: (f: GeoFix) => void; fail: (e: GeoFixError) => void; calls: unknown[] } {
  let ok: (f: GeoFix) => void = () => undefined;
  let ko: (e: GeoFixError) => void = () => undefined;
  const calls: unknown[] = [];
  return {
    api: {
      getCurrentPosition: (s, f, o) => {
        ok = s;
        ko = f;
        calls.push(o);
      },
    },
    succeed: (f) => {
      ok(f);
    },
    fail: (e) => {
      ko(e);
    },
    calls,
  };
}

describe('positionOf', () => {
  it('maps a fix to the wire position, with the altitude only when the device has one', () => {
    expect(positionOf(fix())).toEqual({ lat: 45.5, lon: 9.1, accuracy: 12.4, altitude: 120, timestamp: 1_700_000_000_000 });
    expect(positionOf(fix({ altitude: null }))).toEqual({ lat: 45.5, lon: 9.1, accuracy: 12.4, timestamp: 1_700_000_000_000 });
    expect(positionOf(fix({ altitude: Number.NaN }))).not.toHaveProperty('altitude');
  });

  it('caps the accuracy at the protocol maximum and truncates the timestamp to an integer', () => {
    expect(positionOf(fix({ accuracy: 5_000_000 }))?.accuracy).toBe(GeoAccuracyMaxMeters);
    expect(positionOf(fix({ accuracy: -3 }))?.accuracy).toBe(0);
    expect(positionOf(fix({ accuracy: Number.NaN }))?.accuracy).toBe(GeoAccuracyMaxMeters);
    expect(positionOf(fix({}, 1_700_000_000_000.9))?.timestamp).toBe(1_700_000_000_000);
  });

  it('refuses what the hub would refuse: out of range or not finite coordinates, a negative or missing time', () => {
    for (const bad of [{ latitude: 90.5 }, { latitude: -91 }, { longitude: 181 }, { longitude: -180.1 }, { latitude: Number.NaN }, { longitude: Number.POSITIVE_INFINITY }]) {
      expect(positionOf(fix(bad)), JSON.stringify(bad)).toBeNull();
    }
    expect(positionOf(fix({}, -1))).toBeNull();
    expect(positionOf(fix({}, Number.NaN))).toBeNull();
  });
});

describe('createLocate', () => {
  it('asks the browser for one fresh fix, with its own timeout, and returns the position', async () => {
    const g = fake();
    const done = createLocate(g.api)(new AbortController().signal);
    g.succeed(fix());
    expect(await done).toEqual({ ok: true, position: { lat: 45.5, lon: 9.1, accuracy: 12.4, altitude: 120, timestamp: 1_700_000_000_000 } });
    expect(g.calls).toEqual([{ enableHighAccuracy: true, timeout: LOCATE_TIMEOUT_MS, maximumAge: 0 }]);
  });

  it.each([
    [1, 'denied'],
    [2, 'unavailable'],
    [3, 'timeout'],
    [99, 'unavailable'],
  ])('browser error code %i is the reason %s', async (code, reason) => {
    const g = fake();
    const done = createLocate(g.api)(new AbortController().signal);
    g.fail({ code });
    expect(await done).toEqual({ ok: false, reason });
  });

  it('a fix that is not a position the protocol accepts is unavailable', async () => {
    const g = fake();
    const done = createLocate(g.api)(new AbortController().signal);
    g.succeed(fix({ latitude: 1000 }));
    expect(await done).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('no Geolocation API (an insecure context, a browser without it) is unavailable and nothing throws', async () => {
    expect(await createLocate(undefined)(new AbortController().signal)).toEqual({ ok: false, reason: 'unavailable' });
    expect(await createLocate(null)(new AbortController().signal)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('a call the browser refuses outright (a permissions policy) is denied, not an exception', async () => {
    const api: GeolocationLike = {
      getCurrentPosition: () => {
        throw new DOMException('blocked', 'SecurityError');
      },
    };
    expect(await createLocate(api)(new AbortController().signal)).toEqual({ ok: false, reason: 'denied' });
  });

  it('an abort while the permission prompt is open ends the wait (timeout) and a late answer changes nothing', async () => {
    const g = fake();
    const abort = new AbortController();
    const done = createLocate(g.api)(abort.signal);
    abort.abort();
    expect(await done).toEqual({ ok: false, reason: 'timeout' });
    g.succeed(fix()); // after the end: ignored, no throw
  });

  it('an already aborted signal never reaches the browser', async () => {
    const g = fake();
    const getCurrent = vi.spyOn(g.api, 'getCurrentPosition');
    const abort = new AbortController();
    abort.abort();
    expect(await createLocate(g.api)(abort.signal)).toEqual({ ok: false, reason: 'timeout' });
    expect(getCurrent).not.toHaveBeenCalled();
  });

  it('removes its abort listener when the fix arrives', async () => {
    const g = fake();
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, 'removeEventListener');
    const done = createLocate(g.api)(abort.signal);
    g.succeed(fix());
    await done;
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
