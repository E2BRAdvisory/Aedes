import { describe, expect, it } from 'vitest';

import { createSettingsStore, DEFAULT_SETTINGS, loadSettings, SETTINGS_STORAGE_KEY, validateSetting, type StorageLike } from './settingsStore';

function memory(initial?: unknown): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(SETTINGS_STORAGE_KEY, JSON.stringify(initial));
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

describe('P5-T24 settings', () => {
  it('defaults: dark theme, nobody chose yet, no server preset, no custom accent, no room background', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ theme: 'dark', themeChosen: false, themePreset: null, customAccent: null, roomBackgroundImage: null, roomBackgroundScope: 'global', roomBackgroundDim: 0.4 });
  });

  it('accepts the preset theme and a preset name, refuses what could not be a name', () => {
    expect(validateSetting('theme', 'preset')).toBe('preset');
    expect(validateSetting('theme', 'rainbow')).toBeUndefined();
    expect(validateSetting('themePreset', 'ocean_2-b')).toBe('ocean_2-b');
    expect(validateSetting('themePreset', null)).toBeNull();
    for (const bad of ['', 'two words', 'a'.repeat(33), '../x', 'x;y', 5, {}]) expect(validateSetting('themePreset', bad)).toBeUndefined();
    expect(validateSetting('themeChosen', true)).toBe(true);
    expect(validateSetting('themeChosen', 'yes')).toBeUndefined();
  });

  it('refuses a custom accent that is not #rgb or #rrggbb', () => {
    expect(validateSetting('customAccent', '#4fb39a')).toBe('#4fb39a');
    for (const bad of ['red', '#12', '#12345', 'rgb(1,2,3)', '#4fb39a; x']) expect(validateSetting('customAccent', bad)).toBeUndefined();
  });

  it('takes the ids of the room background presets and of the uploads as picture ids, and nothing that could reach a stylesheet', () => {
    expect(validateSetting('roomBackgroundImage', 'preset-ardesia')).toBe('preset-ardesia');
    expect(validateSetting('roomBackgroundImage', 'bg-00000000-0000-4000-8000-000000000001')).toBe('bg-00000000-0000-4000-8000-000000000001');
    for (const bad of ['a b', 'x);background:url(//evil', 'javascript:alert(1)', 'data:image/png;base64,AAAA']) expect(validateSetting('roomBackgroundImage', bad)).toBeUndefined();
  });

  it('an older blob without the new fields loads with their defaults, and a bad one costs only itself', () => {
    const loaded = loadSettings({ version: 1, settings: { theme: 'light', themePreset: 'not valid', themeChosen: 'x', roomBackgroundDim: 0.5 } });
    expect(loaded.settings).toMatchObject({ theme: 'light', themePreset: null, themeChosen: false, roomBackgroundDim: 0.5 });
  });

  it('persists and reloads the new fields, and resetAll puts them back', () => {
    const storage = memory();
    const a = createSettingsStore(storage);
    a.getState().set('theme', 'preset');
    a.getState().set('themePreset', 'ocean');
    a.getState().set('themeChosen', true);
    const b = createSettingsStore(storage);
    expect(b.getState()).toMatchObject({ theme: 'preset', themePreset: 'ocean', themeChosen: true });
    a.getState().resetAll();
    expect(a.getState()).toMatchObject({ theme: 'dark', themePreset: null, themeChosen: false });
  });
});
