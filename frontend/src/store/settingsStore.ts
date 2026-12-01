/**
 * User settings (01 section 5.2), persisted under `localStorage['aedes:settings:v1']`.
 *
 * Persistence rules:
 *  - the blob is `{ version, settings }`; every field is validated on its own, an invalid or missing field falls back to
 *    its default and never takes the other fields with it;
 *  - older blobs go through `MIGRATIONS` (a bare, unversioned object is version 0); a blob written by a NEWER app version
 *    is not interpreted and not overwritten (defaults in memory, `persistence === 'future'`; the first explicit change replaces it);
 *  - storage access can throw (Safari private mode, quota, disabled cookies): the store then lives in memory only;
 *  - nothing secret is stored here: no `#clavis`, no tokens, no BYOK key.
 */
import { createStore, type StoreApi, useStore } from 'zustand';

export const SETTINGS_STORAGE_KEY = 'aedes:settings:v1';
export const SETTINGS_SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------------------------------------------
// Safe storage
// ---------------------------------------------------------------------------------------------------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `localStorage` if usable, otherwise `null` (property access, probe write and quota can all throw). */
export function getSafeLocalStorage(): StorageLike | null {
  try {
    const s = globalThis.localStorage as Storage | undefined;
    if (!s) return null;
    const probe = 'aedes:probe';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

/** Reads and JSON-parses a key; any failure (throwing storage, corrupt JSON) yields `undefined`. */
export function readJson(storage: StorageLike | null, key: string): unknown {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(key);
    return raw === null ? undefined : (JSON.parse(raw) as unknown);
  } catch {
    return undefined;
  }
}

/** Returns false when the write failed (quota, private mode). */
export function writeJson(storage: StorageLike | null, key: string, value: unknown): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------------------------------------------

/** `preset`: a theme the server offers (`GET /themes`), named by `themePreset`. */
export type Theme = 'dark' | 'light' | 'custom' | 'preset';
export type ParticipantView = 'auto' | 'grid' | 'speaker' | 'sidebar';
export type AspectRatio = '16:9' | '4:3' | '1:1' | '9:16';
export type BarPosition = 'bottom' | 'top';
export type PinPosition = 'left' | 'right' | 'top' | 'bottom';
export type ScreenCameraLayout = 'overlay' | 'side' | 'stack';
export type VideoQuality = 'qvga' | 'vga' | 'hd' | 'fhd' | 'uhd';
export type ObjectFit = 'cover' | 'contain' | 'fill';
export type NoiseMode = 'off' | 'rnnoise' | 'native';
export type VbgMode = 'off' | 'blur' | 'image';
export type RoomBackgroundScope = 'global' | 'room';

export interface DeviceSelection {
  mic: string | null;
  cam: string | null;
  speaker: string | null;
}

/** The ~28 persisted settings (25 scalars + 3 device selections). */
export interface Settings {
  theme: Theme;
  customAccent: string | null; // #rgb or #rrggbb, only meaningful with theme 'custom'
  /** P5-T24: name of the server theme, only meaningful with theme 'preset' (`[A-Za-z0-9_-]{1,32}`). */
  themePreset: string | null;
  /** P5-T24: the user picked a theme once; until then the server's default theme (`themes.default`) applies. */
  themeChosen: boolean;
  language: string | null; // per-browser override; null = auto-detect
  displayName: string; // prejoin profile name (the server validates again)
  participantView: ParticipantView;
  aspectRatio: AspectRatio;
  barPosition: BarPosition;
  pinPosition: PinPosition;
  screenCameraLayout: ScreenCameraLayout;
  videoQuality: VideoQuality;
  videoFps: number; // 1..60
  videoObjectFit: ObjectFit;
  mirrorSelfVideo: boolean;
  pushToTalk: boolean;
  noiseSuppression: NoiseMode;
  vbgMode: VbgMode;
  vbgImageId: string | null;
  roomBackgroundScope: RoomBackgroundScope;
  roomBackgroundDim: number; // 0..1
  roomBackgroundImage: string | null;
  shortcuts: boolean;
  keepButtonsVisible: boolean;
  /** P5-T23: shortcut actions switched off one by one (`ShortcutDef.action` ids). */
  disabledShortcuts: string[];
  /** P5-T23: screen-reader announcements of joins, leaves, raised hands and chat messages. */
  announcements: boolean;
  sounds: boolean;
  outputVolume: number; // 0..1
  initAudio: boolean; // init config: microphone on at join
  initVideo: boolean; // init config: camera on at join
  devices: DeviceSelection;
}
export type SettingKey = keyof Settings;

type Validator<T> = (v: unknown) => T | undefined;
const oneOf =
  <T extends string>(...values: readonly T[]): Validator<T> =>
  (v) =>
    typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : undefined;
const bool: Validator<boolean> = (v) => (typeof v === 'boolean' ? v : undefined);
const num =
  (min: number, max: number, int = false): Validator<number> =>
  (v) =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v)) ? v : undefined;
const nullableString =
  (maxLen: number, pattern?: RegExp): Validator<string | null> =>
  (v) => {
    if (v === null) return null;
    return typeof v === 'string' && v.length <= maxLen && (!pattern || pattern.test(v)) ? v : undefined;
  };
const plainString =
  (maxLen: number): Validator<string> =>
  (v) =>
    typeof v === 'string' && Array.from(v).length <= maxLen ? v : undefined;
/** Asset id (`[A-Za-z0-9_-]{1,64}`) or an https:/blob: URL without characters that could escape a CSS `url(...)`. */
const HOSTILE_URL_CHARS = /["'()\\<>`\s]/;
const hasControlChar = (v: string): boolean => Array.from(v).some((c) => (c.codePointAt(0) ?? 0) < 0x20 || c === '\u007f');
const ASSET_ID = /^[A-Za-z0-9_-]{1,64}$/;
const backgroundImage: Validator<string | null> = (v) => {
  if (v === null) return null;
  if (typeof v !== 'string' || v.length === 0 || v.length > 2048) return undefined;
  if (ASSET_ID.test(v)) return v;
  if (HOSTILE_URL_CHARS.test(v) || hasControlChar(v)) return undefined;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'blob:' ? v : undefined;
  } catch {
    return undefined;
  }
};
const SHORTCUT_ACTION_ID = /^[a-z][a-z0-9-]{0,23}$/;
const shortcutActionList: Validator<string[]> = (v) => {
  if (!Array.isArray(v) || v.length > 32) return undefined;
  const out: string[] = [];
  for (const item of v as unknown[]) {
    if (typeof item !== 'string' || !SHORTCUT_ACTION_ID.test(item)) return undefined;
    if (!out.includes(item)) out.push(item);
  }
  return out;
};
const deviceSelection: Validator<DeviceSelection> = (v) => {
  if (!isRecord(v)) return undefined;
  const id = nullableString(512);
  return { mic: id(v['mic']) ?? null, cam: id(v['cam']) ?? null, speaker: id(v['speaker']) ?? null };
};

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  theme: 'dark',
  customAccent: null,
  themePreset: null,
  themeChosen: false,
  language: null,
  displayName: '',
  participantView: 'auto',
  aspectRatio: '16:9',
  barPosition: 'bottom',
  pinPosition: 'left',
  screenCameraLayout: 'overlay',
  videoQuality: 'hd',
  videoFps: 30,
  videoObjectFit: 'cover',
  mirrorSelfVideo: true,
  pushToTalk: false,
  noiseSuppression: 'off',
  vbgMode: 'off',
  vbgImageId: null,
  roomBackgroundScope: 'global',
  roomBackgroundDim: 0.4,
  roomBackgroundImage: null,
  shortcuts: true,
  keepButtonsVisible: false,
  disabledShortcuts: [],
  announcements: true,
  sounds: true,
  outputVolume: 1,
  initAudio: true,
  initVideo: true,
  devices: { mic: null, cam: null, speaker: null },
});

const VALIDATORS: { [K in SettingKey]: Validator<Settings[K]> } = {
  theme: oneOf('dark', 'light', 'custom', 'preset'),
  customAccent: nullableString(7, /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
  themePreset: nullableString(32, /^[A-Za-z0-9_-]{1,32}$/),
  themeChosen: bool,
  language: nullableString(35, /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/),
  displayName: plainString(64),
  participantView: oneOf('auto', 'grid', 'speaker', 'sidebar'),
  aspectRatio: oneOf('16:9', '4:3', '1:1', '9:16'),
  barPosition: oneOf('bottom', 'top'),
  pinPosition: oneOf('left', 'right', 'top', 'bottom'),
  screenCameraLayout: oneOf('overlay', 'side', 'stack'),
  videoQuality: oneOf('qvga', 'vga', 'hd', 'fhd', 'uhd'),
  videoFps: num(1, 60, true),
  videoObjectFit: oneOf('cover', 'contain', 'fill'),
  mirrorSelfVideo: bool,
  pushToTalk: bool,
  noiseSuppression: oneOf('off', 'rnnoise', 'native'),
  vbgMode: oneOf('off', 'blur', 'image'),
  vbgImageId: nullableString(128),
  roomBackgroundScope: oneOf('global', 'room'),
  roomBackgroundDim: num(0, 1),
  roomBackgroundImage: backgroundImage,
  shortcuts: bool,
  keepButtonsVisible: bool,
  disabledShortcuts: shortcutActionList,
  announcements: bool,
  sounds: bool,
  outputVolume: num(0, 1),
  initAudio: bool,
  initVideo: bool,
  devices: deviceSelection,
};

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as SettingKey[];

function cloneDefaults(): Settings {
  return { ...DEFAULT_SETTINGS, disabledShortcuts: [], devices: { ...DEFAULT_SETTINGS.devices } };
}

function assign<K extends SettingKey>(target: Settings, key: K, value: Settings[K]): void {
  target[key] = value;
}

/** Validates one candidate value for a key; `undefined` when invalid. */
export function validateSetting<K extends SettingKey>(key: K, value: unknown): Settings[K] | undefined {
  return (VALIDATORS[key] as Validator<Settings[K]>)(value);
}

/** Field-by-field sanitisation of an untrusted object; unknown keys are dropped, bad fields take their default. */
export function sanitizeSettings(raw: unknown): Settings {
  const out = cloneDefaults();
  if (!isRecord(raw)) return out;
  for (const key of SETTING_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const ok = validateSetting(key, raw[key]);
    if (ok !== undefined) assign(out, key, ok);
  }
  return out;
}

/**
 * `MIGRATIONS[n]` upgrades the `settings` object of version n to version n+1.
 * Version 0 is a bare settings object without the `{ version, settings }` wrapper.
 */
const MIGRATIONS: ReadonlyArray<(settings: unknown) => unknown> = [(v0) => v0];

export type LoadResult =
  | { kind: 'ok' | 'default'; settings: Settings }
  | { kind: 'future'; settings: Settings };

/** Turns whatever was found in storage into valid settings. Never throws. */
export function loadSettings(raw: unknown): LoadResult {
  if (raw === undefined || raw === null) return { kind: 'default', settings: cloneDefaults() };
  if (!isRecord(raw)) return { kind: 'default', settings: cloneDefaults() };
  let version = 0;
  let settings: unknown = raw;
  if (typeof raw['version'] === 'number' && Number.isInteger(raw['version']) && 'settings' in raw) {
    version = raw['version'];
    settings = raw['settings'];
  }
  if (version > SETTINGS_SCHEMA_VERSION) return { kind: 'future', settings: cloneDefaults() };
  if (version < 0) return { kind: 'default', settings: cloneDefaults() };
  try {
    for (let v = version; v < SETTINGS_SCHEMA_VERSION; v++) settings = MIGRATIONS[v]?.(settings);
  } catch {
    return { kind: 'default', settings: cloneDefaults() };
  }
  return { kind: 'ok', settings: sanitizeSettings(settings) };
}

// ---------------------------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------------------------

export type PersistenceMode = 'storage' | 'memory' | 'future';

export interface SettingsState extends Settings {
  persistence: PersistenceMode;
  /** Sets one setting; an invalid value is ignored (returns false). */
  set<K extends SettingKey>(key: K, value: Settings[K]): boolean;
  /** Restores every setting to its default (and persists). */
  resetAll(): void;
}

export function selectSettings(s: SettingsState): Settings {
  const out = cloneDefaults();
  for (const key of SETTING_KEYS) assign(out, key, s[key]);
  return out;
}

export function createSettingsStore(storage: StorageLike | null): StoreApi<SettingsState> {
  const loaded = loadSettings(readJson(storage, SETTINGS_STORAGE_KEY));
  let mode: PersistenceMode = storage === null ? 'memory' : loaded.kind === 'future' ? 'future' : 'storage';

  const store = createStore<SettingsState>()((set) => ({
    ...loaded.settings,
    persistence: mode,
    set(key, value) {
      const valid = validateSetting(key, value);
      if (valid === undefined) return false;
      set({ [key]: valid } as Partial<SettingsState>);
      persist();
      return true;
    },
    resetAll() {
      set({ ...cloneDefaults() });
      persist();
    },
  }));

  function persist(): void {
    if (mode === 'memory') return;
    // A blob from a newer app version stays untouched until the first explicit change; that write adopts the current
    // schema (the newer data was never readable here anyway).
    const ok = writeJson(storage, SETTINGS_STORAGE_KEY, {
      version: SETTINGS_SCHEMA_VERSION,
      settings: selectSettings(store.getState()),
    });
    mode = ok ? 'storage' : 'memory';
    if (store.getState().persistence !== mode) store.setState({ persistence: mode });
  }

  return store;
}

export const settingsStore = createSettingsStore(getSafeLocalStorage());
export function useSettingsStore<T>(selector: (s: SettingsState) => T): T {
  return useStore(settingsStore, selector);
}
