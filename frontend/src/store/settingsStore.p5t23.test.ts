import { describe, expect, it } from 'vitest';

import { createSettingsStore, DEFAULT_SETTINGS, loadSettings, SETTINGS_STORAGE_KEY, validateSetting, type StorageLike } from './settingsStore';

function memory(initial?: unknown): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  if (initial !== undefined) data.set(SETTINGS_STORAGE_KEY, JSON.stringify(initial));
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

describe('P5-T23 settings', () => {
  it('defaults: shortcuts on, none disabled, announcements on, buttons auto-hide at the bottom', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ shortcuts: true, disabledShortcuts: [], announcements: true, keepButtonsVisible: false, barPosition: 'bottom', pushToTalk: false });
  });

  it('validates disabledShortcuts in reading: bad shapes fall back, duplicates collapse, other fields survive', () => {
    expect(validateSetting('disabledShortcuts', ['mic', 'cam', 'mic'])).toEqual(['mic', 'cam']);
    for (const bad of ['mic', [1], ['Mic'], ['../x'], ['a'.repeat(40)], Array.from({ length: 40 }, () => 'a'), null]) {
      expect(validateSetting('disabledShortcuts', bad)).toBeUndefined();
    }
    const loaded = loadSettings({ version: 1, settings: { disabledShortcuts: ['X!'], announcements: false, barPosition: 'left', keepButtonsVisible: true } });
    expect(loaded.settings.disabledShortcuts).toEqual([]);
    expect(loaded.settings.announcements).toBe(false);
    expect(loaded.settings.barPosition).toBe('bottom'); // spec values only: bottom | top
    expect(loaded.settings.keepButtonsVisible).toBe(true);
  });

  it('persists and reloads the new fields; default arrays are never shared between stores', () => {
    const storage = memory();
    const a = createSettingsStore(storage);
    expect(a.getState().set('disabledShortcuts', ['mic'])).toBe(true);
    a.getState().set('announcements', false);
    const b = createSettingsStore(storage);
    expect(b.getState().disabledShortcuts).toEqual(['mic']);
    expect(b.getState().announcements).toBe(false);
    a.getState().resetAll();
    expect(a.getState().disabledShortcuts).toEqual([]);
    expect(DEFAULT_SETTINGS.disabledShortcuts).toEqual([]);
  });
});
