import { afterEach, describe, expect, it, vi } from 'vitest';

const bodyOf = (init: RequestInit): string => (typeof init.body === 'string' ? init.body : '');

import { buildEvent, parseDsn, startSentry, toEnvelope } from './telemetrySentry';

afterEach(() => {
  vi.restoreAllMocks();
});

const DSN = 'https://publickey@sentry.example.org/42';

describe('parseDsn', () => {
  it('builds the envelope endpoint from a https DSN, with or without a path prefix', () => {
    expect(parseDsn(DSN)?.endpoint).toBe('https://sentry.example.org/api/42/envelope/?sentry_key=publickey&sentry_version=7');
    expect(parseDsn('https://k@host.test:9000/prefix/7')?.endpoint).toBe('https://host.test:9000/prefix/api/7/envelope/?sentry_key=k&sentry_version=7');
  });

  it('never uses the secret half of an old-style DSN, and refuses what is not usable', () => {
    expect(parseDsn('https://pub:secret@host.test/1')?.endpoint).not.toContain('secret');
    for (const bad of ['http://k@host.test/1', 'https://host.test/1', 'https://k@host.test/', 'https://k@host.test/abc', 'https://k@host.test/1?x=1', 'not a url', '']) {
      expect(parseDsn(bad), bad).toBeNull();
    }
  });
});

/** The proof of the contract: whatever the error says, the event holds none of it. */
describe('what an event carries', () => {
  function hostile(): Error {
    const error = new TypeError('Alice wrote: meet at the pier #clavis=SECRETKEY bob@example.org');
    error.stack = [
      'TypeError: Alice wrote: meet at the pier #clavis=SECRETKEY bob@example.org',
      '    at sendMessage (https://aedes.example.org/assets/app-HASH.js?name=Alice#clavis=SECRETKEY:11:22)',
    ].join('\n');
    return error;
  }

  it('a message that imitates a frame (several lines) adds no frame to the event', () => {
    const error = new Error('x\n    at Alice (https://evil.test/secret-room.js:1:1)');
    error.stack = `Error: ${error.message}\n    at sendMessage (https://aedes.example.org/assets/app-HASH.js:11:22)`;
    const event = buildEvent(error, 'error', 'https://aedes.example.org/join/room', {});
    expect(event.exception.values[0].stacktrace.frames).toEqual([{ function: 'sendMessage', filename: 'https://aedes.example.org/assets/app-HASH.js', lineno: 11, colno: 22 }]);
    expect(JSON.stringify(event)).not.toMatch(/evil|Alice|secret-room/);
  });

  it('has the error class, code locations, the route template and two tags: nothing of the message, the name, the chat or the key', () => {
    const event = buildEvent(hostile(), 'error', 'https://aedes.example.org/join/secret-room?name=Alice#clavis=SECRETKEY', { environment: 'prod', release: '1.2.3' });
    const wire = JSON.stringify(event) + toEnvelope(event);
    for (const secret of ['Alice', 'SECRETKEY', 'clavis', 'pier', 'bob@example.org', 'secret-room', 'wrote']) expect(wire, secret).not.toContain(secret);
    expect(event.exception.values[0]).toEqual({
      type: 'TypeError',
      value: '',
      stacktrace: { frames: [{ function: 'sendMessage', filename: 'https://aedes.example.org/assets/app-HASH.js', lineno: 11, colno: 22 }] },
    });
    expect(event.request).toEqual({ url: 'https://aedes.example.org/join/:room' });
    expect(event.tags).toEqual({ source: 'error' });
    expect(event.environment).toBe('prod');
    expect(event.release).toBe('1.2.3');
    expect(Object.keys(event).sort()).toEqual(['environment', 'event_id', 'exception', 'level', 'platform', 'release', 'request', 'tags', 'timestamp']);
  });

  it('a thrown value that is not an Error (a string with a chat line, an object) leaves only a generic type', () => {
    const event = buildEvent('Alice: hi #clavis=SECRETKEY', 'unhandledrejection', '/join/x', {});
    expect(JSON.stringify(event)).not.toMatch(/Alice|SECRETKEY|hi/);
    expect(event.exception.values[0].type).toBe('Error');
    expect(event.exception.values[0].stacktrace.frames).toEqual([]);
    expect(event.environment).toBe('production');
  });

  it('an error class name that is not identifier-like is replaced', () => {
    const error = new Error('x');
    error.name = 'Alice <b>';
    expect(buildEvent(error, 'error', '/', {}).exception.values[0].type).toBe('Error');
  });

  it('the envelope is three JSON lines: header, item header, event', () => {
    const event = buildEvent(new Error('x'), 'error', '/', {});
    const lines = toEnvelope(event, new Date('2026-12-02T10:00:00Z')).split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? '')).toEqual({ event_id: event.event_id, sent_at: '2026-12-02T10:00:00.000Z' });
    expect(JSON.parse(lines[1] ?? '')).toEqual({ type: 'event' });
    expect((JSON.parse(lines[2] ?? '') as { event_id: string }).event_id).toBe(event.event_id);
  });
});

describe('startSentry', () => {
  function setup(fetchImpl: typeof fetch) {
    const stop = startSentry({ dsn: DSN, fetch: fetchImpl, maxEvents: 3 });
    return stop;
  }
  const fire = (error: unknown) => {
    window.dispatchEvent(Object.assign(new Event('error'), { error }));
  };

  it('reports an uncaught error to the DSN endpoint without credentials or referrer', () => {
    const send = vi.fn(() => Promise.resolve(new Response('{}')));
    const stop = setup(send);
    fire(new Error('secret chat line'));
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://sentry.example.org/api/42/envelope/?sentry_key=publickey&sentry_version=7');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors' });
    expect(bodyOf(init)).not.toContain('secret chat line');
    stop?.();
  });

  it('reports an unhandled rejection too', () => {
    const send = vi.fn(() => Promise.resolve(new Response('{}')));
    const stop = setup(send);
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new RangeError('x'), promise: null }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(bodyOf((send.mock.calls[0] as unknown as [string, RequestInit])[1])).toContain('RangeError');
    stop?.();
  });

  it('blocked or failing delivery is silent: no exception, no unhandled rejection', async () => {
    const stop = setup(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(() => {
      fire(new Error('boom'));
    }).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    stop?.();
    const throwing = setup(() => {
      throw new Error('sync failure');
    });
    expect(() => {
      fire(new Error('boom 2'));
    }).not.toThrow();
    throwing?.();
  });

  it('sends the same place once and stops at the cap, so a loop cannot flood', () => {
    const send = vi.fn(() => Promise.resolve(new Response('{}')));
    const stop = setup(send);
    const same = new Error('a');
    same.stack = 'Error: a\n    at f (https://a.test/assets/app.js:1:1)';
    fire(same);
    fire(same);
    expect(send).toHaveBeenCalledTimes(1);
    for (let i = 2; i < 10; i++) {
      const e = new Error('b');
      e.stack = `Error: b\n    at f (https://a.test/assets/app.js:${i}:1)`;
      fire(e);
    }
    expect(send).toHaveBeenCalledTimes(3);
    stop?.();
  });

  it('stop removes the listeners; an unusable DSN starts nothing', () => {
    const send = vi.fn(() => Promise.resolve(new Response('{}')));
    const stop = setup(send);
    stop?.();
    fire(new Error('after stop'));
    expect(send).not.toHaveBeenCalled();
    expect(startSentry({ dsn: 'http://k@h.test/1', fetch: send })).toBeNull();
  });
});
