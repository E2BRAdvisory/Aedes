import { describe, expect, it } from 'vitest';

import { resolveWorkerUrl, supportsInsertableStreams, VBG_WORKER_KEY } from './browser';

const fetchOf = (body: unknown, ok = true): typeof fetch => (() => Promise.resolve({ ok, json: () => Promise.resolve(body) })) as unknown as typeof fetch;

describe('resolveWorkerUrl', () => {
  it('returns the hashed worker path from the manifest', async () => {
    const url = '/assets/workers/core/media/vbg/vbg.worker-ABC123.js';
    expect(await resolveWorkerUrl(fetchOf({ version: 1, entries: { [VBG_WORKER_KEY]: { js: url } } }))).toBe(url);
  });
  it.each([
    ['manifest unavailable', { ok: false, body: {} }],
    ['entry missing', { ok: true, body: { entries: {} } }],
    ['absolute URL', { ok: true, body: { entries: { [VBG_WORKER_KEY]: { js: 'https://evil.example/w.js' } } } }],
    ['protocol-relative', { ok: true, body: { entries: { [VBG_WORKER_KEY]: { js: '//evil.example/w.js' } } } }],
    ['not a script', { ok: true, body: { entries: { [VBG_WORKER_KEY]: { js: '/assets/x.html' } } } }],
    ['garbage', { ok: true, body: 'nope' }],
  ])('rejects: %s', async (_n, c) => {
    await expect(resolveWorkerUrl(fetchOf(c.body, c.ok))).rejects.toThrow();
  });
});

describe('supportsInsertableStreams', () => {
  it('needs processor, generator, Worker, OffscreenCanvas and VideoFrame', () => {
    const full = { MediaStreamTrackProcessor() { /* stub */ }, MediaStreamTrackGenerator() { /* stub */ }, Worker() { /* stub */ }, OffscreenCanvas() { /* stub */ }, VideoFrame() { /* stub */ } };
    expect(supportsInsertableStreams(full as unknown as typeof globalThis)).toBe(true);
    for (const k of Object.keys(full)) {
      const partial = Object.fromEntries(Object.entries(full).filter(([name]) => name !== k));
      expect(supportsInsertableStreams(partial as unknown as typeof globalThis), k).toBe(false);
    }
  });
});
