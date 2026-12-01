import { describe, expect, it, vi } from 'vitest';

import { createSettingsStore } from '../store/settingsStore';
import { createThemeApplier } from '../ui/themeTokens';
import { createThemesStore, EMPTY_CATALOG, followTheme, parseThemes, resolveTheme, selectedTheme, startThemeSync, THEME_PRESETS_MAX, type ThemeCatalog } from './themes';

const choice = (over: Partial<Parameters<typeof resolveTheme>[0]> = {}): Parameters<typeof resolveTheme>[0] => ({ theme: 'dark', themePreset: null, customAccent: null, themeChosen: false, ...over });

const OCEAN = { '--accent-primary': '#4f9fd6', '--border-active': '#4f9fd6', '--accent-primary-bg': 'rgba(79, 159, 214, 0.14)' };
const PAPER = { '--bg-canvas': '#f7f5f0', '--bg-surface': '#ebe8e0', '--bg-surface-hover': '#e0dcd2', '--text-primary': '#15171a', '--text-secondary': '#4a4740', '--text-muted': '#6f6b62', '--accent-primary': '#1f6b5a', '--border-active': '#1f6b5a' };

describe('parseThemes', () => {
  it('is empty for false, null and anything that is not an object', () => {
    for (const m of [false, null, undefined, 'x', 5, []]) expect(parseThemes(m)).toEqual(EMPTY_CATALOG);
  });

  it('keeps the usable presets in name order, the default and the brand layer', () => {
    const c = parseThemes({ default: 'ocean', presets: { paper: PAPER, ocean: OCEAN }, custom: {} });
    expect(c.presets.map((p) => p.name)).toEqual(['ocean', 'paper']);
    expect(c.defaultPreset).toBe('ocean');
    expect(c.presets.find((p) => p.name === 'paper')?.base).toBe('light');
    expect(c.presets.find((p) => p.name === 'ocean')?.base).toBe('dark');
  });

  it('hides a preset whose text cannot be read, and never offers it as the default', () => {
    const c = parseThemes({ default: 'dim', presets: { dim: { '--text-primary': '#1c2026' }, ocean: OCEAN } });
    expect(c.presets.map((p) => p.name)).toEqual(['ocean']);
    expect(c.hidden).toBe(1);
    expect(c.defaultPreset).toBeNull();
  });

  it('drops tokens a theme must not change and colours that are not colours', () => {
    const c = parseThemes({ presets: { odd: { ...OCEAN, '--accent-danger': '#00ff00', '--font-sans': 'x', '--bg-canvas': 'url(https://x.example/a.png)' } } });
    expect(c.presets[0]?.overrides).toEqual(OCEAN);
  });

  it('ignores preset names outside [A-Za-z0-9_-]{1,32}', () => {
    const c = parseThemes({ presets: { 'bad name': OCEAN, '': OCEAN, ['x'.repeat(33)]: OCEAN, good_1: OCEAN } });
    expect(c.presets.map((p) => p.name)).toEqual(['good_1']);
  });

  it('puts the brand layer under a preset and leaves it out when it makes the preset unreadable', () => {
    const readable = parseThemes({ presets: { ocean: { '--accent-primary': '#4f9fd6' } }, custom: { '--border-active': '#4f9fd6' } });
    expect(readable.presets[0]?.overrides).toEqual({ '--border-active': '#4f9fd6', '--accent-primary': '#4f9fd6' });
    const unreadable = parseThemes({ presets: { ocean: { '--accent-primary': '#4f9fd6' } }, custom: { '--text-primary': '#1c2026' } });
    expect(unreadable.presets[0]?.overrides).toEqual({ '--accent-primary': '#4f9fd6' });
  });

  it('caps the number of presets', () => {
    const presets: Record<string, unknown> = {};
    for (let i = 0; i < THEME_PRESETS_MAX + 10; i++) presets[`p${String(i).padStart(3, '0')}`] = OCEAN;
    expect(parseThemes({ presets }).presets).toHaveLength(THEME_PRESETS_MAX);
  });
});

describe('themes.default "dark" / "light"', () => {
  it('is read as a built-in theme, not as a preset name', () => {
    expect(parseThemes({ default: 'light', presets: { ocean: OCEAN } })).toMatchObject({ defaultBase: 'light', defaultPreset: null });
    expect(parseThemes({ default: 'dark', presets: { ocean: OCEAN } })).toMatchObject({ defaultBase: 'dark', defaultPreset: null });
    expect(parseThemes({ default: 'ocean', presets: { ocean: OCEAN } })).toMatchObject({ defaultBase: null, defaultPreset: 'ocean' });
    expect(parseThemes({ default: 'Light', presets: { ocean: OCEAN } })).toMatchObject({ defaultBase: null, defaultPreset: null });
  });

  it('wins over a preset that carries the same name; the preset stays in the list', () => {
    const c = parseThemes({ default: 'light', presets: { light: OCEAN } });
    expect(c.defaultBase).toBe('light');
    expect(c.defaultPreset).toBeNull();
    expect(c.presets.map((p) => p.name)).toEqual(['light']);
  });

  it('is shown to a user who never picked, in the page and in the selection', () => {
    const c = parseThemes({ default: 'light', presets: { ocean: OCEAN } });
    expect(resolveTheme(choice(), c)).toEqual({ base: 'light', overrides: {} });
    expect(selectedTheme(choice(), c)).toEqual({ kind: 'light' });
  });

  it('gives way to the choice of the user', () => {
    const c = parseThemes({ default: 'light', presets: { ocean: OCEAN } });
    expect(resolveTheme(choice({ themeChosen: true, theme: 'dark' }), c)).toEqual({ base: 'dark', overrides: {} });
    expect(selectedTheme(choice({ themeChosen: true, theme: 'dark' }), c)).toEqual({ kind: 'dark' });
  });

  it('puts the brand layer on it like on any built-in theme', () => {
    const c = parseThemes({ default: 'dark', presets: {}, custom: { '--accent-primary': '#4fb39a', '--border-active': '#4fb39a' } });
    expect(resolveTheme(choice(), c).overrides['--accent-primary']).toBe('#4fb39a');
  });
});

describe('resolveTheme', () => {
  const catalog: ThemeCatalog = parseThemes({ default: 'ocean', presets: { ocean: OCEAN, paper: PAPER }, custom: {} });

  it('shows the server default to a user who never picked', () => {
    expect(resolveTheme(choice(), catalog)).toMatchObject({ base: 'dark', overrides: OCEAN });
  });

  it('shows the dark brand default when the server has no default', () => {
    expect(resolveTheme(choice(), EMPTY_CATALOG)).toEqual({ base: 'dark', overrides: {} });
  });

  it('follows the choice once made', () => {
    expect(resolveTheme(choice({ themeChosen: true, theme: 'light' }), catalog)).toEqual({ base: 'light', overrides: {} });
    expect(resolveTheme(choice({ themeChosen: true, theme: 'dark' }), catalog)).toEqual({ base: 'dark', overrides: {} });
    expect(resolveTheme(choice({ themeChosen: true, theme: 'preset', themePreset: 'paper' }), catalog).base).toBe('light');
  });

  it('treats a stored light theme as a choice even without the flag', () => {
    expect(resolveTheme(choice({ theme: 'light' }), catalog)).toEqual({ base: 'light', overrides: {} });
  });

  it('falls back to dark when the chosen preset is no longer offered', () => {
    expect(resolveTheme(choice({ themeChosen: true, theme: 'preset', themePreset: 'gone' }), catalog)).toEqual({ base: 'dark', overrides: {} });
  });

  it('applies the user accent, with the brand layer under it, and refuses an unreadable accent', () => {
    const branded = parseThemes({ presets: { ocean: OCEAN }, custom: { '--border-subtle': 'rgba(255, 255, 255, 0.2)' } });
    const ok = resolveTheme(choice({ themeChosen: true, theme: 'custom', customAccent: '#4fb39a' }), branded);
    expect(ok.overrides['--accent-primary']).toBe('#4fb39a');
    expect(ok.overrides['--border-subtle']).toBe('rgba(255, 255, 255, 0.2)');
    expect(resolveTheme(choice({ themeChosen: true, theme: 'custom', customAccent: '#1f2329' }), branded).overrides['--accent-primary']).toBeUndefined();
    expect(resolveTheme(choice({ themeChosen: true, theme: 'custom', customAccent: null }), EMPTY_CATALOG)).toEqual({ base: 'dark', overrides: {} });
  });

  it('puts the brand layer on the built-in themes when it keeps them readable', () => {
    const branded = parseThemes({ presets: {}, custom: { '--accent-primary': '#4fb39a', '--border-active': '#4fb39a' } });
    expect(resolveTheme(choice({ themeChosen: true, theme: 'dark' }), branded).overrides['--accent-primary']).toBe('#4fb39a');
    // on the light base the same accent is too light for the canvas: left out
    expect(resolveTheme(choice({ themeChosen: true, theme: 'light' }), branded).overrides).toEqual({});
  });
});

const response = (body: unknown, ok = true): Response => ({ ok, json: () => Promise.resolve(body) }) as unknown as Response;

describe('themes store', () => {
  it('loads /themes once and keeps the catalogue', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(response({ message: { presets: { ocean: OCEAN } } })));
    const store = createThemesStore();
    await Promise.all([store.load(fetchImpl as unknown as typeof fetch), store.load(fetchImpl as unknown as typeof fetch)]);
    await store.load(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith('/themes', expect.objectContaining({ credentials: 'same-origin' }));
    expect(store.getState().status).toBe('ready');
    expect(store.getState().catalog.presets.map((p) => p.name)).toEqual(['ocean']);
  });

  it('keeps the built-in themes when the request fails, and tries again on the next call', async () => {
    const store = createThemesStore();
    await store.load(() => Promise.reject(new Error('offline')));
    expect(store.getState()).toMatchObject({ status: 'failed', catalog: EMPTY_CATALOG });
    await store.load(() => Promise.resolve(response({ message: false })));
    expect(store.getState().status).toBe('ready');
    expect(store.getState().catalog).toEqual(EMPTY_CATALOG);
  });

  it('treats an error status and a body without message as a failure', async () => {
    const a = createThemesStore();
    await a.load(() => Promise.resolve(response({}, false)));
    expect(a.getState().status).toBe('failed');
    const b = createThemesStore();
    await b.load(() => Promise.resolve(response({ nope: 1 })));
    expect(b.getState().status).toBe('failed');
  });
});

describe('followTheme', () => {
  it('keeps another root (the floating window) in step with the settings, and stops on cleanup', () => {
    const root = document.createElement('html');
    const settings = createSettingsStore(null);
    const themes = createThemesStore();
    themes.setState({ status: 'ready', catalog: parseThemes({ presets: { paper: PAPER } }) });
    const stop = followTheme(root, { settings, themes });
    expect(root.getAttribute('data-theme')).toBe('dark');
    settings.getState().set('theme', 'preset');
    settings.getState().set('themePreset', 'paper');
    expect(root.getAttribute('data-theme')).toBe('light');
    expect(root.style.getPropertyValue('--bg-canvas')).toBe('#f7f5f0');
    settings.getState().set('theme', 'dark');
    expect(root.style.getPropertyValue('--bg-canvas')).toBe('');
    stop();
    settings.getState().set('theme', 'light');
    expect(root.getAttribute('data-theme')).toBe('dark');
  });

  it('does not fetch anything by itself', () => {
    const themes = createThemesStore();
    const load = vi.spyOn(themes, 'load');
    followTheme(document.createElement('html'), { settings: createSettingsStore(null), themes })();
    expect(load).not.toHaveBeenCalled();
  });
});

describe('startThemeSync', () => {
  it('applies the theme now, follows the settings and the catalogue, and stops on cleanup', async () => {
    const root = document.createElement('html');
    const settings = createSettingsStore(null);
    const themes = createThemesStore();
    const fetchImpl = (() => Promise.resolve(response({ message: { default: 'paper', presets: { paper: PAPER } } }))) as unknown as typeof fetch;
    const stop = startThemeSync({ root, settings, themes, fetch: fetchImpl, applier: createThemeApplier(root) });
    expect(root.getAttribute('data-theme')).toBe('dark');
    await vi.waitFor(() => { expect(root.getAttribute('data-theme')).toBe('light'); });
    expect(root.style.getPropertyValue('--bg-canvas')).toBe('#f7f5f0');

    settings.getState().set('theme', 'dark');
    settings.getState().set('themeChosen', true);
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.style.getPropertyValue('--bg-canvas')).toBe('');

    settings.getState().set('theme', 'custom');
    settings.getState().set('customAccent', '#4fb39a');
    expect(root.style.getPropertyValue('--accent-primary')).toBe('#4fb39a');

    stop();
    settings.getState().set('customAccent', '#5fc3aa');
    expect(root.style.getPropertyValue('--accent-primary')).toBe('#4fb39a');
  });
});
