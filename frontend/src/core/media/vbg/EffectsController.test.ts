import { describe, expect, it } from 'vitest';

import { EffectsController, type EffectsDeps } from './EffectsController';
import type { AddResult, ImageSummary } from './imageStore';
import type { VbgImage, VbgMode } from './VbgPipeline';

const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const CUSTOM = 'custom:00000000-0000-4000-8000-000000000001';

function setup(over: Partial<EffectsDeps> = {}) {
  const calls: { mode: VbgMode; image: VbgImage | null }[] = [];
  const closed: unknown[] = [];
  const notices: { level: string; code: string; message: string }[] = [];
  const persisted: [VbgMode, string | null][] = [];
  const images: ImageSummary[] = [];
  let disposed = 0;
  const deps: EffectsDeps = {
    pipeline: { setConfig: (mode, image) => calls.push({ mode, image }), reportQualityLimitation: () => undefined, dispose: () => { disposed++; } },
    store: {
      add: () => Promise.resolve<AddResult>({ ok: true, id: CUSTOM, name: 'room.png' }),
      list: () => Promise.resolve([...images]),
      load: () => Promise.resolve({ bitmap: { tag: 'custom' }, width: 10, height: 10 }),
      remove: () => Promise.resolve(),
    },
    renderPreset: (id) => Promise.resolve({ bitmap: { tag: id }, width: 1280, height: 720 }),
    closeBitmap: (b) => closed.push(b),
    notify: (level, code, message) => notices.push({ level, code, message }),
    persist: (mode, id) => persisted.push([mode, id]),
    ...over,
  };
  const c = new EffectsController(deps);
  return { c, calls, closed, notices, persisted, images, disposed: () => disposed };
}

describe('EffectsController', () => {
  it('lists the presets', () => {
    expect(setup().c.listPresets()).toContain('preset:slate');
  });

  it('selects blur and off and persists them', async () => {
    const s = setup();
    await s.c.setVirtualBackground('blur');
    expect(s.calls.at(-1)).toEqual({ mode: 'blur', image: null });
    expect(s.c.getState()).toMatchObject({ mode: 'blur', imageId: null });
    await s.c.setVirtualBackground('off');
    expect(s.persisted).toEqual([['blur', null], ['off', null]]);
  });

  it('resolves a preset and a custom id to a bitmap for the pipeline', async () => {
    const s = setup();
    await s.c.setVirtualBackground('image', 'preset:ochre');
    expect(s.calls.at(-1)?.image?.bitmap).toEqual({ tag: 'preset:ochre' });
    await s.c.setVirtualBackground('image', CUSTOM);
    expect(s.calls.at(-1)?.image?.bitmap).toEqual({ tag: 'custom' });
    expect(s.c.getState()).toMatchObject({ mode: 'image', imageId: CUSTOM, busy: false });
    expect(s.persisted.at(-1)).toEqual(['image', CUSTOM]);
  });

  it.each([['https://evil.example/x.png'], ['/vbg/x'], [null], [undefined], ['preset:../x']])('rejects the asset id %j: back to off with a notice, nothing loaded', async (id) => {
    let loaded = 0;
    const s = setup({ renderPreset: () => { loaded++; return Promise.resolve(null); } });
    await s.c.setVirtualBackground('image', id);
    expect(loaded).toBe(0);
    expect(s.calls.at(-1)).toEqual({ mode: 'off', image: null });
    expect(s.notices.map((n) => n.code)).toEqual(['media.vbg_image_missing']);
    expect(s.c.getState().mode).toBe('off');
  });

  it('an image that cannot be loaded (missing, corrupt, throwing) falls back to off', async () => {
    const s = setup({ store: { add: () => Promise.reject(new Error('x')), list: () => Promise.resolve([]), load: () => Promise.reject(new Error('idb')), remove: () => Promise.resolve() } });
    await s.c.setVirtualBackground('image', CUSTOM);
    expect(s.calls.at(-1)).toEqual({ mode: 'off', image: null });
    expect(s.notices[0]?.code).toBe('media.vbg_image_missing');
    const s2 = setup({ renderPreset: () => Promise.resolve(null) });
    await s2.c.setVirtualBackground('image', 'preset:slate');
    expect(s2.c.getState().mode).toBe('off');
  });

  it('the last request wins: a slower older image is closed, never installed', async () => {
    let resolveOld: (v: VbgImage) => void = () => undefined;
    let n = 0;
    const s = setup({ renderPreset: (id) => (n++ === 0 ? new Promise<VbgImage>((r) => { resolveOld = r; }) : Promise.resolve({ bitmap: { tag: id }, width: 1, height: 1 })) });
    const first = s.c.setVirtualBackground('image', 'preset:slate');
    await s.c.setVirtualBackground('image', 'preset:ochre');
    const stale = { bitmap: { tag: 'stale' }, width: 1, height: 1 };
    resolveOld(stale);
    await first;
    expect(s.closed).toEqual([stale.bitmap]);
    expect(s.calls.map((c) => c.image?.bitmap)).toEqual([{ tag: 'preset:ochre' }]);
    expect(s.c.getState().imageId).toBe('preset:ochre');
    // and a blur request supersedes a pending image too
    let resolveLate: (v: VbgImage) => void = () => undefined;
    const s2 = setup({ renderPreset: () => new Promise<VbgImage>((r) => { resolveLate = r; }) });
    const p = s2.c.setVirtualBackground('image', 'preset:slate');
    await s2.c.setVirtualBackground('blur');
    resolveLate(stale);
    await p;
    expect(s2.closed).toEqual([stale.bitmap]);
    expect(s2.c.getState().mode).toBe('blur');
  });

  it('a pipeline revert turns the selection off, saves it and warns (cpu, unsupported, others)', async () => {
    const s = setup();
    await s.c.setVirtualBackground('blur');
    s.c.onRevert('cpu');
    expect(s.c.getState()).toMatchObject({ mode: 'off', imageId: null });
    expect(s.persisted.at(-1)).toEqual(['off', null]);
    s.c.onRevert('unsupported');
    s.c.onRevert('gpu');
    expect(s.notices.map((n) => [n.level, n.code])).toEqual([['warn', 'media.vbg_cpu'], ['warn', 'media.vbg_unsupported'], ['warn', 'media.vbg_failed']]);
    expect(s.notices.every((n) => n.message.length > 0)).toBe(true);
  });

  it('a revert while an image is loading cancels it', async () => {
    let resolve: (v: VbgImage) => void = () => undefined;
    const s = setup({ renderPreset: () => new Promise<VbgImage>((r) => { resolve = r; }) });
    const p = s.c.setVirtualBackground('image', 'preset:slate');
    s.c.onRevert('model');
    const late = { bitmap: {}, width: 1, height: 1 };
    resolve(late);
    await p;
    expect(s.closed).toEqual([late.bitmap]);
    expect(s.calls).toEqual([]);
    expect(s.c.getState().busy).toBe(false);
  });

  it('saves a custom image (does not select it) and refreshes the list; refusals become notices', async () => {
    const s = setup();
    s.images.push({ id: CUSTOM, name: 'room.png' });
    const r = await s.c.saveCustomImage({ size: 1, slice: () => ({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
    expect(r.ok).toBe(true);
    expect(s.c.getState().images).toEqual([{ id: CUSTOM, name: 'room.png' }]);
    expect(s.c.getState()).toMatchObject({ mode: 'off', busy: false });

    for (const [code, notice] of [['type', 'media.vbg_image_invalid'], ['too_large', 'media.vbg_image_invalid'], ['quota', 'media.vbg_image_quota'], ['limit', 'media.vbg_image_quota'], ['storage', 'media.vbg_image_storage']] as const) {
      const t = setup({ store: { add: () => Promise.resolve<AddResult>({ ok: false, code }), list: () => Promise.resolve([]), load: () => Promise.resolve(null), remove: () => Promise.resolve() } });
      await t.c.saveCustomImage({ size: 1, slice: () => ({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }), arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
      expect(t.notices.map((n) => n.code)).toEqual([notice]);
      expect(t.c.getState().busy).toBe(false);
    }
  });

  it('deleting the selected custom image switches the effect off', async () => {
    const removed: string[] = [];
    const s = setup({ store: { add: () => Promise.reject(new Error('x')), list: () => Promise.resolve([]), load: () => Promise.resolve({ bitmap: {}, width: 1, height: 1 }), remove: (id) => { removed.push(id); return Promise.resolve(); } } });
    await s.c.setVirtualBackground('image', CUSTOM);
    await s.c.deleteCustomImage(CUSTOM);
    expect(removed).toEqual([CUSTOM]);
    expect(s.c.getState().mode).toBe('off');
    await s.c.deleteCustomImage('preset:slate'); // not a custom id: ignored
    expect(removed).toEqual([CUSTOM]);
  });

  it('notifies subscribers once per change, and unsubscribes', async () => {
    const s = setup();
    let n = 0;
    const off = s.c.subscribe(() => { n++; });
    await s.c.setVirtualBackground('blur');
    const after = n;
    expect(after).toBeGreaterThan(0);
    await s.c.setVirtualBackground('blur'); // no change
    expect(n).toBe(after);
    off();
    await s.c.setVirtualBackground('off');
    expect(n).toBe(after);
  });

  it('exposes holdingVideo from the pipeline', () => {
    const s = setup();
    expect(s.c.getState().holdingVideo).toBe(false);
    s.c.onHolding(true);
    expect(s.c.getState().holdingVideo).toBe(true);
  });

  it('follows the pipeline status', () => {
    const s = setup();
    s.c.onPipelineStatus('loading');
    expect(s.c.getState().status).toBe('loading');
  });

  it('dispose disposes the pipeline, drops listeners and ignores later calls', async () => {
    const s = setup();
    let n = 0;
    s.c.subscribe(() => { n++; });
    s.c.dispose();
    s.c.dispose();
    expect(s.disposed()).toBe(1);
    await s.c.setVirtualBackground('blur');
    s.c.onRevert('gpu');
    await flush();
    expect(s.calls).toEqual([]);
    expect(s.notices).toEqual([]);
    expect(n).toBe(0);
  });
});
