/**
 * Configuration of the support widget and of the `/widget` page. Three untrusted sources feed it, lowest priority first:
 *   1. the defaults of this file;
 *   2. `brand.widget` from `GET /brand` (strings, set by the operator: `WIDGET_*` variables or `brand.widget.*` in the YAML);
 *   3. what the embedding page wrote: the options object or the `data-*` attributes.
 * Each source is reduced to a `WidgetInput` (validated, unknown keys ignored) and the inputs are merged in that order.
 *
 * Keys (snake_case in `brand.widget`, kebab-case in `data-*`, camelCase in the options object; `room` = `room_id`):
 *   enabled, room_id, theme (dark|light|auto), state (normal|minimized|closed), position (bottom-right|bottom-left|top-right|
 *   top-left), draggable, title, subtitle, online_text, offline_text, button_label, expert_images (https URLs, comma separated),
 *   expert_names, show_minimize, show_close, show_popup, popup (the launcher opens a window instead of the inline panel),
 *   check_status, status_interval (seconds), width, height (panel size in px).
 * The join options (name, avatar, audio, video, screen, chat, hide, notify, duration, token) are accepted from the embedder only.
 */
import { cleanText, isRecord, parseHttpsUrl, pickJoinOptions, toBoolean, type JoinOptions } from './common';
import { clampInterval, STATUS_INTERVAL_MS } from './status';

export const WIDGET_STATES = ['normal', 'minimized', 'closed'] as const;
export const WIDGET_THEMES = ['dark', 'light', 'auto'] as const;
export const WIDGET_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'] as const;
export type WidgetState = (typeof WIDGET_STATES)[number];
export type WidgetTheme = (typeof WIDGET_THEMES)[number];
export type WidgetPosition = (typeof WIDGET_POSITIONS)[number];

export const EXPERTS_MAX = 4;
export const PANEL_WIDTH = { min: 280, max: 640, default: 380 } as const;
export const PANEL_HEIGHT = { min: 360, max: 900, default: 560 } as const;

export interface WidgetExpert {
  name: string;
  image: string;
}

/** Texts are `null` until somebody sets them: the caller shows its own (translated) default. */
export interface WidgetConfig {
  enabled: boolean;
  room: string | null;
  theme: WidgetTheme;
  state: WidgetState;
  position: WidgetPosition;
  draggable: boolean;
  title: string | null;
  subtitle: string | null;
  onlineText: string | null;
  offlineText: string | null;
  buttonLabel: string | null;
  experts: WidgetExpert[];
  showMinimize: boolean;
  showClose: boolean;
  showPopup: boolean;
  popup: boolean;
  checkStatus: boolean;
  statusIntervalMs: number;
  width: number;
  height: number;
  join: JoinOptions;
}

export const DEFAULT_WIDGET_CONFIG: WidgetConfig = {
  enabled: true,
  room: null,
  theme: 'dark',
  state: 'minimized',
  position: 'bottom-right',
  draggable: true,
  title: null,
  subtitle: null,
  onlineText: null,
  offlineText: null,
  buttonLabel: null,
  experts: [],
  showMinimize: true,
  showClose: true,
  showPopup: true,
  popup: false,
  checkStatus: false,
  statusIntervalMs: STATUS_INTERVAL_MS,
  width: PANEL_WIDTH.default,
  height: PANEL_HEIGHT.default,
  join: {},
};

/** A validated slice of the configuration: only the keys the source gave. */
export type WidgetInput = Partial<Omit<WidgetConfig, 'experts' | 'join'>> & { experts?: WidgetExpert[]; join?: JoinOptions };

const TEXT_MAX = 160;

/** `onlineText`, `online-text`, `ONLINE_TEXT` -> `online_text`. */
export function canonicalKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  return allowed.find((a) => a === s);
}

function clampInt(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : undefined;
}

function list(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return typeof v === 'string' ? v.split(',') : [];
}

function parseExperts(images: unknown, names: unknown): WidgetExpert[] {
  const urls = list(images);
  const labels = list(names);
  const out: WidgetExpert[] = [];
  for (let i = 0; i < urls.length && out.length < EXPERTS_MAX; i++) {
    const image = parseHttpsUrl((urls[i] ?? '').trim());
    if (image === null) continue;
    out.push({ image, name: cleanText(labels[i] ?? '', 60) ?? '' });
  }
  return out;
}

/**
 * Reduces an untrusted record (a `/brand` section, `dataset`, an options object) to a `WidgetInput`. Booleans accept
 * `true/false/1/0/yes/no/on/off`; an invalid value is dropped, so a typo never breaks the widget.
 */
export function parseWidgetInput(source: unknown): WidgetInput {
  if (!isRecord(source)) return {};
  const raw = new Map<string, unknown>();
  for (const [k, v] of Object.entries(source)) raw.set(canonicalKey(k), v);
  // the buttons of the panel may come as one object: { minimize, close, popup }
  const buttons = raw.get('buttons');
  if (isRecord(buttons)) {
    for (const [k, v] of Object.entries(buttons)) raw.set(`show_${canonicalKey(k)}`, v);
  }
  if (raw.has('check_online_status') && !raw.has('check_status')) raw.set('check_status', raw.get('check_online_status'));
  const out: WidgetInput = {};
  const bool = (key: string): boolean | undefined => toBoolean(raw.get(key));

  const enabled = bool('enabled');
  if (enabled !== undefined) out.enabled = enabled;
  const roomRaw = raw.get('room_id') ?? raw.get('room');
  const room = typeof roomRaw === 'string' ? roomRaw.trim() : '';
  if (room !== '') out.room = room; // validated by the user of the value (isValidRoomId)
  const theme = oneOf(raw.get('theme'), WIDGET_THEMES);
  if (theme !== undefined) out.theme = theme;
  const state = oneOf(raw.get('state'), WIDGET_STATES);
  if (state !== undefined) out.state = state;
  const position = oneOf(raw.get('position'), WIDGET_POSITIONS);
  if (position !== undefined) out.position = position;
  for (const [key, prop] of [
    ['draggable', 'draggable'],
    ['show_minimize', 'showMinimize'],
    ['show_close', 'showClose'],
    ['show_popup', 'showPopup'],
    ['popup', 'popup'],
    ['check_status', 'checkStatus'],
  ] as const) {
    const v = bool(key);
    if (v !== undefined) out[prop] = v;
  }
  for (const [key, prop] of [
    ['title', 'title'],
    ['subtitle', 'subtitle'],
    ['online_text', 'onlineText'],
    ['offline_text', 'offlineText'],
    ['button_label', 'buttonLabel'],
  ] as const) {
    const v = cleanText(raw.get(key), TEXT_MAX);
    if (v !== undefined) out[prop] = v;
  }
  if (raw.has('expert_images') || raw.has('experts')) {
    const experts = raw.get('experts');
    out.experts = Array.isArray(experts) && experts.every(isRecord)
      ? parseExperts(experts.map((e) => e['image']), experts.map((e) => e['name']))
      : parseExperts(raw.get('expert_images'), raw.get('expert_names'));
  }
  const interval = clampInt(raw.get('status_interval'), 1, 86_400);
  if (interval !== undefined) out.statusIntervalMs = clampInterval(interval * 1000);
  const width = clampInt(raw.get('width'), PANEL_WIDTH.min, PANEL_WIDTH.max);
  if (width !== undefined) out.width = width;
  const height = clampInt(raw.get('height'), PANEL_HEIGHT.min, PANEL_HEIGHT.max);
  if (height !== undefined) out.height = height;
  return out;
}

/** The join options of the embedder (never read from `/brand`). */
export function parseJoinInput(source: unknown): JoinOptions {
  return isRecord(source) ? pickJoinOptions(Object.fromEntries(Object.entries(source).map(([k, v]) => [canonicalKey(k), v]))) : {};
}

/** Merges inputs left to right over the defaults: the last one that has a key wins. */
export function resolveWidgetConfig(...inputs: readonly WidgetInput[]): WidgetConfig {
  const merged: WidgetConfig = { ...DEFAULT_WIDGET_CONFIG, experts: [], join: {} };
  for (const input of inputs) {
    const { join, experts, ...rest } = input;
    Object.assign(merged, rest);
    if (experts !== undefined) merged.experts = experts;
    if (join !== undefined) merged.join = { ...merged.join, ...join };
  }
  return merged;
}

/** The section `widget` of the `/brand` answer `{message: <brand>|false}`; `{}` for anything else. */
export function widgetSectionOf(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) return {};
  const message = body['message'];
  if (!isRecord(message)) return {};
  const widget = message['widget'];
  return isRecord(widget) ? widget : {};
}

/** `GET <origin>/brand` -> its `widget` section; never rejects (a failure is "no brand config"). */
export async function fetchWidgetSection(origin: string, fetchImpl: typeof fetch = (...a) => fetch(...a), signal?: AbortSignal): Promise<Record<string, unknown>> {
  try {
    const res = await fetchImpl(`${origin}/brand`, {
      headers: { Accept: 'application/json' },
      credentials: origin === '' ? 'same-origin' : 'omit',
      ...(signal === undefined ? {} : { signal }),
    });
    if (!res.ok) return {};
    return widgetSectionOf(await res.json());
  } catch {
    return {};
  }
}
