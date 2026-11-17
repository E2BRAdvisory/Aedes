import { isValidRoomId } from './joinParams';

export const RECENT_ROOM_KEY = 'aedes:recent-room';
export const AUTOJOIN_KEY = 'aedes:autojoin';

/** Last room id joined (localStorage). Only the validated id: never a key, token or URL. */
export function getRecentRoom(): string | null {
  try {
    const v = window.localStorage.getItem(RECENT_ROOM_KEY);
    return isValidRoomId(v) ? v : null;
  } catch {
    return null;
  }
}

export function setRecentRoom(roomId: string): void {
  if (!isValidRoomId(roomId)) return;
  try {
    window.localStorage.setItem(RECENT_ROOM_KEY, roomId);
  } catch {
    /* ignore */
  }
}

/** Room to join after a successful login (sessionStorage); the room id only, never a URL. */
export function setAutoJoin(roomId: string): void {
  if (!isValidRoomId(roomId)) return;
  try {
    window.sessionStorage.setItem(AUTOJOIN_KEY, roomId);
  } catch {
    /* ignore */
  }
}

/** Returns and clears the pending auto-join room (validated again: storage is untrusted). */
export function takeAutoJoin(): string | null {
  try {
    const v = window.sessionStorage.getItem(AUTOJOIN_KEY);
    window.sessionStorage.removeItem(AUTOJOIN_KEY);
    return isValidRoomId(v) ? v : null;
  } catch {
    return null;
  }
}
