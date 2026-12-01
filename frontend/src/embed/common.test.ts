import { describe, expect, it } from 'vitest';

import { buildJoinUrl, cleanText, framedParent, isValidRoomId, parseDomain, parseHttpUrl, parseHttpsUrl, pickJoinOptions, toBoolean } from './common';

const BEL = String.fromCharCode(7);
const NUL = String.fromCharCode(0);
const LS = String.fromCharCode(0x2028);

describe('parseDomain', () => {
  it.each([
    ['meet.example.org', 'https://meet.example.org'],
    ['  meet.example.org:8443 ', 'https://meet.example.org:8443'],
    ['https://meet.example.org/', 'https://meet.example.org'],
    ['https://meet.example.org/some/path?x=1', 'https://meet.example.org'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://127.0.0.1:3000', 'http://127.0.0.1:3000'],
    ['http://aedes.localhost', 'http://aedes.localhost'],
    ['localhost:3000', 'https://localhost:3000'],
  ])('%s -> %s', (input, origin) => {
    expect(parseDomain(input)).toBe(origin);
  });

  it('keeps only the origin: a #clavis pasted into the domain never reaches the frame URL', () => {
    expect(parseDomain('https://meet.example.org/#clavis=abc')).toBe('https://meet.example.org');
    expect(parseDomain('meet.example.org#clavis=abc')).toBe('https://meet.example.org');
  });

  it.each([
    'http://meet.example.org', // plain http only for loopback
    'javascript:alert(1)',
    'data:text/html,x',
    'ftp://meet.example.org',
    'https://user:pw@meet.example.org',
    'https://',
    '',
    '   ',
    'meet example.org',
    'https://meet.example.org\\@evil.example',
    'a'.repeat(400),
  ])('rejects %j', (input) => {
    expect(parseDomain(input)).toBeNull();
  });

  it('rejects anything that is not a string', () => {
    for (const v of [undefined, null, 3, {}, ['a.example']]) expect(parseDomain(v)).toBeNull();
  });
});

describe('isValidRoomId', () => {
  it('follows the server grammar: charset, length, no "..", not reserved', () => {
    expect(isValidRoomId('standup')).toBe(true);
    expect(isValidRoomId('a.b_c-9')).toBe(true);
    expect(isValidRoomId('a..b')).toBe(false);
    expect(isValidRoomId('-start')).toBe(false);
    expect(isValidRoomId('has space')).toBe(false);
    expect(isValidRoomId('a'.repeat(65))).toBe(false);
    expect(isValidRoomId('API')).toBe(false);
    expect(isValidRoomId('widget')).toBe(false);
    expect(isValidRoomId('')).toBe(false);
    expect(isValidRoomId(7)).toBe(false);
  });
});

describe('url helpers', () => {
  it('parseHttpUrl: http(s) without credentials, bounded length', () => {
    expect(parseHttpUrl('https://a.example/x?y=1#z')?.href).toBe('https://a.example/x?y=1#z');
    expect(parseHttpUrl('http://a.example')?.protocol).toBe('http:');
    expect(parseHttpUrl('javascript:alert(1)')).toBeNull();
    expect(parseHttpUrl('//a.example')).toBeNull();
    expect(parseHttpUrl('https://u:p@a.example')).toBeNull();
    expect(parseHttpUrl('https://a.example/' + 'x'.repeat(2100))).toBeNull();
    expect(parseHttpUrl(undefined)).toBeNull();
  });

  it('parseHttpsUrl refuses plain http', () => {
    expect(parseHttpsUrl('https://a.example/i.png')).toBe('https://a.example/i.png');
    expect(parseHttpsUrl('http://a.example/i.png')).toBeNull();
  });

  it('cleanText strips control characters, trims and cuts in code points', () => {
    expect(cleanText('  Ada' + NUL + BEL + ' Lovelace ' + LS, 50)).toBe('Ada Lovelace');
    expect(cleanText('x'.repeat(10), 4)).toBe('xxxx');
    const smile = String.fromCodePoint(0x1f600);
    expect(cleanText(smile.repeat(5), 2)).toBe(smile.repeat(2));
    expect(cleanText('   ', 5)).toBeUndefined();
    expect(cleanText(4, 5)).toBeUndefined();
  });

  it('toBoolean reads the usual spellings and nothing else', () => {
    expect(['true', '1', 'YES', 'on', true].map(toBoolean)).toEqual([true, true, true, true, true]);
    expect(['false', '0', 'no', 'OFF', false].map(toBoolean)).toEqual([false, false, false, false, false]);
    expect(toBoolean('maybe')).toBeUndefined();
    expect(toBoolean(1)).toBeUndefined();
  });
});

describe('join options', () => {
  it('keeps valid values and drops the invalid ones (a typo never breaks the embed)', () => {
    const picked = pickJoinOptions({
      name: ' Ada ' + BEL,
      avatar: 'https://a.example/me.png',
      audio: 'false',
      video: true,
      screen: 'nope',
      chat: '1',
      hide: 'yes',
      notify: 'off',
      duration: '01:30:00',
      token: 'abc.def-ghi_1',
    });
    expect(picked).toEqual({ name: 'Ada', avatar: 'https://a.example/me.png', audio: false, video: true, chat: true, hide: true, notify: false, duration: '01:30:00', token: 'abc.def-ghi_1' });
  });

  it.each([
    ['avatar', 'http://a.example/me.png'],
    ['avatar', 'data:text/html;base64,AAAA'],
    ['avatar', 'https://u:p@a.example/me.png'],
    ['duration', '0'],
    ['duration', '99:99:99:99'],
    ['duration', 'abc'],
    ['duration', 400_000],
    ['token', 'a b'],
    ['token', 'x'.repeat(5000)],
  ])('drops an invalid %s: %j', (key, value) => {
    expect(pickJoinOptions({ [key]: value })).toEqual({});
  });

  it('accepts a numeric duration in seconds', () => {
    expect(pickJoinOptions({ duration: 600 })).toEqual({ duration: '600' });
  });

  it('buildJoinUrl puts the room in the path and encodes every value (no raw "#", "&" or spaces)', () => {
    const url = buildJoinUrl('https://m.example', 'standup', { name: 'Ada & Co #1', audio: false });
    expect(url).toBe('https://m.example/join/standup?name=Ada+%26+Co+%231&audio=false');
    expect(url).not.toContain('#');
    expect(buildJoinUrl('https://m.example', 'a', {})).toBe('https://m.example/join/a');
    expect(buildJoinUrl('', 'a', {}, { aedes_widget: '1' })).toBe('/join/a?aedes_widget=1');
  });
});

describe('framedParent', () => {
  it('is null for a top-level window and for a parent the browser hides', () => {
    const top = {} as Window & { parent: unknown };
    top.parent = top;
    expect(framedParent(top)).toBeNull();
    const framed = { parent: {} } as unknown as Window;
    expect(framedParent(framed)).toBe((framed as unknown as { parent: Window }).parent);
    const hostile = {} as Window;
    Object.defineProperty(hostile, 'parent', {
      get() {
        throw new Error('cross-origin');
      },
    });
    expect(framedParent(hostile)).toBeNull();
  });
});
