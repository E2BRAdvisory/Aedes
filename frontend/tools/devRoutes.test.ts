// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { ASSET_PREFIXES, BACKEND_EXACT, BACKEND_PREFIXES, SPA_PAGES, classifyMiss, classifyRequest } from './devRoutes.mjs';
import { rewriteOriginHeader } from './devServer.mjs';

describe('classifyRequest', () => {
  it('sends every method other than GET/HEAD to the backend, even on page routes', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      expect(classifyRequest(method, '/login')).toBe('backend');
      expect(classifyRequest(method, '/newcall')).toBe('backend');
    }
  });

  it.each(BACKEND_PREFIXES)('sends GET %s and its sub-paths to the backend', (prefix) => {
    expect(classifyRequest('GET', prefix)).toBe('backend');
    expect(classifyRequest('GET', `${prefix}/x`)).toBe('backend');
    expect(classifyRequest('GET', prefix.toUpperCase())).toBe('backend'); // reserved segments are case-insensitive
  });

  it('keeps look-alike first segments out of the backend list', () => {
    expect(classifyRequest('GET', '/apiary')).toBe('static-or-page');
    expect(classifyRequest('GET', '/wsx')).toBe('static-or-page');
  });

  it('treats /join as backend only without a query (302 /) and without a room segment', () => {
    for (const exact of BACKEND_EXACT) expect(classifyRequest('GET', exact)).toBe('backend');
    expect(classifyRequest('GET', '/join', '')).toBe('backend');
    expect(classifyRequest('GET', '/join', '?')).toBe('backend');
    expect(classifyRequest('GET', '/join/demo-room')).toBe('static-or-page');
  });

  it('treats /join?room=... (the direct-join link) as a page, but still sends non-GET to the backend', () => {
    expect(classifyRequest('GET', '/join', '?room=abc')).toBe('static-or-page');
    expect(classifyRequest('HEAD', '/join', '?room=abc&name=x')).toBe('static-or-page');
    expect(classifyRequest('POST', '/join', '?room=abc')).toBe('backend');
    expect(classifyMiss('/join', '?room=abc')).toBe('spa');
    expect(classifyMiss('/join', '')).toBe('backend');
  });
});

describe('classifyMiss (after a static-file miss)', () => {
  it.each(SPA_PAGES)('serves the SPA shell for the page %s', (page) => {
    expect(classifyMiss(page)).toBe('spa');
  });

  it('serves the SPA shell for /join/<roomId>', () => {
    expect(classifyMiss('/join/demo-room')).toBe('spa');
    expect(classifyMiss('/join/demo-room/')).toBe('spa');
    expect(classifyMiss('/join/a/b')).toBe('backend');
  });

  it.each(ASSET_PREFIXES)('answers a missing file under %s with a local 404', (prefix) => {
    expect(classifyMiss(`${prefix}/nope`)).toBe('not-found');
  });

  it('answers a missing file with an extension with a local 404', () => {
    expect(classifyMiss('/favicon.svg')).toBe('not-found');
    expect(classifyMiss('/some/dir/file.png')).toBe('not-found');
  });

  it('hands everything else (room shortcut, unknown paths) to the backend', () => {
    expect(classifyMiss('/demo-room')).toBe('backend');
    expect(classifyMiss('/definitely/unknown')).toBe('backend');
  });
});

describe('rewriteOriginHeader', () => {
  const backend = 'http://127.0.0.1:3000';

  it('replaces Origin and the origin part of Referer, keeping path and query', () => {
    expect(rewriteOriginHeader(backend, 'Origin', 'http://localhost:5173')).toBe(backend);
    expect(rewriteOriginHeader(backend, 'referer', 'http://localhost:5173/join/x?a=1#frag')).toBe(`${backend}/join/x?a=1`);
    expect(rewriteOriginHeader(backend, 'Referer', 'not a url')).toBe(backend);
  });

  it('leaves every other header untouched', () => {
    expect(rewriteOriginHeader(backend, 'Accept', 'text/html')).toBe('text/html');
  });
});
