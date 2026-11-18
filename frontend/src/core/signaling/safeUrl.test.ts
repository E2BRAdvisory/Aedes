import { describe, expect, it } from 'vitest';

import { isRelativeUrl, isSafeHttpsUrl, isSafeImageSrc, isSafeMediaUrl } from './safeUrl';

// The tables are those of TestSafeURLMediaURL in backend/internal/protocol/validate_test.go.
const VALID = [
  'https://example.com/v.mp4',
  'http://example.com/v.mp4',
  'HTTP://Example.COM/v.mp4',
  'https://example.com:8080/v?x=1#t=3',
  'https://youtu.be/dQw4w9WgXcQ',
  'https://example.com./v.mp4',
  'https://10.example.com/v.mp4',
  'https://8.8.8.8/v.mp4',
  'https://172.32.0.1/v.mp4',
  'https://172.15.255.255/v.mp4',
  'https://100.63.255.255/v.mp4',
  'https://100.128.0.1/v.mp4',
  'https://[2606:4700:4700::1111]/v.mp4',
  'https://xn--bcher-kva.example/v.mp4',
  'https://localhost.example.com/v.mp4',
  'https://notlocalhost/v.mp4',
];
const INVALID = [
  '',
  'example.com/v.mp4',
  '//example.com/v.mp4',
  '/v.mp4',
  'ftp://example.com/v.mp4',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'data:text/html,x',
  'ws://example.com/',
  'https:///v.mp4',
  'http://',
  'https://:80/',
  'http:example.com',
  'http://localhost/v.mp4',
  'http://LOCALHOST:3000/',
  'http://localhost./v.mp4',
  'http://foo.localhost/v.mp4',
  'http://a.b.localhost./v.mp4',
  'http://127.0.0.1/',
  'http://127.255.255.254/',
  'http://0.0.0.0/',
  'http://0.1.2.3/',
  'http://10.0.0.1/',
  'http://10.255.255.255/',
  'http://172.16.0.1/',
  'http://172.31.255.255/',
  'http://192.168.0.1/',
  'http://169.254.169.254/latest/meta-data',
  'http://100.64.0.1/',
  'http://100.127.255.255/',
  'http://192.0.0.8/',
  'http://192.0.2.1/',
  'http://198.18.0.1/',
  'http://203.0.113.9/',
  'http://224.0.0.1/',
  'http://240.0.0.1/',
  'http://255.255.255.255/',
  'http://[::1]/',
  'http://[::]/',
  'http://[::ffff:127.0.0.1]/',
  'http://[::ffff:7f00:1]/',
  'http://[::ffff:10.0.0.1]/',
  'http://[::ffff:169.254.169.254]/',
  'http://[::ffff:8.8.8.8]/',
  'http://0x/',
  'http://0X/',
  'http://0x.0x/',
  'http://0x.0x.0x.0x/',
  'http://0X.0X.0X.0X/',
  'http://0x0/',
  'http://0/',
  'http://00/',
  'http://example.com.0x/',
  'http://example.0X/',
  'http://1abc/',
  'http://a.1abc/',
  'http://[fec0::1]/',
  'http://[febf::1]/x',
  'http://[fec0::]/',
  'http://[::ffff:0:7f00:1]/',
  'http://[::ffff:0:0:0]/',
  'http://[2001:2::1]/',
  'http://[3fff::1]/',
  'http://[3fff:fff:ffff::1]/',
  'http://[5f00::1]/',
  'http://[fe80::1]/',
  'http://[fe80::1%25eth0]/',
  'http://[2606:4700::1111%25eth0]/',
  'http://[fc00::1]/',
  'http://[fd12:3456::1]/',
  'http://[ff02::1]/',
  'http://[64:ff9b::7f00:1]/',
  'http://[2002:7f00:1::]/',
  'http://[2001:db8::1]/',
  'http://[::127.0.0.1]/',
  'http://[::1.2.3.4]/',
  'http://2130706433/',
  'http://0x7f000001/',
  'http://0x7f.0.0.1/',
  'http://127.1/',
  'http://127.0.1/',
  'http://017700000001/',
  'http://0177.0.0.1/',
  'http://1.2.3/',
  'http://example.com.0x7f/',
  'http://08.8.8.8/',
  'http://user@example.com/',
  'http://user:pw@example.com/',
  'http://example.com@127.0.0.1/',
  'http://example.com\\\\@127.0.0.1/',
  'http://exa mple.com/',
  'http://example.com/a b',
  'http://example.com/\n',
  'http://example.com/caf\u00e9',
  'http://[::1',
  'http://::1/',
  'https://example.com/' + 'a'.repeat(2048),
];

describe('isSafeMediaUrl (IsSafeMediaURL)', () => {
  it.each(VALID)('accepts %s', (s) => {
    expect(isSafeMediaUrl(s)).toBe(true);
  });
  it.each(INVALID)('refuses %s', (s) => {
    expect(isSafeMediaUrl(s)).toBe(false);
  });
});

describe('isSafeHttpsUrl, isRelativeUrl, isSafeImageSrc', () => {
  it('https only', () => {
    expect(isSafeHttpsUrl('https://media.example.com/a.gif')).toBe(true);
    expect(isSafeHttpsUrl('http://media.example.com/a.gif')).toBe(false);
    expect(isSafeHttpsUrl('https://localhost/a.gif')).toBe(false);
  });
  it('relative URLs', () => {
    for (const ok of ['/login', '/login?next=/join/x', '/a/b#c']) expect(isRelativeUrl(ok)).toBe(true);
    for (const bad of ['', 'login', '//evil.example', '/\\evil', 'https://x/', '/a b', '/caf\u00e9', '/' + 'a'.repeat(2048)]) expect(isRelativeUrl(bad)).toBe(false);
  });
  it('avatars: safe https or raster data URL with the right magic number', () => {
    expect(isSafeImageSrc('https://example.com/a.png')).toBe(true);
    expect(isSafeImageSrc('https://localhost/a.png')).toBe(false);
    const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0));
    expect(isSafeImageSrc('data:image/png;base64,' + png)).toBe(true);
    expect(isSafeImageSrc('data:image/jpeg;base64,' + png)).toBe(false);
    expect(isSafeImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isSafeImageSrc('data:image/png;base64,!!!')).toBe(false);
    // non-canonical base64: no padding, wrong length, URL-safe alphabet, stray trailing bits
    expect(isSafeImageSrc('data:image/png;base64,' + png.replace(/=+$/, ''))).toBe(png.endsWith('=') ? false : true);
    expect(isSafeImageSrc('data:image/png;base64,' + png + 'A')).toBe(false);
    expect(isSafeImageSrc('data:image/png;base64,' + png.replace(/\+/g, '-'))).toBe(png.includes('+') ? false : true);
    expect(isSafeImageSrc('data:image/png;base64,iVBORw0KGgp=')).toBe(false);
  });
});
