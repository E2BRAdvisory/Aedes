import { describe, expect, it } from 'vitest';

import { isSafeAssetUrl, parseCommand, parseEvent } from './messages';

const init = {
  type: 'init',
  modelUrl: '/vbg/selfie_segmenter.tflite',
  wasmBase: '/vbg/wasm',
  mode: 'blur',
  fps: 15,
  maxHeight: 720,
  blurPx: 12,
  image: null,
  readable: {},
  writable: {},
};

describe('worker commands', () => {
  it('accepts a well-formed init, config and stop', () => {
    expect(parseCommand(init)?.type).toBe('init');
    expect(parseCommand({ type: 'config', mode: 'blur', image: null })).toEqual({ type: 'config', mode: 'blur', image: null });
    expect(parseCommand({ type: 'stop' })).toEqual({ type: 'stop' });
  });

  it.each([
    ['not an object', 'init'],
    ['array', []],
    ['null', null],
    ['unknown type', { type: 'eval', code: 'x' }],
    ['absolute URL model', { ...init, modelUrl: 'https://evil.example/m.tflite' }],
    ['protocol-relative model', { ...init, modelUrl: '//evil.example/m.tflite' }],
    ['traversal', { ...init, wasmBase: '/vbg/../secret' }],
    ['data URL', { ...init, modelUrl: 'data:text/plain,x' }],
    ['bad mode', { ...init, mode: 'video' }],
    ['fps too high', { ...init, fps: 60 }],
    ['fps NaN', { ...init, fps: Number.NaN }],
    ['height huge', { ...init, maxHeight: 99999 }],
    ['no readable', { ...init, readable: undefined }],
    ['null writable', { ...init, writable: null }],
    ['image mode without image', { ...init, mode: 'image', image: null }],
    ['config image without image', { type: 'config', mode: 'image', image: null }],
    ['config bad mode', { type: 'config', mode: 'off', image: null }],
  ])('rejects %s', (_name, data) => {
    expect(parseCommand(data)).toBeNull();
  });

  it('isSafeAssetUrl only takes same-origin paths', () => {
    expect(isSafeAssetUrl('/vbg/wasm')).toBe(true);
    for (const bad of ['vbg/wasm', '//x', 'http://x/', '/a b', '/a?x=1', '/a#b', '/../a', 5, null, '/' + 'a'.repeat(300)]) expect(isSafeAssetUrl(bad)).toBe(false);
  });
});

describe('worker events', () => {
  it('accepts the closed set', () => {
    expect(parseEvent({ type: 'ready' })).toEqual({ type: 'ready' });
    expect(parseEvent({ type: 'error', code: 'gpu' })).toEqual({ type: 'error', code: 'gpu' });
    expect(parseEvent({ type: 'stats', processed: 3, dropped: 1 })).toEqual({ type: 'stats', processed: 3, dropped: 1 });
  });
  it.each([
    [null],
    ['ready'],
    [{ type: 'error', code: 'oops' }],
    [{ type: 'error' }],
    [{ type: 'stats', processed: -1, dropped: 0 }],
    [{ type: 'stats', processed: 1.5, dropped: 0 }],
    [{ type: 'frame', data: new Uint8Array(4) }],
  ])('rejects %j', (data) => {
    expect(parseEvent(data)).toBeNull();
  });
});
