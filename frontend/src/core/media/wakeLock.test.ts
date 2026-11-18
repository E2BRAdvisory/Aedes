import { describe, expect, it, vi } from 'vitest';

import { WakeLockController, type WakeLockOptions } from './wakeLock';

function setup(opts: { api?: boolean; reject?: boolean; defer?: boolean } = {}) {
  let resolveRequest: (() => void) | null = null;
  const sentinels: { released: boolean; release: ReturnType<typeof vi.fn> }[] = [];
  const request = vi.fn(() => {
    if (opts.reject) return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    const s = {
      released: false,
      release: vi.fn(() => {
        s.released = true;
        return Promise.resolve();
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    sentinels.push(s);
    if (opts.defer) return new Promise((res) => { resolveRequest = () => { res(s); }; });
    return Promise.resolve(s);
  });
  const handlers = new Set<() => void>();
  const doc = {
    visibilityState: 'visible',
    addEventListener: (_t: string, h: () => void) => handlers.add(h),
    removeEventListener: (_t: string, h: () => void) => handlers.delete(h),
  };
  const nav = (opts.api === false ? {} : { wakeLock: { request } }) as NonNullable<WakeLockOptions['nav']>;
  const ctl = new WakeLockController({ nav, doc });
  const setVisibility = async (v: string) => {
    doc.visibilityState = v;
    for (const h of [...handlers]) h();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { ctl, request, sentinels, handlers, setVisibility, resolve: () => resolveRequest?.() };
}

describe('WakeLockController', () => {
  it('is unsupported without the API', async () => {
    const { ctl } = setup({ api: false });
    await ctl.setManual(true);
    expect(ctl.getState()).toBe('unsupported');
  });

  it('acquires once (idempotent) and releases on stop', async () => {
    const { ctl, request, sentinels, handlers } = setup();
    await ctl.setManual(true);
    await ctl.setManual(true);
    await ctl.setAuto(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(ctl.getState()).toBe('active');
    await ctl.setManual(false);
    expect(ctl.getState()).toBe('active');
    await ctl.setAuto(false);
    expect(ctl.getState()).toBe('off');
    expect(sentinels[0]?.release).toHaveBeenCalled();
    expect(handlers.size).toBe(0);
  });

  it('releases when hidden and re-acquires when visible again', async () => {
    const { ctl, request, sentinels, setVisibility } = setup();
    await ctl.setManual(true);
    await setVisibility('hidden');
    expect(sentinels[0]?.release).toHaveBeenCalled();
    expect(ctl.getState()).toBe('pending');
    await setVisibility('visible');
    expect(request).toHaveBeenCalledTimes(2);
    expect(ctl.getState()).toBe('active');
  });

  it('reports a rejected request without throwing', async () => {
    const { ctl } = setup({ reject: true });
    await ctl.setManual(true);
    expect(ctl.getState()).toBe('denied');
  });

  it('dispose removes the listener and releases', async () => {
    const { ctl, sentinels, handlers } = setup();
    await ctl.setAuto(true);
    ctl.dispose();
    expect(handlers.size).toBe(0);
    expect(sentinels[0]?.released).toBe(true);
    await ctl.setManual(true);
    expect(ctl.getState()).toBe('off');
  });

  it('dispose while the request is pending releases the late sentinel and stays off', async () => {
    const { ctl, sentinels, resolve } = setup({ defer: true });
    const p = ctl.setManual(true);
    ctl.dispose();
    resolve();
    await p;
    await Promise.resolve();
    expect(ctl.getState()).toBe('off');
    expect(sentinels[0]?.released).toBe(true);
  });
});
