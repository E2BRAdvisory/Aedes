/**
 * Singleton wiring between the components of `src/app` / `src/features` and the engine in `src/core` (the only file
 * of `src/app` allowed to import core values, 01 section 2.6). APPEND-ONLY: every task adds its own block.
 */
import { createPagesApi, type PagesApi } from './pagesApi';
import type { JoinParams } from './joinParams';
import { isInternalPath, matchRoute, navigate } from './navigation';
import { setAutoJoin } from './recentRoom';
import type { DenyReason } from '../core/signaling/protocol.gen';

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

// ---- P4-T12: prejoin ------------------------------------------------------------------------------------------------

export type PrejoinDeviceKind = 'mic' | 'cam' | 'speaker';

/** A `media.notice` as the prejoin shows it (`notice.<code>` in the toasts namespace; `message` is the English fallback). */
export interface PrejoinNotice {
  level: 'info' | 'warn' | 'error';
  code: string;
  source: 'audio' | 'video' | 'screen' | 'speaker';
  message: string;
}

/**
 * Local media as the prejoin needs it; the wiring implements it on `core/media` `LocalMedia`. Streams and devices are
 * published through `mediaStore` (the components read them there); these are only the commands. Every method must be
 * safe to call repeatedly and must never throw (failures arrive as notices).
 */
export interface PrejoinMedia {
  /** Enumerates the devices into `mediaStore.devices` (labels appear once a permission is granted). */
  refreshDevices(): Promise<void>;
  startMic(): Promise<void>;
  startCam(): Promise<void>;
  setMicEnabled(enabled: boolean): void;
  setCamEnabled(enabled: boolean): void;
  selectDevice(kind: PrejoinDeviceKind, deviceId: string | null): Promise<void>;
  /** `media.notice` events; returns the unsubscribe function. */
  onNotice(listener: (notice: PrejoinNotice) => void): () => void;
  /** The prejoin was left WITHOUT joining: stop the preview tracks. (After a join the tracks stay: the room owns them.) */
  releasePreview(): void;
}

const NO_MEDIA: PrejoinMedia = {
  refreshDevices: () => Promise.resolve(),
  startMic: () => Promise.resolve(),
  startCam: () => Promise.resolve(),
  setMicEnabled: () => undefined,
  setCamEnabled: () => undefined,
  selectDevice: () => Promise.resolve(),
  onNotice: () => () => undefined,
  releasePreview: () => undefined,
};

let prejoinMedia: PrejoinMedia = NO_MEDIA;

export function getPrejoinMedia(): PrejoinMedia {
  return prejoinMedia;
}

/** Injection point (and test seam). Returns the previous implementation. */
export function setPrejoinMedia(media: PrejoinMedia | null): PrejoinMedia {
  const previous = prejoinMedia;
  prejoinMedia = media ?? NO_MEDIA;
  return previous;
}

/** Result of one `room.join` attempt, already translated from the typed responses of the protocol (02 section 5.3). */
export type PrejoinJoinOutcome =
  /** `room.joined` or `lobby.waiting`: the prejoin is over. */
  | { kind: 'accepted' }
  /** `room.denied`, fields as in the payload (`loginUrl` is the relative URL already validated by the signaling client). */
  | { kind: 'denied'; reason: DenyReason; detail?: string; retryAfterMs?: number; loginUrl?: string }
  /** `room.name_taken`. */
  | { kind: 'name_taken' }
  /** The server refused `avatar`: the prejoin retries without it. */
  | { kind: 'avatar_rejected' }
  /** Anything else: a registry error code (`error.<code>` in the toasts namespace) or `unknown`. */
  | { kind: 'error'; code: string };

/**
 * Sends `room.join` for the prejoin. `password` is the room password typed in the dialog: the implementation puts it in
 * the request body and nowhere else (not in a store, log, URL or error message). When the outcome is `accepted` the
 * session is joined: `RoomSession.start(request)` must then adopt it instead of joining a second time.
 * While no implementation is registered (`getPrejoinJoin()` is null) the prejoin hands over synchronously on Join and
 * `RoomSession.start` performs the join (no password or name_taken handling is possible in that mode).
 */
export interface PrejoinJoin {
  submit(request: JoinParams, password: string | undefined, signal: AbortSignal): Promise<PrejoinJoinOutcome>;
}

let prejoinJoin: PrejoinJoin | null = null;

export function getPrejoinJoin(): PrejoinJoin | null {
  return prejoinJoin;
}

/** Injection point (and test seam). Returns the previous implementation. */
export function setPrejoinJoin(join: PrejoinJoin | null): PrejoinJoin | null {
  const previous = prejoinJoin;
  prejoinJoin = join;
  return previous;
}

/**
 * `room.denied{unauthorized, loginUrl}`: sends the user to the login. Only a same-origin relative URL is followed
 * (re-checked here, the server value is untrusted); the room id is remembered (id only) so that the login returns to
 * the room. SPA pages are reached with the router, server-rendered ones (OIDC start) with a full navigation.
 * Returns false when the URL was refused.
 */
export function redirectToLogin(loginUrl: string, roomId: string): boolean {
  if (!isInternalPath(loginUrl)) return false;
  setAutoJoin(roomId);
  const path = loginUrl.split(/[?#]/, 1)[0] ?? '/';
  const route = matchRoute(path);
  if (route.name === 'notFound' || route.name === 'pending') {
    window.location.assign(loginUrl);
    return true;
  }
  return navigate(loginUrl);
}
