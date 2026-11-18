/**
 * Singleton wiring between the components of `src/app` / `src/features` and the engine in `src/core` (the only file
 * of `src/app` allowed to import core values, 01 section 2.6). APPEND-ONLY: every task adds its own block.
 */
import { DocumentPip, isEmbeddedPage, isVideoInPip, isVideoPipSupported, toggleVideoPip } from '../core/media/pip';
import { WakeLockController } from '../core/media/wakeLock';
import { fullscreenElement, isFullscreenActive, isFullscreenSupported, subscribeFullscreen, toggleFullscreen } from '../core/media/fullscreen';
import { downloadBlob, snapshotFileName, snapshotRoom, snapshotVideo } from '../core/media/snapshot';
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
