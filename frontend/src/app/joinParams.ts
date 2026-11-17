/**
 * Parsing of the join URL: `/join/<roomId>` and the MiroTalk-compatible `/join?room=...&name=...` form (names of the
 * parameters declared in 04). Every value is untrusted input: it is validated against the patterns generated from the
 * backend (`protocol.gen.ts`) before it reaches a store, a request or the DOM; an invalid optional parameter is dropped.
 *
 * `token` (peer JWT) and `#clavis` are read here and nowhere else: the token leaves the address bar through
 * `stripTokenFromUrl` and is kept in memory by `joinToken.ts`; the key stays in memory (and the fragment).
 * Neither is ever put in a query, a request body to the page server or a log line.
 */
import {
  AvatarDataURLMaxLen,
  Base64URL32Pattern,
  DisplayNameMaxLen,
  ReservedRoomIDs,
  RoomIDForbiddenSequence,
  RoomIDMaxLen,
  RoomIDPattern,
} from '../core/signaling/protocol.gen';

const ROOM_ID_RE = new RegExp(RoomIDPattern);
const CLAVIS_RE = new RegExp(Base64URL32Pattern);
const RESERVED = new Set(ReservedRoomIDs.map((id) => id.toLowerCase()));
const TOKEN_RE = /^[A-Za-z0-9._-]{1,4096}$/;
const DATA_AVATAR_RE = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const AVATAR_URL_MAX = 2048;
/** `room.join.durationSec` bound (protocol: 1..359999). */
export const DURATION_MAX_SEC = 359_999;

/** Same grammar as the server: charset and length, no `..`, not a reserved first path segment (case-insensitive). */
export function isValidRoomId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > RoomIDMaxLen) return false;
  if (!ROOM_ID_RE.test(value) || value.includes(RoomIDForbiddenSequence)) return false;
  return !RESERVED.has(value.toLowerCase());
}

export interface JoinParams {
  roomId: string;
  name?: string;
  avatar?: string;
  audio?: boolean;
  video?: boolean;
  screen?: boolean;
  chat?: boolean;
  hide?: boolean;
  notify?: boolean;
  noiseSuppression?: boolean;
  /** Seconds, 1..359999 (accepted as seconds, `MM:SS` or `HH:MM:SS`). */
  durationSec?: number;
  /** Peer JWT: presented only to the connect-token endpoint. */
  token?: string;
  /** Room key from `#clavis=`: in memory only. */
  clavis?: string;
}

export type JoinParse = { ok: true; params: JoinParams } | { ok: false; reason: 'missing_room' | 'invalid_room' };

const BOOLEAN_KEYS = ['audio', 'video', 'screen', 'chat', 'hide', 'notify', 'noiseSuppression'] as const;

export function parseBoolean(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  return undefined;
}

/** NFC, control characters removed, trimmed, cut at the display-name limit in code points; undefined when empty. */
export function sanitizeName(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const cleaned = raw.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  if (cleaned === '') return undefined;
  return Array.from(cleaned).slice(0, DisplayNameMaxLen).join('');
}

export function sanitizeAvatar(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  if (raw.startsWith('data:')) {
    return raw.length <= AvatarDataURLMaxLen && DATA_AVATAR_RE.test(raw) ? raw : undefined;
  }
  if (raw.length > AVATAR_URL_MAX) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function parseDuration(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parts = raw.trim().split(':');
  if (parts.length > 3 || parts.some((p) => !/^\d{1,6}$/.test(p))) return undefined;
  const nums = parts.map(Number);
  let total = 0;
  if (nums.length === 1) total = nums[0] ?? 0;
  else if (nums.length === 2) total = (nums[0] ?? 0) * 60 + (nums[1] ?? 0);
  else total = (nums[0] ?? 0) * 3600 + (nums[1] ?? 0) * 60 + (nums[2] ?? 0);
  return total >= 1 && total <= DURATION_MAX_SEC ? total : undefined;
}

export function parseClavis(hash: string): string | undefined {
  const raw = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash).get('clavis');
  return raw !== null && CLAVIS_RE.test(raw) ? raw : undefined;
}

/**
 * @param pathRoomId room id of `/join/<id>` (already decoded), or null for the query form
 * @param search `location.search`
 * @param hash `location.hash`
 */
export function parseJoinParams(pathRoomId: string | null, search: string, hash = ''): JoinParse {
  const query = new URLSearchParams(search);
  const rawRoom = pathRoomId ?? query.get('room');
  if (rawRoom === null || rawRoom === '') return { ok: false, reason: 'missing_room' };
  if (!isValidRoomId(rawRoom)) return { ok: false, reason: 'invalid_room' };
  const params: JoinParams = { roomId: rawRoom };
  const name = sanitizeName(query.get('name'));
  if (name !== undefined) params.name = name;
  const avatar = sanitizeAvatar(query.get('avatar'));
  if (avatar !== undefined) params.avatar = avatar;
  for (const key of BOOLEAN_KEYS) {
    const v = parseBoolean(query.get(key));
    if (v !== undefined) params[key] = v;
  }
  const duration = parseDuration(query.get('duration'));
  if (duration !== undefined) params.durationSec = duration;
  const token = query.get('token');
  if (token !== null && TOKEN_RE.test(token)) params.token = token;
  const clavis = parseClavis(hash);
  if (clavis !== undefined) params.clavis = clavis;
  return { ok: true, params };
}

/** Removes `token` from the address bar (history.replaceState), keeping the other parameters and the fragment. */
export function stripTokenFromUrl(loc: Location = window.location, hist: History = window.history): boolean {
  const query = new URLSearchParams(loc.search);
  if (!query.has('token')) return false;
  query.delete('token');
  const qs = query.toString();
  hist.replaceState(hist.state as unknown, '', `${loc.pathname}${qs === '' ? '' : `?${qs}`}${loc.hash}`);
  return true;
}
