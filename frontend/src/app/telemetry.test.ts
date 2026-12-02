import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configFromStats, NO_TELEMETRY, parseStats, parseStatsSentry, startTelemetry, trackingRefused, type TelemetryConfig } from './telemetry';

const ID = '7d9c2a40-1f7e-4c55-9a51-0d2f4b6e8a13';
const UMAMI: TelemetryConfig = { umami: { src: 'https://stats.example.org/script.js', id: ID }, sentry: null };

afterEach(() => {
  Reflect.deleteProperty(window, 'umami');
  vi.restoreAllMocks();
});

/** happy-dom runs the error path of a script load at once; capture the element instead so the test decides what the "network" does. */
function captureScripts(): HTMLScriptElement[] {
  const scripts: HTMLScriptElement[] = [];
  vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
    for (const n of nodes) if (n instanceof HTMLScriptElement) scripts.push(n);
  });
  return scripts;
}


describe('parseStats (GET /stats)', () => {
  it('accepts exactly what the server sends when it is on', () => {
    expect(parseStats({ enabled: true, src: 'https://stats.example.org/script.js', id: ID })).toEqual({ src: 'https://stats.example.org/script.js', id: ID });
  });

  it('off, incomplete or odd answers are null', () => {
    expect(parseStats({ enabled: false })).toBeNull();
    expect(parseStats({ enabled: true })).toBeNull();
    expect(parseStats({ enabled: true, src: 'https://a.test/s.js', id: 'not-a-uuid' })).toBeNull();
    expect(parseStats({ enabled: true, src: 'javascript:alert(1)', id: ID })).toBeNull();
    expect(parseStats({ enabled: true, src: 'https://user:pw@a.test/s.js', id: ID })).toBeNull();
    expect(parseStats({ enabled: true, src: 'https://a.test/s.js#x', id: ID })).toBeNull();
    expect(parseStats({ enabled: 'true', src: 'https://a.test/s.js', id: ID })).toBeNull();
    expect(parseStats('x')).toBeNull();
    expect(parseStats(null)).toBeNull();
    expect(parseStats([])).toBeNull();
  });
});

describe('trackingRefused', () => {
  it('Do Not Track and Global Privacy Control both refuse', () => {
    expect(trackingRefused({ doNotTrack: '1' })).toBe(true);
    expect(trackingRefused({ doNotTrack: 'yes' })).toBe(true);
    expect(trackingRefused({ globalPrivacyControl: true })).toBe(true);
    expect(trackingRefused({ doNotTrack: '0' })).toBe(false);
    expect(trackingRefused({})).toBe(false);
  });
});

describe('parseStatsSentry (GET /stats sentry)', () => {
  const DSN = 'https://publickey@sentry.example.org/42';

  it('takes a https DSN and a sane environment', () => {
    expect(parseStatsSentry({ sentry: { dsn: DSN, environment: 'staging-1' } })).toEqual({ dsn: DSN, environment: 'staging-1' });
    expect(parseStatsSentry({ sentry: { dsn: DSN } })).toEqual({ dsn: DSN });
  });

  it('drops an odd environment but keeps the DSN', () => {
    expect(parseStatsSentry({ sentry: { dsn: DSN, environment: 'prod<script>' } })).toEqual({ dsn: DSN });
    expect(parseStatsSentry({ sentry: { dsn: DSN, environment: 7 } })).toEqual({ dsn: DSN });
  });

  it('refuses what is not a https DSN, or is not there', () => {
    for (const dsn of ['http://k@h.test/1', 'https://h.test/1', 'https://k@h.test/x', 'javascript:alert(1)', '', 42, null]) {
      expect(parseStatsSentry({ sentry: { dsn } }), String(dsn)).toBeNull();
    }
    expect(parseStatsSentry({})).toBeNull();
    expect(parseStatsSentry({ sentry: 'https://k@h.test/1' })).toBeNull();
    expect(parseStatsSentry({ sentry: [] })).toBeNull();
    expect(parseStatsSentry(null)).toBeNull();
  });
});

describe('configFromStats', () => {
  it('Sentry and Umami are independent: sentry works with enabled false, and enabled works without sentry', () => {
    const sentry = { dsn: 'https://k@sentry.example.org/1' };
    expect(configFromStats({ enabled: false, sentry })).toEqual({ umami: null, sentry });
    expect(configFromStats({ sentry })).toEqual({ umami: null, sentry });
    expect(configFromStats({ enabled: true, src: 'https://stats.example.org/script.js', id: ID, sentry })).toEqual({
      umami: { src: 'https://stats.example.org/script.js', id: ID },
      sentry,
    });
    expect(configFromStats({ enabled: true, src: 'https://stats.example.org/script.js', id: ID, sentry: { dsn: 'nope' } })).toEqual({
      umami: { src: 'https://stats.example.org/script.js', id: ID },
      sentry: null,
    });
  });

  it('turns a valid /stats body into the Umami config', () => {
    expect(configFromStats({ enabled: true, src: 'https://stats.example.org/script.js', id: ID })).toEqual({ umami: { src: 'https://stats.example.org/script.js', id: ID }, sentry: null });
  });

  it('anything else is off', () => {
    expect(configFromStats({ enabled: false })).toBe(NO_TELEMETRY);
    expect(configFromStats({ enabled: true, src: 'javascript:alert(1)', id: ID })).toBe(NO_TELEMETRY);
    expect(configFromStats(undefined)).toBe(NO_TELEMETRY);
  });
});

describe('startTelemetry', () => {
  let scripts: HTMLScriptElement[] = [];
  beforeEach(() => {
    scripts = captureScripts();
  });
  const script = (): HTMLScriptElement => {
    const el = scripts[0];
    if (el === undefined) throw new Error('no script was added');
    return el;
  };

  it('with no configuration nothing is added to the page and nothing is requested', () => {
    const handle = startTelemetry({ config: NO_TELEMETRY });
    expect(scripts).toHaveLength(0);
    expect(() => {
      handle.page('/join/x');
      handle.stop();
    }).not.toThrow();
  });

  it('a browser that refuses tracking gets no script even when the server is configured', () => {
    startTelemetry({ config: UMAMI, nav: { doNotTrack: '1' } });
    expect(scripts).toHaveLength(0);
  });

  it('adds the Umami script with automatic tracking OFF, no referrer and the website id', () => {
    startTelemetry({ config: UMAMI });
    expect(script().src).toBe('https://stats.example.org/script.js');
    expect(script().getAttribute('data-website-id')).toBe(ID);
    expect(script().getAttribute('data-auto-track')).toBe('false');
    expect(script().getAttribute('data-do-not-track')).toBe('true');
    expect(script().referrerPolicy).toBe('no-referrer');
  });

  it('hands Umami only a route template: the room name, the title, the referrer, the query and the key never go', () => {
    const track = vi.fn();
    (window as unknown as Record<string, unknown>)['umami'] = { track };
    const handle = startTelemetry({ config: UMAMI });
    script().dispatchEvent(new Event('load'));
    handle.page('/join/secret-room');
    expect(track).toHaveBeenCalledTimes(1);
    const make = track.mock.calls[0]?.[0] as (props: Record<string, unknown>) => Record<string, unknown>;
    const sent = make({ website: ID, url: '/join/secret-room?name=Ada#clavis=KEY', title: 'secret-room - Aedes', referrer: 'https://elsewhere.test/?q=Ada', language: 'en', screen: '1x1' });
    expect(sent).toEqual({ website: ID, url: '/join/:room', title: '/join/:room', referrer: '', language: 'en', screen: '1x1' });
    expect(JSON.stringify(sent)).not.toMatch(/secret|Ada|KEY|clavis|elsewhere/);
  });

  it('the page seen before the script loaded is counted once it has (the latest one)', () => {
    const track = vi.fn();
    (window as unknown as Record<string, unknown>)['umami'] = { track };
    const handle = startTelemetry({ config: UMAMI });
    handle.page('/');
    handle.page('/privacy');
    expect(track).not.toHaveBeenCalled();
    script().dispatchEvent(new Event('load'));
    expect(track).toHaveBeenCalledTimes(1);
    const make = track.mock.calls[0]?.[0] as (props: Record<string, unknown>) => Record<string, unknown>;
    expect(make({}).url).toBe('/privacy');
  });

  it('a blocked script (CSP, ad blocker, offline) is removed and nothing throws, now or on later page changes', () => {
    const remove = vi.spyOn(Element.prototype, 'remove');
    const track = vi.fn();
    (window as unknown as Record<string, unknown>)['umami'] = { track };
    const handle = startTelemetry({ config: UMAMI });
    script().dispatchEvent(new Event('error'));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(() => {
      handle.page('/privacy');
      handle.stop();
    }).not.toThrow();
    expect(track).not.toHaveBeenCalled();
  });

  it('a tracker that throws or is missing never breaks the page', () => {
    (window as unknown as Record<string, unknown>)['umami'] = {
      track: () => {
        throw new Error('tracker bug');
      },
    };
    const handle = startTelemetry({ config: UMAMI });
    script().dispatchEvent(new Event('load'));
    expect(() => {
      handle.page('/');
    }).not.toThrow();
    Reflect.deleteProperty(window, 'umami');
    expect(() => {
      handle.page('/');
    }).not.toThrow();
  });

  it('stop removes the script and silences later pages', () => {
    const remove = vi.spyOn(Element.prototype, 'remove');
    const track = vi.fn();
    (window as unknown as Record<string, unknown>)['umami'] = { track };
    const handle = startTelemetry({ config: UMAMI });
    script().dispatchEvent(new Event('load'));
    handle.stop();
    expect(remove).toHaveBeenCalledTimes(1);
    handle.page('/privacy');
    expect(track).not.toHaveBeenCalled();
  });

  describe('Sentry (lazy, only when configured)', () => {
    const SENTRY: TelemetryConfig = { umami: null, sentry: { dsn: 'https://k@sentry.example.org/1', environment: 'prod' } };

    it('loads the reporter chunk on demand and stops it with the handle', async () => {
      const stopReporter = vi.fn();
      const startSentry = vi.fn(() => stopReporter);
      const loadSentry = vi.fn(() => Promise.resolve({ startSentry }));
      const handle = startTelemetry({ config: SENTRY, loadSentry });
      await vi.waitFor(() => {
        expect(startSentry).toHaveBeenCalledTimes(1);
      });
      expect(startSentry).toHaveBeenCalledWith(expect.objectContaining({ dsn: 'https://k@sentry.example.org/1', environment: 'prod' }));
      handle.stop();
      expect(stopReporter).toHaveBeenCalledTimes(1);
    });

    it('is not loaded without configuration, and stopping before the chunk arrives starts nothing', async () => {
      const loadSentry = vi.fn();
      startTelemetry({ config: UMAMI, loadSentry: loadSentry as never });
      expect(loadSentry).not.toHaveBeenCalled();
      const startSentry = vi.fn(() => () => undefined);
      const handle = startTelemetry({ config: SENTRY, loadSentry: () => Promise.resolve({ startSentry }) });
      handle.stop();
      await new Promise((r) => setTimeout(r, 10));
      expect(startSentry).not.toHaveBeenCalled();
    });

    it('a chunk that cannot be loaded is not an error', async () => {
      const handle = startTelemetry({ config: SENTRY, loadSentry: () => Promise.reject(new Error('chunk blocked')) });
      await new Promise((r) => setTimeout(r, 10));
      expect(() => {
        handle.stop();
      }).not.toThrow();
    });
  });
});
