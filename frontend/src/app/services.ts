/**
 * Singleton wiring between the components of `src/app` / `src/features` and the engine in `src/core` (the only file
 * of `src/app` allowed to import core values, 01 section 2.6). APPEND-ONLY: every task adds its own block.
 */
import { DocumentPip, isEmbeddedPage, isVideoInPip, isVideoPipSupported, toggleVideoPip } from '../core/media/pip';
import { WakeLockController } from '../core/media/wakeLock';
import { fullscreenElement, isFullscreenActive, isFullscreenSupported, subscribeFullscreen, toggleFullscreen } from '../core/media/fullscreen';
import { downloadBlob, snapshotFileName, snapshotRoom, snapshotVideo } from '../core/media/snapshot';
import { startIceProbe, type IceProbeHandle } from '../core/webrtc/iceProbe';
import { createPagesApi, type PagesApi } from './pagesApi';
import type { JoinParams } from './joinParams';
import { isInternalPath, matchRoute, navigate } from './navigation';
import { setAutoJoin } from './recentRoom';
import type { DenyReason } from '../core/signaling/protocol.gen';
import type { EventBus } from '../core/events/EventBus';
import type { PeerStats, QualityGrade, QualityThresholds } from '../core/webrtc/StatsMonitor';
import type { CamProcessor } from '../core/media/types';
import { createBrowserVbgDeps } from '../core/media/vbg/browser';
import { EffectsController, type EffectsState } from '../core/media/vbg/EffectsController';
import { createBrowserImageCodec, VbgImageStore, type AddResult, type ImageSummary } from '../core/media/vbg/imageStore';
import { paintPreset, findPreset, PRESET_SIZE } from '../core/media/vbg/presets';
import { VbgPipeline, type VbgMode } from '../core/media/vbg/VbgPipeline';
import { settingsStore } from '../store/settingsStore';
import { ClavisKey, parseClavisValue, readClavisFragment, storeClavis, type FragmentEnv } from '../core/crypto/clavis';
import { createFingerprintAuth, type FingerprintAuth } from '../core/crypto/fingerprint';
import { createSealingRelayCodec, type RelayCodec } from '../core/signaling/codec';
import type { FieldSealer } from '../core/signaling/sealedFields';
import { roomStore } from '../store/roomStore';
import type { TrackChangePort } from '../core/media/types';
import { createMeshEngine, type MeshEngine, type MeshEngineOptions } from '../core/webrtc/MeshController';
import { createPushToTalk } from '../core/input/pushToTalk';
import { createShortcutController, PTT_ACTION, SHORTCUT_DEFS, type ShortcutHandlers } from '../core/input/shortcuts';
import { announce } from '../ui/announcer';
import { playSound } from '../ui/sounds';
import { DEFAULT_FILE_MAX_BYTES, FileTransfer, type AcceptResult, type FileTransferOptions, type SendRefusal } from '../core/webrtc/FileTransfer'; // P5-T04
import type { DataChannelMux } from '../core/webrtc/DataChannelMux'; // P5-T04
import type { SignalingClient as FileSignalingClient } from '../core/signaling/SignalingClient'; // P5-T04
import { transferStore } from '../store/transferStore'; // P5-T04
import { peersStore } from '../store/peersStore'; // P5-T04
import type { EditorSession, EditorSessionOptions, EditorSignals } from '../core/collab/yjs/EditorSession';
import { isSafeMediaUrl } from '../core/signaling/safeUrl';
import { collabStore } from '../store/collabStore';
import { AudioMixer, createAudioContext } from '../core/media/audioMix'; // P5-T18
import { detectPlatform, type TransceiverRole } from '../core/media/types'; // P5-T18
import { Recorder, type RecorderOptions, type RecordingOutcome, type RecordingSnapshot, type RecordingSource, type StartOutcome as RecordingStartOutcome } from '../core/media/recorder/Recorder'; // P5-T18
import { formatElapsed } from '../core/media/recorder/mime'; // P5-T18
import { openRecordingSink, type SavePicker } from '../core/media/recorder/sinks'; // P5-T18
import type { SignalingClient as RecordingSignalingClient } from '../core/signaling/SignalingClient'; // P5-T18
import { newObjectId as newWhiteboardObjectId, WhiteboardSync, type WbEnv, type WbPointerView, type WbPort, type WbResult, type WbSyncState, type WhiteboardSyncOptions } from '../core/collab/whiteboard/sync'; // P5-T05
import type { WbChange, WbEntry } from '../core/collab/whiteboard/model'; // P5-T05
import type { WbAction } from '../core/signaling/protocol.gen'; // P5-T05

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

// ---- P4-T15: Instrumenta (control dock) ---------------------------------------------------------------------------

export type DeviceKind = 'mic' | 'cam' | 'speaker';

/** What this browser can do; the dock hides the controls that would not work (read from here, never from `navigator`). */
export interface MediaSupport {
  /** `getDisplayMedia` exists (false on iOS and most Android browsers). */
  screen: boolean;
  /** `setSinkId` exists (audio output selection). */
  speaker: boolean;
}

/**
 * Commands of the local media engine (`LocalMedia` + peer status), registered by the wiring that mounts the room page.
 * Every command rejects on failure after the engine has published `media.notice`; the store keeps the real state.
 * `startScreen` is called synchronously inside the click handler (user activation): implementations must call
 * `getDisplayMedia` before the first `await`.
 */
export interface MediaCommands {
  support(): MediaSupport;
  /** Mutes/unmutes the microphone (starts it when it was never started) and publishes `peer.status{audio}`. */
  setMicEnabled(on: boolean): Promise<void>;
  startCam(): Promise<void>;
  stopCam(): Promise<void>;
  startScreen(): Promise<void>;
  stopScreen(): Promise<void>;
  /** `null` = system default. */
  selectDevice(kind: DeviceKind, deviceId: string | null): Promise<void>;
  /** Switches between front and back camera (`facingMode` exact). */
  swapCamera(): Promise<void>;
}

/** Room commands the dock needs besides `RoomSession.start`. */
export interface RoomCommands {
  /** Publishes `peer.status{hand}`. */
  raiseHand(on: boolean): Promise<void>;
  /** Leaves the room (`room.leave`, tracks and connections released). Idempotent. */
  leave(): void;
}

/** Safe defaults: nothing is supported and every command is a no-op, so an unwired dock never throws. */
export const nullMediaCommands: MediaCommands = {
  support: () => ({ screen: false, speaker: false }),
  setMicEnabled: () => Promise.resolve(),
  startCam: () => Promise.resolve(),
  stopCam: () => Promise.resolve(),
  startScreen: () => Promise.resolve(),
  stopScreen: () => Promise.resolve(),
  selectDevice: () => Promise.resolve(),
  swapCamera: () => Promise.resolve(),
};

export const nullRoomCommands: RoomCommands = {
  raiseHand: () => Promise.resolve(),
  leave: () => {
    getRoomSession()?.leave();
  },
};

/** Command facades. Replace members with `setMediaCommands` / `setRoomCommands` (they are read at call time). */
export const services: { media: MediaCommands; room: RoomCommands } = {
  media: nullMediaCommands,
  room: nullRoomCommands,
};

/** Injection point for the media wiring. Returns the previous commands. */
export function setMediaCommands(commands: MediaCommands | null): MediaCommands {
  const previous = services.media;
  services.media = commands ?? nullMediaCommands;
  return previous;
}

/** Injection point for the room wiring. Returns the previous commands. */
export function setRoomCommands(commands: RoomCommands | null): RoomCommands {
  const previous = services.room;
  services.room = commands ?? nullRoomCommands;
  return previous;
}
// ---- end P4-T15 ----------------------------------------------------------------------------------------------------

// ---- P4-T17: moderation, room end states ---------------------------------------------------------------------------

/** Outcome of a moderation command: `ok` only once the server confirmed (ack); `code` is a stable error-registry code. */
export type ModerationOutcome = { ok: true; banned?: boolean } | { ok: false; code: string };

/** Command facade of the moderation requests (02 section 5.6, 5.3). Omitting `target` = every other member. */
export interface ModerationService {
  mute(target?: string): Promise<ModerationOutcome>;
  hide(target?: string): Promise<ModerationOutcome>;
  stopScreen(target?: string): Promise<ModerationOutcome>;
  kick(target: string, reason?: string): Promise<ModerationOutcome>;
  ban(target: string, reason?: string): Promise<ModerationOutcome>;
  ejectAll(reason?: string): Promise<ModerationOutcome>;
  /** `password` sets the room password (`room.lock`); `null` clears it (`room.unlock`). Never logged, never stored. */
  setRoomLock(password: string | null): Promise<ModerationOutcome>;
  setJoinLock(enabled: boolean): Promise<ModerationOutcome>;
}

const unavailable = (): Promise<ModerationOutcome> => Promise.resolve({ ok: false, code: 'client.disconnected' });

/** Inert default: every command answers "not available" until the signaling wiring registers the real one. */
export const inertModerationService: ModerationService = {
  mute: unavailable,
  hide: unavailable,
  stopScreen: unavailable,
  kick: unavailable,
  ban: unavailable,
  ejectAll: unavailable,
  setRoomLock: unavailable,
  setJoinLock: unavailable,
};

let moderationService: ModerationService = inertModerationService;

export const moderation: ModerationService = {
  mute: (t) => moderationService.mute(t),
  hide: (t) => moderationService.hide(t),
  stopScreen: (t) => moderationService.stopScreen(t),
  kick: (t, r) => moderationService.kick(t, r),
  ban: (t, r) => moderationService.ban(t, r),
  ejectAll: (r) => moderationService.ejectAll(r),
  setRoomLock: (p) => moderationService.setRoomLock(p),
  setJoinLock: (e) => moderationService.setJoinLock(e),
};

/** Injection point (signaling wiring, tests). Returns the previous implementation; `null` restores the inert one. */
export function setModerationService(service: ModerationService | null): ModerationService {
  const previous = moderationService;
  moderationService = service ?? inertModerationService;
  return previous;
}

/** Local media obligations on a received `moderation.*`; same shape as `ModerationReceiver` of the store bindings. */
export interface ModerationMedia {
  muteMic(): void;
  stopCamera(): void;
  stopScreen(): void;
  setNoiseSuppression(enabled: boolean): void;
}

let moderationMedia: ModerationMedia | null = null;

export function setModerationMedia(media: ModerationMedia | null): ModerationMedia | null {
  const previous = moderationMedia;
  moderationMedia = media;
  return previous;
}

/** Lazy getter handed to `bindStores(bus, { moderation: getModerationMedia })`. */
export function getModerationMedia(): ModerationMedia | null {
  return moderationMedia;
}

let sessionRestart: (() => void) | null = null;

/** Registers the "fresh session" action of the signaling client (`SignalingClient.restart()`). */
export function setSessionRestart(restart: (() => void) | null): void {
  sessionRestart = restart;
}

/** "Use here" after close 4007 and "rejoin" after 4006: starts a fresh session. False when nothing is registered. */
export function restartSession(): boolean {
  if (sessionRestart === null) return false;
  sessionRestart();
  return true;
}

/** Same-origin check of a server-provided `loginUrl` (relative path only; no scheme, no `//host`, no control characters). */
export function isSafeLoginUrl(url: string): boolean {
  if (!/^\/(?![/\\])/.test(url) || url.includes('\\')) return false;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return false;
  }
  return true;
}

/** Full navigation to the login page; refuses anything that is not a same-origin path. */
export function openLoginPage(url: string | undefined): boolean {
  if (url === undefined || !isSafeLoginUrl(url)) return false;
  window.location.assign(url);
  return true;
}

// P5-T19 — picture-in-picture, Document PiP, wake lock, snapshots, fullscreen.
// Defaults are the browser-backed helpers of `core/media` (they degrade to "unsupported" when an API is missing);
// tests and the app shell can replace them with `setMediaTools`.

export type { PipResult, DocumentPipResult } from '../core/media/pip';
export type { FullscreenResult } from '../core/media/fullscreen';
export type { SnapshotResult } from '../core/media/snapshot';
export type { WakeLockState } from '../core/media/wakeLock';

export interface MediaTools {
  videoPip: {
    isSupported(video: HTMLVideoElement | null): boolean;
    isActive(video: HTMLVideoElement | null): boolean;
    toggle(video: HTMLVideoElement | null): ReturnType<typeof toggleVideoPip>;
  };
  documentPip: Pick<DocumentPip, 'isSupported' | 'isOpen' | 'getContainer' | 'subscribe' | 'open' | 'close' | 'dispose'>;
  wakeLock: Pick<WakeLockController, 'isSupported' | 'getState' | 'isManual' | 'subscribe' | 'setManual' | 'setAuto' | 'dispose'>;
  fullscreen: {
    isSupported(el: HTMLElement | null): boolean;
    isActive(el: HTMLElement | null): boolean;
    toggle(el: HTMLElement | null): ReturnType<typeof toggleFullscreen>;
    subscribe(cb: () => void): () => void;
    /** Identity of the fullscreen element, for `useSyncExternalStore` snapshots. */
    current(): Element | null;
  };
  snapshot: {
    video: typeof snapshotVideo;
    room: typeof snapshotRoom;
    fileName: typeof snapshotFileName;
    download(blob: Blob, fileName: string): void;
  };
  isEmbedded(): boolean;
}

function defaultMediaTools(): MediaTools {
  return {
    videoPip: {
      isSupported: (v) => isVideoPipSupported(v),
      isActive: (v) => isVideoInPip(v),
      toggle: (v) => toggleVideoPip(v),
    },
    documentPip: new DocumentPip(),
    wakeLock: new WakeLockController(),
    fullscreen: {
      isSupported: (el) => isFullscreenSupported(el),
      isActive: (el) => isFullscreenActive(el),
      toggle: (el) => toggleFullscreen(el),
      subscribe: (cb) => subscribeFullscreen(cb),
      current: () => fullscreenElement(),
    },
    snapshot: { video: snapshotVideo, room: snapshotRoom, fileName: snapshotFileName, download: (b, n) => { downloadBlob(b, n); } },
    isEmbedded: () => isEmbeddedPage(),
  };
}

let mediaTools: MediaTools | null = null;

/** Lazily built so that importing the module touches no browser API. */
export function getMediaTools(): MediaTools {
  mediaTools ??= defaultMediaTools();
  return mediaTools;
}

/** Injection point (and test seam). `null` restores the defaults. Returns the previous tools (not disposed). */
export function setMediaTools(tools: MediaTools | null): MediaTools | null {
  const previous = mediaTools;
  mediaTools = tools;
  return previous;
}

/** Room exit: closes the Document PiP window and releases the wake lock of the current tools. */
export function disposeMediaTools(): void {
  mediaTools?.documentPip.dispose();
  mediaTools?.wakeLock.dispose();
  mediaTools = null;
}

/** Builds a Document PiP controller (tests inject a fake window; the app uses the default tools). */
export function createDocumentPip(options?: ConstructorParameters<typeof DocumentPip>[0]): DocumentPip {
  return new DocumentPip(options);
}

// ---- P5-T16: virtual background ------------------------------------------------------------------------------------

/** What the UI (`features/settings/VideoEffects`, `features/prejoin/EffectPreview`) may do with the background effect. */
export interface EffectsApi {
  getState: () => EffectsState;
  subscribe: (listener: () => void) => () => void;
  /** Ids of the built-in presets (`preset:*`). */
  listPresets: () => readonly string[];
  /** Select the effect; `imageId` is an asset id (`preset:*` or `custom:*`). Never throws. */
  setVirtualBackground: (mode: VbgMode, imageId?: string | null) => Promise<void>;
  /** Validate and store a user file (never uploaded). Does not select it. */
  saveCustomImage: (file: File) => Promise<AddResult>;
  deleteCustomImage: (id: string) => Promise<void>;
  refreshImages: () => Promise<void>;
}
export type { EffectsState, AddResult, ImageSummary };

const INERT_EFFECTS_STATE: EffectsState = { mode: 'off', imageId: null, status: 'off', holdingVideo: false, busy: false, images: [] };
const inertEffects: EffectsApi = {
  getState: () => INERT_EFFECTS_STATE,
  subscribe: () => () => undefined,
  listPresets: () => [],
  setVirtualBackground: () => Promise.resolve(),
  saveCustomImage: () => Promise.resolve({ ok: false, code: 'storage' }),
  deleteCustomImage: () => Promise.resolve(),
  refreshImages: () => Promise.resolve(),
};

let effects: EffectsApi = inertEffects;

/** The effects facade; inert (everything off, nothing happens) until the media wiring registers the real one. */
export function getEffects(): EffectsApi {
  return effects;
}

/** Injection point (media wiring and tests). `null` restores the inert default. Returns the previous one. */
export function setEffects(api: EffectsApi | null): EffectsApi {
  const previous = effects;
  effects = api ?? inertEffects;
  return previous;
}

export interface EffectsService {
  api: EffectsApi;
  /** Pass to `LocalMedia` (`camProcessor` option or `setCamProcessor`). */
  processor: CamProcessor;
  /** Feed `qualityLimitationReason` of the camera sender (RK-1). */
  reportQualityLimitation(reason: string | null | undefined): void;
  /** Apply the saved selection (`settingsStore.vbgMode` / `vbgImageId`). */
  restore(): Promise<void>;
  dispose(): void;
}

/** Real wiring of the virtual background (browser APIs). Notices go on the bus as `media.notice` (`notice.media.vbg_*`). */
export function createEffectsService(options: { bus: Pick<EventBus, 'emit'>; ios?: boolean }): EffectsService {
  const codec = createBrowserImageCodec();
  const store = new VbgImageStore({ idb: typeof indexedDB === 'undefined' ? undefined : indexedDB, codec, newId: () => crypto.randomUUID(), now: () => Date.now() });
  const deps = createBrowserVbgDeps();
  // eslint-disable-next-line prefer-const -- the pipeline callbacks need the controller, the controller needs the pipeline
  let controller: EffectsController;
  const pipeline = new VbgPipeline({
    deps,
    ios: options.ios === true,
    onRevert: (reason) => { controller.onRevert(reason); },
    onStatus: (status) => { controller.onPipelineStatus(status); },
    onHolding: (holding) => { controller.onHolding(holding); },
  });
  controller = new EffectsController({
    pipeline,
    store,
    closeBitmap: (b) => { deps.closeBitmap(b); },
    renderPreset: async (id) => {
      const preset = findPreset(id);
      if (preset === undefined || typeof OffscreenCanvas === 'undefined') return null;
      const canvas = paintPreset(preset, new OffscreenCanvas(PRESET_SIZE.width, PRESET_SIZE.height));
      if (canvas === null) return null;
      const bitmap = await createImageBitmap(canvas);
      return { bitmap, width: bitmap.width, height: bitmap.height };
    },
    notify: (level, code, message) => { options.bus.emit('media.notice', { level, code, source: 'video', message }); },
    persist: (mode, imageId) => {
      settingsStore.getState().set('vbgMode', mode);
      settingsStore.getState().set('vbgImageId', imageId);
    },
  });
  const api: EffectsApi = {
    getState: controller.getState,
    subscribe: controller.subscribe,
    listPresets: () => controller.listPresets(),
    setVirtualBackground: (mode, imageId) => controller.setVirtualBackground(mode, imageId),
    saveCustomImage: (file) => controller.saveCustomImage(file),
    deleteCustomImage: (id) => controller.deleteCustomImage(id),
    refreshImages: () => controller.refreshImages(),
  };
  return {
    api,
    processor: pipeline,
    reportQualityLimitation: (reason) => { controller.reportQualityLimitation(reason); },
    restore: async () => {
      await controller.refreshImages();
      const { vbgMode, vbgImageId } = settingsStore.getState();
      await controller.setVirtualBackground(vbgMode, vbgImageId);
    },
    dispose: () => {
      controller.dispose();
      void store.close();
    },
  };
}

// ---- P5-T21: tile view commands ------------------------------------------------------------------------------------

/**
 * Commands of the tile view menu that leave the browser. The default is inert (the local blur still shows), the real
 * wiring registers `setViewCommands` next to the other room commands.
 */
export interface ViewCommands {
  /** Publishes `peer.status{privacy}` (blur of the own tile as seen by the others). Rejects when it could not be sent. */
  setPrivacy(on: boolean): Promise<void>;
}

export const nullViewCommands: ViewCommands = {
  setPrivacy: () => Promise.resolve(),
};

/** Read at call time; replace the member with `setViewCommands`. */
export const viewServices: { commands: ViewCommands } = { commands: nullViewCommands };

/** Injection point for the view wiring. Returns the previous commands. */
export function setViewCommands(commands: ViewCommands | null): ViewCommands {
  const previous = viewServices.commands;
  viewServices.commands = commands ?? nullViewCommands;
  return previous;
}
// ---- end P5-T21 ----------------------------------------------------------------------------------------------------

// ---- P5-T17: RNNoise noise suppression -----------------------------------------------------------------------------

export type { NoiseMode, NoiseSuppressorOptions } from '../core/media/noise/NoiseSuppressor';

/**
 * Microphone noise suppression as the features and the moderation receiver need it; the wiring registers a
 * `NoiseSuppressor` (wrapped around the `LocalMedia` track port: `suppressor.port(meshPort)`). Methods never reject.
 */
export interface NoiseSuppressionService {
  /** User setting or `moderation.noise_suppression{enabled}`: on = RNNoise (native filter when it cannot run), off = raw mic. */
  setEnabled(enabled: boolean): Promise<void>;
  /** `noiseSuppression` join parameter: a boolean decides, `undefined` keeps the current wish. */
  applyJoinDefault(value: boolean | undefined): Promise<void>;
}

const INERT_NOISE: NoiseSuppressionService = {
  setEnabled: () => Promise.resolve(),
  applyJoinDefault: () => Promise.resolve(),
};

let noiseSuppressionService: NoiseSuppressionService = INERT_NOISE;

export function getNoiseSuppression(): NoiseSuppressionService {
  return noiseSuppressionService;
}

/** Injection point (and test seam). Returns the previous implementation. */
export function registerNoiseSuppression(service: NoiseSuppressionService | null): NoiseSuppressionService {
  const previous = noiseSuppressionService;
  noiseSuppressionService = service ?? INERT_NOISE;
  return previous;
}

/** Ready for the moderation receiver (P4-T17 `ModerationMedia.setNoiseSuppression`) and for the audio settings. */
export function setNoiseSuppression(enabled: boolean): Promise<void> {
  return noiseSuppressionService.setEnabled(enabled);
}

// ---- P4-T11 StatsMonitor ---- (wiring by P4-T13: it calls registerNetworkPanel with the StatsMonitor)
export type { PeerStats, QualityGrade, QualityThresholds };

let networkPanelSink: ((visible: boolean) => void) | null = null;
let networkPanelVisible = false;

/** Injection point (P4-T13): the StatsMonitor's `setPanelVisible`. Replays the current visibility. */
export function registerNetworkPanel(sink: ((visible: boolean) => void) | null): void {
  networkPanelSink = sink;
  sink?.(networkPanelVisible);
}

/** Called by the network panel: the full 1 s sampler runs only while it is visible. Inert without a monitor. */
export function setNetworkPanelVisible(visible: boolean): void {
  networkPanelVisible = visible;
  networkPanelSink?.(visible);
}
// ---- P4-T11 ---- end

// ---- P4-T18: #clavis relay E2EE and DTLS fingerprint attestation ---------------------------------------------------

export type { FingerprintAuth } from '../core/crypto/fingerprint';
export type { RelayCodec } from '../core/signaling/codec';

/**
 * What the UI may know about the room key: never the key, only its short fingerprint and counters.
 *  - `off`: no `#clavis` in the link;
 *  - `invalid`: the link carried a key that is not 32 base64url bytes; it was ignored and the room works without E2EE;
 *  - `pending`: a key was captured but the relay codec is not installed yet (messages are held, never sent in clear);
 *  - `error`: a key was expected but its derivation failed (no WebCrypto): sealable messages are REFUSED, not sent in
 *    clear, and nothing is readable;
 *  - `on`: the relay codec is installed and sealing (`fingerprint` is `xxxx xxxx xxxx xxxx`, to compare verbally).
 */
export interface ClavisSnapshot {
  readonly status: 'off' | 'invalid' | 'pending' | 'error' | 'on';
  readonly fingerprint: string | null;
  /** Peers whose sealed fields carry another `kid` (or arrive in plaintext): "different key" badge. */
  readonly differentKey: number;
  /** Sealed fields with our `kid` that did not authenticate (tampered or moved): dropped silently and counted ([02] line 333). */
  readonly unreadable: number;
  /** Peers whose DTLS fingerprint attestation failed: terracotta "possible interception" banner. */
  readonly mismatch: number;
  /** False when the key could not be kept in `sessionStorage`: a reload or a login round trip turns E2EE off. */
  readonly persisted: boolean;
}

const CLAVIS_OFF: ClavisSnapshot = { status: 'off', fingerprint: null, differentKey: 0, unreadable: 0, mismatch: 0, persisted: true };

function browserFragmentEnv(): FragmentEnv {
  let storage: Storage | null = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return { location: window.location, history: window.history, storage };
}

/** Sealer used while a key is expected but missing: nothing is sealed, nothing opens (fail closed). */
const NO_KEY: FieldSealer = {
  seal: () => Promise.reject(new Error('clavis: the room key is not available, the message was not sent')),
  open: () => Promise.resolve({ ok: false, reason: 'malformed' }),
};

/** The part of `SignalingClient` the service installs its codec on. */
export interface RelayCodecTarget {
  setRelayCodec(codec: RelayCodec | undefined): void;
}

/**
 * Holder of the room key of this tab. `capture` is the only place that reads the fragment (INV-7); the key stays inside
 * `ClavisKey` and is never put in a store, an event, a message or a log.
 *
 * Wiring (P4-T09 / signaling bootstrap), in this order and nothing else:
 *  1. `capture` is already done by `Join` (and `main.tsx`) before any phase of the join flow; `adopt` by NewCall;
 *  2. `clavisService.installRelayCodec(signalingClient)` BEFORE `connect()` (every session): it installs a codec that waits for
 *     the key, seals/opens, and REFUSES sealable messages when the key is missing. It also publishes "active";
 *  3. `new PeerSession({ ..., fpAuth: clavisService.fpAuthFor(selfId, remoteId) })` (`undefined` only without a key);
 *  4. on `PeerSession` state `failed` with reason `fp_mismatch` call `noteFpMismatch(peerId)`; on `peer.left` call
 *     `clearPeer(peerId)`; on room exit call `reset()` (`{forget:true}` also removes the copy in `sessionStorage`).
 */
export class ClavisService {
  private key: ClavisKey | null = null;
  private roomId: string | null = null;
  /** A valid key was captured (derivation running, done or failed): from now on messages are sealed or refused. */
  private expecting = false;
  private failed = false;
  private invalid = false;
  private persisted = true;
  private installed = false;
  private current: ClavisSnapshot = CLAVIS_OFF;
  private readonly listeners = new Set<() => void>();
  private readonly differentPeers = new Set<string>();
  private readonly mismatchPeers = new Set<string>();
  private unreadable = 0;
  private pending: Promise<void> = Promise.resolve();
  private epoch = 0;
  private codec: { key: ClavisKey | null; codec: RelayCodec } | null = null;

  /**
   * Reads and removes the fragment, then derives the keys. `mainRoomId` is the room of the URL, NEVER the id of a
   * breakout sub-room: sub-rooms do not go through `capture` (they reuse the key of their main room, so the id stays
   * the same and nothing changes). INVARIANT: the key belongs to the `mainRoomId` it was captured for. A call for a
   * different room always switches room: the previous key leaves memory (its per-room copy in `sessionStorage` stays,
   * for the way back) and the new room starts from its own fragment, else its own stored copy, else no key (`off`).
   * With the same room and no fragment the key already held is kept (StrictMode, re-renders).
   */
  capture(mainRoomId: string | null, env: FragmentEnv = browserFragmentEnv()): Promise<void> {
    const outcome = readClavisFragment(env, mainRoomId);
    if (mainRoomId !== this.roomId) this.switchRoom(mainRoomId); // also aborts a derivation still running for the old room
    if (outcome.status === 'absent') return this.pending;
    if (outcome.status === 'invalid') {
      if (!this.expecting) {
        this.invalid = true;
        this.publish();
      }
      return this.pending;
    }
    this.persisted = outcome.persisted;
    return this.derive(outcome.bytes, mainRoomId);
  }

  /** NewCall: hands a freshly generated key to the service before navigating (the URL then never holds it). */
  adopt(mainRoomId: string, clavis: string, env: FragmentEnv = browserFragmentEnv()): Promise<void> {
    const bytes = parseClavisValue(clavis);
    if (bytes === null) return this.pending;
    if (mainRoomId !== this.roomId) this.switchRoom(mainRoomId);
    this.persisted = storeClavis(env.storage, mainRoomId, bytes);
    return this.derive(bytes, mainRoomId);
  }

  private switchRoom(mainRoomId: string | null): void {
    this.reset();
    this.roomId = mainRoomId;
  }

  private derive(bytes: Uint8Array<ArrayBuffer>, mainRoomId: string | null): Promise<void> {
    if (mainRoomId === null) return this.pending;
    this.expecting = true;
    this.failed = false;
    this.invalid = false;
    const epoch = ++this.epoch;
    this.pending = ClavisKey.derive(bytes, mainRoomId)
      .then((key) => {
        bytes.fill(0);
        if (epoch !== this.epoch) {
          key.dispose();
          return;
        }
        this.key?.dispose();
        this.key = key;
        this.publish();
      })
      .catch(() => {
        bytes.fill(0);
        if (epoch === this.epoch) {
          this.failed = true; // fail closed: see NO_KEY
          this.publish();
        }
      });
    this.publish();
    return this.pending;
  }

  /** Resolves when the keys derived by the last capture are usable (or failed). Never rejects. */
  ready(): Promise<void> {
    return this.pending;
  }

  /**
   * The key, only while it belongs to the current room: second barrier of the invariant. A mismatch (a bug elsewhere)
   * reads as "no key", so every user of it fails closed instead of sealing with another room's key.
   */
  private keyNow(): ClavisKey | null {
    const key = this.key;
    return key !== null && key.mainRoomId === this.roomId ? key : null;
  }

  get active(): boolean {
    return this.keyNow() !== null;
  }

  private codecNow(): RelayCodec {
    const key = this.keyNow();
    const cached = this.codec;
    if (cached !== null && cached.key === key) return cached.codec;
    const codec = createSealingRelayCodec(key ?? NO_KEY, {
      onFailure: ({ reason, senderId }) => {
        if (reason === 'other_key' || reason === 'plaintext') {
          if (senderId !== undefined && !this.differentPeers.has(senderId) && this.differentPeers.size < 256) {
            this.differentPeers.add(senderId);
            this.publish();
          }
        } else if (reason === 'authentication') {
          this.unreadable = Math.min(this.unreadable + 1, 9999);
          this.publish();
        }
      },
    });
    this.codec = { key, codec };
    return codec;
  }

  /**
   * The relay codec, `undefined` only when no key was ever captured. When a key is expected the codec always exists: it
   * waits for the derivation and, if the key is missing, refuses (never sends in clear) the types with sealable members.
   */
  relayCodec(): RelayCodec | undefined {
    if (!this.expecting) return undefined;
    return {
      wrap: async (frame) => {
        await this.pending;
        const out = await this.codecNow().wrap?.(frame);
        return out === undefined ? frame : out;
      },
      unwrap: async (msg) => {
        await this.pending;
        const out = await this.codecNow().unwrap?.(msg);
        return out === undefined ? msg : out; // `null` (dropped) must stay `null`
      },
    };
  }

  /** Installs the codec on the signaling client and publishes "active" (only now is the relay really encrypted). */
  installRelayCodec(client: RelayCodecTarget): void {
    const codec = this.relayCodec();
    client.setRelayCodec(codec);
    this.installed = codec !== undefined;
    this.publish();
  }

  /** `fpAuth` hook for the `PeerSession` of the pair; `undefined` only when no key was captured. Fails closed otherwise. */
  fpAuthFor(selfId: string, remoteId: string): FingerprintAuth | undefined {
    if (!this.expecting) return undefined;
    const delegate = async (): Promise<FingerprintAuth | null> => {
      await this.pending;
      const key = this.keyNow();
      return key === null ? null : createFingerprintAuth(key, selfId, remoteId);
    };
    return {
      sign: async (sdp, kind) => {
        const hook = await delegate();
        if (hook === null) throw new Error('fpAuth: the room key is not available');
        return hook.sign(sdp, kind);
      },
      verify: async (sdp, kind, fpAuth) => (await delegate())?.verify(sdp, kind, fpAuth) ?? false,
    };
  }

  noteFpMismatch(peerId: string): void {
    if (this.mismatchPeers.has(peerId) || this.mismatchPeers.size >= 256) return;
    this.mismatchPeers.add(peerId);
    this.publish();
  }

  clearPeer(peerId: string): void {
    const different = this.differentPeers.delete(peerId);
    const mismatch = this.mismatchPeers.delete(peerId);
    if (different || mismatch) this.publish();
  }

  /** `#clavis=<key>` for "copy link"; empty without a key. Callers put it only in text the user copies. */
  shareFragment(): string {
    return this.keyNow()?.shareFragment() ?? '';
  }

  /** Forgets the key and every counter (room exit). `forget` also removes the copy kept for a reload of the tab. */
  reset(options: { forget?: boolean } = {}): void {
    this.epoch++;
    if (options.forget === true && this.roomId !== null) {
      try {
        window.sessionStorage.removeItem(`aedes.clavis.${this.roomId}`);
      } catch {
        // storage unavailable: nothing to forget
      }
    }
    this.key?.dispose();
    this.key = null;
    this.roomId = null;
    this.codec = null;
    this.expecting = false;
    this.failed = false;
    this.invalid = false;
    this.persisted = true;
    this.installed = false;
    this.differentPeers.clear();
    this.mismatchPeers.clear();
    this.unreadable = 0;
    this.pending = Promise.resolve();
    this.publish();
  }

  getSnapshot = (): ClavisSnapshot => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish(): void {
    const key = this.keyNow();
    let status: ClavisSnapshot['status'] = 'off';
    if (this.expecting) status = this.failed ? 'error' : key !== null && this.installed ? 'on' : 'pending';
    else if (this.invalid) status = 'invalid';
    const next: ClavisSnapshot =
      status === 'on' && key !== null
        ? { status, fingerprint: key.fingerprint, differentKey: this.differentPeers.size, unreadable: this.unreadable, mismatch: this.mismatchPeers.size, persisted: this.persisted }
        : { ...CLAVIS_OFF, status, persisted: this.persisted, mismatch: this.mismatchPeers.size };
    const c = this.current;
    if (next.status === c.status && next.fingerprint === c.fingerprint && next.differentKey === c.differentKey && next.unreadable === c.unreadable && next.mismatch === c.mismatch && next.persisted === c.persisted) return;
    this.current = next;
    const enabled = next.status === 'on';
    const rs = roomStore.getState().clavis;
    if (rs.enabled !== enabled || rs.fingerprint !== next.fingerprint) roomStore.getState().setClavis({ enabled, fingerprint: next.fingerprint });
    for (const l of [...this.listeners]) l();
  }
}

export const clavisService = new ClavisService();
// ---- end P4-T18 ----------------------------------------------------------------------------------------------------

// ---- P4-T09: mesh engine (PeerManager, MeshController, ICE refresh) ------------------------------------------------

export type { MeshEngine, MeshEngineOptions } from '../core/webrtc/MeshController';
export type { PeerSnapshot, TeardownReport } from '../core/webrtc/PeerManager';

/**
 * Commands of the mesh as the features need them. The room wiring (P4-T13) builds the engine with `buildMeshEngine`
 * once per room visit, registers `meshCommandsOf(engine)` here and disposes the engine on exit.
 */
export interface MeshCommands {
  /** "Connection failed" tile: reopens the pair with `peerId` (offered on both sides after a give-up). */
  retryPeer(peerId: string): void;
  /** Rebuilds the pairs that are not connected (after a resume with a truncated replay). */
  resyncAll(): void;
  /** `LocalMedia({ onTrackChange })` port: `replaceTrack` on every session, never throws. */
  readonly trackPort: TrackChangePort;
}

const INERT_MESH: MeshCommands = {
  retryPeer: () => undefined,
  resyncAll: () => undefined,
  trackPort: () => undefined,
};

let meshCommands: MeshCommands = INERT_MESH;

export function getMeshCommands(): MeshCommands {
  return meshCommands;
}

/** Injection point (and test seam). Returns the previous implementation; `null` restores the inert one. */
export function setMeshCommands(commands: MeshCommands | null): MeshCommands {
  const previous = meshCommands;
  meshCommands = commands ?? INERT_MESH;
  return previous;
}

/** Builds the mesh engine (subscribes to the bus; `engine.dispose()` releases every PC, timer and listener). */
export function buildMeshEngine(options: MeshEngineOptions): MeshEngine {
  return createMeshEngine(options);
}

export function meshCommandsOf(engine: MeshEngine): MeshCommands {
  return {
    retryPeer: (peerId) => {
      engine.manager.retry(peerId);
    },
    resyncAll: () => {
      engine.manager.resyncAll();
    },
    trackPort: engine.trackPort,
  };
}

/** Retry of a failed pair from a component (no-op until the room wiring registers the commands). */
export function retryPeerConnection(peerId: string): void {
  meshCommands.retryPeer(peerId);
}
// ---- end P4-T09 ----------------------------------------------------------------------------------------------------

// ---- P5-T23: keyboard shortcuts, push-to-talk ----------------------------------------------------------------------

export type { ShortcutHandler, ShortcutHandlers, ShortcutPhase } from '../core/input/shortcuts';

/** Polite screen-reader announcement through the application announcer; pass it to `bindStores(bus, { announce })`. */
export function announceForScreenReaders(message: string): void {
  announce(message);
}

/** One row of the shortcut table, as the settings panel lists it. */
export interface ShortcutInfo {
  /** The key (lower case letter). */
  key: string;
  /** Action id: `mic`, `cam`, `screen`, `hand`, `chat`, `settings`, `leave`, `record`, `emoji`, `shortcuts`, `whiteboard`, `editor`. */
  action: string;
}

export function listShortcuts(): ShortcutInfo[] {
  return SHORTCUT_DEFS.map((d) => ({ key: d.key, action: d.action }));
}

/**
 * Microphone gate of push-to-talk, registered by the media wiring: `LocalMedia.pttPress(down)` (same track, `enabled`
 * flips, nothing is created or renegotiated, so it is the same path with or without RNNoise) plus the
 * `peer.status{audio}` publication. `setEnabled` mirrors the `pushToTalk` setting into `LocalMedia.setPushToTalk`.
 */
export interface PushToTalkCommands {
  press(down: boolean): void;
  setEnabled(enabled: boolean): void;
}

const INERT_PTT: PushToTalkCommands = { press: () => undefined, setEnabled: () => undefined };
export const inputServices: { ptt: PushToTalkCommands } = { ptt: INERT_PTT };

/** Injection point (and test seam). Returns the previous commands. */
export function setPushToTalkCommands(commands: PushToTalkCommands | null): PushToTalkCommands {
  const previous = inputServices.ptt;
  inputServices.ptt = commands ?? INERT_PTT;
  return previous;
}

export interface InputControllerOptions {
  handlers?: ShortcutHandlers;
  /** Master switch of the letter shortcuts. */
  enabled?: boolean;
  /** Actions switched off one by one. */
  disabledActions?: readonly string[];
  /** Push-to-talk setting. */
  pushToTalk?: boolean;
  /** Play the activation blip (the `sounds` setting is honoured by the player itself). Default true. */
  blip?: boolean;
  onError?: (action: string, error: unknown) => void;
}

export interface InputController {
  setEnabled(enabled: boolean): void;
  setDisabledActions(actions: readonly string[]): void;
  setHandlers(handlers: ShortcutHandlers): void;
  setPushToTalk(enabled: boolean): void;
  isPushToTalkHeld(): boolean;
  /** `pointerdown` of the microphone button (long press = push-to-talk). */
  pointerDown(event: { button: number; pointerId: number }): void;
  consumeClick(): boolean;
  suppressContextMenu(): boolean;
  releaseAll(): void;
  dispose(): void;
}

/** Keyboard shortcuts and push-to-talk on one document listener pair. `dispose()` releases the microphone and removes the listeners. */
export function createInputController(options: InputControllerOptions = {}): InputController {
  let handlers: ShortcutHandlers = options.handlers ?? {};
  let disabled = new Set<string>(options.disabledActions ?? []);
  const shortcuts = createShortcutController({ enabled: options.enabled ?? true, ...(options.onError ? { onError: options.onError } : {}) });
  const ptt = createPushToTalk({
    press: (down) => {
      inputServices.ptt.press(down);
    },
    ...(options.blip === false
      ? {}
      : {
          blip: () => {
            void playSound('blip');
          },
        }),
    // the registry may still list the space bar as held after a release that did not come from it (modal, blur)
    onRelease: () => {
      shortcuts.releaseAll();
    },
  });
  shortcuts.register(ptt.def);
  const apply = (): void => {
    shortcuts.setHandlers({ ...handlers, [PTT_ACTION]: ptt.keyHandler });
  };
  const applyDisabled = (): void => {
    for (const def of SHORTCUT_DEFS) shortcuts.setActionEnabled(def.action, !disabled.has(def.action));
  };
  apply();
  applyDisabled();
  const setPtt = (on: boolean): void => {
    ptt.setEnabled(on);
    inputServices.ptt.setEnabled(on);
  };
  setPtt(options.pushToTalk ?? false);
  return {
    setEnabled: (on) => {
      shortcuts.setEnabled(on);
    },
    setDisabledActions: (actions) => {
      disabled = new Set(actions);
      applyDisabled();
    },
    setHandlers: (next) => {
      handlers = next;
      apply();
    },
    setPushToTalk: setPtt,
    isPushToTalkHeld: () => ptt.isHeld(),
    pointerDown: (event) => {
      ptt.pointerDown(event);
    },
    consumeClick: () => ptt.consumeClick(),
    suppressContextMenu: () => ptt.suppressContextMenu(),
    releaseAll: () => {
      ptt.releaseAll();
      shortcuts.releaseAll();
    },
    dispose: () => {
      ptt.dispose();
      shortcuts.dispose();
    },
  };
}
// ---- end P5-T23 ----------------------------------------------------------------------------------------------------

// ---- P5-T20: network connectivity test (settings and /icetest) ------------------------------------------------------
export type { IceProbeErrorReason, IceProbeHandle, IceProbeOutcome, IceProbeResult } from '../core/webrtc/iceProbe';

let connectivityAuth: (() => string | undefined) | null = null;
let connectivityIce: (() => unknown) | null = null;

/**
 * Session credential for the probe's request (full header value, `Bearer <apiToken>`), for participants who are in a room
 * without a cookie session. Inert by default; P4-T19 registers it. The value is read at the moment of the request only.
 */
export function setConnectivityAuthorization(getter: (() => string | undefined) | null): void {
  connectivityAuth = getter;
}

/** A configuration already held (room welcome `ice`): when valid and unexpired the probe does not call the endpoint. */
export function setConnectivityIceConfig(getter: (() => unknown) | null): void {
  connectivityIce = getter;
}

function defaultProbe(): IceProbeHandle {
  return startIceProbe({
    getAuthorization: () => connectivityAuth?.(),
    iceConfig: () => connectivityIce?.(),
  });
}

let connectivityStarter: () => IceProbeHandle = defaultProbe;
let connectivityCurrent: IceProbeHandle | null = null;

/**
 * Starts the connectivity test (one `RTCPeerConnection` inside core). A test still running is cancelled first, so at
 * most one probe exists. The caller cancels the handle on unmount.
 */
export function startConnectivityTest(): IceProbeHandle {
  connectivityCurrent?.cancel();
  const handle = connectivityStarter();
  connectivityCurrent = handle;
  return handle;
}

/** Test seam: replaces the probe factory (null restores the real one). */
export function setConnectivityTestStarter(starter: (() => IceProbeHandle) | null): void {
  connectivityCurrent?.cancel();
  connectivityCurrent = null;
  connectivityStarter = starter ?? defaultProbe;
  if (starter === null) {
    connectivityAuth = null;
    connectivityIce = null;
  }
}

let networkPanelUsers = 0;

/**
 * Reference-counted visibility for several network panels: the sampler runs while at least one is open. Returns the
 * release function (idempotent). Builds on `setNetworkPanelVisible` without changing it.
 */
export function acquireNetworkPanel(): () => void {
  let released = false;
  networkPanelUsers++;
  if (networkPanelUsers === 1) setNetworkPanelVisible(true);
  return () => {
    if (released) return;
    released = true;
    networkPanelUsers = Math.max(0, networkPanelUsers - 1);
    if (networkPanelUsers === 0) setNetworkPanelVisible(false);
  };
}
// ---- end P5-T20 ----------------------------------------------------------------------------------------------------

// ---- P5-T04: P2P file transfer (Tabularium Files tab, Spatium tile drop) -----------------------------------------------

export type { AcceptResult, SaveMode, SendRefusal, TransferInfo, TransferStatus } from '../core/webrtc/FileTransfer';

export interface FileSendSummary {
  /** Transfers offered (one per recipient and file). */
  started: number;
  refused: SendRefusal[];
}

/** What the Files tab and the tile drop need. The default is inert; `buildFileTransfer` + `setFileTransfer` make it real. */
export interface FileTransferCommands {
  /** `peerId` given: that peer only (a private file); otherwise every other participant of the room. */
  send(files: readonly File[], peerId?: string): FileSendSummary;
  /** Call from the click handler: `toDisk` opens the save picker inside the gesture. */
  accept(id: string, options?: { toDisk?: boolean }): Promise<AcceptResult>;
  reject(id: string): void;
  cancel(id: string): void;
  save(id: string): boolean;
  dismiss(id: string): void;
  supportsDiskSave(): boolean;
}

const INERT_FILES: FileTransferCommands = {
  send: () => ({ started: 0, refused: ['disabled'] }),
  accept: () => Promise.resolve('failed'),
  reject: () => undefined,
  cancel: () => undefined,
  save: () => false,
  dismiss: () => undefined,
  supportsDiskSave: () => false,
};

let fileTransferCommands: FileTransferCommands = INERT_FILES;

export function getFileTransfer(): FileTransferCommands {
  return fileTransferCommands;
}

/** Injection point (and test seam). Returns the previous commands; `null` restores the inert ones. */
export function setFileTransfer(commands: FileTransferCommands | null): FileTransferCommands {
  const previous = fileTransferCommands;
  fileTransferCommands = commands ?? INERT_FILES;
  return previous;
}

export interface FileTransferWiring {
  /** Built with `fileMaxBytes: features.fileTransfer.maxBytes` of the welcome (the mux validates `file.offer.size` with it). */
  mux: DataChannelMux;
  bus: EventBus;
  /** Signaling client for the `file.meta` / `file.abort` / `file.receive_abort` fallbacks (the relay codec seals `meta`). */
  client: Pick<FileSignalingClient, 'send' | 'request'>;
  /** Test seams of the engine (clock, picker, download...). */
  options?: Partial<FileTransferOptions>;
}

export interface FileTransferHandle {
  commands: FileTransferCommands;
  /** Idempotent; also runs on `room.exit`. Releases listeners, timers, reads, writers and the rows of the store. */
  dispose(): void;
}

/**
 * Builds the file-transfer engine for one room visit and connects it to the bus (`file.meta`, `file.abort`,
 * `file.receive_abort`, `room.peer.left`, `room.exit`), the signaling fallbacks and `transferStore`. The room wiring
 * (P4-T19) calls `setFileTransfer(handle.commands)` and `handle.dispose()` next to the mesh engine.
 */
export function buildFileTransfer(wiring: FileTransferWiring): FileTransferHandle {
  const { mux, bus, client } = wiring;
  const features = () => roomStore.getState().serverInfo?.features.fileTransfer;
  const swallow = (): void => undefined;
  const engine = new FileTransfer({
    transport: mux,
    signal: {
      announce: (transferId, meta, peerId) => {
        client.request('file.meta', { transferId, meta }, { targetPeerId: peerId }).then(swallow, swallow);
      },
      abort: (transferId, peerId) => {
        client.send('file.abort', { transferId }, { targetPeerId: peerId });
      },
      receiveAbort: (transferId, peerId) => {
        client.send('file.receive_abort', { transferId }, { targetPeerId: peerId });
      },
    },
    isEnabled: () => features()?.enabled ?? true,
    getMaxBytes: () => features()?.maxBytes ?? DEFAULT_FILE_MAX_BYTES,
    onChange: (info) => {
      transferStore.getState().upsert(info);
    },
    onRemove: (id) => {
      transferStore.getState().remove(id);
    },
    ...wiring.options,
  });
  let disposed = false;
  const offs: (() => void)[] = [];
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const off of offs.splice(0)) off();
    engine.dispose();
    transferStore.getState().reset();
  };
  offs.push(
    bus.on('file.meta', (env) => {
      if (env.senderId !== undefined) engine.onSignalMeta(env.senderId, env.payload.transferId, env.payload.meta);
    }),
    bus.on('file.abort', (env) => {
      if (env.senderId !== undefined) engine.onSignalAbort(env.senderId, env.payload.transferId);
    }),
    bus.on('file.receive_abort', (env) => {
      if (env.senderId !== undefined) engine.onSignalReceiveAbort(env.senderId, env.payload.transferId);
    }),
    bus.on('room.peer.left', (env) => {
      engine.peerLeft(env.payload.peerId);
    }),
    bus.on('room.exit', dispose),
  );
  const commands: FileTransferCommands = {
    send: (files, peerId) => {
      const peers = peerId !== undefined ? [peerId] : [...peersStore.getState().peers.keys()];
      const summary: FileSendSummary = { started: 0, refused: [] };
      for (const file of files) {
        const result = engine.send(file, peers, peerId !== undefined ? { private: true } : { private: false });
        summary.started += result.transferIds.length;
        for (const r of result.refused) if (!summary.refused.includes(r.reason)) summary.refused.push(r.reason);
      }
      return summary;
    },
    accept: (id, options) => engine.accept(id, options?.toDisk === true ? { toDisk: true } : {}),
    reject: (id) => {
      engine.reject(id);
    },
    cancel: (id) => {
      engine.cancel(id);
    },
    save: (id) => engine.save(id),
    dismiss: (id) => {
      engine.dismiss(id);
    },
    supportsDiskSave: () => engine.supportsDiskSave(),
  };
  return { commands, dispose };
}
// ---- end P5-T04 ----------------------------------------------------------------------------------------------------
// ---- P5-T07: collaborative editor (Yjs over DataChannel) -----------------------------------------------------------

export type { EditorSession, EditorSessionOptions, EditorSignals, EditorState } from '../core/collab/yjs/EditorSession';

/**
 * Yjs and the provider are about 100 KiB and TipTap about 550 KiB: neither is in the main bundle. The session is
 * created on demand, with a dynamic `import()`, by the first thing that needs it (the editor panel, a `meta` peer frame
 * is not enough: nobody who never opened the editor holds a document).
 */
let editorSession: EditorSession | null = null;
let editorLoading: Promise<EditorSession> | null = null;
/** Bumped by every bind/unbind: a session still loading for an older wiring is discarded. */
let editorEpoch = 0;

interface EditorWiring {
  mux: DataChannelMux;
  /** Listeners of the live session for the `editor.open` / `editor.lock` messages of channel 0. */
  open: Set<(peerId: string) => void>;
  lock: Set<(peerId: string, locked: boolean) => void>;
}
let editorWiring: EditorWiring | null = null;

const presenterLevel = (role: string | undefined): boolean => role === 'host' || role === 'presenter';
const roleOf = (peerId: string): string | undefined => peersStore.getState().peers.get(peerId)?.role;

/** The live session, or null while none was created (or after exit). */
export function getEditorSession(): EditorSession | null {
  return editorSession;
}

/**
 * The editor session of the room, created on first use. Without `bindEditor` it is an inert local session (the editor
 * works on its own, nothing is sent). Concurrent callers share one session.
 */
export function loadEditorSession(): Promise<EditorSession> {
  if (editorSession) return Promise.resolve(editorSession);
  if (editorLoading) return editorLoading;
  const epoch = editorEpoch;
  const wiring = editorWiring;
  const loading = Promise.all([import('../core/collab/yjs/EditorSession'), import('../core/collab/yjs/DataChannelYProvider')]).then(([sessionMod, providerMod]) => {
    if (epoch !== editorEpoch) {
      // the room was left (or re-bound) while the chunk was loading: nobody is waiting for this session any more
      throw new Error('editor_session_cancelled');
    }
    const signals: EditorSignals | null = wiring
      ? {
          onOpen: (fn) => {
            wiring.open.add(fn);
            return () => void wiring.open.delete(fn);
          },
          onLock: (fn) => {
            wiring.lock.add(fn);
            return () => void wiring.lock.delete(fn);
          },
          sendOpen: () => {
            wiring.mux.broadcast({ t: 'editor.open' }).catch(() => undefined);
          },
          sendLock: (locked) => {
            wiring.mux.broadcast({ t: 'editor.lock', locked }).catch(() => undefined);
          },
        }
      : null;
    const session = new sessionMod.EditorSession(
      wiring
        ? {
            transport: providerMod.muxTransport(wiring.mux),
            signals,
            isPresenter: (peerId) => presenterLevel(roleOf(peerId)),
            isLocalPresenter: () => presenterLevel(peersStore.getState().self?.role),
            nameOf: (peerId) => peersStore.getState().peers.get(peerId)?.name,
            onOpenRequested: () => {
              collabStore.getState().setEditor({ open: true, openForAll: true });
            },
            hasPresenter: () => [...peersStore.getState().peers.values()].some((p) => presenterLevel(p.role)),
            initialLocked: collabStore.getState().editor.locked,
            initialOpenForAll: collabStore.getState().editor.openForAll,
          }
        : { transport: null, isPresenter: () => false, isLocalPresenter: () => true },
    );
    const self = peersStore.getState().self;
    if (self) session.setLocalUser(self.peerId, self.name);
    if (wiring) {
      session.subscribe((st) => {
        collabStore.getState().setEditor({ locked: st.locked, openForAll: st.openForAll });
      });
    }
    editorSession = session;
    editorLoading = null;
    return session;
  });
  // nobody may be waiting when the room is left mid-load: the cancellation must not surface as an unhandled rejection
  loading.catch(() => undefined);
  editorLoading = loading;
  return loading;
}

/** Builds a session with explicit options (kept out of the facade state: the caller owns and destroys it). Tests and embedders. */
export async function createEditorSession(options: EditorSessionOptions): Promise<EditorSession> {
  const mod = await import('../core/collab/yjs/EditorSession');
  return new mod.EditorSession(options);
}

/** Destroys the session (providers, listeners, Yjs documents) and cancels a load in progress. Idempotent. */
export function disposeEditorSession(): void {
  editorEpoch++;
  editorLoading = null;
  const s = editorSession;
  editorSession = null;
  s?.destroy();
}

/** Test seam: installs a ready session (the caller keeps ownership until `disposeEditorSession`). */
export function setEditorSession(session: EditorSession | null): void {
  disposeEditorSession();
  editorSession = session;
}

/** Link policy of the editor: absolute http(s) URL with a public host (`core/signaling/safeUrl`), 2048 chars at most. */
export function isSafeEditorLink(url: string): boolean {
  return url.length > 0 && url.length <= 2048 && isSafeMediaUrl(url);
}

/**
 * Room wiring (P4-T19 calls it once the mux exists, and keeps the returned function for the teardown): presenters are
 * the roles `host`/`presenter` of `peersStore`, names come from the same store (server-attested), `editor.open` and
 * `editor.lock` of presenters reach `collabStore`. `room.exit` and the returned function destroy the session.
 */
export function bindEditor(mux: DataChannelMux, bus: EventBus): () => void {
  disposeEditorSession();
  const wiring: EditorWiring = { mux, open: new Set(), lock: new Set() };
  editorWiring = wiring;
  const offs = [
    mux.on('editor.open', (peerId) => {
      if (!presenterLevel(roleOf(peerId))) return;
      collabStore.getState().setEditor({ open: true, openForAll: true });
      for (const fn of [...wiring.open]) fn(peerId);
    }),
    mux.on('editor.lock', (peerId, m) => {
      for (const fn of [...wiring.lock]) fn(peerId, m.locked);
      if (presenterLevel(roleOf(peerId))) collabStore.getState().setEditor({ locked: m.locked });
    }),
    bus.on('room.peer.left', ({ payload }) => {
      editorSession?.peerLeft(payload.peerId);
    }),
    // a role change (promotion / demotion) changes what the local user may do
    peersStore.subscribe(() => {
      editorSession?.refresh();
    }),
  ];
  let done = false;
  const unbind = (): void => {
    if (done) return;
    done = true;
    for (const off of offs) off();
    if (editorWiring === wiring) editorWiring = null;
    disposeEditorSession();
  };
  offs.push(bus.on('room.exit', unbind));
  return unbind;
}
/** Saves a text document the user asked to export (file name chosen by the caller; no document content in logs). */
export function saveEditorFile(content: string, fileName: string, mime: string): void {
  downloadBlob(new Blob([content], { type: mime }), fileName);
}
// ---- end P5-T07 ----------------------------------------------------------------------------------------------------

// ---- P5-T18: local recording (Limen badge, Instrumenta controls, Tabularium notice) ----------------------------------
export type { RecordingOutcome, RecordingSnapshot, RecordingSource, RecordingStartOutcome };
export type { RecordingStartFailure } from '../core/media/recorder/Recorder';
export type { SaveMode as RecordingSaveMode } from '../core/media/recorder/sinks';

export interface RecordingSupport {
  /** `MediaRecorder` exists and the server allows recording (`features.recording`). */
  available: boolean;
  /** Desktop with `getDisplayMedia`: the screen can be recorded (mobile is always the camera). */
  screen: boolean;
}

/**
 * What the recording UI may do. The default is inert (nothing is available, every command is a no-op); `buildRecording`
 * + `setRecording` make it real. State is read from `mediaStore.recording` (bound from `media.recording`); this facade adds
 * what the store does not carry: the running clock, where the file goes, and the commands.
 */
export interface RecordingApi {
  support: () => RecordingSupport;
  getSnapshot: () => RecordingSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** Recorded time without the pauses (0 when idle); read it on a 1 s tick, it is not a store. */
  elapsedMs: () => number;
  /**
   * Starts a recording. Call it synchronously from the click or key handler: the screen picker and the save picker need the
   * user activation. Never rejects; failures are reported as `media.notice` (`notice.recording.*`).
   */
  start: (source: RecordingSource) => Promise<RecordingStartOutcome>;
  pause: () => boolean;
  resume: () => boolean;
  /** Stops and resolves once the file is saved (`null` when nothing was recording). */
  stop: () => Promise<RecordingOutcome | null>;
  /** Leaving the room: stops a recording and waits for the file, at most `timeoutMs` (default 15 s). Never rejects. */
  finishForExit: (timeoutMs?: number) => Promise<void>;
  /** The keyboard shortcut (`record`): starts (the screen on desktop, the camera elsewhere) or stops. */
  toggle: () => Promise<void>;
  /** Chain it to `LocalMedia`'s `onTrackChange`: the camera and microphone tracks that are on the air. */
  onLocalTrack: (role: TransceiverRole, track: MediaStreamTrack | null) => void;
}

const IDLE_RECORDING: RecordingSnapshot = { state: 'idle', source: null, mode: null, mime: null };

const INERT_RECORDING: RecordingApi = {
  support: () => ({ available: false, screen: false }),
  getSnapshot: () => IDLE_RECORDING,
  subscribe: () => () => undefined,
  elapsedMs: () => 0,
  start: () => Promise.resolve({ ok: false, code: 'unsupported' }),
  pause: () => false,
  resume: () => false,
  stop: () => Promise.resolve(null),
  finishForExit: () => Promise.resolve(),
  toggle: () => Promise.resolve(),
  onLocalTrack: () => undefined,
};

let recordingApi: RecordingApi = INERT_RECORDING;

export function getRecording(): RecordingApi {
  return recordingApi;
}

/** Injection point (room wiring and tests). `null` restores the inert default. Returns the previous one. */
export function setRecording(api: RecordingApi | null): RecordingApi {
  const previous = recordingApi;
  recordingApi = api ?? INERT_RECORDING;
  return previous;
}

/** `m:ss`, or `h:mm:ss` from one hour. */
export function formatRecordingTime(ms: number): string {
  return formatElapsed(ms);
}

export interface RecordingWiring {
  bus: EventBus;
  /** `peer.status{rec}` is sent with `send`; the room-wide notice of a presenter-level recorder with `request`. */
  client: Pick<RecordingSignalingClient, 'send' | 'request'>;
  /** Test seams of the engine (clock, mixer, sink, MediaRecorder...). */
  options?: Partial<RecorderOptions>;
}

export interface RecordingHandle {
  api: RecordingApi;
  /** Stops a recording and waits for the file; releases the listeners and the unload guard. Idempotent. */
  dispose(): Promise<void>;
}

const EXIT_WAIT_MS = 15_000;
/** A recording can be hundreds of megabytes: the browser may still be reading the object URL long after the click. */
const RECORDING_URL_TTL_MS = 60_000;

/**
 * Builds the recording engine for one room visit. The room wiring (P4-T19) does, in this order: `buildRecording`, then
 * `setRecording(handle.api)`; chains `handle.api.onLocalTrack` into the `onTrackChange` port of `LocalMedia` (and calls
 * it once for tracks already on the air); calls `await getRecording().finishForExit()` before `room.leave`; and
 * `await handle.dispose()` + `setRecording(null)` when the room page unmounts.
 *
 * It announces the local recording (`peer.status{rec}`, and the room-wide notice when the role is host or presenter, which
 * is only withdrawn when nobody else is recording), keeps the tab from being closed unawares while a file is being
 * written, and takes the remote audio of the mix from `peersStore` and, later, from `peer.stream`.
 */
export function buildRecording(wiring: RecordingWiring): RecordingHandle {
  const { bus, client } = wiring;
  const swallow = (): void => undefined;
  const allowed = (): boolean => roomStore.getState().serverInfo?.features.recording === true;
  const platform = detectPlatform(typeof navigator === 'undefined' ? undefined : navigator);
  const devices = typeof navigator === 'undefined' ? undefined : (navigator.mediaDevices as MediaDevices | undefined);
  const hasDisplayMedia = devices !== undefined && typeof devices.getDisplayMedia === 'function';
  const picker = (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker;

  const announce = (recording: boolean): void => {
    client.send('peer.status', { media: { rec: recording } });
    const role = roomStore.getState().role;
    if (role !== 'host' && role !== 'presenter') return;
    // Two presenter-level participants may record at once: the banner goes away only with the last one. A guest who records
    // does not count: a guest can never withdraw the notice (02), so waiting for them would leave it up for good.
    if (!recording && [...peersStore.getState().peers.values()].some((p) => p.status.rec && (p.role === 'host' || p.role === 'presenter'))) return;
    client.request('moderation.recording_notice', { active: recording }).catch(swallow);
  };

  const recorder = new Recorder({
    bus,
    platform,
    supported: typeof MediaRecorder !== 'undefined',
    mediaDevices: hasDisplayMedia ? { getDisplayMedia: (c) => devices.getDisplayMedia(c) } : {},
    userActivation: typeof navigator === 'undefined' ? undefined : (navigator as { userActivation?: { isActive: boolean } }).userActivation,
    createMediaRecorder: (stream, o) => new MediaRecorder(stream, o) as unknown as ReturnType<RecorderOptions['createMediaRecorder']>,
    isTypeSupported: (mime) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime),
    createMixer: () =>
      new AudioMixer(() => {
        const ctx = createAudioContext();
        void ctx.resume().catch(swallow); // a context born suspended would record silence
        return ctx;
      }),
    createStream: (tracks) => new MediaStream(tracks),
    openSink: (request) =>
      openRecordingSink(
        {
          showSaveFilePicker: typeof picker === 'function' ? ((options) => (picker as SavePicker).call(globalThis, options)) : undefined,
          download: (blob, name) => {
            downloadBlob(blob, name, document, RECORDING_URL_TTL_MS);
          },
        },
        request,
      ),
    remoteAudio: () => {
      const out: { peerId: string; role: 'mic' | 'screen'; stream: MediaStream }[] = [];
      for (const peer of peersStore.getState().peers.values()) {
        if (peer.streams.mic !== undefined) out.push({ peerId: peer.peerId, role: 'mic', stream: peer.streams.mic });
        if (peer.streams.screen !== undefined) out.push({ peerId: peer.peerId, role: 'screen', stream: peer.streams.screen });
      }
      return out;
    },
    announce,
    ...wiring.options,
  });

  // While a file is being written, closing the tab loses it: ask first.
  let guard: ((event: BeforeUnloadEvent) => void) | null = null;
  const syncGuard = (): void => {
    const busy = recorder.getSnapshot().state !== 'idle';
    if (busy && guard === null && typeof window !== 'undefined') {
      guard = (event) => {
        event.preventDefault();
      };
      window.addEventListener('beforeunload', guard);
    } else if (!busy && guard !== null) {
      window.removeEventListener('beforeunload', guard);
      guard = null;
    }
  };
  const offGuard = recorder.subscribe(syncGuard);

  const refuse = (): Promise<RecordingStartOutcome> => {
    bus.emit('media.notice', { level: 'warn', code: 'recording.disabled', source: 'video', message: 'Recording is turned off in this room.' });
    return Promise.resolve({ ok: false, code: 'unsupported' });
  };
  const start = (source: RecordingSource): Promise<RecordingStartOutcome> => (allowed() ? recorder.start(source) : refuse());
  const support = (): RecordingSupport => ({ available: recorder.supported && allowed(), screen: recorder.supported && !platform.mobile && hasDisplayMedia });

  const api: RecordingApi = {
    support,
    getSnapshot: () => recorder.getSnapshot(),
    subscribe: (listener) => recorder.subscribe(listener),
    elapsedMs: () => recorder.elapsedMs(),
    start,
    pause: () => recorder.pause(),
    resume: () => recorder.resume(),
    stop: () => recorder.stop(),
    finishForExit: async (timeoutMs = EXIT_WAIT_MS) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          recorder.stop().then(swallow, swallow),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    toggle: async () => {
      if (recorder.getSnapshot().state === 'idle') await start(support().screen ? 'screen' : 'camera');
      else await recorder.stop();
    },
    onLocalTrack: (role, track) => {
      if (role === 'mic' || role === 'cam') recorder.setLocalTrack(role, track);
    },
  };

  let disposed: Promise<void> | null = null;
  return {
    api,
    dispose: () => {
      disposed ??= (async () => {
        offGuard();
        await recorder.dispose();
        syncGuard();
      })();
      return disposed;
    },
  };
}
// ---- end P5-T18 ----------------------------------------------------------------------------------------------------

// ---- P5-T05: whiteboard model and synchronisation (the canvas, tools and toolbar are P5-T06) ---------------------------------

export type { WbChange, WbEntry, WbOpaque, WbStatus } from '../core/collab/whiteboard/model';
export type { WbPointerView, WbRejection, WbResult, WbSyncState } from '../core/collab/whiteboard/sync';
export type { ReduceRequest, ReducedImage } from '../core/collab/whiteboard/sanitize';

/**
 * What the whiteboard canvas needs. The default is inert (an empty board, every command refused with `client.disconnected`);
 * `buildWhiteboard` + `setWhiteboard` make it real for one room visit. The board itself (objects, paint order, local edits
 * not yet settled) lives in `core/collab/whiteboard/model.ts`; the store only mirrors version, count and sync state.
 */
export interface WhiteboardApi {
  /** False for the inert default. */
  readonly active: boolean;
  /** A fresh `objectId` (grammar of 02 section 5.10). */
  newObjectId(): string;
  /** `object` is what Fabric's `toObject()` gave: it is sanitised, fitted to 512 KiB (images reduced) and shown at once. */
  upsert(id: string, object: unknown): Promise<WbResult>;
  remove(id: string): Promise<WbResult>;
  /** Presenter commands: `bgcolor`, `undo`, `redo`, `clear`, `open`, `close`, `lock`, `unlock`, `participant_names`. */
  action(action: WbAction): Promise<WbResult>;
  /** The local pointer (throttled to 20/s, sent only while the participant pointers are on). `active: false` hides it. */
  pointer(x: number, y: number, active: boolean): void;
  /** The canvas is manipulating `id`: changes from the hub to it wait; `endEdit(id, true)` is followed by the final `upsert`. */
  beginEdit(id: string): void;
  endEdit(id: string, commit: boolean): void;
  entry(id: string): WbEntry | undefined;
  /** The board in paint order (bottom first); the same array until something changes. */
  ordered(): readonly (readonly [string, WbEntry])[];
  subscribe(listener: (change: WbChange) => void): () => void;
  /** Remote pointers, for `useSyncExternalStore`. */
  readonly pointers: { subscribe(listener: () => void): () => void; getSnapshot(): readonly WbPointerView[] };
  /** Asks the hub for the whole board again (spaced like the automatic requests). */
  requestSnapshot(): void;
}

const NO_POINTERS: readonly WbPointerView[] = [];
const NO_BOARD: readonly (readonly [string, WbEntry])[] = [];
const INERT_WHITEBOARD: WhiteboardApi = {
  active: false,
  newObjectId: newWhiteboardObjectId,
  upsert: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
  remove: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
  action: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
  pointer: () => undefined,
  beginEdit: () => undefined,
  endEdit: () => undefined,
  entry: () => undefined,
  ordered: () => NO_BOARD,
  subscribe: () => () => undefined,
  pointers: { subscribe: () => () => undefined, getSnapshot: () => NO_POINTERS },
  requestSnapshot: () => undefined,
};

let whiteboardApi: WhiteboardApi = INERT_WHITEBOARD;

export function getWhiteboard(): WhiteboardApi {
  return whiteboardApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setWhiteboard(api: WhiteboardApi | null): WhiteboardApi {
  const previous = whiteboardApi;
  whiteboardApi = api ?? INERT_WHITEBOARD;
  return previous;
}

export interface WhiteboardWiring {
  bus: EventBus;
  /** The signaling client (the relay codec of `#clavis` seals and opens the objects on its way). */
  client: WbPort;
  /** Bitmap work of the canvas feature (`blob:` to data URL, image reduction); without it such objects are refused. */
  images?: WhiteboardSyncOptions['images'];
  /** Test seam: clock. */
  clock?: WhiteboardSyncOptions['clock'];
}

export interface WhiteboardHandle {
  api: WhiteboardApi;
  /** Idempotent; also runs on `room.exit`. Releases listeners, timers and the model. */
  dispose(): void;
}

/**
 * Builds the whiteboard engine for one room visit: listens to `room.joined`, `wb.*`, `room.peer.left` and `room.exit` on the
 * bus and mirrors its state into `collabStore` (`setWbSync`, flags of the snapshot metadata). The room wiring calls
 * `setWhiteboard(handle.api)` next to the mesh engine and `handle.dispose()` when it ends, like the file transfer.
 */
export function buildWhiteboard(wiring: WhiteboardWiring): WhiteboardHandle {
  const env: WbEnv = {
    selfId: () => roomStore.getState().selfPeerId,
    isPresenter: () => presenterLevel(roomStore.getState().role ?? undefined),
    locked: () => collabStore.getState().whiteboard.locked,
    participantNames: () => collabStore.getState().whiteboard.participantNames,
    // `on`, but also while the key is being derived (`pending`) or failed (`error`): a room that expects a key stays closed (the
    // relay codec seals what leaves or refuses it, it never sends it in clear)
    sealed: () => {
      const status = clavisService.getSnapshot().status;
      return roomStore.getState().clavis.enabled || status === 'on' || status === 'pending' || status === 'error';
    },
    nameOf: (peerId) => peersStore.getState().peers.get(peerId)?.name,
  };
  const options: WhiteboardSyncOptions = {
    bus: wiring.bus,
    client: wiring.client,
    env,
    sink: {
      state: (s: WbSyncState) => {
        collabStore.getState().setWbSync({ sync: s.status, version: s.version, objectCount: s.objectCount, unreadable: s.unreadable });
      },
      meta: (m) => {
        collabStore.getState().applyWbAction({ open: m.open, locked: m.locked, participantNames: m.participantNames, bg: m.bg });
      },
    },
  };
  if (wiring.images) options.images = wiring.images;
  if (wiring.clock) options.clock = wiring.clock;
  const sync = new WhiteboardSync(options);
  const api: WhiteboardApi = {
    active: true,
    newObjectId: newWhiteboardObjectId,
    upsert: (id, object) => sync.upsert(id, object),
    remove: (id) => sync.remove(id),
    action: (action) => sync.action(action),
    pointer: (x, y, active) => {
      sync.pointer(x, y, active);
    },
    beginEdit: (id) => {
      sync.beginEdit(id);
    },
    endEdit: (id, commit) => {
      sync.endEdit(id, commit);
    },
    entry: (id) => sync.entry(id),
    ordered: () => sync.model.ordered(),
    subscribe: (listener) => sync.subscribe(listener),
    pointers: { subscribe: sync.pointers.subscribe, getSnapshot: sync.pointers.getSnapshot },
    requestSnapshot: () => {
      sync.requestSnapshot();
    },
  };
  return {
    api,
    dispose: () => {
      sync.dispose();
    },
  };
}
// ---- end P5-T05 ----------------------------------------------------------------------------------------------------
