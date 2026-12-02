/**
 * Singleton wiring between the components of `src/app` / `src/features` and the engine in `src/core` (the only file
 * of `src/app` allowed to import core values, 01 section 2.6). APPEND-ONLY: every task adds its own block.
 */
import { DocumentPip, isEmbeddedPage, isVideoInPip, isVideoPipSupported, toggleVideoPip } from '../core/media/pip';
import { WakeLockController } from '../core/media/wakeLock';
import { fullscreenElement, isFullscreenActive, isFullscreenSupported, subscribeFullscreen, toggleFullscreen } from '../core/media/fullscreen';
import { downloadBlob, snapshotFileName, snapshotRoom, snapshotVideo } from '../core/media/snapshot';
import { startIceProbe, type IceProbeHandle } from '../core/webrtc/iceProbe';
import { createActiveRoomsApi, createPagesApi, type ActiveRoomsApi, type PagesApi } from './pagesApi';
import type { JoinParams } from './joinParams';
import { isInternalPath, matchRoute, navigate } from './navigation';
import { setLeaveRedirectHook } from './leaveFlow'; // W15 integration: the embed hook of the leave redirect
import { getBrand } from './brand'; // W15 integration: embedOrigins of /brand for the redirect bridge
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
import { CLAVIS_FRAGMENT_KEY, ClavisKey, parseClavisValue, readClavisFragment, storeClavis, type FragmentEnv } from '../core/crypto/clavis';
import { createFingerprintAuth, type FingerprintAuth } from '../core/crypto/fingerprint';
import { createSealingRelayCodec, uuidV7, type RelayCodec } from '../core/signaling/codec';
import type { FieldSealer } from '../core/signaling/sealedFields';
import { roomStore } from '../store/roomStore';
import type { TrackChangePort } from '../core/media/types';
import { createMeshEngine, type MeshEngine, type MeshEngineOptions } from '../core/webrtc/MeshController';
import { createPushToTalk } from '../core/input/pushToTalk';
import { createShortcutController, PTT_ACTION, SHORTCUT_DEFS, type ShortcutHandlers } from '../core/input/shortcuts';
import { announce } from '../ui/announcer';
import { playSound } from '../ui/sounds';
import { DEFAULT_FILE_MAX_BYTES, FileTransfer, type AcceptResult, type FileTransferOptions, type SendRefusal } from '../core/webrtc/FileTransfer'; // P5-T04
import { DataChannelMux } from '../core/webrtc/DataChannelMux'; // P5-T04, P4-T19
import type { SignalingClient as FileSignalingClient } from '../core/signaling/SignalingClient'; // P5-T04
import { transferStore } from '../store/transferStore'; // P5-T04
import { chatStore } from '../store/chatStore'; // P5-T02
import { peersStore } from '../store/peersStore'; // P5-T04
import type { EditorSession, EditorSessionOptions, EditorSignals } from '../core/collab/yjs/EditorSession';
import { isSafeHttpsUrl, isSafeMediaUrl } from '../core/signaling/safeUrl';
import { whiteboardImages } from '../features/whiteboard/images'; // P5-T06: bitmap work of the board (no Fabric in it)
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
import { createEventBus } from '../core/events/EventBus'; // P4-T19
import { SignalingClient, type SignalingClientOptions } from '../core/signaling/SignalingClient'; // P4-T19
import type { ClientMeta, ModerationResult, SessionWelcome } from '../core/signaling/protocol.gen'; // P4-T19
import { LocalMedia, type LocalMediaOptions } from '../core/media/LocalMedia'; // P4-T19
import { SinkController } from '../core/media/sinkId'; // P4-T19
import { AudioUnlock } from '../core/media/audioUnlock'; // P4-T19
import { NoiseSuppressor } from '../core/media/noise/NoiseSuppressor'; // P4-T19
import type { MediaDevicesLike, PlatformInfo } from '../core/media/types'; // P4-T19
import { StatsMonitor } from '../core/webrtc/StatsMonitor'; // P4-T19
import { PeerSession } from '../core/webrtc/PeerSession'; // P4-T19
import { bindStores, resetRoomScopedStores } from '../store/bindings'; // P4-T19
import { uiStore } from '../store/uiStore'; // P4-T19
import { t } from '../i18n'; // P4-T19
import { mediaStore } from '../store/mediaStore'; // P4-T19
import { viewStore } from '../store/viewStore'; // P4-T19
import { clearJoinToken, getJoinToken } from './joinToken'; // P4-T19
import { buildRoomJoin, peerMediaFor, RoomFlow, releasesMedia, type EndReason } from './roomFlow'; // P4-T19
import { AnnotationSession, type AnnotatePort, type AnnotateResult, type CreateResult, type StrokeStream, type StrokeStyle } from '../core/collab/annotations/sync'; // P5-T08
import { AnnotationModel, FADE_MS, LASER_MS, VANISH_MS } from '../core/collab/annotations/model'; // P5-T08
import { clamp01, contentRect, denormalize, insideContent, normalize, normalizeClamped, quantize, type Fit, type Pt, type Rect, type Size } from '../core/collab/annotations/coords'; // P5-T08
import { encodeImagePdf, type PdfImage } from '../core/collab/annotations/pdf'; // P5-T08
import type { LaserTrail, LiveStroke, ScreenView, ShapeItem, StoredItem, TextDraft, TextItem } from '../core/collab/annotations/types'; // P5-T08
import type { ShapeBody, TextBody } from '../core/signaling/protocol.gen'; // P5-T08
import { SignalingRequestError } from '../core/signaling/ack'; // P5-T09
import { GeoSession, type GeoAnswer, type GeoClock, type GeoIncoming, type GeoOutgoing, type GeoOutgoingStatus, type GeoPort, type GeoRequestResult, type GeoSnapshot } from '../core/collab/geo/session'; // P5-T25
import { createLocate, type Locate } from '../core/collab/geo/locate'; // P5-T25
import { CaptionsController, type CaptionsResult, type CaptionsView } from '../core/speech/captions'; // P5-T13
import { captionLanguageOptions, matchCaptionLanguage, type CaptionLanguageOption } from '../core/speech/languages'; // P5-T13
import { getSpeechEngine, resolveRecognizerCtor, type SpeechEngine, type SpeechSource } from '../core/speech/SpeechEngine'; // P5-T13
import { VOICE_GROUPS, VOICE_LANGUAGES, VoiceCommandController, voiceLangOfTag, voicePhrases, type VoiceCommandId, type VoiceGroup, type VoiceLangId } from '../core/speech/voiceCommands'; // P5-T14
import { WhisperEngine, createWhisperTranscriber, type WhisperEngineOptions } from '../core/speech/whisper'; // P5-T15
import type { CaptionEngine, Features } from '../core/signaling/protocol.gen'; // P5-T13
import type { SessionClock } from '../core/webrtc/PeerSession'; // P5-T13
import { ChatController, type ChatActionResult, type ChatSendInput, type ChatSendResult } from '../core/webrtc/ChatController'; // P5-T01
import { createChatExtras, GIF_PAGE_SIZE, type ChatExtras } from '../core/webrtc/ChatExtras'; // P5-T03
import { isGifCdnUrl } from '../core/webrtc/gifUrl'; // P5-T03
import type { SignalingClient as ChatSignalingClient } from '../core/signaling/SignalingClient'; // P5-T01
import { PollsController, type PollCreateOutcome, type PollDraft, type PollOutcome } from '../core/collab/polls/session'; // P5-T10
import { analyzePollDraft, pollLimitsOf, type DraftAnalysis, type OptionAnalysis, type PollLimits } from '../core/collab/polls/rules'; // P5-T10
import type { LobbyChangedResult, LobbyCountResult } from '../core/signaling/protocol.gen'; // P5-T12
import type { VideoFps as CoreVideoFps, VideoQuality as CoreVideoQuality } from '../core/media/constraints'; // P5-T22
import type { VideoQuality as SettingsVideoQuality } from '../store/settingsStore'; // P5-T22
import { followTheme } from './themes'; // P5-T24
import { presetOf, presetUrl, presetId, ROOM_BACKGROUND_PRESETS, RoomBackgroundStore, type AddResult as RoomBackgroundAddResult, type ImageSummary as RoomBackgroundUpload } from '../core/media/roomBackground'; // P5-T24
import { REDIRECT_ACK_TIMEOUT_MS, requestRedirect, type RedirectOptions, type RedirectOutcome } from '../embed/bridge'; // P5-T27
import { blockedMediaFeatures, isFramed, type EmbedMediaFeature } from '../embed/policy'; // P5-T27
import { subscribeStatus, type RoomStatus } from '../embed/status'; // P5-T27
import { buildWidgetPageView, loadWidgetPageView, widgetJoinPath, type WidgetPageView } from '../embed/widgetPage'; // P5-T27
import type { AIExcerptLine, AIParams, ErrorCode } from '../core/signaling/protocol.gen'; // P5-T26
import type { BreakoutBroadcastResult, BreakoutHelpResult, BreakoutMoveResult, BreakoutOpen, BreakoutOpenResult, BreakoutState } from '../core/signaling/protocol.gen'; // P5-T11
import { createTicketStorage, type BreakoutPorts, type MoveNotice, type TicketBacking } from './roomFlow'; // P5-T11
import { isTerminalStatus } from '../core/webrtc/FileTransfer'; // P5-T11

// ---- P4-T06: entry pages -------------------------------------------------------------------------------------------

/** Command facade of the room engine, registered by the signaling/mesh wiring (P4-T05 and later). */
export interface RoomSession {
  /** Opens the signaling session and joins `request.roomId`. `request.token`/`clavis` stay in memory. */
  start(request: JoinParams): void;
  /** Leaves the room and releases connections, tracks, listeners and timers. */
  leave(): void;
  /**
   * The room page unmounted (P4-T19). The exit runs after a macrotask unless `start()` comes back first: React StrictMode (and a
   * quick remount) runs cleanup and mount back to back, and must neither leave the room nor join it twice.
   */
  release?(): void;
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
  /** `peer.rename` of the own name (P4-T19). `code` is a stable registry code (`room.name_taken`, `peer.name_locked`, ...). */
  rename?(displayName: string, avatar?: string): Promise<{ ok: true } | { ok: false; code: string }>;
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
  rename: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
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
    documentPip: new DocumentPip({ followTheme: (root) => followTheme(root) }), // P5-T24: the floating window keeps the theme of the page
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

/** Builds a wake lock controller (tests inject a fake `navigator.wakeLock` and document; the app uses the default tools). */
export function createWakeLock(options?: ConstructorParameters<typeof WakeLockController>[0]): WakeLockController {
  return new WakeLockController(options);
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

/** The session credential of the connectivity test right now (`Bearer <apiToken>` while a room is joined). */
export function connectivityAuthorization(): string | undefined {
  return connectivityAuth?.();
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
  let editorRoom: string | null = null;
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
    // P5-T11: a move to another room (breakout): the document, its Yjs state and its providers belong to the room that was left, and
    // must never be synchronised with the peers of the new one. A resume or a lobby admission of the SAME room keeps it.
    bus.on('room.joined', ({ payload }) => {
      if (editorRoom !== null && editorRoom !== payload.roomId) disposeEditorSession();
      editorRoom = payload.roomId;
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

// ---- P4-T19: room runtime (join -> mesh, reconnection, exit) -------------------------------------------------------------
//
// ONE live "visit" at a time (the prejoin, then the room, then what is left after an end screen), built on first use, and at most
// one visit that is still leaving (a recording being saved). The stores are global, so a new visit does not touch anything until
// the old one is gone: its first actions wait for the exit (`gated`). The bus is shared and lives as long as the runtime
// (`bindStores` once); every engine of a visit subscribes to it and releases its listeners with the visit (a test counts them).
// The command facades above (`setMediaCommands`, `setMeshCommands`, ...) are registered WITH OWNERSHIP: at the end of a visit
// only what it registered is cleared, never what a newer visit has put in its place.

export type { EndReason, FlowJoinOutcome } from './roomFlow';

/** Seams of the wiring: tests inject fakes, the app passes nothing. */
export interface RoomRuntimeEnv {
  /** Options of the signaling client: `fetch`, `createSocket`, `clock`, `storage`, `pageEnv`, `createBroadcastChannel`... */
  signaling?: Partial<Omit<SignalingClientOptions, 'bus' | 'client' | 'relayCodec' | 'onNotice'>>;
  mesh?: Partial<Pick<MeshEngineOptions, 'createPeerConnection' | 'createStream' | 'clock' | 'logger' | 'statsIntervalMs'>>;
  /** `null`: no capture at all. Default: `navigator.mediaDevices`. */
  mediaDevices?: MediaDevicesLike | null;
  platform?: PlatformInfo;
  /** Virtual background (workers, wasm) and RNNoise are real browser engines: tests switch them off. Default on. */
  effects?: boolean;
  noise?: boolean;
  localMedia?: Partial<LocalMediaOptions>;
  recording?: Partial<RecorderOptions>;
  files?: Partial<FileTransferOptions>;
  /** Test seams of the Whisper captions source (P5-T15): the recorder, the audio context, the stream factory and the clock. */
  whisper?: Partial<Pick<WhisperEngineOptions, 'recorder' | 'audioContext' | 'createStream' | 'clock'>>;
  /** Install id of the browser (`room.join.clientUuid`). Default: kept in `localStorage`. */
  clientUuid?: string;
  /** Reload for a stale bundle (close 4003). */
  reload?: () => void;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
}

export interface RoomRuntime {
  readonly session: RoomSession;
  /** Delegating facades: they build the visit on first use. Registered by `installRoomRuntime`. */
  readonly prejoinMedia: PrejoinMedia;
  readonly prejoinJoin: PrejoinJoin;
  /** The shared bus (tests emit on it and count its listeners). */
  readonly bus: EventBus;
  /** Flow phase of the live visit, `null` without a visit. */
  phase(): string | null;
  /** Resolves when the visit that is leaving (if any) has released everything. */
  whenExited(): Promise<void>;
  /** Leaves the live visit and unbinds the stores from the bus. */
  dispose(): Promise<void>;
}

const CLIENT_UUID_KEY = 'aedes:client-uuid:v1';
const EXIT_RECORDING_WAIT_MS = 15_000;

function browserClientUuid(): string {
  try {
    const stored = window.localStorage.getItem(CLIENT_UUID_KEY);
    if (stored !== null && /^[A-Za-z0-9-]{8,100}$/.test(stored)) return stored;
    const fresh = crypto.randomUUID();
    window.localStorage.setItem(CLIENT_UUID_KEY, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID(); // storage blocked: a new id for this page view
  }
}

function clientMeta(platform: PlatformInfo): ClientMeta {
  const raw = typeof document === 'undefined' ? null : document.querySelector('meta[name="aedes-version"]')?.getAttribute('content');
  const version = typeof raw === 'string' && /^[\w.+-]{1,32}$/.test(raw) ? raw : '0.0.0';
  return { app: 'aedes-web', version, device: platform.mobile ? 'mobile' : 'desktop' };
}

function codeOf(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : 'unknown';
}

/** The moderation requests of 02 section 5.6 / 5.3 as the `ModerationService` facade. Never throws: failures are `{ok:false, code}`. */
function makeModerationService(client: Pick<SignalingClient, 'request'>): ModerationService {
  type Answer = Promise<{ readonly kind: string; readonly result?: unknown }>;
  const outcome = (answer: Answer): Promise<ModerationOutcome> =>
    answer.then(
      (r): ModerationOutcome => {
        const banned = r.kind === 'ack' ? (r.result as Partial<ModerationResult> | undefined)?.banned : undefined;
        return banned === undefined ? { ok: true } : { ok: true, banned };
      },
      (error: unknown): ModerationOutcome => ({ ok: false, code: codeOf(error) }),
    );
  const to = (target: string | undefined): { targetPeerId?: string } => (target === undefined ? {} : { targetPeerId: target });
  const why = (reason: string | undefined): { reason?: string } => (reason === undefined || reason === '' ? {} : { reason });
  return {
    mute: (target) => outcome(client.request('moderation.mute', {}, to(target))),
    hide: (target) => outcome(client.request('moderation.hide', {}, to(target))),
    stopScreen: (target) => outcome(client.request('moderation.stop_screen', {}, to(target))),
    kick: (target, reason) => outcome(client.request('moderation.kick', why(reason), { targetPeerId: target })),
    ban: (target, reason) => outcome(client.request('moderation.ban', why(reason), { targetPeerId: target })),
    ejectAll: (reason) => outcome(client.request('moderation.eject_all', why(reason))),
    setRoomLock: (password) => outcome(password === null ? client.request('room.unlock', {}) : client.request('room.lock', { password })),
    setJoinLock: (enabled) => outcome(client.request('room.joinlock.set', { enabled })),
  };
}

let leaveGuard: ((proceed: () => void) => boolean) | null = null;

/**
 * The room page registers its question before leaving (P4-T19, the editor's save prompt): the guard returns true when it took the
 * decision (it will call `proceed` later, or never), false to leave at once. Cleared on unmount.
 */
// Known limit: the guard sees only `services.room.leave()` (dock button, `x` shortcut, lobby). Leaving by the browser's back button
// unmounts the page and goes through `release()`: an unmount cannot be blocked, so the last holder of the shared document is not
// asked in that case (`pagehide` stays best effort, as in 02 section 4.4).
export function setLeaveGuard(guard: ((proceed: () => void) => boolean) | null): void {
  leaveGuard = guard;
}

let mediaUnlockRegistry: { register(element: HTMLMediaElement): () => void } | null = null;

/** Registry of media elements blocked by the autoplay policy, for `Grid.mediaUnlock` (null before a visit exists). */
export function getMediaUnlock(): { register(element: HTMLMediaElement): () => void } | null {
  return mediaUnlockRegistry;
}

interface Visit {
  readonly flow: RoomFlow;
  /** Applies the URL parameters that act on the local state (noise-suppression default, "hide me"). Once per visit. */
  applyJoinParams(request: JoinParams): void;
  /** Recording saved, `room.leave`, everything released. Idempotent. */
  exit(): Promise<void>;
  readonly media: PrejoinMedia;
  readonly join: PrejoinJoin;
}

/** Builds the runtime. Nothing is created until the first prejoin or room call asks for a visit. */
export function createRoomRuntime(env: RoomRuntimeEnv = {}): RoomRuntime {
  const bus = createEventBus();
  const unbindStores = bindStores(bus, { moderation: getModerationMedia, announce: announceForScreenReaders });
  const timers = env.timers ?? { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => { globalThis.clearTimeout(h as ReturnType<typeof setTimeout>); } };
  let visit: Visit | null = null;
  let exiting: Promise<void> | null = null;
  let releaseTimer: unknown = null;

  const cancelRelease = (): void => {
    if (releaseTimer === null) return;
    timers.clearTimeout(releaseTimer);
    releaseTimer = null;
  };
  /** Runs `fn` now, or after the visit that is still leaving. */
  const gated = <T,>(fn: () => T): T | Promise<T> => (exiting === null ? fn() : exiting.then(fn));

  const exitVisit = (): Promise<void> => {
    cancelRelease();
    const v = visit;
    if (v === null) return exiting ?? Promise.resolve();
    visit = null;
    const done = v.exit().then(
      () => undefined,
      () => undefined,
    );
    const chained: Promise<void> = (exiting === null ? done : Promise.all([exiting, done]).then(() => undefined)).then(() => {
      if (exiting === chained) exiting = null;
    });
    exiting = chained;
    return chained;
  };

  const ensure = (roomId?: string): Visit => {
    if (visit !== null) {
      // another room than the visit's, or a prejoin (no room) while the visit of a room that was just left waits for its deferred
      // exit: the old visit is left now. Only `session.start` of the SAME room cancels a deferred exit (StrictMode remount).
      const otherRoom = roomId !== undefined && visit.flow.roomId !== null && visit.flow.roomId !== roomId;
      if (otherRoom || (roomId === undefined && releaseTimer !== null)) void exitVisit();
    }
    visit ??= makeVisit();
    return visit;
  };

  function makeVisit(): Visit {
    // a refusal signal left from an earlier visit (the page was left before it was consumed) must not bounce the new one
    roomStore.getState().setRejoinRefusal(null);
    const disposers: (() => void)[] = []; // run in reverse order at the end of the visit
    const undoFacades: (() => void)[] = [];
    let finished: Promise<void> | null = null;
    const platform = env.platform ?? detectPlatform(typeof navigator === 'undefined' ? undefined : navigator);
    const nav = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { userActivation?: { isActive: boolean } });
    const mediaDevices: MediaDevicesLike | undefined = env.mediaDevices === null ? undefined : (env.mediaDevices ?? nav?.mediaDevices);
    const onBus: EventBus['on'] = (type, fn) => {
      const off = bus.on(type, fn);
      disposers.push(off);
      return off;
    };

    interface Engine {
      mesh: MeshEngine;
      recording: RecordingHandle;
      whisper: WhisperEngine; // P5-T15: follows the mic track that is on the air
      dispose(): Promise<void>;
    }
    // what the engines publish to the mesh: the track that is ON THE AIR (after the virtual background / noise suppression)
    const published = new Map<TransceiverRole, MediaStreamTrack | null>();
    let engine: Engine | null = null;
    // eslint-disable-next-line prefer-const -- the callbacks above read it; the flow needs the client, which needs those callbacks
    let flow!: RoomFlow;
    const downstream: TrackChangePort = (role, track) => {
      published.set(role, track);
      engine?.mesh.trackPort(role, track);
      engine?.recording.api.onLocalTrack(role, track);
      if (role === 'mic') engine?.whisper.setMicTrack(track); // P5-T15
    };

    // ---- local media: the prejoin owns it until the room takes over (the tracks stay on across the join)
    const unlock = new AudioUnlock({ target: document, isHidden: () => document.hidden });
    disposers.push(() => { unlock.dispose(); });
    const sinks = new SinkController({ target: document, userActivation: nav?.userActivation });
    const noise = env.noise === false ? null : new NoiseSuppressor({ bus });
    const effectsService = env.effects === false ? null : createEffectsService({ bus, ios: platform.iosSafari });
    const localMedia = new LocalMedia({
      bus,
      onTrackChange: noise === null ? downstream : noise.port(downstream),
      mediaDevices,
      platform,
      userActivation: nav?.userActivation,
      sink: sinks,
      audioUnlock: unlock,
      onMicLevel: publishMicLevel, // P5-T22: the pitch bar of the audio settings
      firefox: nav !== undefined && /Firefox\//.test(nav.userAgent),
      ...(effectsService === null ? {} : { camProcessor: effectsService.processor }),
      ...env.localMedia,
    });
    disposers.push(() => { localMedia.dispose(); });
    if (effectsService !== null) {
      disposers.push(() => { effectsService.dispose(); });
      void effectsService.restore().catch(() => undefined);
    }
    if (noise !== null) disposers.push(() => { noise.destroy(); });
    localMedia.restoreSelection(settingsStore.getState().devices);
    applyStoredVideoQuality(localMedia); // P5-T22

    // ---- signaling
    const client = new SignalingClient({
      bus,
      client: clientMeta(platform),
      ...(nav === undefined ? {} : { locale: nav.language }),
      getPeerToken: () => (flow.roomId === null ? undefined : getJoinToken(flow.roomId)),
      onNotice: (notice) => { flow.onNotice(notice); },
      ...env.signaling,
    });

    // ---- what the stores do not hold: the token of the REST calls and the last ICE configuration
    let apiToken: { token: string; expiresAt: number } | null = null;
    let iceConfig: unknown = null;
    let tokenTimer: unknown = null;
    const scheduleTokenRefresh = (): void => {
      if (tokenTimer !== null) timers.clearTimeout(tokenTimer);
      tokenTimer = null;
      if (apiToken === null) return;
      const wait = Math.max(5_000, client.toLocalTime(apiToken.expiresAt) - Date.now() - 120_000);
      tokenTimer = timers.setTimeout(() => {
        tokenTimer = null;
        client.request('session.token.refresh', {}).then(
          (response) => {
            const grant = response.kind === 'ack' ? response.result : undefined;
            if (grant !== undefined) {
              apiToken = { token: grant.apiToken, expiresAt: grant.expiresAt };
              scheduleTokenRefresh();
            }
          },
          () => undefined, // a resume brings a fresh one in `room.joined`
        );
      }, wait);
    };
    disposers.push(() => {
      if (tokenTimer !== null) timers.clearTimeout(tokenTimer);
      tokenTimer = null;
    });
    onBus('session.welcome', ({ payload }) => {
      iceConfig = payload.ice;
    });
    onBus('room.joined', ({ payload }) => {
      iceConfig = payload.ice;
      apiToken = { token: payload.apiToken.apiToken, expiresAt: payload.apiToken.expiresAt };
      scheduleTokenRefresh();
    });

    // ---- the media state the others see (`peer.status`): ONE publisher, driven by what is really on the air
    type Sent = Partial<Record<'hasAudio' | 'hasVideo' | 'audio' | 'video' | 'screen', boolean>>;
    let lastSent: Sent | null = null;
    const syncStatus = (): void => {
      if (lastSent === null) return;
      const m = mediaStore.getState();
      const want = {
        hasAudio: m.devices.audioinput.length > 0 || m.local.mic.stream !== null,
        hasVideo: m.devices.videoinput.length > 0 || m.local.cam.stream !== null,
        audio: m.local.mic.enabled,
        video: m.local.cam.enabled && m.local.cam.stream !== null,
        screen: m.local.screen.stream !== null,
      };
      const patch: Partial<typeof want> = {};
      for (const key of Object.keys(want) as (keyof typeof want)[]) if (lastSent[key] !== want[key]) patch[key] = want[key];
      if (Object.keys(patch).length === 0) return;
      if (client.send('peer.status', { media: patch })) lastSent = { ...lastSent, ...patch };
    };
    onBus('room.joined', ({ payload }) => {
      const media = payload.self.media;
      lastSent = { hasAudio: media.hasAudio, hasVideo: media.hasVideo, audio: media.audio, video: media.video, screen: media.screen };
      syncStatus(); // the join may carry a stale state (a rejoin after a fresh session): the real one wins
    });
    onBus('media.local', syncStatus);
    onBus('media.devices', syncStatus);
    const sendMedia = (patch: { hand?: boolean; privacy?: boolean }): Promise<void> =>
      client.send('peer.status', { media: patch }) ? Promise.resolve() : Promise.reject(new Error('client.disconnected'));

    // ---- the engines of the room, built at the first welcome of the session and gone with the session
    const buildEngine = (welcome: SessionWelcome): Engine => {
      const offs: (() => void)[] = [];
      const mux = new DataChannelMux({ fileMaxBytes: welcome.features.fileTransfer.maxBytes });
      const mesh = createMeshEngine({
        bus,
        signaling: client,
        signalingClient: client,
        mux,
        // a `fpAuth` hook per PAIR (the key is bound to both ids); `undefined` while no `#clavis` was captured
        createSession: (options) => {
          const fpAuth = clavisService.fpAuthFor(options.selfId, options.remoteId);
          return new PeerSession(fpAuth === undefined ? options : { ...options, fpAuth });
        },
        mesh: { currentTrack: (role) => published.get(role) ?? null },
        createStream: (tracks) => new MediaStream(tracks),
        ...env.mesh,
      });
      const stats = new StatsMonitor({ bus });
      // one subscription per live session, dropped when the session goes (a long call with peers that come and go must not accumulate them)
      const sessionOffs = new Map<string, () => void>();
      const dropSessionOff = (peerId: string): void => {
        sessionOffs.get(peerId)?.();
        sessionOffs.delete(peerId);
      };
      offs.push(
        mesh.manager.on('added', ({ peerId, session }) => {
          stats.addPeer(peerId, mesh.manager.statsPortOf(peerId));
          dropSessionOff(peerId);
          sessionOffs.set(
            peerId,
            session.on('state', ({ status, reason }) => {
              if (status === 'failed' && reason === 'fp_mismatch') clavisService.noteFpMismatch(peerId);
            }),
          );
        }),
        mesh.manager.on('removed', ({ peerId }) => {
          dropSessionOff(peerId);
          stats.removePeer(peerId);
          clavisService.clearPeer(peerId);
        }),
        () => {
          for (const peerId of [...sessionOffs.keys()]) dropSessionOff(peerId);
        },
      );
      stats.start();
      const meshApi = meshCommandsOf(mesh);
      setMeshCommands(meshApi);
      const panel = (visible: boolean): void => {
        stats.setPanelVisible(visible);
      };
      registerNetworkPanel(panel);
      const files = buildFileTransfer({ mux, bus, client, ...(env.files === undefined ? {} : { options: env.files }) });
      setFileTransfer(files.commands);
      const unbindEditor = bindEditor(mux, bus);
      const wb = buildWhiteboard({ bus, client, images: whiteboardImages }); // P5-T06: images are reduced before they are sent
      setWhiteboard(wb.api);
      const annotations = buildAnnotations({ bus, client }); // P5-T08 (P5 life): after `bindStores`, which is bound once per visit above
      setAnnotations(annotations.api);
      const player = buildPlayer({ bus, client }); // P5-T09 (P5 life)
      setPlayer(player.api);
      const geo = buildGeo({ bus, client }); // P5-T25 (P5 life): after `bindStores`
      setGeo(geo.api);
      const polls = buildPolls({ client }); // P5-T10 (P5 life)
      setPolls(polls.api);
      // P5-T15: the server transcription source of the captions (it records the mic track that is on the air; the segments go by the
      // signaling socket, or by REST with the api token of the session)
      const whisper = new WhisperEngine({
        transcribe: createWhisperTranscriber({ client, authorization: () => (apiToken === null ? undefined : `Bearer ${apiToken.token}`) }),
        segmentSeconds: () => serverCaptionsFeature()?.whisper.segmentSeconds,
        createStream: (tracks) => new MediaStream(tracks),
        ...env.whisper,
      });
      whisper.setMicTrack(published.get('mic') ?? null);
      const captions = buildCaptions({ bus, mux, client, whisper }); // P5-T13 (P5 life): after `bindStores` too (the speech lines reach the store as `dc.speech`)
      setCaptions(captions.api);
      const chat = buildChat({ bus, mux, client }); // P5-T01 (P5 life): after `bindStores` (the DataChannel frames reach the store as `dc.chat.*`)
      setChat(chat.api);
      const extras = createChatExtras({ client, authorization: () => (apiToken === null ? undefined : `Bearer ${apiToken.token}`) }); // P5-T03
      setChatExtras(extras);
      const voice = buildVoice(); // P5-T14 (P5 life): the voice commands share the tab's speech engine with the captions
      setVoice(voice.api);
      const breakoutEngine = buildBreakout({ bus, client }); // P5-T11 (P5 life): the commands and the notices of the breakout session
      setBreakoutService(breakoutEngine.service);
      const recording = buildRecording({ bus, client, ...(env.recording === undefined ? {} : { options: env.recording }) });
      setRecording(recording.api);
      for (const [role, track] of published) recording.api.onLocalTrack(role, track);
      const auth = (): string | undefined => (apiToken === null ? undefined : `Bearer ${apiToken.token}`);
      const ice = (): unknown => iceConfig;
      setConnectivityAuthorization(auth);
      setConnectivityIceConfig(ice);
      setAIAuthorization(auth); // P5-T26 (P5 life): the AI REST routes use the same room token
      const aiBroadcast = buildAIBroadcast({ client }); // P5-T26
      setAIBroadcast(aiBroadcast);
      let done: Promise<void> | null = null;
      return {
        mesh,
        recording,
        whisper,
        dispose: () => {
          done ??= (async () => {
            // the recording is stopped and saved in the background while everything else goes at once: a rejoin during the save
            // builds a NEW engine and nothing of this one may still listen to the bus
            const saved = recording.dispose();
            for (const off of offs.splice(0)) off();
            unbindEditor();
            wb.dispose();
            annotations.dispose(); // P5-T08
            player.dispose(); // P5-T09
            geo.dispose(); // P5-T25
            polls.dispose(); // P5-T10
            captions.dispose(); // P5-T13: releases the tab's recogniser
            chat.dispose(); // P5-T01
            voice.dispose(); // P5-T14: releases the commands' subscription of the recogniser
            whisper.dispose(); // P5-T15: stops the recorders and the meter, aborts the request in flight (the mic track is the call's: not stopped here)
            breakoutEngine.dispose(); // P5-T11
            files.dispose();
            stats.dispose();
            if (networkPanelSink === panel) registerNetworkPanel(null);
            mesh.dispose();
            mux.dispose();
            if (meshCommands === meshApi) setMeshCommands(null);
            if (fileTransferCommands === files.commands) setFileTransfer(null);
            if (whiteboardApi === wb.api) setWhiteboard(null);
            if (annotationsApi === annotations.api) setAnnotations(null); // P5-T08
            if (playerApi === player.api) setPlayer(null); // P5-T09
            if (geoApi === geo.api) setGeo(null); // P5-T25
            if (pollsApi === polls.api) setPolls(null); // P5-T10
            if (captionsApi === captions.api) setCaptions(null); // P5-T13
            if (chatApi === chat.api) setChat(null); // P5-T01
            if (chatExtras === extras) setChatExtras(null); // P5-T03
            if (voiceApi === voice.api) setVoice(null); // P5-T14
            if (breakoutService === breakoutEngine.service) setBreakoutService(null); // P5-T11
            if (connectivityAuth === auth) setConnectivityAuthorization(null);
            if (connectivityIce === ice) setConnectivityIceConfig(null);
            if (aiAuth === auth) setAIAuthorization(null); // P5-T26
            if (aiBroadcastApi === aiBroadcast) setAIBroadcast(null); // P5-T26
            await saved;
            if (recordingApi === recording.api) setRecording(null);
          })();
          return done;
        },
      };
    };
    // The welcome the engine was built from: a `room.exit` that leaves the visit open (a join that timed out, a replay the server
    // refused) takes the engine down with the room, and the next join builds it again from the same welcome.
    let lastWelcome: SessionWelcome | null = null;
    let rebuildFrom: SessionWelcome | null = null;
    onBus('session.welcome', ({ payload }) => {
      lastWelcome = payload;
      rebuildFrom = null;
      if (engine === null && finished === null) engine = buildEngine(payload);
    });
    const disposeEngine = (): Promise<void> => {
      const e = engine;
      engine = null;
      return e === null ? Promise.resolve() : e.dispose();
    };
    // The modules of the room (files, editor, whiteboard, annotations, geo, captions...) unmount themselves at `room.exit` but their
    // facades stay registered: the whole engine goes at once, so nothing half-dead stays behind for the next join of the same visit.
    let detachedEngines: Promise<void> = Promise.resolve();
    onBus('room.exit', () => {
      if (finished !== null || engine === null) return;
      rebuildFrom = lastWelcome;
      // the recording of this engine is saved in the background; the exit of the visit (`finish`) still waits for it (contract of leaveFlow)
      const gone = disposeEngine().catch(() => undefined);
      detachedEngines = Promise.all([detachedEngines, gone]).then(() => undefined);
    });
    /** Before every join: the engine of an exit that did not end the visit is built again (a no-op when it is alive or the visit is over). */
    const ensureEngine = (): void => {
      const welcome = rebuildFrom;
      rebuildFrom = null;
      if (welcome !== null && engine === null && finished === null) engine = buildEngine(welcome);
    };

    // ---- the flow
    const moderationImpl = makeModerationService(client);
    /** Releases everything of the visit, in reverse order of creation. Idempotent. */
    const finish = (): Promise<void> => {
      finished ??= (async () => {
        const engineGone = disposeEngine();
        client.close('user');
        for (const off of disposers.splice(0).reverse()) {
          try {
            off();
          } catch {
            /* a failing release must not keep the others from running */
          }
        }
        await Promise.all([engineGone, detachedEngines]);
        if (visit === null) {
          // no newer visit: the session-level secrets and the media of the stores go too
          clavisService.reset({ forget: true });
          clearJoinToken();
          mediaStore.getState().reset();
          disposeMediaTools();
        }
        for (const undo of undoFacades.splice(0).reverse()) undo();
      })();
      return finished;
    };
    flow = new RoomFlow({
      bus,
      client,
      prepare: () => {
        clavisService.installRelayCodec(client);
      },
      buildJoin: (request, password) => {
        ensureEngine();
        const m = mediaStore.getState();
        const facts = {
          hasAudio: m.devices.audioinput.length > 0 || m.local.mic.stream !== null,
          hasVideo: m.devices.videoinput.length > 0 || m.local.cam.stream !== null,
          micOn: m.local.mic.enabled,
          camOn: m.local.cam.enabled && m.local.cam.stream !== null,
          screenOn: m.local.screen.stream !== null,
        };
        return buildRoomJoin(request, password, {
          clientUuid: env.clientUuid ?? browserClientUuid(),
          client: { device: platform.mobile ? 'mobile' : 'desktop' },
          media: peerMediaFor(request, facts),
          fallbackName: settingsStore.getState().displayName || 'Guest',
        });
      },
      // the recording is saved BEFORE `room.leave` (the exit waits for the file, at most 15 s)
      beforeLeave: async () => {
        await engine?.recording.api.finishForExit(EXIT_RECORDING_WAIT_MS);
      },
      onEnded: (reason: EndReason) => {
        rebuildFrom = null; // an end needs a new session (a new welcome) before anything is built again
        void disposeEngine(); // detached from `engine` at once (a rejoin builds a new one); its recording finishes in the background
        if (releasesMedia(reason)) {
          // a removed participant cannot rejoin from the screen they get: camera and microphone are released at once
          localMedia.dispose();
          noise?.destroy();
        }
      },
      teardown: finish,
      // "Use here" / "Join again" whose join was refused (name held by the session that took over, or a failed request): there is no prejoin
      // in that path, so the visit is released and the join page is told to show the prejoin again, with the reason
      onRestartRefused: (outcome) => {
        void exitVisit().then(() => {
          roomStore.getState().setRejoinRefusal(outcome.kind === 'name_taken' ? 'name_taken' : 'error');
        });
      },
      // P5-T11: tickets in `sessionStorage`, the transfers to abort, the words of a move
      breakout: createBreakoutPorts({
        ...(env.signaling?.storage === undefined ? {} : { storage: env.signaling.storage }),
        toLocalTime: (serverMs) => client.toLocalTime(serverMs),
        // the move ended in the lobby of the main room (no `room.joined` to tell the engines): the old room goes as an exit would take it
        releaseRoom: () => {
          try {
            engine?.mesh.manager.teardownAll();
          } catch {
            /* a leaked connection is reported by the manager itself; the rest of the release goes on */
          }
          disposeEditorSession();
          resetRoomScopedStores({ keepRoom: true });
        },
      }),
      // 4003: the page is NOT reloaded by itself (a mixed-version rollout would loop): the user is told, and the reload is the
      // action behind "Join again"
      onReloadNeeded: () => {
        uiStore.getState().toast('warn', t('The page is out of date. Reload it to continue.', { ns: 'toasts' }), 15_000);
      },
      reload: () => {
        (env.reload ?? ((): void => { window.location.reload(); }))();
      },
    });

    // ---- command facades of the visit
    const visitMedia: PrejoinMedia = {
      refreshDevices: async () => { await gated(() => localMedia.refreshDevices()); },
      startMic: async () => { await gated(() => localMedia.startMic()); },
      startCam: async () => { await gated(() => localMedia.startCam()); },
      setMicEnabled: (enabled) => { void gated(() => { localMedia.setMicEnabled(enabled); }); },
      setCamEnabled: (enabled) => {
        void gated(() => {
          if (enabled) void localMedia.startCam();
          else localMedia.stopCam();
        });
      },
      selectDevice: async (kind, deviceId) => { await gated(() => localMedia.selectDevice(kind, deviceId ?? '')); },
      onNotice: (listener) =>
        bus.on('media.notice', (n) => {
          listener({ level: n.level, code: n.code, source: n.source, message: n.message });
        }),
      releasePreview: () => {
        // only a prejoin that was left WITHOUT joining: a visit that joined (or is joining) keeps its tracks
        const phase = flow.phase;
        if (phase === 'idle' || phase === 'denied') void exitVisit();
      },
    };
    const visitJoin: PrejoinJoin = {
      submit: async (request, password, signal) => {
        await gated(() => undefined);
        return flow.join(request, password, signal);
      },
    };
    const mediaCommands: MediaCommands = {
      support: () => ({
        screen: mediaDevices !== undefined && typeof mediaDevices.getDisplayMedia === 'function' && !platform.mobile,
        speaker: typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype,
      }),
      setMicEnabled: async (on) => {
        localMedia.setMicEnabled(on);
        if (on && localMedia.getTrack('mic') === null) {
          const r = await localMedia.startMic();
          if (!r.ok && r.code !== 'superseded') throw new Error(r.code);
        }
      },
      startCam: async () => {
        const r = await localMedia.startCam();
        if (!r.ok && r.code !== 'superseded') throw new Error(r.code);
      },
      stopCam: () => {
        localMedia.stopCam();
        return Promise.resolve();
      },
      // called synchronously from the click: `getDisplayMedia` is the first thing that runs (user activation)
      startScreen: async () => {
        const r = await localMedia.startScreen({ quality: 'native', audio: true });
        if (!r.ok && r.code !== 'superseded') throw new Error(r.code);
      },
      stopScreen: () => {
        localMedia.stopScreen();
        return Promise.resolve();
      },
      selectDevice: async (kind, deviceId) => {
        const r = await localMedia.selectDevice(kind, deviceId ?? '');
        if (!r.ok && r.code !== 'superseded') throw new Error(r.code);
      },
      swapCamera: async () => {
        const list = mediaStore.getState().devices.videoinput;
        if (list.length < 2) return;
        const index = list.findIndex((d) => d.deviceId === localMedia.activeDeviceId('cam'));
        const next = list[(index + 1) % list.length];
        if (next === undefined) return;
        const r = await localMedia.selectDevice('cam', next.deviceId);
        if (!r.ok && r.code !== 'superseded') throw new Error(r.code);
      },
    };
    const roomCommands: RoomCommands = {
      raiseHand: (on) => sendMedia({ hand: on }),
      leave: () => {
        // the page may ask first (the last holder of the shared document is offered to save it): `proceed` is the real exit
        if (leaveGuard?.(() => { void exitVisit(); }) === true) return;
        void exitVisit();
      },
      rename: async (displayName, avatar) => {
        try {
          await client.request('peer.rename', avatar === undefined ? { displayName } : { displayName, avatar }); // P5-T22: avatar '' clears it
          return { ok: true };
        } catch (error) {
          return { ok: false, code: codeOf(error) };
        }
      },
    };
    const ptt: PushToTalkCommands = {
      press: (down) => { localMedia.pttPress(down); },
      setEnabled: (on) => { localMedia.setPushToTalk(on); },
    };
    const view: ViewCommands = { setPrivacy: (on) => sendMedia({ privacy: on }) };
    const moderationMediaImpl: ModerationMedia = {
      muteMic: () => { localMedia.setMicEnabled(false); },
      stopCamera: () => { localMedia.stopCam(); },
      stopScreen: () => { localMedia.stopScreen(); },
      setNoiseSuppression: (enabled) => { void noise?.setEnabled(enabled); },
    };
    const unlockRegistry = {
      register: (element: HTMLMediaElement): (() => void) => {
        void unlock.play(element);
        return () => {
          unlock.forget(element);
        };
      },
    };
    const own = <T,>(set: (value: T | null) => unknown, current: () => T | null, mine: T): void => {
      set(mine);
      undoFacades.push(() => {
        if (current() === mine) set(null);
      });
    };
    own(setMediaCommands, () => services.media, mediaCommands);
    own(setRoomCommands, () => services.room, roomCommands);
    own(setPushToTalkCommands, () => inputServices.ptt, ptt);
    own(setViewCommands, () => viewServices.commands, view);
    own(setModerationMedia, () => moderationMedia, moderationMediaImpl);
    own(setModerationService, () => moderationService, moderationImpl);
    own(setLobbyService, () => lobbyService, makeLobbyService(client)); // P5-T12
    own(setSettingsCommands, () => settingsCommands, makeSettingsCommands(client, localMedia)); // P5-T22
    own((value) => { mediaUnlockRegistry = value; }, () => mediaUnlockRegistry, unlockRegistry);
    if (effectsService !== null) own(setEffects, () => effects, effectsService.api);
    if (noise !== null) own(registerNoiseSuppression, () => noiseSuppressionService, noise);
    const restart = (): void => {
      flow.restart();
    };
    own(setSessionRestart, () => sessionRestart, restart);

    let paramsApplied = false;
    return {
      flow,
      media: visitMedia,
      join: visitJoin,
      applyJoinParams: (request) => {
        if (paramsApplied) return;
        paramsApplied = true;
        if (request.hide === true) viewStore.getState().setHideSelf(true);
        if (request.noiseSuppression !== undefined) void noise?.applyJoinDefault(request.noiseSuppression);
        else if (settingsStore.getState().noiseSuppression !== 'off') void noise?.applyJoinDefault(true); // P5-T22: the saved choice of the audio settings
      },
      exit: () => flow.leave(), // recording saved, `room.leave`, then `teardown` = `finish()`
    };
  }

  const session: RoomSession = {
    start: (request) => {
      const v = ensure(request.roomId);
      cancelRelease();
      v.applyJoinParams(request);
      void gated(() => {
        v.flow.adopt(request);
      });
    },
    leave: () => {
      void exitVisit();
    },
    release: () => {
      if (releaseTimer !== null || visit === null) return;
      releaseTimer = timers.setTimeout(() => {
        releaseTimer = null;
        void exitVisit();
      }, 0);
    },
  };

  return {
    session,
    prejoinMedia: {
      refreshDevices: () => ensure().media.refreshDevices(),
      startMic: () => ensure().media.startMic(),
      startCam: () => ensure().media.startCam(),
      setMicEnabled: (enabled) => { ensure().media.setMicEnabled(enabled); },
      setCamEnabled: (enabled) => { ensure().media.setCamEnabled(enabled); },
      selectDevice: (kind, deviceId) => ensure().media.selectDevice(kind, deviceId),
      onNotice: (listener) => bus.on('media.notice', (n) => { listener({ level: n.level, code: n.code, source: n.source, message: n.message }); }),
      releasePreview: () => { visit?.media.releasePreview(); },
    },
    prejoinJoin: { submit: (request, password, signal) => ensure(request.roomId).join.submit(request, password, signal) },
    bus,
    phase: () => visit?.flow.phase ?? null,
    whenExited: () => exiting ?? Promise.resolve(),
    dispose: async () => {
      await exitVisit();
      unbindStores();
    },
  };
}

let installedRuntime: RoomRuntime | null = null;

/**
 * Builds the runtime of the page and registers its facades: `setRoomSession`, `setPrejoinMedia`, `setPrejoinJoin`. The command
 * facades of the room (media, room, moderation, mesh, files, recording, ...) register themselves while a visit lives. Called
 * once by `main.tsx`; a second call replaces the first (the old one is disposed). Returns the runtime for the caller's tests.
 */
export function installRoomRuntime(env?: RoomRuntimeEnv): RoomRuntime {
  void installedRuntime?.dispose();
  const runtime = createRoomRuntime(env);
  installedRuntime = runtime;
  setRoomSession(runtime.session);
  setPrejoinMedia(runtime.prejoinMedia);
  setPrejoinJoin(runtime.prejoinJoin);
  setLeaveRedirectHook(embedLeaveRedirect); // W15 integration (P5-T30 ↔ P5-T27): a framed room hands the leave redirect to the host page
  return runtime;
}

/** Test seam and hot reload: leaves the visit, unbinds the stores and clears the three facades of `installRoomRuntime`. */
export async function uninstallRoomRuntime(): Promise<void> {
  const runtime = installedRuntime;
  installedRuntime = null;
  setRoomSession(null);
  setPrejoinMedia(null);
  setPrejoinJoin(null);
  setLeaveRedirectHook(null);
  await runtime?.dispose();
}
// ---- end P4-T19 ----------------------------------------------------------------------------------------------------

// ---- P5-T08: screen-share annotations (the overlay, toolbar, text editor and export are features/annotate) ---------------------

export type { Fit, Pt, Rect, Size, AnnotateResult, CreateResult, StrokeStream, StrokeStyle, LaserTrail, LiveStroke, ScreenView, ShapeItem, StoredItem, TextDraft, TextItem };
export type { StrokeKind } from '../core/collab/annotations/sync';
export type { PdfImage };

/**
 * What the annotation overlay needs. The default is inert (nothing drawn, every command refused with `client.disconnected`);
 * `buildAnnotations` + `setAnnotations` make it real for one room visit. The picture itself (shapes, texts, the live layer) lives in
 * `core/collab/annotations/model.ts`; the store only keeps the buffer of what arrived before the session (`collabStore.annotate.pending`).
 * Every point is normalised over the letterboxed content of the screen (0..1), see `annotateGeometry`.
 */
export interface AnnotationsApi {
  /** False for the inert default. */
  readonly active: boolean;
  selfId(): string | null;
  /** Is the screen of `owner` shared, and may the local user draw on it (the owner allows it, or it is the local user)? */
  canDraw(owner: string): boolean;
  isOwner(owner: string): boolean;
  /** May the local user change or remove this annotation (owner of the screen or drawer)? */
  canEdit(owner: string, id: string): boolean;
  /** The picture of one screen; the same object until something on that screen changes. */
  view(owner: string): ScreenView;
  /** Any change of the picture, for `useSyncExternalStore`. */
  subscribe(listener: () => void): () => void;
  /** 0 nothing, 1 can undo, 2 can redo, 3 both. */
  history(owner: string): number;
  subscribeHistory(listener: () => void): () => void;
  /** The clock of the engine (the renderer fades live ink against it). */
  now(): number;
  beginStroke(owner: string, style: StrokeStyle): StrokeStream | null;
  laser(owner: string, point: Pt): void;
  laserEnd(owner: string, point: Pt): void;
  cancelStrokes(): void;
  createShape(owner: string, shape: ShapeBody): Promise<CreateResult>;
  moveShape(owner: string, id: string, points: readonly Pt[]): Promise<AnnotateResult>;
  deleteShape(owner: string, id: string): Promise<AnnotateResult>;
  clearShapes(owner: string): Promise<AnnotateResult>;
  /** `id`: the `annotationId` of the draft the others were watching (from `newId`). */
  createText(owner: string, text: TextBody, id?: string): Promise<CreateResult>;
  newId(): string;
  updateText(owner: string, id: string, text: TextBody): Promise<AnnotateResult>;
  moveText(owner: string, id: string, pos: Pt): Promise<AnnotateResult>;
  deleteText(owner: string, id: string): Promise<AnnotateResult>;
  clearTexts(owner: string): Promise<AnnotateResult>;
  draftText(owner: string, id: string, text: TextBody): void;
  withdrawDraft(owner: string, id: string, text: TextBody): void;
  /** The owner of the screen lets the others draw or not. */
  setAllowed(owner: string, allowed: boolean): Promise<AnnotateResult>;
  undo(owner: string): Promise<AnnotateResult>;
  redo(owner: string): Promise<AnnotateResult>;
}

const DISCONNECTED: AnnotateResult = { ok: false, code: 'client.disconnected' };
const INERT_MODEL = new AnnotationModel();
const INERT_ANNOTATIONS: AnnotationsApi = {
  active: false,
  selfId: () => null,
  canDraw: () => false,
  isOwner: () => false,
  canEdit: () => false,
  view: (owner) => INERT_MODEL.view(owner),
  subscribe: () => () => undefined,
  history: () => 0,
  subscribeHistory: () => () => undefined,
  now: () => Date.now(),
  beginStroke: () => null,
  laser: () => undefined,
  laserEnd: () => undefined,
  cancelStrokes: () => undefined,
  createShape: () => Promise.resolve(DISCONNECTED),
  moveShape: () => Promise.resolve(DISCONNECTED),
  deleteShape: () => Promise.resolve(DISCONNECTED),
  clearShapes: () => Promise.resolve(DISCONNECTED),
  createText: () => Promise.resolve(DISCONNECTED),
  newId: () => globalThis.crypto.randomUUID(),
  updateText: () => Promise.resolve(DISCONNECTED),
  moveText: () => Promise.resolve(DISCONNECTED),
  deleteText: () => Promise.resolve(DISCONNECTED),
  clearTexts: () => Promise.resolve(DISCONNECTED),
  draftText: () => undefined,
  withdrawDraft: () => undefined,
  setAllowed: () => Promise.resolve(DISCONNECTED),
  undo: () => Promise.resolve(DISCONNECTED),
  redo: () => Promise.resolve(DISCONNECTED),
};

let annotationsApi: AnnotationsApi = INERT_ANNOTATIONS;

export function getAnnotations(): AnnotationsApi {
  return annotationsApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setAnnotations(api: AnnotationsApi | null): AnnotationsApi {
  const previous = annotationsApi;
  annotationsApi = api ?? INERT_ANNOTATIONS;
  if (annotationsApi !== previous) for (const l of [...annotationsListeners]) l();
  return previous;
}

const annotationsListeners = new Set<() => void>();

/** Calls `listener` when the engine is replaced (a visit starts or ends, a rejoin builds a new one). For `useSyncExternalStore(…, getAnnotations)`. */
export function subscribeAnnotationsEngine(listener: () => void): () => void {
  annotationsListeners.add(listener);
  return () => {
    annotationsListeners.delete(listener);
  };
}

/** Pure geometry and file helpers of the overlay (core values are wrapped here: features never import core). */
export const annotateGeometry = {
  contentRect: (container: Size, intrinsic: Size, fit: Fit = 'contain'): Rect | null => contentRect(container, intrinsic, fit),
  normalize: (p: Pt, rect: Rect): Pt => normalize(p, rect),
  normalizeClamped: (p: Pt, rect: Rect): Pt => normalizeClamped(p, rect),
  denormalize: (p: Pt, rect: Rect): Pt => denormalize(p, rect),
  insideContent: (p: Pt, rect: Rect): boolean => insideContent(p, rect),
  clamp01: (n: number): number => clamp01(n),
  quantize: (n: number): number => quantize(n),
  /** One-page PDF around a JPEG (see `core/collab/annotations/pdf.ts`). Throws `TypeError` for a bad picture. */
  encodePdf: (image: PdfImage): Uint8Array<ArrayBuffer> => encodeImagePdf(image),
  download: (blob: Blob, fileName: string): void => {
    downloadBlob(blob, fileName);
  },
} as const;

/** Times of the live layer (vanishing ink 5 s, laser 1 s, fade over the last second): the renderer fades against them. */
export const annotateTimings = { vanishMs: VANISH_MS, laserMs: LASER_MS, fadeMs: FADE_MS } as const;

export interface AnnotationsWiring {
  bus: EventBus;
  /** The signaling client (the relay codec of `#clavis` seals and opens the bodies on their way). */
  client: AnnotatePort;
  /** Test seams. */
  clock?: ConstructorParameters<typeof AnnotationSession>[0]['clock'];
  newId?: () => string;
}

export interface AnnotationsHandle {
  api: AnnotationsApi;
  /** Idempotent; also runs on `room.exit`, kick and closed signaling. Detaches from the store buffer and releases timers and listeners. */
  dispose(): void;
}

/**
 * Builds the annotation engine for one room visit. It takes over `collabStore.annotate.pending` (what arrived since the bindings were
 * bound) and from then on every annotation fact (see `bindings.ts`). Register it after `bindStores`, like the whiteboard; the room wiring
 * calls `setAnnotations(handle.api)` next to the mesh engine and `handle.dispose()` when the room ends.
 */
export function buildAnnotations(wiring: AnnotationsWiring): AnnotationsHandle {
  const sharing = (owner: string): boolean => {
    const peers = peersStore.getState();
    if (peers.self?.peerId === owner) return peers.self.status.screen;
    return peers.peers.get(owner)?.status.screen === true;
  };
  const options: ConstructorParameters<typeof AnnotationSession>[0] = {
    bus: wiring.bus,
    client: wiring.client,
    env: { selfId: () => roomStore.getState().selfPeerId, sharing },
    source: { attach: (sink) => collabStore.getState().attachAnnotate(sink, wiring.clock?.now() ?? Date.now()) },
  };
  if (wiring.clock) options.clock = wiring.clock;
  if (wiring.newId) options.newId = wiring.newId;
  const s = new AnnotationSession(options);
  const api: AnnotationsApi = {
    active: true,
    selfId: () => roomStore.getState().selfPeerId,
    canDraw: (o) => s.canDraw(o),
    isOwner: (o) => s.isOwner(o),
    canEdit: (o, id) => s.canEdit(o, id),
    view: (o) => s.model.view(o),
    subscribe: (l) => s.model.subscribe(l),
    history: (o) => s.history.state(o),
    subscribeHistory: (l) => s.history.subscribe(l),
    now: () => wiring.clock?.now() ?? Date.now(),
    beginStroke: (o, st) => s.beginStroke(o, st),
    laser: (o, p) => {
      s.laser(o, p);
    },
    laserEnd: (o, p) => {
      s.laserEnd(o, p);
    },
    cancelStrokes: () => {
      s.cancelStrokes();
    },
    createShape: (o, b) => s.createShape(o, b),
    moveShape: (o, id, pts) => s.moveShape(o, id, pts),
    deleteShape: (o, id) => s.deleteShape(o, id),
    clearShapes: (o) => s.clearShapes(o),
    createText: (o, b, id) => s.createText(o, b, id),
    newId: () => s.newAnnotationId(),
    updateText: (o, id, b) => s.updateText(o, id, b),
    moveText: (o, id, p) => s.moveText(o, id, p),
    deleteText: (o, id) => s.deleteText(o, id),
    clearTexts: (o) => s.clearTexts(o),
    draftText: (o, id, b) => {
      s.draftText(o, id, b);
    },
    withdrawDraft: (o, id, b) => {
      s.withdrawDraft(o, id, b);
    },
    setAllowed: (o, a) => s.setAllowed(o, a),
    undo: (o) => s.undo(o),
    redo: (o) => s.redo(o),
  };
  return {
    api,
    dispose: () => {
      s.dispose();
    },
  };
}
// ---- end P5-T08 ----------------------------------------------------------------------------------------------------

// ---- P5-T06: whiteboard canvas (features/whiteboard) ---------------------------------------------------------------------------

/**
 * Address of a whiteboard image: `https` with a public host, the rule of the hub (`IsSafeImageSrc` of wb.go; `http:` is refused,
 * so are credentials, `localhost`, private, loopback and link-local literals and numeric shorthands). The canvas applies it
 * before it loads anything, so a private address is refused on this side too. A `data:` image is not decided here.
 */
export function isSafeWhiteboardImageUrl(url: string): boolean {
  return isSafeHttpsUrl(url);
}
// ---- end P5-T06 ----------------------------------------------------------------------------------------------------

// ---- P5-T09: shared media player (the panel, the share dialog and the settings card live in features/player) ---------------

/** Outcome of a player command: `ok` only once the server confirmed (ack); `code` is a stable error-registry code. */
export type PlayerOutcome = { ok: true } | { ok: false; code: string };

/**
 * Link policy of the player: the rules of the server (`IsSafeMediaURL`: printable ASCII, no credentials, public host) plus
 * `https` only, because the page is served over https and the CSP (`media-src`, `frame-src`) refuses anything else. 2048 chars at most.
 * A link that carries the room key (`#clavis=...`, e.g. an invite link pasted by mistake) is refused: the link goes to the server and
 * the key never does. The check is on the word (any case) and, because the reader of the fragment decodes it, on the decoded fragment.
 */
export function isSafePlayerUrl(url: string): boolean {
  if (url.length === 0 || url.length > 2048 || !isSafeMediaUrl(url) || url.toLowerCase().includes(CLAVIS_FRAGMENT_KEY)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !new URLSearchParams(parsed.hash.slice(1)).has(CLAVIS_FRAGMENT_KEY);
  } catch {
    return false;
  }
}

/** Commands of the shared player (02 section 5.13). The default is inert: every command answers `client.disconnected`. */
export interface PlayerApi {
  /** False for the inert default. */
  readonly active: boolean;
  /** `player.open`: for the whole room (no target: the room player state, mirrored here on the ack) or for one peer (no state). */
  open(url: string, targetPeerId?: string): Promise<PlayerOutcome>;
  /** `player.close` for the whole room (clears the room player for everybody; mirrored here on the ack). */
  close(): Promise<PlayerOutcome>;
  /** Closes what was shared with this peer only (no request: it is not room state). Also clears a room player locally. */
  dismiss(): void;
}

const INERT_PLAYER: PlayerApi = {
  active: false,
  open: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
  close: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
  dismiss: () => {
    collabStore.getState().setPlayer(null);
  },
};

let playerApi: PlayerApi = INERT_PLAYER;

export function getPlayer(): PlayerApi {
  return playerApi;
}

/** Injection point (room wiring and tests). Returns the previous API; `null` restores the inert one. */
export function setPlayer(api: PlayerApi | null): PlayerApi {
  const previous = playerApi;
  playerApi = api ?? INERT_PLAYER;
  return previous;
}

export interface PlayerWiring {
  bus: EventBus;
  /** The signaling client: `player.open` and `player.close` are requests. */
  client: Pick<RecordingSignalingClient, 'request'>;
}

export interface PlayerHandle {
  api: PlayerApi;
  /** Idempotent; also runs on `room.exit`. Acks that arrive afterwards change nothing. */
  dispose(): void;
}

/**
 * Builds the player commands for one room visit. The server never echoes a room-wide `player.open` or `player.close` to its
 * sender, so the local mirror (`collabStore.player`) is written here on the ack. An ack that arrives after the room was
 * left or joined again (`room.exit`, `room.joined`) or after `dispose()` is dropped: it belongs to a state that is gone.
 * The room wiring calls `setPlayer(handle.api)` next to the other engines and `handle.dispose()` when the room ends.
 */
export function buildPlayer(wiring: PlayerWiring): PlayerHandle {
  const { bus, client } = wiring;
  let epoch = 0;
  let disposed = false;
  const bump = (): void => {
    epoch++;
  };
  // `disposed` changes while a request is awaited: read it through a function so that the check is not folded away
  const isLive = (startedIn: number): boolean => !disposed && epoch === startedIn;
  const offs = [bus.on('room.exit', bump), bus.on('room.joined', bump)];

  const send = async (call: () => Promise<unknown>, onAck: () => void): Promise<PlayerOutcome> => {
    if (disposed) return { ok: false, code: 'client.disconnected' };
    const startedIn = epoch;
    try {
      await call();
    } catch (err) {
      return { ok: false, code: err instanceof SignalingRequestError ? err.code : 'client.disconnected' };
    }
    if (isLive(startedIn)) onAck();
    return { ok: true };
  };

  const api: PlayerApi = {
    active: true,
    open: (url, targetPeerId) =>
      send(
        // the options carry `targetPeerId` only when there is one (`exactOptionalPropertyTypes`)
        () => client.request('player.open', { url }, targetPeerId === undefined ? {} : { targetPeerId }),
        () => {
          if (targetPeerId === undefined) collabStore.getState().setPlayer(url, roomStore.getState().selfPeerId, 'room');
        },
      ),
    close: () =>
      send(
        () => client.request('player.close', {}),
        () => {
          collabStore.getState().setPlayer(null);
        },
      ),
    dismiss: () => {
      collabStore.getState().setPlayer(null);
    },
  };
  return {
    api,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const off of offs) off();
    },
  };
}
// ---- end P5-T09 ----------------------------------------------------------------------------------------------------

// ---- P5-T13: live captions and the shared speech engine (the caption box, the consent dialog and the start dialog are features/captions) -----

export type { CaptionCapture, CaptionConsent, CaptionRequest, CaptionsRefusal, CaptionsResult, CaptionsView } from '../core/speech/captions';
export type { CaptionLanguageOption } from '../core/speech/languages';

/**
 * What the caption UI calls. The default is inert (nothing is captured, every command refused with `client.disconnected`);
 * `buildCaptions` + `setCaptions` make it real for one room visit. State is read from `collabStore.captions`.
 */
export interface CaptionsApi {
  /** False for the inert default. */
  readonly active: boolean;
  /** The browser has a `SpeechRecognition`. Without it the Web Speech engine is not offered. */
  supported(): boolean;
  /**
   * The engines the start dialog may offer: `webspeech` = this browser has a recogniser; `whisper` = the server offers Whisper
   * (`features.captions.whisper.enabled`) and this browser can record the microphone in a type the server reads.
   */
  engines(): { webspeech: boolean; whisper: boolean };
  /** The room is sealed with `#clavis`: Whisper is off there (its audio would reach the server in clear). Read it to explain why. */
  e2ee(): boolean;
  /** The 36 languages with names in `uiLanguage`. */
  languages(uiLanguage: string): CaptionLanguageOption[];
  /** The catalogue language closest to the browser's, else `en-US`. */
  defaultLanguage(): string;
  /** Presenter-level: asks the whole room. `code: 'mic_off'` means "confirm, then call again with `micOffConfirmed: true`". */
  requestStart(lang: string, options?: { engine?: CaptionEngine; micOffConfirmed?: boolean }): Promise<CaptionsResult>;
  /** Presenter-level: ends the captions for everybody. */
  stopForEveryone(): Promise<CaptionsResult>;
  /** The user's own captions, shared with the peers (`engine`: the browser's recogniser by default, or the server's Whisper). */
  startLocal(lang: string, options?: { engine?: CaptionEngine; micOffConfirmed?: boolean }): CaptionsResult;
  stopLocal(): void;
  setLanguage(lang: string): CaptionsResult;
  /** The pending room request: call from the click handler. */
  accept(options?: { micOffConfirmed?: boolean }): CaptionsResult;
  decline(): void;
}

const NO_CAPTIONS: CaptionsResult = { ok: false, code: 'client.disconnected' };
const INERT_CAPTIONS: CaptionsApi = {
  active: false,
  supported: () => resolveRecognizerCtor() !== null,
  engines: () => ({ webspeech: resolveRecognizerCtor() !== null, whisper: false }),
  e2ee: () => roomSealed(),
  languages: captionLanguageOptions,
  defaultLanguage: () => matchCaptionLanguage(typeof navigator === 'undefined' ? undefined : navigator.language) ?? 'en-US',
  requestStart: () => Promise.resolve(NO_CAPTIONS),
  stopForEveryone: () => Promise.resolve(NO_CAPTIONS),
  startLocal: () => NO_CAPTIONS,
  stopLocal: () => undefined,
  setLanguage: () => NO_CAPTIONS,
  accept: () => NO_CAPTIONS,
  decline: () => undefined,
};

let captionsApi: CaptionsApi = INERT_CAPTIONS;

export function getCaptions(): CaptionsApi {
  return captionsApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setCaptions(api: CaptionsApi | null): CaptionsApi {
  const previous = captionsApi;
  captionsApi = api ?? INERT_CAPTIONS;
  return previous;
}

export interface CaptionsWiring {
  bus: EventBus;
  /** The DataChannel mux of the visit (`speech` messages; `fallbackActive(peer)`, the collab channel down for 3 s, is the cue for the signaling relay). */
  mux: Pick<DataChannelMux, 'on' | 'send' | 'fallbackActive'>;
  /** The signaling client (the relay codec of `#clavis` seals `caption.relay` on its way). */
  client: Pick<FileSignalingClient, 'request' | 'send'>;
  /** The server-transcription source (P5-T15). Absent: Whisper is not offered. */
  whisper?: SpeechSource;
  /** Test seams: the recogniser engine (default: the tab's) and the clock. */
  engine?: SpeechEngine;
  clock?: SessionClock;
}

export interface CaptionsHandle {
  api: CaptionsApi;
  controller: CaptionsController;
  /** Idempotent; also runs on `room.exit`. Stops the recogniser, drops listeners and timers and clears the caption state. */
  dispose(): void;
}

const presenterLevelRole = (role: string | undefined): boolean => role === 'host' || role === 'presenter';

/**
 * The room is sealed with `#clavis`: the key is on, being derived (`pending`) or failed (`error`). A room that expects a key stays closed
 * to everything that would leave the browser in clear; the whiteboard (P5-T05) uses the same test. Whisper captions are not offered there.
 */
function roomSealed(): boolean {
  const status = clavisService.getSnapshot().status;
  return roomStore.getState().clavis.enabled || status === 'on' || status === 'pending' || status === 'error';
}

/** The caption engines the server advertises; `undefined` when the welcome of an older or partial server carries no such block. */
function serverCaptionsFeature(): Features['captions'] | undefined {
  return roomStore.getState().serverInfo?.features.captions;
}

/**
 * Builds the captions controller for one room visit and mirrors it into `collabStore.captions`. The room wiring (P4-T19) calls
 * `setCaptions(handle.api)` next to the mesh engine and `handle.dispose()` when the visit ends; `bindStores` must already be
 * registered (the speech lines reach the store as `dc.speech`).
 */
export function buildCaptions(wiring: CaptionsWiring): CaptionsHandle {
  const controller = new CaptionsController({
    bus: wiring.bus,
    mux: wiring.mux,
    client: wiring.client,
    ...(wiring.engine ? { engine: wiring.engine } : {}),
    ...(wiring.whisper ? { whisper: wiring.whisper } : {}),
    ...(wiring.clock ? { clock: wiring.clock } : {}),
    env: {
      selfId: () => roomStore.getState().selfPeerId,
      peers: () => [...peersStore.getState().peers.keys()],
      isPresenter: () => presenterLevelRole(roomStore.getState().role ?? undefined),
      micWanted: () => mediaStore.getState().micWanted,
      micOnAir: () => mediaStore.getState().local.mic.enabled,
      // a welcome without the block (an older or partial server) is "not offered": the audio goes to the server only when it says so
      whisperEnabled: () => serverCaptionsFeature()?.whisper.enabled === true,
      sealed: roomSealed,
    },
    sink: (view: CaptionsView) => {
      collabStore.getState().setCaptionsState({
        running: view.running,
        lang: view.lang,
        engine: view.engine,
        requestedBy: view.requestedBy,
        consent: view.consent,
        capture: view.capture,
        captureLang: view.captureLang,
        consents: view.consents,
      });
    },
  });
  const unsupported = !controller.supported;
  const api: CaptionsApi = {
    active: true,
    supported: () => !unsupported,
    engines: () => controller.engines,
    e2ee: () => roomSealed(),
    languages: captionLanguageOptions,
    defaultLanguage: () => INERT_CAPTIONS.defaultLanguage(),
    requestStart: (lang, options) => controller.requestStart(lang, options),
    stopForEveryone: () => controller.stopForEveryone(),
    startLocal: (lang, options) => controller.startLocal(lang, options),
    stopLocal: () => {
      controller.stopLocal();
    },
    setLanguage: (lang) => controller.setLanguage(lang),
    accept: (options) => controller.accept(options),
    decline: () => {
      controller.decline();
    },
  };
  // the key may arrive after the capture started (`pending` -> `on`): a Whisper capture stops then
  const offSeal = clavisService.subscribe(() => {
    controller.sealedChanged();
  });
  let disposed = false;
  return {
    api,
    controller,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      offSeal();
      controller.dispose();
      collabStore.getState().resetCaptions();
    },
  };
}

/**
 * The tab's ONE speech engine, shared by the live captions and the voice commands (P5-T14): `features/*` cannot import core values,
 * so they reach it here. Subscribe with `consumer: 'commands'`, release the subscription on unmount and on leaving the room.
 */
export function getSharedSpeechEngine(): SpeechEngine {
  return getSpeechEngine();
}
export type { SpeechConsumer, SpeechEngine, SpeechEngineError, SpeechEngineState, SpeechResult, SpeechSubscription } from '../core/speech/SpeechEngine';

/** Saves the caption transcript the user asked to export (a plain text file; the content is never logged). */
export function saveCaptionsFile(content: string, fileName: string): void {
  downloadBlob(new Blob([content], { type: 'text/plain;charset=utf-8' }), fileName);
}
// ---- end P5-T13 ----------------------------------------------------------------------------------------------------

// ---- P5-T25: geolocation with consent (features/geo) ---------------------------------------------------------------------------

export type { GeoAnswer, GeoIncoming, GeoOutgoing, GeoOutgoingStatus, GeoRequestResult, GeoSnapshot };

/**
 * What the geolocation feature needs. The default is inert (nothing waiting, every command refused with `client.disconnected`);
 * `buildGeo` + `setGeo` make it real for one room visit. The state (prompts for the local user, cards of the local requests) lives in
 * `core/collab/geo/session.ts` and is in memory only: it is gone with the session.
 */
export interface GeoApi {
  /** False for the inert default. */
  readonly active: boolean;
  readonly snapshot: () => GeoSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  /** Presenter-level only (the hub refuses anyone else with `auth.forbidden`). */
  readonly request: (peerId: string) => Promise<GeoRequestResult>;
  /** The user agreed to share: reads ONE fix from the browser and answers the asker. */
  readonly allow: (requestId: string) => Promise<GeoAnswer>;
  readonly decline: (requestId: string) => Promise<GeoAnswer>;
  /** Closes a card of a request of the local user and forgets the position it holds. */
  readonly dismiss: (requestId: string) => void;
}

const GEO_EMPTY: GeoSnapshot = { incoming: [], outgoing: [] };
const GEO_DISCONNECTED = { ok: false, code: 'client.disconnected' } as const;
const INERT_GEO: GeoApi = {
  active: false,
  snapshot: () => GEO_EMPTY,
  subscribe: () => () => undefined,
  request: () => Promise.resolve(GEO_DISCONNECTED),
  allow: () => Promise.resolve(GEO_DISCONNECTED),
  decline: () => Promise.resolve(GEO_DISCONNECTED),
  dismiss: () => undefined,
};

let geoApi: GeoApi = INERT_GEO;
const geoListeners = new Set<() => void>();

export function getGeo(): GeoApi {
  return geoApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setGeo(api: GeoApi | null): GeoApi {
  const previous = geoApi;
  geoApi = api ?? INERT_GEO;
  if (geoApi !== previous) for (const l of [...geoListeners]) l();
  return previous;
}

/** Calls `listener` when the engine is replaced (a visit starts or ends). For `useSyncExternalStore(subscribeGeoEngine, getGeo)`. */
export function subscribeGeoEngine(listener: () => void): () => void {
  geoListeners.add(listener);
  return () => {
    geoListeners.delete(listener);
  };
}

export interface GeoWiring {
  bus: EventBus;
  /** The signaling client (the relay codec of `#clavis` seals the position on its way out and opens it on its way in). */
  client: GeoPort;
  /** Test seams. */
  locate?: Locate;
  clock?: GeoClock;
  newRequestId?: () => string;
}

export interface GeoHandle {
  api: GeoApi;
  /** Idempotent; also runs on `room.exit`, kick and closed signaling. */
  dispose(): void;
}

/** Builds the geolocation engine for one room visit; register it after `bindStores`, like the annotations. */
export function buildGeo(wiring: GeoWiring): GeoHandle {
  const roleOf = (id: string): string | null => {
    const peers = peersStore.getState();
    return peers.self?.peerId === id ? peers.self.role : (peers.peers.get(id)?.role ?? null);
  };
  const options: ConstructorParameters<typeof GeoSession>[0] = {
    bus: wiring.bus,
    client: wiring.client,
    env: {
      selfId: () => roomStore.getState().selfPeerId,
      nameOf: (id) => {
        const peers = peersStore.getState();
        return peers.self?.peerId === id ? peers.self.name : (peers.peers.get(id)?.name ?? null);
      },
      isPresenterLevel: (id) => {
        const role = roleOf(id);
        return role === 'host' || role === 'presenter';
      },
    },
    // the browser API is read when a fix is asked for (never at build time), and only after the user chose to share
    locate: wiring.locate ?? ((signal) => createLocate(typeof navigator === 'undefined' ? null : navigator.geolocation)(signal)),
    newRequestId: wiring.newRequestId ?? (() => uuidV7(Date.now(), globalThis.crypto.getRandomValues(new Uint8Array(10)))),
  };
  if (wiring.clock) options.clock = wiring.clock;
  const s = new GeoSession(options);
  const api: GeoApi = {
    active: true,
    snapshot: () => s.snapshot(),
    subscribe: (l) => s.subscribe(l),
    request: (id) => s.request(id),
    allow: (id) => s.allow(id),
    decline: (id) => s.decline(id),
    dismiss: (id) => {
      s.dismiss(id);
    },
  };
  return {
    api,
    dispose: () => {
      s.dispose();
    },
  };
}
// ---- end P5-T25 ----------------------------------------------------------------------------------------------------

// ---- P5-T01: chat core (DataChannel chat, private messages, relay fallback; the panel is features/tabularium/chat) ----------------

export type { ChatActionFailure, ChatActionResult, ChatSendFailure, ChatSendInput, ChatSendResult } from '../core/webrtc/ChatController';

/**
 * What the chat panel needs. The default is inert (every send is refused with `not_in_room`); `buildChat` + `setChat` make it real
 * for one room visit. Messages live in `chatStore`, filled by `store/bindings.ts` from the `dc.chat.*` / `chat.relay` / `chat.sent`
 * events: the panel reads the store and calls `send`.
 */
export interface ChatApi {
  /** False for the inert default. */
  readonly active: boolean;
  /** Sends a message to the room, or to one participant when `to` is set. Never rejects. */
  readonly send: (input: ChatSendInput) => Promise<ChatSendResult>;
  /** P5-T02: own messages only (the controller reads the author from the store). Never reject. */
  readonly edit: (msgId: string, text: string) => Promise<ChatActionResult>;
  readonly remove: (msgId: string) => Promise<ChatActionResult>;
  /** Idempotent per (owner, message, emoji). */
  readonly react: (msgId: string, emoji: string, op: 'add' | 'remove') => Promise<ChatActionResult>;
  /** A floating reaction for the room. */
  readonly roomEmoji: (emoji: string) => ChatActionResult;
}

const NOT_IN_ROOM: ChatActionResult = { ok: false, code: 'not_in_room' };
const INERT_CHAT: ChatApi = {
  active: false,
  send: () => Promise.resolve({ ok: false, code: 'not_in_room' }),
  edit: () => Promise.resolve(NOT_IN_ROOM),
  remove: () => Promise.resolve(NOT_IN_ROOM),
  react: () => Promise.resolve(NOT_IN_ROOM),
  roomEmoji: () => NOT_IN_ROOM,
};
let chatApi: ChatApi = INERT_CHAT;
const chatListeners = new Set<() => void>();

export function getChat(): ChatApi {
  return chatApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setChat(api: ChatApi | null): ChatApi {
  const previous = chatApi;
  chatApi = api ?? INERT_CHAT;
  if (chatApi !== previous) for (const l of [...chatListeners]) l();
  return previous;
}

/** Calls `listener` when the engine is replaced (a visit starts or ends). For `useSyncExternalStore(subscribeChatEngine, getChat)`. */
export function subscribeChatEngine(listener: () => void): () => void {
  chatListeners.add(listener);
  return () => {
    chatListeners.delete(listener);
  };
}

export interface ChatWiring {
  bus: EventBus;
  mux: Pick<DataChannelMux, 'on' | 'send' | 'fallbackActive' | 'isOpen'>;
  /** The signaling client: `chat.relay` goes through its relay codec, which seals the body when the room has a `#clavis`. */
  client: Pick<ChatSignalingClient, 'request' | 'send'>;
  /** Test seams. */
  now?: () => number;
  newMsgId?: (now: number) => string;
}

export interface ChatHandle {
  api: ChatApi;
  /** Idempotent; also runs on `room.exit`, kick and closed signaling (the engine goes with the visit). */
  dispose(): void;
}

/** Builds the chat engine for one room visit; register it after `bindStores`. */
export function buildChat(wiring: ChatWiring): ChatHandle {
  const options: ConstructorParameters<typeof ChatController>[0] = {
    bus: wiring.bus,
    mux: wiring.mux,
    client: wiring.client,
    env: {
      selfId: () => roomStore.getState().selfPeerId,
      peers: () => [...peersStore.getState().peers.keys()],
      message: (msgId) => {
        const m = chatStore.getState().messages.find((x) => x.id === msgId);
        return m === undefined ? null : { from: m.from, conversation: m.conversation, deleted: m.deleted };
      },
    },
  };
  if (wiring.now) options.now = wiring.now;
  if (wiring.newMsgId) options.newMsgId = wiring.newMsgId;
  const controller = new ChatController(options);
  return {
    api: {
      active: true,
      send: (input) => controller.send(input),
      edit: (msgId, text) => controller.edit(msgId, text),
      remove: (msgId) => controller.remove(msgId),
      react: (msgId, emoji, op) => controller.react(msgId, emoji, op),
      roomEmoji: (emoji) => controller.roomEmoji(emoji),
    },
    dispose: () => {
      controller.dispose();
    },
  };
}
// ---- end P5-T01 ----------------------------------------------------------------------------------------------------

// ---- P5-T10: polls (the panel, the form and the cards are features/polls) ----------------------------------------------------

export type { DraftAnalysis, OptionAnalysis, PollCreateOutcome, PollDraft, PollLimits, PollOutcome };

/** The rules the hub applies to a draft (cleaning, duplicates, counts), for the form to show while the user types. Pure. */
export { analyzePollDraft, pollLimitsOf };

/** Poll limits of the room: from `session.welcome.limits`, the protocol constants until the welcome arrives. */
export function getPollLimits(): PollLimits {
  return pollLimitsOf(roomStore.getState().serverInfo?.limits);
}

/**
 * What the polls UI calls (02 section 5.15). The default is inert: every command answers `client.disconnected`; `buildPolls` + `setPolls`
 * make it real for one room visit. The room view of the polls is `collabStore.polls`, written by the push handlers of `bindStores`
 * (`room.joined`, `poll.list`, `poll.update`, `poll.deleted`): a command only reports its outcome, it writes no state.
 */
export interface PollsApi {
  /** False for the inert default. */
  readonly active: boolean;
  /** Cleans the draft like the hub does and creates the poll; a draft the hub would refuse is not sent (the outcome carries the analysis). */
  create(draft: PollDraft): Promise<PollCreateOutcome>;
  /** `option` is an option index, or -1 to retract the vote. */
  vote(pollId: string, option: number): Promise<PollOutcome>;
  /** Creator or presenter. */
  close(pollId: string): Promise<PollOutcome>;
  /** Creator or presenter. */
  remove(pollId: string): Promise<PollOutcome>;
}

const POLLS_DISCONNECTED = { ok: false, code: 'client.disconnected' } as const;
const INERT_POLLS: PollsApi = {
  active: false,
  create: () => Promise.resolve(POLLS_DISCONNECTED),
  vote: () => Promise.resolve(POLLS_DISCONNECTED),
  close: () => Promise.resolve(POLLS_DISCONNECTED),
  remove: () => Promise.resolve(POLLS_DISCONNECTED),
};

let pollsApi: PollsApi = INERT_POLLS;

export function getPolls(): PollsApi {
  return pollsApi;
}

/** Injection point (room wiring and tests). Returns the previous API; `null` restores the inert one. */
export function setPolls(api: PollsApi | null): PollsApi {
  const previous = pollsApi;
  pollsApi = api ?? INERT_POLLS;
  return previous;
}

export interface PollsWiring {
  /** The signaling client: every poll command is a request. */
  client: Pick<RecordingSignalingClient, 'request'>;
}

export interface PollsHandle {
  api: PollsApi;
  /** Idempotent; also what the room exit does. Commands after it answer `client.disconnected`. */
  dispose(): void;
}

/** Builds the poll commands for one room visit (after `bindStores`, like the other collaboration engines). */
export function buildPolls(wiring: PollsWiring): PollsHandle {
  const controller = new PollsController({
    client: wiring.client,
    env: {
      poll: (id) => collabStore.getState().polls.find((p) => p.id === id),
      count: () => collabStore.getState().polls.length,
      limits: getPollLimits,
    },
  });
  return {
    api: {
      active: true,
      create: (draft) => controller.create(draft),
      vote: (id, option) => controller.vote(id, option),
      close: (id) => controller.close(id),
      remove: (id) => controller.remove(id),
    },
    dispose: () => {
      controller.dispose();
    },
  };
}
// ---- end P5-T10 ----------------------------------------------------------------------------------------------------

// ---- P5-T12: lobby (the waiting screen and the presenter panel are features/lobby) --------------------------------------------

/**
 * Outcome of a lobby command: `ok` only once the server confirmed (ack). `changed` (accept, reject): `false` when the server re-ran the
 * join steps for the waiter and refused it (ban, lock, room full), so it is NOT a member now. `count` (accept_all, reject_all): how many.
 */
export type LobbyOutcome = { ok: true; changed?: boolean; count?: number } | { ok: false; code: string };

/** Presenter-level commands of 02 section 5.4. The hub decides; a refusal is a stable error-registry code. */
export interface LobbyService {
  accept(peerId: string): Promise<LobbyOutcome>;
  reject(peerId: string): Promise<LobbyOutcome>;
  acceptAll(): Promise<LobbyOutcome>;
  rejectAll(): Promise<LobbyOutcome>;
  /** `lobby.set`: turning the lobby off admits everyone who is waiting (the server does it). */
  setEnabled(enabled: boolean): Promise<LobbyOutcome>;
}

const lobbyUnavailable = (): Promise<LobbyOutcome> => Promise.resolve({ ok: false, code: 'client.disconnected' });

/** Inert default: every command answers "not available" until the room runtime registers the real one. */
export const inertLobbyService: LobbyService = {
  accept: lobbyUnavailable,
  reject: lobbyUnavailable,
  acceptAll: lobbyUnavailable,
  rejectAll: lobbyUnavailable,
  setEnabled: lobbyUnavailable,
};

let lobbyService: LobbyService = inertLobbyService;

export const lobby: LobbyService = {
  accept: (id) => lobbyService.accept(id),
  reject: (id) => lobbyService.reject(id),
  acceptAll: () => lobbyService.acceptAll(),
  rejectAll: () => lobbyService.rejectAll(),
  setEnabled: (e) => lobbyService.setEnabled(e),
};

/** Injection point (room runtime, tests). Returns the previous implementation; `null` restores the inert one. */
export function setLobbyService(service: LobbyService | null): LobbyService {
  const previous = lobbyService;
  lobbyService = service ?? inertLobbyService;
  return previous;
}

/** The lobby requests as the `LobbyService` facade. Never throws: failures are `{ok:false, code}`. */
function makeLobbyService(client: Pick<SignalingClient, 'request'>): LobbyService {
  type Answer = Promise<{ readonly kind: string; readonly result?: unknown }>;
  const changed = (answer: Answer): Promise<LobbyOutcome> =>
    answer.then(
      (r): LobbyOutcome => {
        const value = r.kind === 'ack' ? (r.result as Partial<LobbyChangedResult> | undefined)?.changed : undefined;
        return typeof value === 'boolean' ? { ok: true, changed: value } : { ok: true };
      },
      (error: unknown): LobbyOutcome => ({ ok: false, code: codeOf(error) }),
    );
  const counted = (answer: Answer): Promise<LobbyOutcome> =>
    answer.then(
      (r): LobbyOutcome => {
        const value = r.kind === 'ack' ? (r.result as Partial<LobbyCountResult> | undefined)?.count : undefined;
        return typeof value === 'number' && Number.isFinite(value) ? { ok: true, count: value } : { ok: true };
      },
      (error: unknown): LobbyOutcome => ({ ok: false, code: codeOf(error) }),
    );
  return {
    accept: (peerId) => changed(client.request('lobby.accept', {}, { targetPeerId: peerId })),
    reject: (peerId) => changed(client.request('lobby.reject', {}, { targetPeerId: peerId })),
    acceptAll: () => counted(client.request('lobby.accept_all', {})),
    rejectAll: () => counted(client.request('lobby.reject_all', {})),
    setEnabled: (enabled) => changed(client.request('lobby.set', { enabled })),
  };
}
// ---- end P5-T12 ----------------------------------------------------------------------------------------------------

// ---- P5-T14: voice commands (the words and the matching are core/speech/voiceCommands.ts; the panel and the banner are features/voice) ------

export type { VoiceBanner, VoiceBannerTone, VoiceCommandId, VoiceGroup, VoiceLangId, VoiceStatus, VoiceView } from '../core/speech/voiceCommands';

export interface VoiceLanguageInfo {
  id: VoiceLangId;
  /** BCP-47 tag the recogniser is given. */
  tag: string;
  /** The language's own name (not translated: a person looks for it by how it is written in it). */
  name: string;
}

export interface VoiceCommandHelp {
  group: VoiceGroup;
  commands: { id: VoiceCommandId; phrases: readonly string[] }[];
}

/**
 * What the voice commands need from the user interface of the room: whether a command is offered now (button flags, server features,
 * role, the state of what it acts on) and doing it. The room page registers it with `setVoiceActions` (features/voice `useVoiceActions`);
 * without it nothing is offered and the commands are heard but never run.
 */
export interface VoiceActions {
  available(id: VoiceCommandId): boolean;
  run(id: VoiceCommandId): Promise<void> | void;
}

let voiceActions: VoiceActions | null = null;

/** Injection point of the room page. Returns the previous actions; `null` removes them. */
export function setVoiceActions(actions: VoiceActions | null): VoiceActions | null {
  const previous = voiceActions;
  voiceActions = actions;
  return previous;
}

/** What the panel, the banner and the leave question call. The state is read from `collabStore.voice`. */
export interface VoiceApi {
  /** False for the inert default (outside a room visit). */
  readonly active: boolean;
  /** The browser has a speech recogniser. */
  supported(): boolean;
  /** Turns the listening on: call it from the user's click. */
  enable(): void;
  disable(): void;
  setLanguage(lang: VoiceLangId): void;
  confirmLeave(): void;
  cancelLeave(): void;
  dismissBanner(): void;
}

const INERT_VOICE: VoiceApi = {
  active: false,
  supported: () => false,
  enable: () => undefined,
  disable: () => undefined,
  setLanguage: () => undefined,
  confirmLeave: () => undefined,
  cancelLeave: () => undefined,
  dismissBanner: () => undefined,
};

let voiceApi: VoiceApi = INERT_VOICE;
const voiceListeners = new Set<() => void>();

export function getVoice(): VoiceApi {
  return voiceApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setVoice(api: VoiceApi | null): VoiceApi {
  const previous = voiceApi;
  voiceApi = api ?? INERT_VOICE;
  if (voiceApi !== previous) for (const l of [...voiceListeners]) l();
  return previous;
}

/** Calls `listener` when the engine is replaced (a visit starts or ends). For `useSyncExternalStore(subscribeVoiceEngine, getVoice)`. */
export function subscribeVoiceEngine(listener: () => void): () => void {
  voiceListeners.add(listener);
  return () => {
    voiceListeners.delete(listener);
  };
}

/** The ten command languages. */
export function voiceLanguages(): readonly VoiceLanguageInfo[] {
  return VOICE_LANGUAGES;
}

/** The command language to start with for an interface language tag (`it-IT`...): the same one when it is among the ten, else English. */
export function voiceLanguageFor(tag: string | null | undefined): VoiceLangId {
  return voiceLangOfTag(tag) ?? 'en';
}

/** The phrases of one language by group, for the help list. */
export function voiceHelp(lang: VoiceLangId): VoiceCommandHelp[] {
  const table = voicePhrases(lang);
  return VOICE_GROUPS.map((g) => ({ group: g.group, commands: g.ids.map((id) => ({ id, phrases: table[id] })) }));
}

export interface VoiceWiring {
  /** Test seams. */
  engine?: SpeechEngine;
  clock?: SessionClock;
}

export interface VoiceHandle {
  api: VoiceApi;
  controller: VoiceCommandController;
  /** Idempotent: releases the tab's recogniser, the timers and the listener of the microphone, and clears the state. */
  dispose(): void;
}

/**
 * Builds the voice commands for one room visit: the controller over the tab's shared speech engine, the microphone listener (the
 * recogniser listens only while the microphone is on the air) and the state in `collabStore.voice`. The room wiring registers it
 * with `setVoice(handle.api)` and calls `handle.dispose()` when the visit ends.
 */
export function buildVoice(wiring: VoiceWiring = {}): VoiceHandle {
  const controller = new VoiceCommandController({
    engine: wiring.engine ?? getSpeechEngine(),
    ...(wiring.clock ? { clock: wiring.clock } : {}),
    env: {
      micOnAir: () => mediaStore.getState().local.mic.enabled,
      // read at call time: the room page mounts and unmounts its actions on its own
      available: (id) => voiceActions?.available(id) ?? false,
      run: (id) => (voiceActions === null ? Promise.reject(new Error('voice actions are not mounted')) : voiceActions.run(id)),
      defaultTag: () => settingsStore.getState().language ?? (typeof navigator === 'undefined' ? null : navigator.language),
    },
    sink: (view) => {
      collabStore.getState().setVoiceView(view);
    },
  });
  const offMic = mediaStore.subscribe((s, prev) => {
    if (s.local.mic.enabled !== prev.local.mic.enabled) controller.micChanged();
  });
  const api: VoiceApi = {
    active: true,
    supported: () => controller.supported,
    enable: () => {
      controller.enable();
    },
    disable: () => {
      controller.disable();
    },
    setLanguage: (lang) => {
      controller.setLanguage(lang);
    },
    confirmLeave: () => {
      controller.confirmLeave();
    },
    cancelLeave: () => {
      controller.cancelLeave();
    },
    dismissBanner: () => {
      controller.dismissBanner();
    },
  };
  let disposed = false;
  return {
    api,
    controller,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      offMic();
      controller.dispose();
      collabStore.getState().resetVoice();
    },
  };
}
// ---- end P5-T14 ----------------------------------------------------------------------------------------------------

// ---- P5-T22: settings panel (the tabs are features/settings) -------------------------------------------------------

/** Settings keep `uhd`; the capture engine calls the same step `4k`. */
export function coreVideoQuality(quality: SettingsVideoQuality): CoreVideoQuality {
  return quality === 'uhd' ? '4k' : quality;
}

/** The capture engine takes 60/30/15/5 fps; the persisted value is any integer 1..60, so it is rounded to the nearest step. */
export function coreVideoFps(fps: number): CoreVideoFps {
  const steps: readonly CoreVideoFps[] = [60, 30, 15, 5];
  let best: CoreVideoFps = 30;
  let distance = Number.POSITIVE_INFINITY;
  for (const step of steps) {
    const d = Math.abs(step - fps);
    if (d < distance) {
      best = step;
      distance = d;
    }
  }
  return best;
}

/** Applies the saved quality and rate to a capture engine that has no camera yet (the first camera then starts with them). */
function applyStoredVideoQuality(media: Pick<LocalMedia, 'setVideoQuality'>): void {
  const s = settingsStore.getState();
  void media.setVideoQuality(coreVideoQuality(s.videoQuality), coreVideoFps(s.videoFps)).catch(() => undefined);
}

// Level of the own microphone, 0..1 at 10 Hz (0 while it is muted or off): the source of the "pitch bar".
let micLevel = 0;
const micLevelListeners = new Set<() => void>();

export function getMicLevel(): number {
  return micLevel;
}

export function subscribeMicLevel(listener: () => void): () => void {
  micLevelListeners.add(listener);
  return () => {
    micLevelListeners.delete(listener);
  };
}

/** Fed by the capture engine; a value that did not change is not announced. */
export function publishMicLevel(level: number): void {
  const next = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  if (next === micLevel) return;
  micLevel = next;
  for (const listener of [...micLevelListeners]) listener();
}

/** Commands of the settings tabs that no other facade carries. Every one resolves; a failure is `{ok:false, code}`. */
export interface SettingsCommands {
  /** Applies the camera quality and rate now (the live track is re-constrained, no renegotiation). */
  setVideoQuality(quality: SettingsVideoQuality, fps: number): Promise<void>;
  /** `moderation.noise_suppression` for every other member (presenter level). */
  setNoiseSuppressionForAll(enabled: boolean): Promise<ModerationOutcome>;
  // `lobby.set` is not here: the Room tab uses `lobby.setEnabled` (P5-T12)
}

export const inertSettingsCommands: SettingsCommands = {
  setVideoQuality: () => Promise.resolve(),
  setNoiseSuppressionForAll: unavailable,
};

let settingsCommands: SettingsCommands = inertSettingsCommands;

export const settingsServices: SettingsCommands = {
  setVideoQuality: (q, f) => settingsCommands.setVideoQuality(q, f),
  setNoiseSuppressionForAll: (e) => settingsCommands.setNoiseSuppressionForAll(e),
};

/** Injection point (room runtime, tests). Returns the previous implementation; `null` restores the inert one. */
export function setSettingsCommands(commands: SettingsCommands | null): SettingsCommands {
  const previous = settingsCommands;
  settingsCommands = commands ?? inertSettingsCommands;
  return previous;
}

function makeSettingsCommands(client: Pick<SignalingClient, 'request'>, media: Pick<LocalMedia, 'setVideoQuality'>): SettingsCommands {
  const outcome = (answer: Promise<unknown>): Promise<ModerationOutcome> =>
    answer.then(
      (): ModerationOutcome => ({ ok: true }),
      (error: unknown): ModerationOutcome => ({ ok: false, code: codeOf(error) }),
    );
  return {
    setVideoQuality: (quality, fps) => media.setVideoQuality(coreVideoQuality(quality), coreVideoFps(fps)).catch(() => undefined),
    setNoiseSuppressionForAll: (enabled) => outcome(client.request('moderation.noise_suppression', { enabled })),
  };
}
// ---- end P5-T22 ----------------------------------------------------------------------------------------------------

// ---- P5-T24: room background (features/settings/RoomBackground draws the picker, features/settings/RoomBackgroundLayer the wallpaper) ------

export type { RoomBackgroundAddResult, RoomBackgroundUpload };

/** A picture the page can show: `release` frees the object URL of an upload (a preset has nothing to free). */
export interface RoomBackgroundPicture {
  url: string;
  release(): void;
}

/** What the room background UI needs. Ids: `preset-<name>` for the six presets, `bg-<uuid>` for an upload of this browser. */
export interface RoomBackgroundApi {
  /** Ids of the presets, in the order they are offered. */
  readonly presets: readonly string[];
  /** The browser has IndexedDB: uploads and the per-room choice can work. Presets and the global choice never need it. */
  readonly canStore: boolean;
  /** The uploads, newest first; empty when storage is unavailable. Never rejects. */
  list(): Promise<RoomBackgroundUpload[]>;
  /** Validates, resizes (1920 px) and stores a file of up to 25 MB. Never rejects. */
  add(file: File): Promise<RoomBackgroundAddResult>;
  /** Deletes an upload and the per-room choices that name it. */
  remove(id: string): Promise<void>;
  /** The picture of an id, or `null` (unknown id, an upload that is gone or corrupt). */
  open(id: string): Promise<RoomBackgroundPicture | null>;
  /** The id remembered for a room, or `null`. */
  roomImage(roomId: string): Promise<string | null>;
  /** Remembers an id for a room (`null` forgets it). False when it could not be saved. */
  setRoomImage(roomId: string, id: string | null): Promise<boolean>;
  /** Called after an upload, a removal or a per-room change (also from another part of the page). */
  subscribe(listener: () => void): () => void;
}

export interface RoomBackgroundDeps {
  store: Pick<RoomBackgroundStore, 'available' | 'add' | 'list' | 'load' | 'remove' | 'getRoomImage' | 'setRoomImage'>;
  /** Test seams (default: the object URL API of the browser). */
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

export function createRoomBackground(deps: RoomBackgroundDeps): RoomBackgroundApi {
  const { store } = deps;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const l of [...listeners]) l();
  };
  const makeUrl = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob));
  const freeUrl = deps.revokeObjectURL ?? ((url: string) => { URL.revokeObjectURL(url); });
  return {
    presets: ROOM_BACKGROUND_PRESETS.map(presetId),
    canStore: store.available,
    list: () => store.list().catch(() => []),
    async add(file) {
      const result = await store.add(file);
      if (result.ok) changed();
      return result;
    },
    async remove(id) {
      await store.remove(id);
      changed();
    },
    async open(id) {
      const preset = presetOf(id);
      if (preset !== null) return { url: presetUrl(preset), release: () => undefined };
      const blob = await store.load(id);
      if (blob === null) return null;
      const url = makeUrl(blob);
      let released = false;
      return {
        url,
        release: () => {
          if (released) return;
          released = true;
          freeUrl(url);
        },
      };
    },
    roomImage: (roomId) => store.getRoomImage(roomId),
    async setRoomImage(roomId, id) {
      const saved = await store.setRoomImage(roomId, id);
      if (saved) changed();
      return saved;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let roomBackgroundApi: RoomBackgroundApi | null = null;

/** The room background of this browser; built on first use (IndexedDB is not touched until an upload, a removal or a per-room read). */
export function getRoomBackground(): RoomBackgroundApi {
  roomBackgroundApi ??= createRoomBackground({
    store: new RoomBackgroundStore({ idb: typeof indexedDB === 'undefined' ? undefined : indexedDB, codec: createBrowserImageCodec(), newId: () => crypto.randomUUID(), now: () => Date.now() }),
  });
  return roomBackgroundApi;
}

/** Injection point (and test seam). Returns the previous API (or `null` when none was built yet); `null` makes the next `getRoomBackground` build the real one. */
export function setRoomBackground(api: RoomBackgroundApi | null): RoomBackgroundApi | null {
  const previous = roomBackgroundApi;
  roomBackgroundApi = api;
  return previous;
}
// ---- end P5-T24 ----------------------------------------------------------------------------------------------------

// ---- P5-T27: embedding (iframe API, support widget, redirect bridge) -----------------------------------------------------
// The embed modules are plain TypeScript outside `core` (`src/embed`): components reach them through this facade, like core.
export type { EmbedMediaFeature, RedirectOptions, RedirectOutcome, RoomStatus, WidgetPageView };
export { REDIRECT_ACK_TIMEOUT_MS };

export interface EmbedFacade {
  /** This page runs inside a frame (the iframe API or the widget panel). */
  isFramed(): boolean;
  /** Capture features the embedding page withholds (`allow=` / Permissions-Policy); `[]` when it cannot be told. */
  blockedMedia(): EmbedMediaFeature[];
  /**
   * Sends the user to `url` through the embedding page (post `aedes:redirect`, 500 ms for the ack) or, without an answer,
   * by navigating this page. For the leave flow: `redirect({url})`/survey. `rejected` = not an http(s) URL, nothing happened.
   */
  redirect(url: string, options?: RedirectOptions): Promise<RedirectOutcome>;
  /** Status of the support room of this server (`POST /isWidgetRoomActive`, shared poller, every 30 s by default). */
  watchStatus(room: string, listener: (status: RoomStatus) => void, intervalMs?: number): () => void;
  /** The `/widget` page: `brand.widget` narrowed by the query of the address. Never rejects. */
  loadWidgetPage(search: string, signal?: AbortSignal): Promise<WidgetPageView>;
  buildWidgetPage(section: Record<string, unknown>, search: string): WidgetPageView;
  widgetJoinPath(view: WidgetPageView, name: string): string | null;
}

/** W15 integration: the `embedOrigins` of `GET /brand` are the bridge's allow-list when the server lists some and the caller gave none. */
function withBrandEmbedOrigins(options: RedirectOptions = {}): RedirectOptions {
  if (options.origins !== undefined) return options;
  const origins = getBrand().embedOrigins;
  return origins.length > 0 ? { ...options, origins } : options;
}

export const embed: EmbedFacade = {
  isFramed: () => isFramed(),
  blockedMedia: () => blockedMediaFeatures(),
  redirect: (url, options) => requestRedirect(url, withBrandEmbedOrigins(options)),
  watchStatus: (room, listener, intervalMs) => subscribeStatus('', room, listener, intervalMs),
  loadWidgetPage: (search, signal) => loadWidgetPageView(search, undefined, signal),
  buildWidgetPage: (section, search) => buildWidgetPageView(section, search),
  widgetJoinPath: (view, name) => widgetJoinPath(view, name),
};
// ---- end P5-T27 ----------------------------------------------------------------------------------------------------

// ---- P5-T30: leave flow ---------------------------------------------------------------------------------------------
/**
 * The leave redirect of a framed room (W15 integration, registered by `installRoomRuntime`): the URL goes through the redirect bridge
 * (`embed.redirect`: the embedding page acks and navigates, or this page navigates by itself after the timeout) and the leave flow takes
 * this page back to the start. Outside a frame it returns false and the leave flow navigates this window.
 */
export function embedLeaveRedirect(url: string): boolean {
  if (!embed.isFramed()) return false;
  void embed.redirect(url).catch(() => undefined);
  return true;
}

/** Resolves when the visit that is leaving has released everything (recording saved, `room.leave` written). Resolved at once when none is. */
export function whenRoomExited(): Promise<void> {
  return installedRuntime?.whenExited() ?? Promise.resolve();
}

let activeRoomsApi: ActiveRoomsApi = createActiveRoomsApi();

/** The reader of `GET /api/v1/activeRooms` for the active-rooms page. */
export function getActiveRoomsApi(): ActiveRoomsApi {
  return activeRoomsApi;
}

/** Test seam. */
export function setActiveRoomsApi(api: ActiveRoomsApi): void {
  activeRoomsApi = api;
}
// ---- end P5-T30 ----------------------------------------------------------------------------------------------------

// ---- P5-T11: breakout rooms (the panel, the banner and the manager are features/breakout; the move itself is app/roomFlow.ts) ----------
//
// Three things live here: the commands of the panel (`breakout`, plain requests over the signaling client), the ports of the migration
// that the room flow needs from the rest of the app (tickets in `sessionStorage`, the file transfers to abort, the words for the user)
// and the small engine of a room visit (the manager's state refresh and the notices of the session).

export type { BreakoutBroadcastResult, BreakoutHelpResult, BreakoutMoveResult, BreakoutOpen, BreakoutOpenResult, BreakoutState };
export type { MoveNotice };

export type BreakoutOutcome<T = undefined> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: string };

/** What the breakout panel can ask of the server. Every command resolves; none throws. Which ones the hub allows to whom is the hub's call. */
export interface BreakoutService {
  /** A presenter-level member of the MAIN room. `assignments`: peer id -> room index (0-based); the others get a ticket for the main room. */
  open(request: BreakoutOpen): Promise<BreakoutOutcome<BreakoutOpenResult>>;
  close(): Promise<BreakoutOutcome>;
  /** Moves another member to the room `roomIndex` (-1 = the main room). */
  move(peerId: string, roomIndex: number): Promise<BreakoutOutcome<BreakoutMoveResult>>;
  /** Moves the sender (a presenter-level member) to the room `roomIndex` (-1 = the main room). */
  join(roomIndex: number): Promise<BreakoutOutcome>;
  /** A member of a sub-room goes back to the main room (the hub decides if that is allowed). */
  returnToMain(): Promise<BreakoutOutcome>;
  /** `roomIndex` absent: every room, the main room included. */
  broadcast(message: string, roomIndex?: number): Promise<BreakoutOutcome<BreakoutBroadcastResult>>;
  /** A guest of a sub-room asks the presenters to come. */
  help(): Promise<BreakoutOutcome<BreakoutHelpResult>>;
  /** Asks for the state this client is meant to see (a manager view that arrived without its lists) and puts it in the store. */
  refresh(): Promise<BreakoutOutcome>;
}

const breakoutDisconnected = (): Promise<BreakoutOutcome<never>> => Promise.resolve({ ok: false, code: 'client.disconnected' });
export const inertBreakoutService: BreakoutService = {
  open: breakoutDisconnected,
  close: breakoutDisconnected,
  move: breakoutDisconnected,
  join: breakoutDisconnected,
  returnToMain: breakoutDisconnected,
  broadcast: breakoutDisconnected,
  help: breakoutDisconnected,
  refresh: breakoutDisconnected,
};

let breakoutService: BreakoutService = inertBreakoutService;

/** The commands of the visit that is live (inert outside a room). A stable object: components keep it and call it from handlers. */
export const breakout: BreakoutService = {
  open: (r) => breakoutService.open(r),
  close: () => breakoutService.close(),
  move: (peerId, roomIndex) => breakoutService.move(peerId, roomIndex),
  join: (roomIndex) => breakoutService.join(roomIndex),
  returnToMain: () => breakoutService.returnToMain(),
  broadcast: (...args) => breakoutService.broadcast(...args),
  help: () => breakoutService.help(),
  refresh: () => breakoutService.refresh(),
};

/** Injection point (and test seam). Returns the previous service; `null` restores the inert one. */
export function setBreakoutService(service: BreakoutService | null): BreakoutService {
  const previous = breakoutService;
  breakoutService = service ?? inertBreakoutService;
  return previous;
}

/** The breakout requests of 02 section 5.16 as the `BreakoutService`. Never throws: a failure is `{ok:false, code}`. */
export function makeBreakoutService(client: Pick<SignalingClient, 'request'>, now: () => number = Date.now): BreakoutService {
  const failed = (error: unknown): { ok: false; code: string } => ({ ok: false, code: codeOf(error) });
  const ok = <T,>(value: T): BreakoutOutcome<T> => ({ ok: true, value });
  const unexpected: BreakoutOutcome<never> = { ok: false, code: 'protocol.invalid_payload' };
  return {
    open: (request) =>
      client.request('breakout.open', request).then(
        (r) => (r.kind === 'ack' && r.result !== undefined ? ok(r.result) : unexpected),
        failed,
      ),
    close: () => client.request('breakout.close', {}).then(() => ok(undefined), failed),
    move: (peerId, roomIndex) =>
      client.request('breakout.move', { roomIndex }, { targetPeerId: peerId }).then(
        (r) => (r.kind === 'ack' && r.result !== undefined ? ok(r.result) : unexpected),
        failed,
      ),
    join: (roomIndex) => client.request('breakout.join', { roomIndex }).then(() => ok(undefined), failed),
    returnToMain: () => client.request('breakout.return', {}).then(() => ok(undefined), failed),
    broadcast: (message, roomIndex) =>
      client.request('breakout.broadcast', roomIndex === undefined ? { message } : { message, roomIndex }).then(
        (r) => (r.kind === 'ack' && r.result !== undefined ? ok(r.result) : unexpected),
        failed,
      ),
    help: () =>
      client.request('breakout.help', {}).then(
        (r) => (r.kind === 'ack' && r.result !== undefined ? ok(r.result) : unexpected),
        failed,
      ),
    refresh: () =>
      client.request('breakout.state', {}).then((r) => {
        const state = r.kind === 'ack' ? r.result : undefined;
        if (state === undefined) return unexpected;
        roomStore.getState().setBreakoutState(state, state.now - now());
        return ok(undefined);
      }, failed),
  };
}

/** The words of a move (and of the other things the flow tells the user): a toast and a polite announcement. */
export function toastOfMove(notice: MoveNotice): void {
  const ui = uiStore.getState();
  const say = (kind: 'info' | 'success' | 'warn' | 'error', message: string): void => {
    ui.toast(kind, message); // the toast list is a live region: it is announced by itself
  };
  switch (notice.kind) {
    case 'moved': {
      const name = notice.roomName;
      if (notice.isMain) {
        const reason = notice.reason;
        if (reason === 'closed') say('info', t('The breakout session was closed. You are back in the main room.', { ns: 'toasts' }));
        else if (reason === 'timeout') say('info', t('The breakout time is over. You are back in the main room.', { ns: 'toasts' }));
        else if (reason === 'idle') say('info', t('The breakout session ended because every room was empty. You are back in the main room.', { ns: 'toasts' }));
        else say('info', t('You are back in the main room.', { ns: 'toasts' }));
      } else if (name === null) say('info', t('You moved to a breakout room.', { ns: 'toasts' }));
      else say('info', t('You moved to {{name}}.', { ns: 'toasts', vars: { name } }));
      return;
    }
    case 'returned_to_main':
      say('warn', t('Your breakout room is no longer available. You are in the main room.', { ns: 'toasts' }));
      return;
    case 'transfers_aborted':
      say('warn', t('File transfers cancelled because you changed room: {{count}}', { ns: 'toasts', vars: { count: notice.count } }));
      return;
    case 'refused':
      if (notice.reason === 'full') say('error', t('The room is full. You stay where you are.', { ns: 'toasts' }));
      else if (notice.reason !== null) say('error', t('You could not move to the other room. You stay where you are.', { ns: 'toasts' }));
      else if (notice.code === 'client.timeout') say('error', t('The move to the other room did not complete. You stay where you are.', { ns: 'toasts' }));
      else say('error', t('You could not move to the other room. You stay where you are.', { ns: 'toasts' }));
      return;
  }
}

function browserSessionStorage(): TicketBacking | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null; // blocked storage (third-party iframe, privacy mode)
  }
}

export interface BreakoutPortsDeps {
  /** `sessionStorage` (default) or a fake; `null` = no storage. */
  storage?: TicketBacking | null;
  /** Local time of a server time (the signaling client's clock offset). */
  toLocalTime: (serverMs: number) => number;
  now?: () => number;
  /** Drops what the old room left in the engines (the mesh): the user is not in a room any more. */
  releaseRoom?: () => void;
}

/** The seams the room flow needs for the migration (`FlowPorts.breakout`). */
export function createBreakoutPorts(deps: BreakoutPortsDeps): BreakoutPorts {
  return {
    tickets: createTicketStorage(deps.storage === undefined ? browserSessionStorage() : deps.storage),
    snapshotTransfers: () => {
      const rows = [...transferStore.getState().transfers.values()];
      return { running: rows.filter((r) => !isTerminalStatus(r.status)).map((r) => r.id), finished: rows.filter((r) => isTerminalStatus(r.status)).map((r) => r.id) };
    },
    dropTransfers: (snapshot) => {
      // the move succeeded: the running ones are cancelled (the engine closes their reads and writers), and every row of the old room is
      // forgotten with the file it may hold (the store was already cleared by the room change; the engine keeps its own rows)
      const files = getFileTransfer();
      for (const id of snapshot.running) files.cancel(id);
      for (const id of [...snapshot.running, ...snapshot.finished]) files.dismiss(id);
    },
    releaseRoom: () => {
      deps.releaseRoom?.();
    },
    selfName: () => peersStore.getState().self?.name,
    notify: toastOfMove,
    toLocalTime: deps.toLocalTime,
    now: deps.now ?? Date.now,
  };
}

export interface BreakoutWiring {
  bus: EventBus;
  client: Pick<SignalingClient, 'request'>;
  now?: () => number;
}

export interface BreakoutHandle {
  service: BreakoutService;
  /** Idempotent. */
  dispose(): void;
}

/**
 * The engine of a room visit: the commands, the repair of a manager view that came without its lists (the hub trims a very large
 * snapshot, 02 section 5.3), and the notices of a session that opens, closes, warns or is asked for help. Register it after
 * `bindStores`. The stores themselves (state, messages, help requests, warning) are written by the bindings.
 */
export function buildBreakout(wiring: BreakoutWiring): BreakoutHandle {
  const { bus, client } = wiring;
  const service = makeBreakoutService(client, wiring.now);
  let disposed = false;
  let refreshing = false;
  const offs: (() => void)[] = [];
  /** An active session always has a room: a manager view without any is a trimmed one, and the full one is asked for (once per push). */
  const repair = (state: BreakoutState): void => {
    if (disposed || refreshing || !state.active || !state.isManager || (state.rooms !== undefined && state.rooms.length > 0)) return;
    refreshing = true;
    void service.refresh().finally(() => {
      refreshing = false;
    });
  };
  const toast = (kind: 'info' | 'warn', message: string): void => {
    uiStore.getState().toast(kind, message);
  };
  offs.push(
    bus.on('room.joined', ({ payload }) => {
      if (payload.breakout !== undefined) repair(payload.breakout);
    }),
    bus.on('breakout.state', ({ payload }) => {
      repair(payload.state);
      switch (payload.reason) {
        case 'opened':
          toast('info', t('Breakout rooms are open.', { ns: 'toasts' }));
          break;
        case 'closed':
          toast('info', t('The breakout session was closed.', { ns: 'toasts' }));
          break;
        case 'timeout':
          toast('info', t('The breakout time is over.', { ns: 'toasts' }));
          break;
        case 'idle':
          toast('info', t('The breakout session ended because every room was empty.', { ns: 'toasts' }));
          break;
        case undefined:
          break;
      }
    }),
    bus.on('breakout.warning', () => {
      toast('warn', t('The breakout rooms end in one minute.', { ns: 'toasts' }));
    }),
    bus.on('breakout.help', ({ payload }) => {
      toast('info', t('{{name}} asked for help in {{room}}.', { ns: 'toasts', vars: { name: payload.peerName, room: payload.roomName } }));
    }),
  );
  return {
    service,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const off of offs.splice(0)) off();
    },
  };
}
// ---- end P5-T11 ----------------------------------------------------------------------------------------------------

// ---- P5-T03: GIF picker and chat translation (features/tabularium/chat/{GifPicker,Translate}) -------------------------------------

export type { ExtraOutcome, GifItem, GifPage } from '../core/webrtc/ChatExtras';
export { GIF_PAGE_SIZE, isGifCdnUrl };

/** What the GIF picker and the translation controls call. Inert (every call fails) outside a room visit. */
const INERT_CHAT_EXTRAS: ChatExtras = {
  gifs: () => Promise.resolve({ ok: false, reason: 'failed', code: null }),
  translate: () => Promise.resolve({ ok: false, reason: 'failed', code: null }),
};
let chatExtras: ChatExtras = INERT_CHAT_EXTRAS;

export function getChatExtras(): ChatExtras {
  return chatExtras;
}

/** Injection point (and test seam). Returns the previous one; `null` restores the inert one. */
export function setChatExtras(extras: ChatExtras | null): ChatExtras {
  const previous = chatExtras;
  chatExtras = extras ?? INERT_CHAT_EXTRAS;
  return previous;
}
// ---- end P5-T03 ----------------------------------------------------------------------------------------------------
// ---- P5-T26: AI assistant (REST credential and the broadcast request; the panel, the modal and the summary are features/ai-assistant) -------
let aiAuth: (() => string | undefined) | null = null;

/** The room's api token for the AI REST routes (full header value). Inert by default; the room runtime registers it for one visit. */
export function setAIAuthorization(getter: (() => string | undefined) | null): void {
  aiAuth = getter;
}

/** `Bearer <apiToken>` while a room is joined, read at the moment of each request (the token is refreshed during the visit). */
export function aiAuthorization(): string | undefined {
  return aiAuth?.();
}

export type AIBroadcastResult = { ok: true; requestId: string; providerId: string; model: string } | { ok: false; code: ErrorCode; retryAfterMs?: number };

/** The broadcast side of the assistant: `ai.request` / `ai.cancel` over the signaling socket (the chunks come back as `ai.chunk` events into `aiStore`). */
export interface AIBroadcastApi {
  /** False for the inert default. */
  readonly active: boolean;
  /** Never rejects. */
  readonly request: (input: { prompt: string; providerId?: string; model?: string; excerpt?: AIExcerptLine[]; params?: AIParams }) => Promise<AIBroadcastResult>;
  readonly cancel: (requestId: string) => Promise<{ ok: boolean }>;
}

const INERT_AI_BROADCAST: AIBroadcastApi = {
  active: false,
  request: () => Promise.resolve({ ok: false, code: 'client.disconnected' }),
  cancel: () => Promise.resolve({ ok: false }),
};
let aiBroadcastApi: AIBroadcastApi = INERT_AI_BROADCAST;

export function getAIBroadcast(): AIBroadcastApi {
  return aiBroadcastApi;
}

/** Injection point (and test seam). Returns the previous API; `null` restores the inert one. */
export function setAIBroadcast(api: AIBroadcastApi | null): AIBroadcastApi {
  const previous = aiBroadcastApi;
  aiBroadcastApi = api ?? INERT_AI_BROADCAST;
  return previous;
}

/** Builds the broadcast commands over a signaling client. Nothing is held: the acknowledgement settles each request. */
export function buildAIBroadcast(wiring: { client: Pick<SignalingClient, 'request'> }): AIBroadcastApi {
  return {
    active: true,
    request: async (input) => {
      try {
        const response = await wiring.client.request('ai.request', {
          prompt: input.prompt,
          ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.excerpt !== undefined && input.excerpt.length > 0 ? { excerpt: input.excerpt } : {}),
          ...(input.params !== undefined ? { params: input.params } : {}),
        });
        const result: unknown = response.kind === 'ack' ? response.result : undefined;
        if (typeof result === 'object' && result !== null) {
          const r = result as Record<string, unknown>;
          if (typeof r['requestId'] === 'string' && r['requestId'] !== '') {
            return { ok: true, requestId: r['requestId'], providerId: typeof r['providerId'] === 'string' ? r['providerId'] : '', model: typeof r['model'] === 'string' ? r['model'] : '' };
          }
        }
        return { ok: false, code: 'internal' };
      } catch (e) {
        if (e instanceof SignalingRequestError) {
          const retry = e.detail?.retryAfterMs;
          return retry !== undefined ? { ok: false, code: e.code, retryAfterMs: retry } : { ok: false, code: e.code };
        }
        return { ok: false, code: 'internal' };
      }
    },
    cancel: async (requestId) => {
      try {
        await wiring.client.request('ai.cancel', { requestId });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
  };
}
// ---- end P5-T26 ----------------------------------------------------------------------------------------------------
// ---- P5-T28: embed snippet maker -----------------------------------------------------------------------------------------
/** The snippet generator of /maker, loaded with the page (a chunk of its own, not part of the first load). */
export type EmbedMakerModule = Awaited<ReturnType<typeof loadEmbedMaker>>;
export const loadEmbedMaker = () => import('../embed/maker/snippet');
// ---- end P5-T28 ----
