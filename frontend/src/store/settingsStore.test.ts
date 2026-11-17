import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SETTINGS,
  SETTING_KEYS,
  SETTINGS_SCHEMA_VERSION,
  SETTINGS_STORAGE_KEY,
  createSettingsStore,
  getSafeLocalStorage,
  loadSettings,
  type StorageLike,
} from './settingsStore';

class MemStorage implements StorageLike {
  data = new Map<string, string>();
  getItem(k: string): string | null {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.data.set(k, v);
  }
  removeItem(k: string): void {
    this.data.delete(k);
  }
}

const stored = (s: MemStorage): unknown => JSON.parse(s.data.get(SETTINGS_STORAGE_KEY) ?? 'null');

describe('settingsStore', () => {
  it('covers about 28 persisted keys including the device selections and the init config', () => {
    expect(SETTING_KEYS.length).toBeGreaterThanOrEqual(26);
    expect(SETTING_KEYS).toEqual(expect.arrayContaining(['devices', 'initAudio', 'initVideo', 'theme', 'language']));
    expect(Object.keys(DEFAULT_SETTINGS.devices)).toEqual(['mic', 'cam', 'speaker']);
  });

  it('never stores anything secret-looking', () => {
    for (const k of SETTING_KEYS) expect(k).not.toMatch(/key|token|secret|clavis|password/i);
  });

  it('starts from defaults and persists every change under the versioned key', () => {
    const mem = new MemStorage();
    const s = createSettingsStore(mem);
    expect(s.getState().theme).toBe('dark');
    expect(s.getState().set('theme', 'light')).toBe(true);
    s.getState().set('initVideo', false);
    s.getState().set('devices', { mic: 'm1', cam: null, speaker: 's1' });
    expect(stored(mem)).toMatchObject({
      version: SETTINGS_SCHEMA_VERSION,
      settings: { theme: 'light', initVideo: false, devices: { mic: 'm1', cam: null, speaker: 's1' } },
    });
    const again = createSettingsStore(mem);
    expect(again.getState().theme).toBe('light');
    expect(again.getState().initVideo).toBe(false);
    expect(again.getState().devices.mic).toBe('m1');
  });

  it('rejects invalid values without touching state or storage', () => {
    const mem = new MemStorage();
    const s = createSettingsStore(mem);
    expect(s.getState().set('videoFps', 500)).toBe(false);
    expect(s.getState().set('theme', 'neon' as never)).toBe(false);
    expect(s.getState().videoFps).toBe(30);
    expect(mem.data.size).toBe(0);
  });

  it('falls back field by field on corrupt data', () => {
    const r = loadSettings({ version: 1, settings: { theme: 'light', videoFps: 'fast', roomBackgroundDim: 7, evil: 1, devices: 'x' } });
    expect(r.kind).toBe('ok');
    expect(r.settings.theme).toBe('light');
    expect(r.settings.videoFps).toBe(30);
    expect(r.settings.roomBackgroundDim).toBe(0.4);
    expect(r.settings.devices).toEqual({ mic: null, cam: null, speaker: null });
    expect('evil' in r.settings).toBe(false);
  });

  it.each([['not json {'], ['[1,2]'], ['"str"'], ['null'], ['42']])('boots with defaults on a corrupt blob (%s)', (raw) => {
    const mem = new MemStorage();
    mem.setItem(SETTINGS_STORAGE_KEY, raw);
    const s = createSettingsStore(mem);
    expect(s.getState().theme).toBe('dark');
    expect(s.getState().persistence).toBe('storage');
  });

  it('migrates a bare version-0 object', () => {
    const mem = new MemStorage();
    mem.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ theme: 'light', sounds: false }));
    const s = createSettingsStore(mem);
    expect(s.getState().theme).toBe('light');
    expect(s.getState().sounds).toBe(false);
  });

  it('ignores a blob from a future version and leaves it untouched until an explicit change', () => {
    const mem = new MemStorage();
    const future = JSON.stringify({ version: SETTINGS_SCHEMA_VERSION + 1, settings: { theme: 'light' } });
    mem.setItem(SETTINGS_STORAGE_KEY, future);
    const s = createSettingsStore(mem);
    expect(s.getState().theme).toBe('dark');
    expect(s.getState().persistence).toBe('future');
    expect(mem.getItem(SETTINGS_STORAGE_KEY)).toBe(future);
    s.getState().set('sounds', false);
    expect((stored(mem) as { version: number }).version).toBe(SETTINGS_SCHEMA_VERSION);
  });

  it('works in memory when storage is unavailable', () => {
    const s = createSettingsStore(null);
    expect(s.getState().persistence).toBe('memory');
    s.getState().set('theme', 'light');
    expect(s.getState().theme).toBe('light');
  });

  it('survives a storage that throws on read and on write (quota, private mode)', () => {
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
    };
    const s = createSettingsStore(throwing);
    expect(s.getState().theme).toBe('dark');
    expect(() => s.getState().set('theme', 'light')).not.toThrow();
    expect(s.getState().theme).toBe('light');
    expect(s.getState().persistence).toBe('memory');
  });

  it('getSafeLocalStorage returns null when localStorage access throws', () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    try {
      expect(getSafeLocalStorage()).toBeNull();
    } finally {
      if (desc) Object.defineProperty(globalThis, 'localStorage', desc);
    }
  });

  it('accepts only safe background images and accent colours', () => {
    const ok = createSettingsStore(null).getState();
    expect(ok.set('roomBackgroundImage', 'bg_01-a')).toBe(true);
    expect(ok.set('roomBackgroundImage', 'https://cdn.test/a.png')).toBe(true);
    expect(ok.set('roomBackgroundImage', 'blob:https://app.test/1b2c')).toBe(true);
    for (const bad of [
      'http://x.test/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'https://x.test/a.png")',
      "https://x.test/a'b", 'https://x.test/a b', 'https://x.test/a\\b', 'https://x.test/a(1)', 'https://x.test/\n',
      'https://x.test/<s>', 'url(x)', '', 'not a url', 'a'.repeat(65),
    ]) expect(ok.set('roomBackgroundImage', bad)).toBe(false);
    for (const good of ['#fff', '#A1B2C3']) expect(ok.set('customAccent', good)).toBe(true);
    for (const bad of ['red', '#ffff', '#12345g', 'url(x)', '#fff;x', 'rgb(0,0,0)']) expect(ok.set('customAccent', bad)).toBe(false);
    const r = loadSettings({ version: 1, settings: { roomBackgroundImage: 'https://x.test/a"b', customAccent: 'red' } });
    expect(r.settings.roomBackgroundImage).toBeNull();
    expect(r.settings.customAccent).toBeNull();
  });

  it('resetAll restores defaults and persists them', () => {
    const mem = new MemStorage();
    const s = createSettingsStore(mem);
    s.getState().set('theme', 'light');
    s.getState().resetAll();
    expect(s.getState().theme).toBe('dark');
    expect(stored(mem)).toMatchObject({ settings: { theme: 'dark' } });
  });
});
