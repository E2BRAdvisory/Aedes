import { describe, expect, it } from 'vitest';

import { isSafeImageSrc } from './safeImage';

/**
 * The tables below mirror TestSafeURLImageSrc in backend/internal/protocol/validate_test.go, with the same expected
 * outcome per case. Declared exception: Go accepts public bracketed IPv6 literals, this twin refuses every one.
 */
const bytesToB64 = (bytes: number[]): string => btoa(String.fromCharCode(...bytes));
const codes = (text: string): number[] => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
const textB64 = (text: string): string => bytesToB64(codes(text));

const PNG_MAGIC = [0x89, ...codes('PNG\r\n\x1a\n')];
const tinyImage = (mime: 'png' | 'jpeg' | 'webp'): string => {
  const raw = mime === 'png' ? [...PNG_MAGIC, 1, 2, 3] : mime === 'jpeg' ? [0xff, 0xd8, 0xff, 0xe0, 1, 2] : [...codes('RIFF\x10\x00\x00\x00WEBPVP8 '), ...new Array<number>(20).fill(0)];
  return `data:image/${mime};base64,${bytesToB64(raw)}`;
};
const DATA_MAX = 48 << 10;
const pngBig = (total: number): string => {
  const prefix = 'data:image/png;base64,';
  const payload = Math.floor((total - prefix.length) / 4) * 4;
  return prefix + bytesToB64([...PNG_MAGIC, ...new Array<number>((payload / 4) * 3 - 8).fill(0)]);
};
const longPath = `https://example.com/${'a'.repeat(2048 - 'https://example.com/'.length)}`;

describe('isSafeImageSrc (twin of protocol.IsSafeImageSrc)', () => {
  it('fixtures are built like the Go ones', () => {
    expect(pngBig(DATA_MAX).length).toBeLessThanOrEqual(DATA_MAX);
    expect(pngBig(DATA_MAX).length).toBeGreaterThanOrEqual(DATA_MAX - 8);
    expect(longPath.length).toBe(2048);
  });

  it.each([
    'https://example.com/a.png',
    'https://example.com:8443/a.png?x=1&y=2#frag',
    'HTTPS://EXAMPLE.COM/a.png',
    'https://www.gravatar.com/avatar/00000000000000000000000000000000?d=identicon',
    'https://8.8.8.8/a.png',
    longPath,
    tinyImage('png'),
    tinyImage('jpeg'),
    tinyImage('webp'),
    pngBig(DATA_MAX),
  ])('accepts %.60s', (src) => {
    expect(isSafeImageSrc(src)).toBe(true);
  });

  it('refuses public IPv6 literals (declared exception: Go accepts https://[2606:4700:4700::1111]/a.png)', () => {
    expect(isSafeImageSrc('https://[2606:4700:4700::1111]/a.png')).toBe(false);
  });

  const svg = `data:image/svg+xml;base64,${textB64('<svg onload="alert(1)"/>')}`;
  const invalid: Record<string, string> = {
    empty: '',
    http: 'http://example.com/a.png',
    javascript: 'javascript:alert(1)',
    'svg data': svg,
    'svg utf8 data': 'data:image/svg+xml;utf8,<svg/>',
    'svg declared as png': `data:image/png;base64,${textB64('<svg onload="alert(1)"/>')}`,
    'html data': 'data:text/html;base64,PGgxPg==',
    'gif data': 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    'uppercase mime': tinyImage('png').replace('image/png', 'image/PNG'),
    'no base64 marker': 'data:image/png,abcd',
    'png wrong magic': `data:image/png;base64,${textB64('not a png at all, really')}`,
    'jpeg with png magic': `data:image/jpeg;base64,${bytesToB64([...PNG_MAGIC, 1, 2, 3])}`,
    'webp short': `data:image/webp;base64,${textB64('RIFF')}`,
    'bad base64': 'data:image/png;base64,!!!!',
    'empty payload': 'data:image/png;base64,',
    'data too big': pngBig(DATA_MAX + 8),
    'whitespace in data': 'data:image/png;base64,iVBORw0K GgoAAAAA',
    'newline in data': 'data:image/png;base64,iVBORw0K\nGgoAAAAA',
    'data prefix only': 'data:',
    'base64 length not a multiple of 4': `${tinyImage('png')}A`,
    'base64 padding in the middle': 'data:image/png;base64,iVBO=Rw0K',
    'base64 url alphabet': 'data:image/png;base64,iVBORw0K-_oAAAAA',
    file: 'file:///etc/passwd',
    ftp: 'ftp://example.com/a.png',
    relative: '/a.png',
    'scheme relative': '//example.com/a.png',
    'no host': 'https:///a.png',
    'empty host': 'https://',
    userinfo: 'https://user:pw@example.com/a.png',
    'userinfo at': 'https://example.com@evil.com/a.png',
    backslash: 'https://example.com\\@evil.com/a.png',
    space: 'https://example.com/a b.png',
    newline: 'https://example.com/a.png\n',
    control: 'https://example.com/\x00',
    'non-ascii': 'https://example.com/café.png',
    'too long': `${longPath}a`,
    'loopback v4': 'https://127.0.0.1/a.png',
    'loopback name': 'https://localhost/a.png',
    'loopback subdomain': 'https://foo.localhost/a.png',
    'loopback v6': 'https://[::1]/a.png',
    'mapped loopback': 'https://[::ffff:127.0.0.1]/a.png',
    'private v4': 'https://10.0.0.1/a.png',
    'private 192.168': 'https://192.168.1.1/a.png',
    metadata: 'https://169.254.169.254/a.png',
    'decimal loopback': 'https://2130706433/a.png',
    'hex zero': 'https://0x/a.png',
    'short loopback': 'https://127.1/a.png',
    'site-local v6': 'https://[fec0::1]/a.png',
    'unique-local v6': 'https://[fd00::1]/a.png',
    opaque: 'https:example.com',
    'unclosed ipv6': 'https://[::1/a.png',
    'leading space': ' https://example.com/a.png',
    'embedded data in url': 'https://example.com/a.png data:image/png;base64,AAAA',
  };
  it.each(Object.entries(invalid))('refuses: %s', (_name, src) => {
    expect(isSafeImageSrc(src)).toBe(false);
  });
});
