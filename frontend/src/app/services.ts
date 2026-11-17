/**
 * Singleton wiring between the components of `src/app` / `src/features` and the engine in `src/core` (the only file
 * of `src/app` allowed to import core values, 01 section 2.6). APPEND-ONLY: every task adds its own block.
 */
import { createPagesApi, type PagesApi } from './pagesApi';
import type { JoinParams } from './joinParams';

// ---- P4-T06: entry pages -------------------------------------------------------------------------------------------

/** Command facade of the room engine, registered by the signaling/mesh wiring (P4-T05 and later). */
export interface RoomSession {
  /** Opens the signaling session and joins `request.roomId`. `request.token`/`clavis` stay in memory. */
  start(request: JoinParams): void;
  /** Leaves the room and releases connections, tracks, listeners and timers. */
  leave(): void;
}

let roomSession: RoomSession | null = null;

/** Injection point: the engine registers its session facade here. Returns the previous one. */
export function setRoomSession(session: RoomSession | null): RoomSession | null {
  const previous = roomSession;
  roomSession = session;
  return previous;
}

export function getRoomSession(): RoomSession | null {
  return roomSession;
}

let pagesApi: PagesApi = createPagesApi();

export function getPagesApi(): PagesApi {
  return pagesApi;
}

/** Test seam. */
export function setPagesApi(api: PagesApi): void {
  pagesApi = api;
}

export type WebRTCRequirement = 'RTCPeerConnection' | 'getUserMedia' | 'secureContext';

/** Capabilities the room needs; the lint layers keep these browser primitives out of the components. */
export function webrtcSupport(): { ok: boolean; missing: WebRTCRequirement[] } {
  const missing: WebRTCRequirement[] = [];
  if (typeof RTCPeerConnection === 'undefined') missing.push('RTCPeerConnection');
  const devices = (navigator as { mediaDevices?: { getUserMedia?: unknown } }).mediaDevices;
  if (typeof devices?.getUserMedia !== 'function') missing.push('getUserMedia');
  if (!window.isSecureContext) missing.push('secureContext');
  return { ok: missing.length === 0, missing };
}
