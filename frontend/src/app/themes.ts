/**
 * Themes of the app: the built-in dark and light, the presets the server offers (`GET /themes`), the brand layer of the operator and the
 * user's own accent. A theme only overrides the tokens of `public/tokens.css` (see `ui/themeTokens`) and has to pass the contrast check:
 * one that does not is not offered and never applied.
 *
 * Server document: `{default, presets: {<name>: {--token: value}}, custom: {--token: value}}`.
 *  - `presets`: themes the user can pick (Styling); `default`: the one a user who never picked sees;
 *  - `custom`: the operator's tokens for every theme (a brand accent, say). A theme's own values win over it; the user's own accent wins
 *    over everything. A theme that cannot pass the contrast check with the brand layer on top is applied without it.
 */
import { createStore, useStore, type StoreApi } from 'zustand';

import { settingsStore, type Settings, type SettingsState } from '../store/settingsStore';
import { accentTheme, baseOfOverrides, checkContrast, createThemeApplier, sanitizeOverrides, type ThemeApplier, type ThemeBase, type TokenMap } from '../ui/themeTokens';
import { getUiConfig } from './uiConfigApi';

const PRESET_NAME = /^[A-Za-z0-9_-]{1,32}$/;
/** Presets a catalogue carries; more is a misconfigured server (the picker is a short list). */
export const THEME_PRESETS_MAX = 24;

export interface ThemePreset {
  name: string;
  overrides: TokenMap;
  base: ThemeBase;
}

export interface ThemeCatalog {
  /** Name of the preset a user who never picked sees, or `null`. Always a usable preset. */
  defaultPreset: string | null;
  /** `themes.default` is `"dark"` or `"light"` (the built-in themes; the backend accepts those two words or a preset name), else `null`. */
  defaultBase: ThemeBase | null;
  /** Usable presets (they pass the contrast check), in the order of their names. */
  presets: readonly ThemePreset[];
  /** The operator's tokens for every theme. */
  brand: TokenMap;
  /** Presets left out because their colours cannot be read (shown to the operator in the console of the server, to the user as a count). */
  hidden: number;
}

export const EMPTY_CATALOG: ThemeCatalog = Object.freeze({ defaultPreset: null, defaultBase: null, presets: [], brand: {}, hidden: 0 });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Overrides of a preset on top of the brand layer; the brand layer is left out when it makes the theme unreadable. `null`: unusable. */
function composePreset(brand: TokenMap, own: TokenMap): { overrides: TokenMap; base: ThemeBase } | null {
  const base = baseOfOverrides(own);
  const withBrand: TokenMap = { ...brand, ...own };
  if (checkContrast(base, withBrand).length === 0) return { overrides: withBrand, base };
  if (checkContrast(base, own).length === 0) return { overrides: own, base };
  return null;
}

/** Turns the `message` of `GET /themes` into a catalogue. Anything unexpected is the empty catalogue; nothing here throws. */
export function parseThemes(message: unknown): ThemeCatalog {
  if (!isRecord(message)) return EMPTY_CATALOG;
  const brand = sanitizeOverrides(message['custom']);
  const rawPresets = isRecord(message['presets']) ? message['presets'] : {};
  const presets: ThemePreset[] = [];
  let hidden = 0;
  for (const name of Object.keys(rawPresets).sort()) {
    if (!PRESET_NAME.test(name)) continue;
    if (presets.length + hidden >= THEME_PRESETS_MAX) break;
    const own = sanitizeOverrides(rawPresets[name]);
    const composed = composePreset(brand, own);
    if (composed === null) {
      hidden += 1;
      continue;
    }
    presets.push({ name, overrides: composed.overrides, base: composed.base });
  }
  const wanted = typeof message['default'] === 'string' ? message['default'] : '';
  // the two built-in words win over a preset that happens to carry the same name; the preset stays in the list
  const defaultBase: ThemeBase | null = wanted === 'dark' || wanted === 'light' ? wanted : null;
  return { defaultPreset: defaultBase === null && presets.some((p) => p.name === wanted) ? wanted : null, defaultBase, presets, brand, hidden };
}

// ------------------------------------------------------------------------------------------------ the applied theme

export interface ResolvedTheme {
  base: ThemeBase;
  overrides: TokenMap;
}

type ThemeChoice = Pick<Settings, 'theme' | 'themePreset' | 'customAccent' | 'themeChosen'>;

/** Brand layer on a built-in theme, when it keeps the theme readable. */
function builtin(base: ThemeBase, brand: TokenMap): ResolvedTheme {
  return checkContrast(base, brand).length === 0 ? { base, overrides: brand } : { base, overrides: {} };
}

/** The card that is selected: the theme the page shows. */
export type ThemeSelection = { kind: 'dark' } | { kind: 'light' } | { kind: 'preset'; name: string } | { kind: 'custom' };

/**
 * What the user has selected, as far as the catalogue allows: their own pick; for a user who never picked, the server's default (a preset, or
 * "dark" / "light"), else dark. A value other than the default dark counts as a pick even without the flag (an older blob). A preset that is
 * no longer offered falls back to dark.
 */
export function selectedTheme(choice: ThemeChoice, catalog: ThemeCatalog): ThemeSelection {
  if (!choice.themeChosen && choice.theme === 'dark') {
    if (catalog.defaultPreset !== null) return { kind: 'preset', name: catalog.defaultPreset };
    return { kind: catalog.defaultBase ?? 'dark' };
  }
  if (choice.theme === 'preset') {
    const name = choice.themePreset;
    return name !== null && catalog.presets.some((p) => p.name === name) ? { kind: 'preset', name } : { kind: 'dark' };
  }
  return { kind: choice.theme };
}

/** What the document shows for the settings of the user and the catalogue of the server. Pure. */
export function resolveTheme(choice: ThemeChoice, catalog: ThemeCatalog): ResolvedTheme {
  const selected = selectedTheme(choice, catalog);
  if (selected.kind === 'preset') {
    const preset = catalog.presets.find((p) => p.name === selected.name);
    if (preset !== undefined) return { base: preset.base, overrides: preset.overrides };
    return builtin('dark', catalog.brand);
  }
  if (selected.kind === 'custom') {
    const accent = choice.customAccent === null ? null : accentTheme(choice.customAccent, 'dark');
    if (accent?.ok === true) {
      const merged: TokenMap = { ...catalog.brand, ...accent.overrides };
      return checkContrast('dark', merged).length === 0 ? { base: 'dark', overrides: merged } : { base: 'dark', overrides: accent.overrides };
    }
    return builtin('dark', catalog.brand);
  }
  return builtin(selected.kind, catalog.brand);
}

// ------------------------------------------------------------------------------------------------ the catalogue store

export interface ThemesState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  catalog: ThemeCatalog;
}

export interface ThemesStore extends StoreApi<ThemesState> {
  /** Loads `GET /themes` once (a second call while loading or after success does nothing; after a failure it tries again). */
  load(fetchImpl?: typeof fetch): Promise<void>;
}

export function createThemesStore(): ThemesStore {
  const store = createStore<ThemesState>()(() => ({ status: 'idle', catalog: EMPTY_CATALOG }));
  let inflight: Promise<void> | null = null;
  return Object.assign(store, {
    load(fetchImpl?: typeof fetch): Promise<void> {
      const { status } = store.getState();
      if (status === 'ready') return Promise.resolve();
      if (inflight !== null) return inflight;
      store.setState({ status: 'loading' });
      const run = getUiConfig('/themes', fetchImpl).then((result) => {
        inflight = null;
        if (!result.ok) {
          store.setState({ status: 'failed', catalog: EMPTY_CATALOG });
          return;
        }
        store.setState({ status: 'ready', catalog: parseThemes(result.message) });
      });
      inflight = run;
      return run;
    },
  });
}

export const themesStore: ThemesStore = createThemesStore();

export function useThemeCatalog(): ThemeCatalog {
  return useStore(themesStore, (s) => s.catalog);
}

// ------------------------------------------------------------------------------------------------ the document

export interface ThemeSyncOptions {
  root?: HTMLElement;
  settings?: Pick<StoreApi<SettingsState>, 'getState' | 'subscribe'>;
  themes?: Pick<ThemesStore, 'getState' | 'subscribe' | 'load'>;
  fetch?: typeof fetch;
  applier?: ThemeApplier;
}

/**
 * Applies the resolved theme to `root` now and again whenever the settings or the catalogue change. Returns the cleanup (the subscriptions go;
 * the theme stays on the element). Works for any root: the page, or the document of a floating window (`DocumentPip` follows the theme of the
 * page this way, with its own inline overrides and `data-theme`).
 */
export function followTheme(root: HTMLElement, options: Omit<ThemeSyncOptions, 'root' | 'fetch'> = {}): () => void {
  const settings = options.settings ?? settingsStore;
  const themes = options.themes ?? themesStore;
  const applier = options.applier ?? createThemeApplier(root);
  let last = '';
  const apply = (): void => {
    const resolved = resolveTheme(settings.getState(), themes.getState().catalog);
    const key = JSON.stringify(resolved);
    if (key === last) return;
    last = key;
    applier.apply(resolved.base, resolved.overrides);
  };
  apply();
  const offSettings = settings.subscribe(apply);
  const offThemes = themes.subscribe(apply);
  return () => {
    offSettings();
    offThemes();
  };
}

/** Keeps `<html>` in step with the settings and the catalogue: loads `GET /themes` and follows. Returns the cleanup. */
export function startThemeSync(options: ThemeSyncOptions = {}): () => void {
  const themes = options.themes ?? themesStore;
  const off = followTheme(options.root ?? document.documentElement, { ...(options.settings === undefined ? {} : { settings: options.settings }), themes, ...(options.applier === undefined ? {} : { applier: options.applier }) });
  void themes.load(options.fetch);
  return off;
}
