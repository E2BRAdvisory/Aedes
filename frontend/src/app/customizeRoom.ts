/**
 * Builder of a join URL for the customize-room page: the options become the join parameters of 04 (`audio`, `video`, `screen`,
 * `chat`, `hide`, `notify`, `noiseSuppression`, `name`, `duration`) and the result is read back by `parseJoinParams`, so what the page
 * writes is exactly what the join page understands. Pure: no storage, no DOM. The `#clavis` fragment is appended by the caller
 * (`clavisFragment`) and only to the string that goes to the clipboard, the share sheet or the mail client: never to `location`.
 */
import { DURATION_MAX_SEC, isValidRoomId, sanitizeName } from './joinParams';

/** Start state of a media option: leave it to the join page (`default`, the parameter is omitted), force on, or force off. */
export type Tri = 'default' | 'on' | 'off';

export const TRI_KEYS = ['audio', 'video', 'screen', 'chat', 'hide', 'notify', 'noiseSuppression'] as const;
export type TriKey = (typeof TRI_KEYS)[number];

/** Presets of the duration menu, in minutes (`null` = no limit). The custom value is any whole number of minutes. */
export const DURATION_PRESETS_MIN: readonly (number | null)[] = [null, 15, 30, 45, 60, 90, 120];
/** The longest custom duration in whole minutes (`room.join.durationSec` is at most 359999 s). */
export const DURATION_MAX_MIN = Math.floor(DURATION_MAX_SEC / 60);

export interface CustomizeOptions {
  roomId: string;
  /** Display name the link pre-fills; empty = none. */
  name: string;
  /** Whole minutes, or `null` for no limit. */
  durationMin: number | null;
  tri: Readonly<Record<TriKey, Tri>>;
}

export type CustomizeError = 'room' | 'duration';

export type BuiltJoinUrl = { ok: true; url: string } | { ok: false; error: CustomizeError };

export function defaultTri(): Record<TriKey, Tri> {
  return { audio: 'default', video: 'default', screen: 'default', chat: 'default', hide: 'default', notify: 'default', noiseSuppression: 'default' };
}

/** `90` minutes to `01:30:00` (the `HH:MM:SS` form `parseDuration` accepts). */
export function formatDurationParam(minutes: number): string {
  const total = minutes * 60;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return [h, m, total % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

/** Whole minutes in 1..`DURATION_MAX_MIN` from the text of the custom field; `null` when it is not one. */
export function parseCustomMinutes(raw: string): number | null {
  const s = raw.trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= DURATION_MAX_MIN ? n : null;
}

/** `origin` is `window.location.origin`: only its scheme and host are used. The room id and every value are percent-encoded. */
export function buildJoinUrl(origin: string, options: CustomizeOptions, fragment = ''): BuiltJoinUrl {
  if (!isValidRoomId(options.roomId)) return { ok: false, error: 'room' };
  const d = options.durationMin;
  if (d !== null && (!Number.isInteger(d) || d < 1 || d > DURATION_MAX_MIN)) return { ok: false, error: 'duration' };
  const parts: string[] = [];
  for (const key of TRI_KEYS) {
    const v = options.tri[key];
    if (v !== 'default') parts.push(`${key}=${v === 'on' ? 'true' : 'false'}`);
  }
  const name = sanitizeName(options.name);
  if (name !== undefined) parts.push(`name=${encodeURIComponent(name)}`);
  if (d !== null) parts.push(`duration=${formatDurationParam(d)}`);
  const query = parts.length === 0 ? '' : `?${parts.join('&')}`;
  return { ok: true, url: `${origin}/join/${encodeURIComponent(options.roomId)}${query}${fragment}` };
}

/** The fragment that carries a key to the page (`core/crypto/clavis` `CLAVIS_FRAGMENT_KEY`; a test keeps the two equal). */
export function clavisFragment(key: string): string {
  return `#clavis=${key}`;
}
