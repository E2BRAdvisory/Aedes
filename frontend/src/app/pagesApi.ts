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
