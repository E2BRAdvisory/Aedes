import { afterEach, describe, expect, it } from 'vitest';

import { EventBus } from '../core/events/EventBus';
import { settingsStore } from '../store/settingsStore';
import { createEffectsService, getEffects, setEffects, type EffectsApi } from './services';

afterEach(() => {
  setEffects(null);
  settingsStore.getState().set('vbgMode', 'off');
  settingsStore.getState().set('vbgImageId', null);
});

describe('effects wiring (services.ts)', () => {
  it('is inert until a real facade is registered', async () => {
    const e = getEffects();
    expect(e.getState()).toMatchObject({ mode: 'off', status: 'off', images: [] });
    expect(e.listPresets()).toEqual([]);
    await e.setVirtualBackground('blur');
    expect(e.getState().mode).toBe('off');
    expect(await e.saveCustomImage(new File(['x'], 'x.png'))).toEqual({ ok: false, code: 'storage' });
    expect(e.getState()).toBe(e.getState()); // stable snapshot (useSyncExternalStore)
    const fake = { getState: () => e.getState() } as EffectsApi;
    expect(setEffects(fake)).toBe(e);
    expect(getEffects()).toBe(fake);
  });

  it('persists the selection through settingsStore and restores it', async () => {
    const bus = new EventBus();
    const svc = createEffectsService({ bus });
    await svc.api.setVirtualBackground('blur');
    expect(settingsStore.getState().vbgMode).toBe('blur');
    expect(svc.api.getState().mode).toBe('blur');
    await svc.api.setVirtualBackground('off');
    expect(settingsStore.getState().vbgMode).toBe('off');

    settingsStore.getState().set('vbgMode', 'blur');
    await svc.restore();
    expect(svc.api.getState().mode).toBe('blur');
    svc.dispose();
  });

  it('a saved image id that is not an asset id is dropped with a notice (never loaded as a URL)', async () => {
    const bus = new EventBus();
    const notices: string[] = [];
    bus.on('media.notice', (p) => { notices.push(p.code); });
    const svc = createEffectsService({ bus });
    settingsStore.getState().set('vbgMode', 'image');
    settingsStore.getState().set('vbgImageId', 'https://evil.example/bg.png');
    await svc.restore();
    expect(svc.api.getState().mode).toBe('off');
    expect(settingsStore.getState().vbgMode).toBe('off');
    expect(notices).toEqual(['media.vbg_image_missing']);
    svc.dispose();
  });

  it('exposes the pipeline as the camera processor and lists the presets', () => {
    const svc = createEffectsService({ bus: new EventBus() });
    expect(typeof svc.processor.attach).toBe('function');
    expect(svc.api.listPresets().length).toBeGreaterThan(0);
    svc.dispose();
  });
});
