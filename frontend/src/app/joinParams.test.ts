import { describe, expect, it, vi } from 'vitest';

import {
  isValidRoomId,
  parseClavis,
  parseDuration,
  parseJoinParams,
  sanitizeAvatar,
  sanitizeName,
  stripTokenFromUrl,
} from './joinParams';
import { clearJoinToken, getJoinToken, setJoinToken } from './joinToken';

const KEY = 'A'.repeat(42) + 'A';

describe('isValidRoomId', () => {
  it.each(['ae-abcd-2345', 'a', 'Room_1.x', 'a'.repeat(64)])('accepts %s', (id) => {
    expect(isValidRoomId(id)).toBe(true);
  });
  it.each(['', 'a'.repeat(65), '-abc', '.abc', 'a..b', 'a/b', 'a b', '../etc', 'a\\b', 'a%2Fb', 'Login', 'JOIN', 'favicon.svg', 'isRoomActive', 'café', 'a\0b'])(
    'rejects %j',
    (id) => {
      expect(isValidRoomId(id)).toBe(false);
    },
  );
  it('rejects non-strings', () => {
    expect(isValidRoomId(null)).toBe(false);
    expect(isValidRoomId(12)).toBe(false);
  });
});

describe('parseJoinParams', () => {
  it('reads every MiroTalk-compatible parameter', () => {
    const r = parseJoinParams(
      null,
      '?room=demo&name=Alice&avatar=https%3A%2F%2Fexample.com%2Fa.png&audio=1&video=false&screen=true&chat=0&hide=yes&notify=no&duration=01:30:00&token=aa.bb.cc&noiseSuppression=true',
      `#clavis=${KEY}`,
    );
    expect(r).toEqual({
      ok: true,
      params: {
        roomId: 'demo',
        name: 'Alice',
        avatar: 'https://example.com/a.png',
        audio: true,
        video: false,
        screen: true,
        chat: false,
        hide: true,
        notify: false,
        noiseSuppression: true,
        durationSec: 5400,
        token: 'aa.bb.cc',
        clavis: KEY,
      },
    });
  });

  it('takes the room from the path and ignores a conflicting ?room=', () => {
    const r = parseJoinParams('from-path', '?room=other');
    expect(r.ok && r.params.roomId).toBe('from-path');
  });

  it('reports a missing or invalid room', () => {
    expect(parseJoinParams(null, '')).toEqual({ ok: false, reason: 'missing_room' });
    expect(parseJoinParams(null, '?room=')).toEqual({ ok: false, reason: 'missing_room' });
    expect(parseJoinParams(null, '?room=..%2F..%2Fetc')).toEqual({ ok: false, reason: 'invalid_room' });
    expect(parseJoinParams(null, '?room=login')).toEqual({ ok: false, reason: 'invalid_room' });
    expect(parseJoinParams(null, `?room=${'a'.repeat(65)}`)).toEqual({ ok: false, reason: 'invalid_room' });
  });

  it('drops hostile optional parameters instead of passing them on', () => {
    const r = parseJoinParams(
      null,
      `?room=demo&avatar=${encodeURIComponent('javascript:alert(1)')}&token=${encodeURIComponent('a b<script>')}&duration=999999999&audio=maybe&name=%00%07`,
    );
    expect(r).toEqual({ ok: true, params: { roomId: 'demo' } });
  });

  it('ignores a clavis that is not 32 bytes of base64url', () => {
    expect(parseClavis('#clavis=short')).toBeUndefined();
    expect(parseClavis(`#other=${KEY}`)).toBeUndefined();
    expect(parseClavis(`#clavis=${KEY}`)).toBe(KEY);
  });
});

describe('field sanitizers', () => {
  it('cuts a name at 64 code points and strips control characters', () => {
    expect(sanitizeName('  Al\u0000ice  ')).toBe('Alice');
    expect(Array.from(sanitizeName('\u{1F600}'.repeat(100)) ?? '')).toHaveLength(64);
    expect(sanitizeName('   ')).toBeUndefined();
  });
  it('accepts https and image data URLs only', () => {
    expect(sanitizeAvatar('http://example.com/a.png')).toBeUndefined();
    expect(sanitizeAvatar('https://user:pw@example.com/a.png')).toBeUndefined();
    expect(sanitizeAvatar('data:image/svg+xml;base64,AAAA')).toBeUndefined();
    expect(sanitizeAvatar('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
  });
  it('parses durations as seconds, MM:SS or HH:MM:SS within bounds', () => {
    expect(parseDuration('90')).toBe(90);
    expect(parseDuration('10:00')).toBe(600);
    expect(parseDuration('99:59:59')).toBe(359_999);
    expect(parseDuration('100:00:00')).toBeUndefined();
    expect(parseDuration('0')).toBeUndefined();
    expect(parseDuration('-5')).toBeUndefined();
    expect(parseDuration('a:b')).toBeUndefined();
  });
});

describe('stripTokenFromUrl', () => {
  it('removes only the token and keeps the other parameters and the fragment', () => {
    const replace = vi.fn();
    const loc = { pathname: '/join', search: '?room=demo&token=aa.bb&name=Al', hash: `#clavis=${KEY}` } as Location;
    const hist = { state: { x: 1 }, replaceState: replace } as unknown as History;
    expect(stripTokenFromUrl(loc, hist)).toBe(true);
    expect(replace).toHaveBeenCalledWith({ x: 1 }, '', `/join?room=demo&name=Al#clavis=${KEY}`);
  });
  it('does nothing without a token', () => {
    const replace = vi.fn();
    const loc = { pathname: '/join', search: '?room=demo', hash: '' } as Location;
    expect(stripTokenFromUrl(loc, { state: null, replaceState: replace } as unknown as History)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });
  it('drops the question mark when the token was the only parameter', () => {
    const replace = vi.fn();
    const loc = { pathname: '/join/demo', search: '?token=aa', hash: '' } as Location;
    stripTokenFromUrl(loc, { state: null, replaceState: replace } as unknown as History);
    expect(replace).toHaveBeenCalledWith(null, '', '/join/demo');
  });
});

describe('token memory', () => {
  it('is bound to its room, in memory only', () => {
    setJoinToken('a', 'aa.bb.cc');
    expect(getJoinToken('a')).toBe('aa.bb.cc');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(getJoinToken('b')).toBeUndefined();
    expect(getJoinToken('a')).toBeUndefined(); // asking for another room discarded it
  });
  it('clearJoinToken forgets it', () => {
    setJoinToken('a', 'x.y');
    clearJoinToken();
    expect(getJoinToken('a')).toBeUndefined();
  });
});
