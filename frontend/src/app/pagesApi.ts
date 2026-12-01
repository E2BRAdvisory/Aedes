import { isValidRoomId } from './joinParams';

/** REST calls of the entry pages (`/isRoomActive`, `/login`). Plain `fetch`, same origin, no secret in a URL. */
export type RoomActivity = 'active' | 'inactive' | 'unknown';

/** `unknown` = could not tell (403 open deployment, 429, 5xx, network); `retryAfterSec` from `Retry-After`. */
export interface RoomCheck {
  state: RoomActivity;
  retryAfterSec?: number;
}

export type LoginResult =
  | { ok: true; token: string; displayName: string; allowedRooms: string[] }
  | { ok: false; code: string; status: number; retryAfterSec?: number };

export interface PagesApi {
  isRoomActive(roomId: string, signal?: AbortSignal): Promise<RoomCheck>;
  login(username: string, password: string): Promise<LoginResult>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function readJson(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

export function createPagesApi(fetchImpl: typeof fetch = (...a) => fetch(...a)): PagesApi {
  const post = (path: string, body: unknown, signal?: AbortSignal) =>
    fetchImpl(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  return {
    async isRoomActive(roomId, signal) {
      try {
        const res = await post('/isRoomActive', { roomId }, signal);
        if (!res.ok) {
          const retry = Number(res.headers.get('Retry-After'));
          return { state: 'unknown', ...(Number.isFinite(retry) && retry > 0 ? { retryAfterSec: retry } : {}) };
        }
        const body = await readJson(res);
        if (isRecord(body) && typeof body['message'] === 'boolean') return { state: body['message'] ? 'active' : 'inactive' };
        return { state: 'unknown' };
      } catch {
        return { state: 'unknown' };
      }
    },
    async login(username, password) {
      let res: Response;
      try {
        res = await post('/login', { username, password });
      } catch {
        return { ok: false, code: 'network', status: 0 };
      }
      const body = await readJson(res);
      if (res.ok && isRecord(body) && typeof body['message'] === 'string') {
        const rooms = Array.isArray(body['allowedRooms']) ? body['allowedRooms'].filter((r): r is string => typeof r === 'string') : [];
        return { ok: true, token: body['message'], displayName: typeof body['displayname'] === 'string' ? body['displayname'] : username, allowedRooms: rooms };
      }
      const retry = Number(res.headers.get('Retry-After'));
      return {
        ok: false,
        status: res.status,
        code: isRecord(body) && typeof body['code'] === 'string' ? body['code'] : 'server.error',
        ...(Number.isFinite(retry) && retry > 0 ? { retryAfterSec: retry } : {}),
      };
    },
  };
}

// ---- P5-T30: active rooms (GET /api/v1/activeRooms) -------------------------------------------------------------------
export interface ActiveRoomRow {
  id: string;
  peers: number;
}

/** `disabled` = 403 `api.endpoint_disabled` (the operator did not turn the page on); `auth` = 401 or another 403 (key or sign-in needed). */
export type ActiveRoomsResult =
  | {
      ok: true;
      rooms: ActiveRoomRow[];
      /** Entries the server sent in this page, valid or not: the next page starts at the sum of these (the server counts them all). */
      received: number;
      /** rooms the server has in all (`X-Total-Count`), at least `rooms.length` */
      total: number;
    }
  | { ok: false; reason: 'disabled' | 'auth' | 'rate_limited' | 'error'; retryAfterSec?: number };

export interface ActiveRoomsApi {
  list(options?: { offset?: number; signal?: AbortSignal }): Promise<ActiveRoomsResult>;
}

/** Page size asked for (the server caps it at 500). */
export const ACTIVE_ROOMS_PAGE = 200;

/**
 * Reads the list of active rooms. The answer is untrusted: an entry without a valid room id or a whole-number peer count is dropped, and the
 * `join` URL of the answer is ignored (the page links to `/join/<id>` of this origin). Never throws; a network failure is `error`.
 */
export function createActiveRoomsApi(fetchImpl: typeof fetch = (...a) => fetch(...a)): ActiveRoomsApi {
  return {
    async list(options = {}) {
      const offset = Number.isInteger(options.offset) && (options.offset ?? 0) > 0 ? (options.offset ?? 0) : 0;
      let res: Response;
      try {
        res = await fetchImpl(`/api/v1/activeRooms?limit=${ACTIVE_ROOMS_PAGE}&offset=${offset}`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
      } catch {
        return { ok: false, reason: 'error' };
      }
      if (!res.ok) {
        const body = await readJson(res);
        const code = isRecord(body) && typeof body['code'] === 'string' ? body['code'] : '';
        const retry = Number(res.headers.get('Retry-After'));
        const retryAfterSec = Number.isFinite(retry) && retry > 0 ? { retryAfterSec: retry } : {};
        if (res.status === 403 && code === 'api.endpoint_disabled') return { ok: false, reason: 'disabled' };
        if (res.status === 401 || res.status === 403) return { ok: false, reason: 'auth' };
        if (res.status === 429) return { ok: false, reason: 'rate_limited', ...retryAfterSec };
        return { ok: false, reason: 'error', ...retryAfterSec };
      }
      const body = await readJson(res);
      if (!isRecord(body) || !Array.isArray(body['activeRooms'])) return { ok: false, reason: 'error' };
      const rooms: ActiveRoomRow[] = [];
      for (const item of body['activeRooms'] as unknown[]) {
        if (!isRecord(item)) continue;
        const id = item['id'];
        const peers = item['peers'];
        if (!isValidRoomId(id) || typeof peers !== 'number' || !Number.isInteger(peers) || peers < 0) continue;
        rooms.push({ id, peers });
      }
      const total = Number(res.headers.get('X-Total-Count'));
      const received = (body['activeRooms'] as unknown[]).length;
      return { ok: true, rooms, received, total: Number.isInteger(total) && total >= received ? total : received };
    },
  };
}
// ---- end P5-T30 -------------------------------------------------------------------------------------------------------
