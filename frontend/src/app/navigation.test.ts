import { describe, expect, it } from 'vitest';

import { APP_ROUTES, isInternalPath, matchRoute, navigate } from './navigation';

describe('matchRoute', () => {
  it.each([
    ['/', { name: 'landing' }],
    ['/newcall', { name: 'newcall' }],
    ['/join', { name: 'join', roomId: null }],
    ['/join/', { name: 'join', roomId: null }],
    ['/join/demo-room', { name: 'join', roomId: 'demo-room' }],
    ['/join/demo-room/', { name: 'join', roomId: 'demo-room' }],
    ['/login', { name: 'login' }],
    ['/logged', { name: 'logged' }],
    ['/privacy', { name: 'privacy' }],
    ['/about', { name: 'about' }],
    ['/activeRooms', { name: 'pending', path: '/activeRooms' }],
    ['/customizeRoom', { name: 'pending', path: '/customizeRoom' }],
    ['/icetest', { name: 'pending', path: '/icetest' }],
    ['/widget', { name: 'pending', path: '/widget' }],
    ['/maker', { name: 'pending', path: '/maker' }],
  ])('%s', (path, expected) => {
    expect(matchRoute(path)).toEqual(expected);
  });

  it.each([
    '/nope',
    '/NewCall',
    '/newcall/x',
    '/join/a/b',
    '/join/..',
    '/join/a..b',
    '/join/login',
    '/join/%2e%2e%2fetc',
    '/join/a%2Fb',
    '/join/%E0%A4%A',
    '/join/' + 'a'.repeat(65),
    '//evil.test',
    '/join//x',
    '/.hidden',
    '/a\\b',
    '/join/a%00b',
    '/assets/app.js',
    '/demo',
  ])('renders NotFound for %s', (path) => {
    expect(matchRoute(path)).toEqual({ name: 'notFound' });
  });
});

describe('APP_ROUTES', () => {
  it('every listed route is known to matchRoute (none falls into NotFound)', () => {
    for (const path of APP_ROUTES) expect(matchRoute(path).name, path).not.toBe('notFound');
  });
});

describe('navigate', () => {
  it('refuses anything that is not a same-origin path (no open redirect)', () => {
    for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)', 'newcall', '/a\nb', '']) {
      expect(isInternalPath(bad)).toBe(false);
      const before = window.location.href;
      expect(navigate(bad)).toBe(false);
      expect(window.location.href).toBe(before);
    }
  });
  it('pushes an internal path with its fragment', () => {
    expect(navigate('/join/demo#clavis=abc')).toBe(true);
    expect(window.location.pathname).toBe('/join/demo');
    expect(window.location.hash).toBe('#clavis=abc');
    navigate('/');
  });
});
