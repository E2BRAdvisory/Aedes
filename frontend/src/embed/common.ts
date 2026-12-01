/**
 * Shared pieces of the embedding entry points (iframe API, widget, redirect bridge). Plain TypeScript: no React, no store,
 * no app code (eslint layer `embed`); only the generated protocol constants are shared with the app.
 *
 * Everything that crosses a page boundary here is untrusted input: the options of the embedding page, the `data-*`
 * attributes, the answers of `/brand` and the `postMessage` events. They are validated before they reach the DOM, a URL
 * or another window. The `#clavis` fragment never travels in any of these paths.
 */
import {
  AvatarDataURLMaxLen,
  DisplayNameMaxLen,
  ReservedRoomIDs,
  RoomIDForbiddenSequence,
  RoomIDMaxLen,
  RoomIDPattern,
} from '../core/signaling/protocol.gen';

/**
 * The permission delegation of the room iframe. It must match the `Permissions-Policy` the server sends (01 section 4.6):
 * without `camera` and `microphone` here the room cannot capture.
 */
export const IFRAME_ALLOW = 'camera; microphone; display-capture; fullscreen; clipboard-read; clipboard-write; web-share; autoplay';

/** `postMessage` vocabulary of the redirect bridge. */
export const REDIRECT_MESSAGE = 'aedes:redirect';
export const REDIRECT_ACK_MESSAGE = 'aedes:redirect-ack';
/** Query parameter the support widget adds when it opens the room in its own window. */
export const WIDGET_POPUP_PARAM = 'aedes_widget';

const ROOM_ID_RE = new RegExp(RoomIDPattern);
const RESERVED = new Set(ReservedRoomIDs.map((id) => id.toLowerCase()));
const TOKEN_RE = /^[A-Za-z0-9._-]{1,4096}$/;
const DATA_AVATAR_RE = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const DURATION_RE = /^\d{1,6}(?::\d{1,6}){0,2}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const URL_MAX = 2048;
/** C0 and C1 controls plus the line and paragraph separators (U+2028, U+2029). */
const CONTROLS = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const DOMAIN_FORBIDDEN = new RegExp(`[\\s\\x00-\\x1f\\\\${String.fromCharCode(0x2028, 0x2029)}]`);

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Same grammar as the server and as `app/joinParams.ts` (the layers keep the two files apart). */
export function isValidRoomId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > RoomIDMaxLen) return false;
  if (!ROOM_ID_RE.test(value) || value.includes(RoomIDForbiddenSequence)) return false;
  return !RESERVED.has(value.toLowerCase());
}

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\]|[^.]+\.localhost)$/i;

/**
 * The origin of an Aedes deployment from what the embedding page wrote: `host[:port]` or an http(s) URL. Only the origin is
 * kept (path, query and fragment are dropped, so a `#clavis` pasted into the domain cannot leak into the frame URL). Plain
 * `http` is accepted for loopback hosts only. `null` when it is not a usable origin.
 */
export function parseDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (s === '' || s.length > 300 || DOMAIN_FORBIDDEN.test(s)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.hostname === '' || url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && LOOPBACK.test(url.hostname)) return url.origin;
  return null;
}

/** An absolute http(s) URL without credentials, at most 2048 characters; `null` otherwise. */
export function parseHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return null;
  return url;
}

/** An https URL (images of the experts, avatar): no credentials, at most 2048 characters. */
export function parseHttpsUrl(raw: unknown): string | null {
  const url = parseHttpUrl(raw);
  return url !== null && url.protocol === 'https:' ? url.href : null;
}

/** Control characters out, NFC, trimmed, cut in code points; `undefined` when nothing is left. */
export function cleanText(raw: unknown, maxCodePoints: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.normalize('NFC').replace(CONTROLS, '').trim();
  if (cleaned === '') return undefined;
  return Array.from(cleaned).slice(0, maxCodePoints).join('');
}

/** The join options an embedder may pass; each one is validated and an invalid optional value is dropped. */
export interface JoinOptions {
  name?: string;
  avatar?: string;
  audio?: boolean;
  video?: boolean;
  screen?: boolean;
  chat?: boolean;
  hide?: boolean;
  notify?: boolean;
  /** Seconds (number) or `MM:SS` / `HH:MM:SS` (string). */
  duration?: number | string;
  /** Peer JWT; the app reads it from the address bar and keeps it in memory at once. */
  token?: string;
}

const JOIN_BOOLEANS = ['audio', 'video', 'screen', 'chat', 'hide', 'notify'] as const;

export function toBoolean(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return undefined;
}

function cleanAvatar(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw.startsWith('data:')) return raw.length <= AvatarDataURLMaxLen && DATA_AVATAR_RE.test(raw) ? raw : undefined;
  return parseHttpsUrl(raw) ?? undefined;
}

function cleanDuration(raw: unknown): string | undefined {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 1 && raw <= 359_999 ? String(raw) : undefined;
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  if (!DURATION_RE.test(s)) return undefined;
  const total = s.split(':').map(Number).reduce((acc, p) => acc * 60 + p, 0);
  return total >= 1 && total <= 359_999 ? s : undefined;
}

/** Picks and validates the join options out of an untrusted record (an options object, `data-*`, a query). */
export function pickJoinOptions(source: Record<string, unknown>): JoinOptions {
  const out: JoinOptions = {};
  const name = cleanText(source['name'], DisplayNameMaxLen);
  if (name !== undefined) out.name = name;
  const avatar = cleanAvatar(source['avatar']);
  if (avatar !== undefined) out.avatar = avatar;
  for (const key of JOIN_BOOLEANS) {
    const v = toBoolean(source[key]);
    if (v !== undefined) out[key] = v;
  }
  const duration = cleanDuration(source['duration']);
  if (duration !== undefined) out.duration = duration;
  const token = source['token'];
  if (typeof token === 'string' && TOKEN_RE.test(token)) out.token = token;
  return out;
}

/** The query parameters of the join URL for validated options (`room` is the path of the URL, not a parameter). */
export function joinSearchParams(options: JoinOptions): URLSearchParams {
  const q = new URLSearchParams();
  if (options.name !== undefined) q.set('name', options.name);
  if (options.avatar !== undefined) q.set('avatar', options.avatar);
  for (const key of JOIN_BOOLEANS) {
    const v = options[key];
    if (v !== undefined) q.set(key, v ? 'true' : 'false');
  }
  if (options.duration !== undefined) q.set('duration', String(options.duration));
  if (options.token !== undefined) q.set('token', options.token);
  return q;
}

/** `<origin>/join/<room>?...`: the room goes in the path (`/join?room=` stays the MiroTalk-compatible form of the app). */
export function buildJoinUrl(origin: string, room: string, options: JoinOptions, extra?: Record<string, string>): string {
  const q = joinSearchParams(options);
  if (extra !== undefined) for (const [k, v] of Object.entries(extra)) q.set(k, v);
  const qs = q.toString();
  return `${origin}/join/${encodeURIComponent(room)}${qs === '' ? '' : `?${qs}`}`;
}

export function isMessageId(v: unknown): v is string {
  return typeof v === 'string' && MESSAGE_ID_RE.test(v);
}

/** The window of the page that embeds this one, or `null` when this window is not framed (or the browser hides it). */
export function framedParent(win: Window): Window | null {
  try {
    return win.parent !== win ? win.parent : null;
  } catch {
    return null;
  }
}
