/**
 * SignalingClient: the one WebSocket client of the tab (01 section 5.8, 02 sections 1, 3 and 4).
 *
 * Plain TypeScript: no React, no stores. It talks to the rest of the app through the `EventBus`:
 *   - `signaling.state` on every state change (`idle -> connecting -> open -> reconnecting -> closed`); `closed` is
 *     emitted ONLY for a definitive closure (the bindings read it as "the room is over");
 *   - every validated S2C frame under its wire `type` (`ack` stays internal, it settles the pending request);
 *     `session.welcome` is emitted with `resumeToken` blanked: the token lives only in `sessionStorage`;
 *   - `room.exit` when the local user leaves on purpose (`leave()`, `close()`).
 * Client-only facts that are not bus events (offline after 10 minutes, why the client closed for good, duplicate tab,
 * authentication required) go to the optional `onNotice` callback; `closeInfo`/`offline` can also be polled.
 *
 * Lifecycle summary (the numbers are the ones of 02):
 *   connect -> mint ticket (POST /api/v1/session/connect-token, `credentials: 'include'`, peer JWT only in the body)
 *   -> `new WebSocket(<origin>/ws?t=<ticket>, ['aedes.v1'])` -> `session.resume` (token younger than the grace) or
 *   `session.hello` -> `session.welcome` -> open. A lost connection reconnects with equal-jitter backoff
 *   (500 ms base, 15 s cap), immediately on `online`/visible/4008, with a FRESH ticket every time. After a resume the
 *   `retry: yes` requests still unanswered are re-sent with the same id; after a fresh session they are rejected with
 *   `client.disconnected` and, if we were in a room, `room.join` is sent again with the stored parameters.
 *
 * Duplicate tabs (decision, a deliberate inversion of the letter of [02] section 4.7): the tab that STARTS with a stored
 * session announces its `sessionId` on `BroadcastChannel('aedes-session')`; a tab that holds that session live answers
 * `owned`, and the ANNOUNCING tab discards its copy of the token and starts a fresh session. [02] says the tab that
 * sees its own `sessionId` announced is the one that restarts, which would throw the original tab, the one that is in
 * the room, out in favour of the clone. A reload finds nobody answering and resumes.
 *
 * Secrets: the connect ticket exists only as a local variable between the mint and `new WebSocket`; the resume token
 * only in `sessionStorage`; the peer JWT only in the mint body. Nothing of that is logged, put on the bus or in a
 * store. `#clavis` never reaches this class (the relay codec hook receives frames, not keys).
 */
import { AckTracker, SignalingRequestError, systemClock, type Clock, type RequestResponse, type TimerHandle } from './ack';
import { buildFrame, decodeFrame, serializeFrame, uuidV7, type RelayCodec } from './codec';
import { decideJoinFrame, type AckRelation } from './joinGate';
import { ackCheckFor, isRecord } from './payloads';
import {
  C2S_SPECS,
  type C2SMessageType,
  type C2SPayloadMap,
  type ClientMeta,
  type ClientToServer,
  type ErrorBody,
  type RoomJoin,
  type RoomLeaveReason,
  type ServerToClient,
  type SessionWelcome,
} from './protocol.gen';
import type { EventBus, SignalingState } from '../events/EventBus';

// ---------------------------------------------------------------------------------------------------------------
// Constants (02 sections 1.8, 3.4, 4.4, 4.5, 4.7)
// ---------------------------------------------------------------------------------------------------------------

export const SUBPROTOCOL = 'aedes.v1';
export const CONNECT_TOKEN_PATH = '/api/v1/session/connect-token';
export const SESSION_STORAGE_KEY = 'aedes:session:v1';
export const BROADCAST_CHANNEL_NAME = 'aedes-session';

export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 15_000;
export const OFFLINE_AFTER_MS = 10 * 60_000;
export const OFFLINE_BUFFER_MAX = 50;
export const OFFLINE_BUFFER_TTL_MS = 10_000;
export const DEDUPE_CAPACITY = 256;
/** A connection must stay open this long after the welcome before the backoff restarts from its base. */
export const STABLE_AFTER_MS = 30_000;
/** While the page believes it is offline, `navigator.onLine` is re-read at this interval (a lost `online` event). */
export const ONLINE_POLL_MS = 5_000;
/** Consecutive refusals of the mint (HTTP 4xx other than 401/403/408/425/429) after which the client gives up. */
export const MINT_REJECTED_MAX = 5;
const MINT_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_PROBE_MS = 20_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const STORAGE_TOUCH_EVERY_MS = 5_000;
const ABUSE_RECONNECT_MS = 30_000;
const SOCKET_OPEN = 1;
const PROTOCOL_VERSION = { major: 1, minor: 0 } as const;

/** Reasons of a definitive closure, one per branch of the close-code table of 02 section 1.8. */
export type CloseReason =
  | 'user'
  | 'navigate'
  | 'server_closed'
  | 'unsupported_version'
  | 'kicked'
  | 'banned'
  | 'room_closed'
  | 'superseded'
  | 'auth_failed'
  | 'mint_rejected';

export interface CloseInfo {
  readonly reason: CloseReason;
  /** The WebSocket close code that caused it (0 when there was none: mint refused, local close). */
  readonly code: number;
}

export type SignalingNotice =
  | { readonly kind: 'offline'; readonly offline: boolean }
  | { readonly kind: 'closed'; readonly info: CloseInfo }
  | { readonly kind: 'auth_required' }
  | { readonly kind: 'duplicate_tab' }
  /** 4003: the bundle is stale, the page has to be reloaded. */
  | { readonly kind: 'reload_required' }
  /** 4012: the server dropped an idle session; the client is `idle` and reconnects at the next request. */
  | { readonly kind: 'idle_timeout' };

// ---------------------------------------------------------------------------------------------------------------
// Injectable environment
// ---------------------------------------------------------------------------------------------------------------

/** The slice of `WebSocket` the client uses. Handlers are plain properties: one owner, nothing to unregister. */
export interface SocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface BroadcastChannelLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  close(): void;
}

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PageHandlers {
  online(): void;
  offline(): void;
  visible(): void;
  hidden(): void;
  pageHide(persisted: boolean): void;
  pageShow(persisted: boolean): void;
  freeze(): void;
  resume(): void;
}

/** Page lifecycle and connectivity, injectable for tests. */
export interface PageEnv {
  isOnline(): boolean;
  subscribe(handlers: PageHandlers): () => void;
}

export function browserPageEnv(): PageEnv {
  return {
    isOnline: () => navigator.onLine,
    subscribe: (h) => {
      const onVisibility = (): void => {
        if (document.visibilityState === 'visible') h.visible();
        else h.hidden();
      };
      const onPageHide = (e: PageTransitionEvent): void => {
        h.pageHide(e.persisted);
      };
      const onPageShow = (e: PageTransitionEvent): void => {
        h.pageShow(e.persisted);
      };
      const onOnline = (): void => {
        h.online();
      };
      const onOffline = (): void => {
        h.offline();
      };
      const onFreeze = (): void => {
        h.freeze();
      };
      const onResume = (): void => {
        h.resume();
      };
      window.addEventListener('online', onOnline);
      window.addEventListener('offline', onOffline);
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('pageshow', onPageShow);
      document.addEventListener('visibilitychange', onVisibility);
      document.addEventListener('freeze', onFreeze);
      document.addEventListener('resume', onResume);
      return () => {
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('pageshow', onPageShow);
        document.removeEventListener('visibilitychange', onVisibility);
        document.removeEventListener('freeze', onFreeze);
        document.removeEventListener('resume', onResume);
      };
    },
  };
}

function browserSocket(url: string, protocols: string[]): SocketLike {
  const ws = new WebSocket(url, protocols);
  const sock: SocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data) => {
      ws.send(data);
    },
    close: (code, reason) => {
      ws.close(code, reason);
    },
  };
  ws.addEventListener('open', () => sock.onopen?.());
  ws.addEventListener('message', (ev: MessageEvent) => sock.onmessage?.({ data: ev.data }));
  ws.addEventListener('close', (ev: CloseEvent) => sock.onclose?.({ code: ev.code, reason: ev.reason }));
  ws.addEventListener('error', () => sock.onerror?.());
  return sock;
}

export interface ServiceTokens {
  createRoom?: string;
  identity?: string;
  presenter?: string;
}

export interface SignalingLogger {
  debug(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface SignalingClientOptions {
  bus: EventBus;
  /** `app`, `version` (and optionally os/browser/device) sent in `session.hello`/`session.resume`. */
  client: ClientMeta;
  capabilities?: string[];
  locale?: string;
  /** Origin of the Aedes server; default `location.origin`. */
  baseUrl?: string;
  /** Peer JWT of the `?token=` join param. Read at every mint; sent only in the mint body. */
  getPeerToken?: () => string | undefined;
  getServiceTokens?: () => ServiceTokens | undefined;
  fetch?: typeof fetch;
  createSocket?: (url: string, protocols: string[]) => SocketLike;
  clock?: Clock;
  random?: () => number;
  randomBytes?: (n: number) => Uint8Array;
  /** `sessionStorage` by default; `null` disables resume across page reloads. */
  storage?: SessionStorageLike | null;
  /** `BroadcastChannel` by default; `null` disables duplicate-tab detection. */
  createBroadcastChannel?: ((name: string) => BroadcastChannelLike) | null;
  /** Window/document hooks; `null` disables them. */
  pageEnv?: PageEnv | null;
  relayCodec?: RelayCodec;
  onNotice?: (notice: SignalingNotice) => void;
  logger?: SignalingLogger;
}

export interface RequestOptions {
  /** Envelope `roomId`: required for `room.join`/`room.password.check`, defaults to the current room otherwise. */
  roomId?: string;
  targetPeerId?: string;
  /** Overrides the per-type timeout of `C2S_SPECS`. */
  timeoutMs?: number;
}

export interface SignalingStats {
  framesIn: number;
  /** Frames discarded by the inbound validation, by error code. */
  discarded: Readonly<Record<string, number>>;
  duplicates: number;
  /** Events dropped because the connection was not open. */
  droppedOffline: number;
  /** Frames not sent because the bucket hinted by `C2S_SPECS` was empty (protects against server abuse closes). */
  rateLimited: number;
  unknownTypes: readonly string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------

/** Equal jitter (02 section 4.5): `d/2 + random(0, d/2)` with `d = min(cap, base * 2^attempt)`. */
export function backoffDelay(attempt: number, random: () => number): number {
  const d = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(Math.max(attempt, 0), 30));
  return d / 2 + random() * (d / 2);
}

const ALLOWED: Readonly<Record<SignalingState, readonly SignalingState[]>> = {
  idle: ['connecting'],
  connecting: ['open', 'reconnecting', 'closed'],
  open: ['reconnecting', 'closed', 'idle'],
  reconnecting: ['open', 'closed'],
  closed: ['connecting'],
};

const isRoomScoped = (type: C2SMessageType): boolean => {
  const auth = C2S_SPECS[type].auth;
  return auth !== 'pre' && auth !== 'session';
};

class MintError extends Error {
  constructor(
    readonly kind: 'auth' | 'rejected' | 'transient',
    readonly retryAfterMs: number = 0,
  ) {
    super(kind === 'auth' ? 'connect-token refused' : 'connect-token unavailable');
    this.name = 'MintError';
  }
}

interface StoredSession {
  token: string;
  sessionId: string;
  graceMs: number;
  ts: number;
}

type Phase = 'idle' | 'minting' | 'socket' | 'handshake' | 'ready';
type HandshakeKind = 'hello' | 'resume';

interface Outgoing {
  readonly id: string;
  readonly type: C2SMessageType;
  readonly frame: ClientToServer;
  readonly request: boolean;
}

interface BufferedItem extends Outgoing {
  timer: TimerHandle;
}

interface Bucket {
  tokens: number;
  at: number;
  readonly rate: number;
  readonly burst: number;
}

const noopLogger: SignalingLogger = {
  debug: () => undefined,
  warn: (message, ...args) => {
    console.warn(message, ...args);
  },
  error: (message, ...args) => {
    console.error(message, ...args);
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------------------------

export class SignalingClient {
  private readonly bus: EventBus;
  private readonly opts: SignalingClientOptions;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly randomBytes: (n: number) => Uint8Array;
  private readonly fetchFn: typeof fetch;
  private readonly createSocket: (url: string, protocols: string[]) => SocketLike;
  private readonly storage: SessionStorageLike | null;
  private readonly page: PageEnv | null;
  private readonly log: SignalingLogger;
  private readonly tracker: AckTracker;
  private readonly tabId: string;

  private relayCodec: RelayCodec | undefined;
  private stateValue: SignalingState = 'idle';
  private phase: Phase = 'idle';
  private epoch = 0;
  private ws: SocketLike | null = null;
  private mintAbort: AbortController | null = null;

  private attempt = 0;
  private backoffTimer: TimerHandle | null = null;
  private offlineTimer: TimerHandle | null = null;
  private idleTimer: TimerHandle | null = null;
  private connectTimer: TimerHandle | null = null;
  private stableTimer: TimerHandle | null = null;
  private graceTimer: TimerHandle | null = null;
  private onlinePollTimer: TimerHandle | null = null;
  private idleSuspended = false;
  private mintRejections = 0;
  private graceMs = 30_000;
  private readonly warnedOnce = new Set<string>();
  private mintTimer: TimerHandle | null = null;
  private failingSince: number | null = null;
  private frozen = false;
  private offlineValue = false;
  private reauthRetried = false;
  private freshNext = false;
  private everOpened = false;
  private closeInfoValue: CloseInfo | null = null;

  private handshakeKind: HandshakeKind = 'hello';
  private handshakeSentAt = 0;
  private sessionId: string | null = null;
  private selfPeerId: string | null = null;
  private idleProbeMs = DEFAULT_IDLE_PROBE_MS;
  private probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
  private probeId: string | null = null;
  private probeSentAt = 0;
  private shutdownDelayMs: number | null = null;
  private lastInboundAt = 0;
  private lastRecvId: string | undefined;
  private storageTouchedAt = 0;
  private startSessionId: string | null = null;

  private readonly inFlight = new Set<string>();
  private buffer: BufferedItem[] = [];
  private readonly buckets = new Map<string, Bucket>();
  private readonly seen = new Map<string, true>();
  private readonly unknownLogged = new Set<string>();
  private outChain: Promise<void> = Promise.resolve();
  private inChain: Promise<void> = Promise.resolve();

  /** The room we are in (or wait in) as CONFIRMED by the server; replayed after a fresh session. */
  private join: { roomId: string; payload: RoomJoin; phase: 'lobby' | 'joined' } | null = null;
  /** A `room.join` sent and not answered yet. It replaces `join` only when the server confirms it; `replay` marks our own. */
  /** Ids of joins the user cancelled (leave, close, kick) with their room: a late answer to one is discarded. */
  private readonly cancelledJoins = new Map<string, { room: string; seq: number }>();
  /** Sequence number of the last `room.join` sent to each room (tells whether one followed a cancellation). */
  private readonly joinsSentTo = new Map<string, number>();
  private joinSeq = 0;
  /** Rooms for which a repairing `room.leave` was sent on this connection (it is sent once). */
  private readonly repairLeft = new Set<string>();
  private pendingJoin: { id: string; roomId: string; payload: RoomJoin; replay: boolean } | null = null;
  private currentRoomId: string | null = null;

  private clockSamples: { rtt: number; offset: number }[] = [];
  private unsubPage: (() => void) | null = null;
  private channel: BroadcastChannelLike | null = null;

  private framesIn = 0;
  private duplicates = 0;
  private droppedOffline = 0;
  private rateLimited = 0;
  private readonly discarded: Record<string, number> = {};

  constructor(options: SignalingClientOptions) {
    this.opts = options;
    this.bus = options.bus;
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
    this.randomBytes = options.randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.createSocket = options.createSocket ?? browserSocket;
    this.storage = options.storage === undefined ? safeSessionStorage() : options.storage;
    this.page = options.pageEnv === undefined ? browserPageEnv() : options.pageEnv;
    this.log = options.logger ?? noopLogger;
    this.relayCodec = options.relayCodec;
    this.tracker = new AckTracker(this.clock);
    this.tabId = this.newId();
  }

  // ---- public surface ------------------------------------------------------------------------------------------

  get state(): SignalingState {
    return this.stateValue;
  }
  /** Our peerId (set by `session.welcome`, stable across resumes). */
  get peerId(): string | null {
    return this.selfPeerId;
  }
  get roomId(): string | null {
    return this.currentRoomId;
  }
  /** Why the client is closed for good, `null` while it is not. */
  get closeInfo(): CloseInfo | null {
    return this.closeInfoValue;
  }
  /** True after 10 minutes of continuous failure: show the offline UI with a manual retry. */
  get offline(): boolean {
    return this.offlineValue;
  }
  /** `serverTime - localTime`, from the lowest-RTT of the last 8 samples (02 section 4.3). */
  get clockOffsetMs(): number {
    let best: { rtt: number; offset: number } | undefined;
    for (const s of this.clockSamples) if (!best || s.rtt < best.rtt) best = s;
    return best?.offset ?? 0;
  }
  serverNow(): number {
    return this.clock.now() + this.clockOffsetMs;
  }
  /** `localTime = serverTime - offset` (02 section 4.3 point 4). */
  toLocalTime(serverMs: number): number {
    return serverMs - this.clockOffsetMs;
  }
  getStats(): SignalingStats {
    return {
      framesIn: this.framesIn,
      discarded: { ...this.discarded },
      duplicates: this.duplicates,
      droppedOffline: this.droppedOffline,
      rateLimited: this.rateLimited,
      unknownTypes: [...this.unknownLogged],
    };
  }

  /** Hook for the `#clavis` layer (P4-T18); only meant to be set before `connect()`. */
  setRelayCodec(codec: RelayCodec | undefined): void {
    this.relayCodec = codec;
  }

  /** Starts the client. No-op unless idle or closed (a closed client starts a new session). */
  connect(): void {
    if (this.stateValue !== 'idle' && this.stateValue !== 'closed') return;
    this.closeInfoValue = null;
    this.idleSuspended = false;
    this.mintRejections = 0;
    this.attempt = 0;
    this.failingSince = null;
    this.reauthRetried = false;
    this.frozen = false;
    this.transition('connecting');
    this.subscribePage();
    this.openChannel();
    if (this.page && !this.page.isOnline()) {
      this.scheduleReconnect({});
      return;
    }
    this.begin();
  }

  /**
   * Leaves for good: best-effort `room.leave`, close 1000 (1001 for `navigate`), definitive `closed`. Emits `room.exit`
   * first when a room was joined, so the stores are reset before the "closed" state is seen.
   */
  close(reason: 'user' | 'navigate' = 'user'): void {
    if (this.stateValue === 'idle' || this.stateValue === 'closed') return;
    const socket = this.ws;
    const wasInRoom = this.join !== null;
    // the server may already have processed a join that was still pending: leave that room too
    const room = this.join?.roomId ?? this.pendingJoin?.roomId;
    if (socket && this.phase === 'ready' && room !== undefined) this.sendBestEffort('room.leave', { reason: reason === 'navigate' ? 'navigate' : 'user' }, room);
    this.cancelPending();
    this.join = null;
    if (wasInRoom) this.bus.emit('room.exit', { reason });
    if (socket) {
      this.detach(socket);
      try {
        socket.close(reason === 'navigate' ? 1001 : 1000, reason === 'navigate' ? 'going_away' : 'client_closed');
      } catch {
        /* already closed */
      }
    }
    this.finalize(reason, reason === 'navigate' ? 1001 : 1000);
  }

  /** Manual retry (offline UI, "use here" is `restart()`): reconnect now with the current session if it can resume. */
  retryNow(): void {
    if (this.stateValue === 'closed') {
      this.connect();
      return;
    }
    if (this.stateValue !== 'reconnecting') return;
    this.attempt = 0;
    this.frozen = false;
    this.cancelBackoff();
    this.abandonAttempt();
    this.begin();
  }

  /** Gives up the attempt in flight (mint or socket) without reacting to it; `begin()` then starts a new one. */
  private abandonAttempt(): void {
    this.mintAbort?.abort();
    this.mintAbort = null;
    this.cancelMintTimer();
    const socket = this.ws;
    if (socket) {
      this.detach(socket);
      try {
        socket.close(4013, 'attempt_abandoned');
      } catch {
        /* already closed */
      }
    }
    this.phase = 'idle';
  }

  /** Starts a FRESH session (no resume): "use here" after 4007, "rejoin" after 4006, retry after an auth failure. */
  restart(): void {
    this.dropStored();
    this.freshNext = true;
    this.retryNow();
  }

  /** Sends a request and resolves with its terminal response (02 section 3.2). */
  request<T extends C2SMessageType>(type: T, payload: C2SPayloadMap[T], options: RequestOptions = {}): Promise<RequestResponse<T>> {
    const spec = C2S_SPECS[type];
    if (spec.class !== 'request' || type === 'session.hello' || type === 'session.resume') {
      return Promise.reject(new TypeError(`${type} is not a request the application can send`));
    }
    const early = this.rejectIfUnusable(type);
    if (early) return Promise.reject(early);
    const prepared = this.prepare(type, payload, options);
    if (prepared instanceof SignalingRequestError) return Promise.reject(prepared);

    if (spec.rate > 0 || spec.burst > 0) {
      const wait = this.takeToken(type, options.targetPeerId);
      if (wait !== null) {
        this.rateLimited++;
        const body: ErrorBody = { code: 'rate.limited', message: `${type}: client-side rate hint exceeded`, retryAfterMs: wait };
        return Promise.reject(new SignalingRequestError('rate.limited', body.message, body));
      }
    }
    if (type === 'room.join') {
      this.cancelPending(); // a newer join supersedes the pending one: the last wins
      this.noteJoinSent(options.roomId ?? '');
      this.pendingJoin = { id: prepared.id, roomId: options.roomId ?? '', payload: payload as RoomJoin, replay: false };
    } else if (type === 'room.leave') {
      this.cancelPending();
      this.join = null;
      this.currentRoomId = null; // the frame above already carries the room it leaves
    }
    const timeoutMs = options.timeoutMs ?? spec.timeoutMs;
    const promise = this.tracker.track({ id: prepared.id, type, text: '', retry: spec.retry, timeoutMs }, false);
    const settle = (): void => {
      this.inFlight.delete(prepared.id);
    };
    promise.then(settle, settle);
    if (type === 'room.join') this.dropJoinOnFailure(prepared.id, promise);
    if (this.isReady()) this.dispatch(prepared);
    else this.enqueue(prepared);
    return promise as Promise<RequestResponse<T>>;
  }

  /**
   * A `room.join` that fails (error ack, timeout) must not be replayed on a later fresh session, and its password must
   * not stay in memory. `client.disconnected` is left to `onWelcome`: it decides on resume vs fresh session.
   */
  private dropJoinOnFailure(id: string, promise: Promise<unknown>): void {
    promise.then(
      () => undefined,
      (error: unknown) => {
        const gone = error instanceof SignalingRequestError && error.code === 'client.disconnected';
        if (gone || this.pendingJoin?.id !== id) return;
        // a failed attempt is forgotten; the confirmed room stays, except when the attempt was our own replay of it
        if (this.pendingJoin.replay) this.replayRefused();
        this.pendingJoin = null;
      },
    );
  }

  /** Sends an event (no response). Returns false when it was not sent: events are never buffered offline. */
  send<T extends C2SMessageType>(type: T, payload: C2SPayloadMap[T], options: Omit<RequestOptions, 'timeoutMs'> = {}): boolean {
    const spec = C2S_SPECS[type];
    if (spec.class !== 'event') throw new TypeError(`${type} is a request: use request()`);
    if (!this.isReady()) {
      this.droppedOffline++;
      return false;
    }
    const prepared = this.prepare(type, payload, options);
    if (prepared instanceof SignalingRequestError) {
      this.log.warn(`signaling: ${type} not sent (${prepared.code})`);
      return false;
    }
    if (this.takeToken(type, options.targetPeerId) !== null) {
      this.rateLimited++;
      this.warnOnce(`rate:${type}`, `signaling: ${type} dropped, client-side rate hint exceeded`);
      return false;
    }
    this.dispatch(prepared);
    return true;
  }

  /** `room.leave` + `room.exit` (the connection stays open for the next join). `breakout` does not reset the stores. */
  leave(reason: RoomLeaveReason = 'user'): Promise<void> {
    const pending = this.pendingJoin;
    const roomId = this.join?.roomId ?? this.currentRoomId ?? pending?.roomId ?? null;
    if (this.join === null && roomId === null && pending === null) return Promise.resolve();
    // a still-pending join is cancelled (promise rejected, password dropped); the server may have processed it already
    const sent = this.cancelPending();
    const confirmedOrKnown = this.join !== null || this.currentRoomId !== null;
    this.join = null;
    this.currentRoomId = null;
    if (reason !== 'breakout') this.bus.emit('room.exit', { reason: reason === 'navigate' ? 'navigate' : 'user' });
    // a join that never left the buffer needs no leave; otherwise the leave is written NOW, so on the wire it always
    // precedes any later `room.join` (FIFO, also through the offline buffer and the relay codec)
    if (!confirmedOrKnown && pending !== null && !sent) return Promise.resolve();
    const swallow = (): undefined => undefined;
    return this.request('room.leave', { reason }, roomId !== null ? { roomId } : {}).then(swallow, swallow);
  }

  /** Forgets the pending join: promise rejected through the tracker, buffered copy removed, late answers discarded. */
  private cancelPending(): boolean {
    const pending = this.pendingJoin;
    if (!pending) return false;
    this.pendingJoin = null;
    this.cancelledJoins.set(pending.id, { room: pending.roomId, seq: this.joinSeq });
    if (this.cancelledJoins.size > 16) {
      const oldest = this.cancelledJoins.keys().next();
      if (oldest.done !== true) this.cancelledJoins.delete(oldest.value);
    }
    const queued = this.buffer.find((b) => b.id === pending.id);
    if (queued) {
      this.clock.clearTimeout(queued.timer);
      this.buffer = this.buffer.filter((b) => b.id !== pending.id);
    }
    this.tracker.reject(pending.id, new SignalingRequestError('client.disconnected', 'room.join: cancelled'));
    return queued === undefined; // true: the join frame was written, the server may have processed it
  }

  private noteJoinSent(room: string): void {
    this.joinsSentTo.set(room, ++this.joinSeq);
    this.repairLeft.delete(room);
    if (this.joinsSentTo.size > 32) {
      const oldest = this.joinsSentTo.keys().next();
      if (oldest.done !== true) this.joinsSentTo.delete(oldest.value);
    }
  }

  // ---- state machine -------------------------------------------------------------------------------------------

  private transition(to: SignalingState): boolean {
    const from = this.stateValue;
    if (from === to) return false;
    if (!ALLOWED[from].includes(to)) {
      this.log.warn(`signaling: illegal transition ${from} -> ${to}`);
      return false;
    }
    this.stateValue = to;
    this.bus.emit('signaling.state', to === 'reconnecting' ? { state: to, attempt: this.attempt + 1 } : { state: to });
    return true;
  }

  private isReady(): boolean {
    return this.stateValue === 'open' && this.phase === 'ready' && this.ws !== null;
  }

  private rejectIfUnusable(type: C2SMessageType): SignalingRequestError | null {
    if (this.stateValue === 'idle' && this.idleSuspended) {
      this.connect(); // lazily, because the user acts (02 section 1.8, 4012)
      return null;
    }
    if (this.stateValue === 'idle' || this.stateValue === 'closed') {
      return new SignalingRequestError('client.disconnected', `${type}: the signaling client is not connected`);
    }
    return null;
  }

  // ---- connect ticket and socket ---------------------------------------------------------------------------------

  private begin(): void {
    const epoch = ++this.epoch;
    this.cancelBackoff();
    this.phase = 'minting';
    const abort = new AbortController();
    this.mintAbort = abort;
    this.mint(abort)
      .then(
        (url) => {
          if (epoch !== this.epoch) return;
          this.mintAbort = null;
          this.openSocket(url, epoch);
        },
        (error: unknown) => {
          if (epoch !== this.epoch) return;
          this.mintAbort = null;
          this.phase = 'idle';
          this.onAttemptFailed(error instanceof MintError ? error : new MintError('transient'));
        },
      )
      .catch((error: unknown) => {
        this.log.warn('signaling: unexpected failure while opening the socket', error instanceof Error ? error.name : 'unknown');
      });
  }

  /** Mints a single-use ticket and returns the WebSocket URL that carries it (R1). */
  private async mint(abort: AbortController): Promise<string> {
    const body: Record<string, unknown> = {};
    const peerToken = this.opts.getPeerToken?.();
    if (peerToken) body['peerToken'] = peerToken;
    const service = this.opts.getServiceTokens?.();
    if (service && Object.keys(service).length > 0) body['serviceTokens'] = service;

    const base = this.opts.baseUrl ?? globalThis.location.origin;
    this.cancelMintTimer();
    this.mintTimer = this.clock.setTimeout(() => {
      this.mintTimer = null;
      abort.abort();
    }, MINT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchFn(new URL(CONNECT_TOKEN_PATH, base).toString(), {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: abort.signal,
      });
    } catch {
      throw new MintError('transient');
    } finally {
      this.cancelMintTimer();
    }
    if (res.status === 401 || res.status === 403) throw new MintError('auth');
    if (res.status >= 400 && res.status < 500 && ![408, 425, 429].includes(res.status)) throw new MintError('rejected');
    if (!res.ok) {
      const seconds = Number(res.headers.get('Retry-After'));
      throw new MintError('transient', Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : 0);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new MintError('transient');
    }
    if (!isRecord(data) || typeof data['ticket'] !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(data['ticket'])) {
      throw new MintError('transient');
    }
    // `url` is the path of the endpoint on this same origin; anything else is ignored
    const path = typeof data['url'] === 'string' && /^\/(?![/\\])[^\s?#]*$/.test(data['url']) ? data['url'] : '/ws';
    const url = new URL(path, base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.search = '';
    url.hash = '';
    url.searchParams.set('t', data['ticket']);
    return url.toString();
  }

  private openSocket(url: string, epoch: number): void {
    let socket: SocketLike;
    try {
      socket = this.createSocket(url, [SUBPROTOCOL]);
    } catch {
      this.phase = 'idle';
      this.onAttemptFailed(new MintError('transient'));
      return;
    }
    this.ws = socket;
    this.phase = 'socket';
    // a connection that never reaches `session.welcome` (stalled TCP/TLS, silent proxy) is abandoned after 10 s
    this.connectTimer = this.clock.setTimeout(() => {
      this.connectTimer = null;
      this.dropSocket(socket, 4013, 'connect_timeout');
    }, C2S_SPECS['session.hello'].timeoutMs);
    const live = (): boolean => this.ws === socket && this.epoch === epoch;
    socket.onopen = () => {
      if (!live()) return;
      this.onSocketOpen(socket);
    };
    socket.onmessage = (ev) => {
      if (!live()) return;
      this.onSocketMessage(ev.data);
    };
    socket.onclose = (ev) => {
      if (!live()) return;
      this.onSocketClosed(socket, ev.code);
    };
    socket.onerror = () => {
      /* the close event that follows carries the outcome */
    };
  }

  private detach(socket: SocketLike): void {
    this.cancelConnectTimer();
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    if (this.ws === socket) this.ws = null;
  }

  // ---- handshake ---------------------------------------------------------------------------------------------------

  private onSocketOpen(socket: SocketLike): void {
    this.phase = 'handshake';
    this.buckets.clear(); // the server buckets are per connection
    const stored = this.freshNext ? null : this.readStored();
    const age = stored ? this.clock.now() - Math.max(stored.ts, this.lastInboundAt) : Infinity;
    if (stored && age <= stored.graceMs) this.sendHandshake(socket, 'resume', stored.token);
    else {
      if (stored) this.dropStored();
      this.sendHandshake(socket, 'hello');
    }
  }

  private sendHandshake(socket: SocketLike, kind: HandshakeKind, token?: string): void {
    this.handshakeKind = kind;
    const id = this.newId();
    const meta = this.opts.client;
    const frame =
      kind === 'resume' && token !== undefined
        ? buildFrame(
            'session.resume',
            { resumeToken: token, protocol: PROTOCOL_VERSION, client: meta, ...(this.lastRecvId !== undefined ? { lastRecvId: this.lastRecvId } : {}) },
            { id, timestamp: this.clock.now() },
          )
        : buildFrame(
            'session.hello',
            {
              protocol: PROTOCOL_VERSION,
              client: meta,
              ...(this.opts.capabilities ? { capabilities: this.opts.capabilities } : {}),
              ...(this.opts.locale ? { locale: this.opts.locale } : {}),
            },
            { id, timestamp: this.clock.now() },
          );
    const text = serializeFrame(frame);
    const type = frame.type;
    const epoch = this.epoch;
    const promise = this.tracker.track({ id, type, text, retry: false, timeoutMs: C2S_SPECS[type].timeoutMs }, true);
    this.inFlight.add(id);
    this.handshakeSentAt = this.clock.now();
    promise.then(
      () => undefined,
      (error: unknown) => {
        if (this.ws !== socket || this.epoch !== epoch) return;
        this.onHandshakeError(socket, kind, error);
      },
    );
    try {
      socket.send(text);
    } catch {
      this.dropSocket(socket, 1006, 'send_failed');
    }
  }

  private onHandshakeError(socket: SocketLike, kind: HandshakeKind, error: unknown): void {
    const code = error instanceof SignalingRequestError ? error.code : 'internal';
    if (kind === 'resume' && (code === 'session.resume_expired' || code === 'session.resume_unknown')) {
      // the connection stays open for a `session.hello` (02 section 3.2)
      this.dropStored();
      this.sendHandshake(socket, 'hello');
      return;
    }
    this.dropSocket(socket, 4013, 'handshake_failed');
  }

  private onWelcome(msg: Extract<ServerToClient, { type: 'session.welcome' }>): void {
    const p: SessionWelcome = msg.payload;
    const resumed = p.resumed && this.handshakeKind === 'resume';
    this.sessionId = p.sessionId;
    this.selfPeerId = p.peerId;
    this.idleProbeMs = p.heartbeat.clientIdleProbeMs;
    this.probeTimeoutMs = p.heartbeat.clientProbeTimeoutMs;
    this.saveStored({ token: p.resumeToken, sessionId: p.sessionId, graceMs: p.resumeGraceMs, ts: this.clock.now() });
    this.addClockSample(p.serverTime, this.handshakeSentAt, this.clock.now());

    this.cancelConnectTimer();
    this.cancelGraceTimer();
    this.cancelOnlinePoll();
    this.repairLeft.clear();
    this.phase = 'ready';
    this.graceMs = p.resumeGraceMs;
    this.mintRejections = 0;
    // the backoff restarts from its base only after a connection that stays up (welcome + drop loops keep growing it)
    this.cancelStableTimer();
    this.stableTimer = this.clock.setTimeout(() => {
      this.stableTimer = null;
      this.attempt = 0;
    }, STABLE_AFTER_MS);
    this.failingSince = null;
    this.reauthRetried = false;
    this.freshNext = false;
    this.shutdownDelayMs = null;
    this.everOpened = true;
    this.cancelOfflineTimer();
    if (this.offlineValue) {
      this.offlineValue = false;
      this.opts.onNotice?.({ kind: 'offline', offline: false });
    }

    // the token is a bearer secret of the session: listeners get the welcome without it
    this.bus.emit('session.welcome', { ...msg, payload: { ...p, resumeToken: '' } });
    this.transition('open');
    this.armIdle();

    if (resumed) {
      this.resendRetryable();
      this.flushBuffer(true);
    } else {
      this.tracker.rejectWhere(
        (i) => i.retry && i.text !== '',
        () => new SignalingRequestError('client.disconnected', 'the session could not be resumed'),
      );
      const queued = this.buffer.some((i) => i.type === 'room.join');
      // a join that never got an answer is not replayed (the user may have given up); the confirmed room or lobby is
      if (!queued) this.pendingJoin = null;
      if (this.join && !queued) this.rejoin(this.join.roomId, this.join.payload);
      this.flushBuffer(false);
    }
  }

  /** `room.join` again on a fresh session (02 section 4.8): same parameters, new request id. */
  private rejoin(roomId: string, payload: RoomJoin): void {
    const swallow = (): undefined => undefined;
    const item = this.prepare('room.join', payload, { roomId });
    if (item instanceof SignalingRequestError) return;
    const spec = C2S_SPECS['room.join'];
    const promise = this.tracker.track({ id: item.id, type: 'room.join', text: '', retry: false, timeoutMs: spec.timeoutMs }, false);
    promise.then(swallow, swallow);
    this.noteJoinSent(roomId);
    this.pendingJoin = { id: item.id, roomId, payload, replay: true };
    this.dropJoinOnFailure(item.id, promise);
    this.dispatch(item);
  }

  private resendRetryable(): void {
    const socket = this.ws;
    if (!socket) return;
    for (const info of this.tracker.pending((i) => i.retry && i.text !== '')) {
      try {
        socket.send(info.text);
      } catch {
        this.dropSocket(socket, 1006, 'send_failed');
        return;
      }
      this.inFlight.add(info.id);
      this.tracker.rearm(info.id);
    }
  }

  // ---- outbound ----------------------------------------------------------------------------------------------------

  private prepare<T extends C2SMessageType>(type: T, payload: C2SPayloadMap[T], o: Omit<RequestOptions, 'timeoutMs'>): Outgoing | SignalingRequestError {
    const spec = C2S_SPECS[type];
    let roomId: string | undefined;
    if (type === 'room.join' || type === 'room.password.check') {
      if (o.roomId === undefined) return new SignalingRequestError('room.mismatch', `${type}: roomId is required`);
      roomId = o.roomId;
    } else if (isRoomScoped(type)) {
      roomId = o.roomId ?? this.currentRoomId ?? this.join?.roomId;
      if (roomId === undefined) return new SignalingRequestError('room.not_joined', `${type}: not in a room`);
    }
    if (spec.target === 'required' && o.targetPeerId === undefined) {
      return new SignalingRequestError('protocol.invalid_envelope', `${type}: targetPeerId is required`);
    }
    if (spec.target === 'none' && o.targetPeerId !== undefined) {
      return new SignalingRequestError('protocol.invalid_envelope', `${type}: takes no targetPeerId`);
    }
    const id = this.newId();
    const frame = buildFrame(type, payload, { id, timestamp: this.clock.now(), roomId, targetPeerId: o.targetPeerId });
    return { id, type, frame, request: spec.class === 'request' };
  }

  /** Writes a frame now (through the relay codec when there is one). Order is preserved in both paths. */
  private dispatch(item: Outgoing): void {
    const codec = this.relayCodec;
    if (!codec?.wrap) {
      this.write(item, item.frame);
      return;
    }
    const wrap = codec.wrap.bind(codec);
    this.outChain = this.outChain
      .then(async () => {
        const wrapped = await wrap(item.frame);
        this.write(item, wrapped);
      })
      .catch((error: unknown) => {
        this.failItem(item, new SignalingRequestError('client.disconnected', `${item.type}: ${error instanceof Error ? error.message : 'could not be sent'}`));
      });
  }

  private write(item: Outgoing, frame: ClientToServer): void {
    const socket = this.ws;
    if (!socket || !this.isReady()) {
      if (item.request) this.enqueue(item);
      else this.droppedOffline++;
      return;
    }
    const pending = item.request ? this.tracker.pending((i) => i.id === item.id)[0] : undefined;
    let text = pending && pending.text !== '' ? pending.text : '';
    if (text === '') {
      try {
        text = serializeFrame(frame);
      } catch (error) {
        this.failItem(item, error instanceof SignalingRequestError ? error : new SignalingRequestError('internal', 'frame could not be serialized'));
        return;
      }
      if (pending) pending.text = text;
    }
    if (socket.readyState !== SOCKET_OPEN) {
      this.dropSocket(socket, 1006, 'not_open');
      if (item.request) this.enqueue(item);
      return;
    }
    try {
      socket.send(text);
    } catch {
      this.dropSocket(socket, 1006, 'send_failed');
      if (item.request) this.enqueue(item);
      return;
    }
    if (item.request) {
      this.inFlight.add(item.id);
      this.tracker.rearm(item.id);
    }
  }

  private failItem(item: Outgoing, error: SignalingRequestError): void {
    if (item.request) this.tracker.reject(item.id, error);
  }

  /** Offline buffer of ack-able user requests: 50 items, 10 s each (events are never buffered). */
  private enqueue(item: Outgoing): void {
    if (this.buffer.some((b) => b.id === item.id)) return;
    while (this.buffer.length >= OFFLINE_BUFFER_MAX) {
      const oldest = this.buffer.shift();
      if (oldest) {
        this.clock.clearTimeout(oldest.timer);
        this.tracker.reject(oldest.id, new SignalingRequestError('client.disconnected', 'offline buffer full'));
      }
    }
    const timer = this.clock.setTimeout(() => {
      this.buffer = this.buffer.filter((b) => b.id !== item.id);
      this.tracker.reject(item.id, new SignalingRequestError('client.disconnected', `${item.type}: not sent within ${String(OFFLINE_BUFFER_TTL_MS)} ms`));
    }, OFFLINE_BUFFER_TTL_MS);
    this.buffer.push({ ...item, timer });
  }

  private flushBuffer(includeRoomScoped: boolean): void {
    const items = this.buffer;
    this.buffer = [];
    for (const item of items) {
      this.clock.clearTimeout(item.timer);
      if (!includeRoomScoped && isRoomScoped(item.type)) {
        this.tracker.reject(item.id, new SignalingRequestError('client.disconnected', `${item.type}: the room was not resumed`));
        continue;
      }
      this.dispatch(item);
    }
  }

  private clearBuffer(error: () => SignalingRequestError): void {
    const items = this.buffer;
    this.buffer = [];
    for (const item of items) {
      this.clock.clearTimeout(item.timer);
      this.tracker.reject(item.id, error());
    }
  }

  private sendBestEffort<T extends C2SMessageType>(type: T, payload: C2SPayloadMap[T], room?: string): void {
    const socket = this.ws;
    const roomId = room ?? this.currentRoomId ?? this.join?.roomId;
    if (!socket || roomId === undefined || socket.readyState !== SOCKET_OPEN) return;
    try {
      const frame = buildFrame(type, payload, { id: this.newId(), timestamp: this.clock.now(), roomId });
      socket.send(serializeFrame(frame));
    } catch {
      /* the page is going away, nothing else to do */
    }
  }

  /** Client-side token bucket from the `C2S_SPECS` hint; returns the wait in ms when empty, else null. */
  private takeToken(type: C2SMessageType, target?: string): number | null {
    const spec = C2S_SPECS[type];
    let key = spec.bucket === '' ? type : spec.bucket;
    // webrtc.restart is limited per target peer (a rule of the registry that C2S_SPECS cannot express)
    if (type === 'webrtc.restart' && target !== undefined) key = `${key}:${target}`;
    const now = this.clock.now();
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: spec.burst, at: now, rate: spec.rate, burst: spec.burst };
      this.buckets.set(key, b);
    }
    b.tokens = Math.min(b.burst, b.tokens + ((now - b.at) / 1000) * b.rate);
    b.at = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return null;
    }
    return b.rate > 0 ? Math.ceil(((1 - b.tokens) / b.rate) * 1000) : 60_000;
  }

  // ---- inbound -----------------------------------------------------------------------------------------------------

  private onSocketMessage(data: unknown): void {
    this.lastInboundAt = this.clock.now();
    this.touchStored();
    if (this.idleTimer === null) this.armIdle(); // one timer; it re-checks the last frame time when it fires
    if (typeof data !== 'string') {
      this.discard('protocol.bad_json', 'binary'); // the server only sends text frames (02 section 1.5)
      return;
    }
    this.framesIn++;
    const r = decodeFrame(data, { selfPeerId: this.selfPeerId });
    if (!r.ok) {
      if (r.code === 'protocol.unknown_type') {
        const t = r.type ?? '?';
        if (!this.unknownLogged.has(t) && this.unknownLogged.size < 64) {
          this.unknownLogged.add(t);
          this.log.warn(`signaling: ignoring unknown server message type "${t}"`);
        }
        return;
      }
      this.discard(r.code, r.type);
      return;
    }
    const msg = r.msg;
    if (msg.senderId !== undefined) {
      const key = `${msg.senderId}|${msg.id}`;
      if (this.seen.has(key)) {
        this.duplicates++;
        return;
      }
      this.seen.set(key, true);
      if (this.seen.size > DEDUPE_CAPACITY) {
        const oldest = this.seen.keys().next();
        if (oldest.done !== true) this.seen.delete(oldest.value);
      }
    }
    this.lastRecvId = msg.id;

    const codec = this.relayCodec;
    if (!codec?.unwrap) {
      this.route(msg);
      return;
    }
    const unwrap = codec.unwrap.bind(codec);
    const epoch = this.epoch;
    this.inChain = this.inChain
      .then(async () => {
        const out = await unwrap(msg);
        if (out === null || epoch !== this.epoch) return;
        this.route(out);
      })
      .catch(() => {
        this.discard('protocol.invalid_payload', msg.type);
      });
  }

  private warnOnce(key: string, message: string): void {
    if (this.warnedOnce.has(key) || this.warnedOnce.size >= 64) return;
    this.warnedOnce.add(key);
    this.log.warn(message);
  }

  private discard(code: string, type: string | undefined): void {
    const first = (this.discarded[code] ?? 0) === 0;
    this.discarded[code] = (this.discarded[code] ?? 0) + 1;
    if (first) this.log.warn(`signaling: discarding an invalid frame (${code}${type !== undefined ? `, ${type}` : ''})`);
  }

  private route(msg: ServerToClient): void {
    if (msg.type === 'ack') {
      this.settleAck(msg);
      return;
    }
    if (msg.type === 'room.joined' || msg.type === 'lobby.waiting' || msg.type === 'room.denied') {
      if (!this.admitJoinFrame(msg)) return;
    }
    if (msg.ackOf !== undefined) {
      const asked = this.tracker.typeOf(msg.ackOf);
      if (asked !== undefined && !C2S_SPECS[asked].responses.includes(msg.type)) {
        this.discard('unsolicited_response', msg.type); // a typed response the request type does not have
        return;
      }
      const outcome = this.tracker.settle(msg.ackOf, msg);
      if (outcome === 'unknown') this.log.debug('signaling: response to an unknown request');
    }
    switch (msg.type) {
      case 'session.welcome':
        if (this.phase !== 'handshake') {
          this.discard('protocol.duplicate_handshake', msg.type);
          return;
        }
        this.onWelcome(msg);
        return;
      case 'session.pong':
        this.addClockSample(msg.payload.serverTime, this.probeSentAt, this.clock.now());
        this.probeId = null;
        break;
      case 'session.shutdown':
        this.shutdownDelayMs = msg.payload.reconnectAfterMs;
        break;
      case 'session.kicked':
        this.cancelPending();
        this.join = null;
        this.currentRoomId = null;
        break;
      case 'room.joined':
        this.confirmJoin(msg.ackOf, 'joined', msg.payload.roomId);
        break;
      case 'lobby.waiting':
        this.confirmJoin(msg.ackOf, 'lobby', null);
        break;
      case 'room.denied':
        if (msg.ackOf !== undefined) {
          // admitted above: it answers our pending join. The room we are in is untouched unless it was our own replay.
          // a replay refused only because its breakout ticket is no longer good (the session of the sub-room is over, the room is
          // gone after a restart) is not the end of the visit: the owner joins the main room again, so the engines of the room stay
          if (this.pendingJoin?.replay === true) this.replayRefused(msg.payload.detail === 'breakout_ticket');
          this.pendingJoin = null;
        } else if (this.join?.phase === 'lobby') {
          this.join = null; // refused on admission
          this.currentRoomId = null;
        }
        break;
      case 'lobby.rejected':
        this.join = null;
        this.currentRoomId = null;
        break;
      default:
        break;
    }
    this.bus.emit(msg.type, msg);
  }

  /**
   * `room.joined` / `lobby.waiting`: the answer to our pending join replaces the confirmed record; an answer to a join
   * that was superseded (or one we do not know) leaves it alone. Without `ackOf` (lobby admission, resume push) it
   * updates the record we have.
   */
  /**
   * Our own replay of the room after a fresh session was refused: the old room is gone, tell the stores once. `quiet` (a stale
   * breakout ticket, P5-T11): the record is forgotten but nothing is announced; the denial itself reaches the owner, which joins the
   * main room without the ticket and replaces the stores by the snapshot of that join.
   */
  private replayRefused(quiet = false): void {
    this.join = null;
    this.currentRoomId = null;
    if (!quiet) this.bus.emit('room.exit', { reason: 'error' });
  }

  /**
   * Gate for `room.joined`, `lobby.waiting` and `room.denied`, run BEFORE anything is settled or emitted. With `ackOf`
   * the frame must answer our pending join; an answer to a join the user cancelled is dropped (and the room it put us
   * in is left). Without `ackOf` (resume, lobby admission) it must concern the room we are confirmed in.
   */
  private admitJoinFrame(msg: Extract<ServerToClient, { type: 'room.joined' | 'lobby.waiting' | 'room.denied' }>): boolean {
    const room: string | undefined = msg.type === 'room.joined' ? msg.payload.roomId : msg.roomId;
    const pending = this.pendingJoin;
    const cancelled = msg.ackOf !== undefined ? this.cancelledJoins.get(msg.ackOf) : undefined;
    let ack: AckRelation = 'none';
    if (msg.ackOf !== undefined) ack = pending?.id === msg.ackOf ? 'pending' : cancelled ? 'cancelled' : 'unknown';
    const decision = decideJoinFrame({
      type: msg.type,
      ack,
      room,
      confirmed: this.join ? { roomId: this.join.roomId, phase: this.join.phase } : null,
      pending: pending ? { roomId: pending.roomId } : null,
      later: cancelled !== undefined && room !== undefined && (this.joinsSentTo.get(room) ?? 0) > cancelled.seq,
      done: room !== undefined && this.repairLeft.has(room),
    });
    switch (decision.action) {
      case 'accept':
        return true;
      case 'adopt-pending':
        if (pending) {
          // cold resume with our own join pending for that room: the push answers it
          this.join = { roomId: pending.roomId, payload: pending.payload, phase: msg.type === 'lobby.waiting' ? 'lobby' : 'joined' };
          this.pendingJoin = null;
          this.tracker.settle(pending.id, msg);
        }
        return true;
      case 'discard+leave':
        this.repairLeft.add(decision.room);
        this.sendBestEffort('room.leave', { reason: 'user' }, decision.room);
        this.discard('unsolicited_join_frame', msg.type);
        return false;
      case 'discard':
        this.discard('unsolicited_join_frame', msg.type);
        return false;
    }
  }

  private confirmJoin(ackOf: string | undefined, phase: 'lobby' | 'joined', roomId: string | null): void {
    const pending = this.pendingJoin;
    if (ackOf !== undefined) {
      if (pending?.id !== ackOf) return;
      this.join = { roomId: roomId ?? pending.roomId, payload: pending.payload, phase };
      this.pendingJoin = null;
    } else if (this.join) {
      this.join.phase = phase;
      if (roomId !== null) this.join.roomId = roomId;
    }
    if (roomId !== null) this.currentRoomId = roomId;
  }

  private settleAck(msg: Extract<ServerToClient, { type: 'ack' }>): void {
    const ackOf = msg.ackOf;
    if (ackOf === undefined) return;
    const type = this.tracker.typeOf(ackOf);
    if (type !== undefined && msg.payload.ok) {
      const check = ackCheckFor(type);
      const result = msg.payload.result;
      if (check && check(result, '/payload/result') !== null) {
        this.tracker.reject(ackOf, new SignalingRequestError('protocol.invalid_payload', `${type}: malformed ack result`));
        this.discard('protocol.invalid_payload', 'ack');
        return;
      }
    }
    const outcome = this.tracker.settle(ackOf, msg);
    if (outcome !== 'settled') this.log.debug(`signaling: ${outcome} ack ignored`);
  }

  private addClockSample(serverTime: number, t0: number, t1: number): void {
    if (t1 < t0) return;
    this.clockSamples.push({ rtt: t1 - t0, offset: serverTime - (t0 + t1) / 2 });
    if (this.clockSamples.length > 8) this.clockSamples.shift();
  }

  // ---- liveness ----------------------------------------------------------------------------------------------------

  private armIdle(): void {
    this.cancelIdle();
    if (this.stateValue !== 'open') return;
    const wait = Math.max(0, this.idleProbeMs - (this.clock.now() - this.lastInboundAt));
    this.idleTimer = this.clock.setTimeout(() => {
      this.idleTimer = null;
      if (this.stateValue !== 'open') return;
      if (this.clock.now() - this.lastInboundAt < this.idleProbeMs) this.armIdle();
      else this.probe();
    }, wait);
  }

  private probe(): void {
    const socket = this.ws;
    if (!socket || !this.isReady() || this.probeId !== null) return;
    const id = this.newId();
    this.probeId = id;
    this.probeSentAt = this.clock.now();
    const frame = buildFrame('session.ping', {}, { id, timestamp: this.clock.now() });
    const text = serializeFrame(frame);
    const epoch = this.epoch;
    this.tracker
      .track({ id, type: 'session.ping', text, retry: false, timeoutMs: this.probeTimeoutMs }, true)
      .then(
        () => {
          if (this.probeId === id) this.probeId = null;
        },
        () => {
          if (this.probeId === id) this.probeId = null;
          if (this.ws === socket && this.epoch === epoch && this.isReady()) this.dropSocket(socket, 4013, 'heartbeat_timeout');
        },
      );
    this.inFlight.add(id);
    try {
      socket.send(text);
    } catch {
      this.dropSocket(socket, 1006, 'send_failed');
    }
  }

  private cancelStableTimer(): void {
    if (this.stableTimer !== null) {
      this.clock.clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  /** Past the resume grace (counted from the last inbound frame) a retry:yes request can no longer be resumed. */
  private startGraceTimer(): void {
    this.cancelGraceTimer();
    const left = Math.max(0, this.graceMs - (this.clock.now() - this.lastInboundAt));
    this.graceTimer = this.clock.setTimeout(() => {
      this.graceTimer = null;
      if (this.phase === 'ready') return;
      this.tracker.rejectWhere(
        (i) => i.retry && i.text !== '',
        () => new SignalingRequestError('client.disconnected', 'the resume grace elapsed'),
      );
    }, left);
  }

  private cancelGraceTimer(): void {
    if (this.graceTimer !== null) {
      this.clock.clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
  }

  private cancelOnlinePoll(): void {
    if (this.onlinePollTimer !== null) {
      this.clock.clearTimeout(this.onlinePollTimer);
      this.onlinePollTimer = null;
    }
  }

  /** `online` can be missed (suspended tab, flaky event): while paused for being offline, look again now and then. */
  private pollOnline(): void {
    this.cancelOnlinePoll();
    this.onlinePollTimer = this.clock.setTimeout(() => {
      this.onlinePollTimer = null;
      if (this.stateValue !== 'reconnecting' || this.phase !== 'idle' || this.frozen) return;
      if (this.page?.isOnline() === true) this.reconnectNow();
      else this.pollOnline();
    }, ONLINE_POLL_MS);
  }

  private cancelConnectTimer(): void {
    if (this.connectTimer !== null) {
      this.clock.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private cancelMintTimer(): void {
    if (this.mintTimer !== null) {
      this.clock.clearTimeout(this.mintTimer);
      this.mintTimer = null;
    }
  }

  private cancelIdle(): void {
    if (this.idleTimer !== null) {
      this.clock.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  // ---- losing the connection -----------------------------------------------------------------------------------

  /** We decide the socket is dead (probe, handshake, send failure): close it ourselves and treat it as lost. */
  private dropSocket(socket: SocketLike, code: number, reason: string): void {
    if (this.ws !== socket) return;
    this.detach(socket);
    try {
      socket.close(code, reason);
    } catch {
      /* already closed */
    }
    this.afterSocketGone(code);
  }

  private onSocketClosed(socket: SocketLike, code: number): void {
    this.detach(socket);
    this.afterSocketGone(code);
  }

  private afterSocketGone(code: number): void {
    this.phase = 'idle';
    this.cancelIdle();
    this.probeId = null;
    this.tracker.suspendTimers();
    this.cancelStableTimer();
    this.startGraceTimer();
    // what was on the wire without `retry: yes` can never be answered: reject it now; retryable ones wait for a resume
    const sent = new Set(this.inFlight);
    this.inFlight.clear();
    this.tracker.rejectWhere(
      (i) => sent.has(i.id) && !i.retry,
      () => new SignalingRequestError('client.disconnected', 'the connection was lost'),
    );
    this.react(code);
  }

  /** The close-code table of 02 section 1.8. */
  private react(code: number): void {
    switch (code) {
      case 1000:
      case 1001:
        this.finalize('server_closed', code);
        return;
      case 4003:
        this.opts.onNotice?.({ kind: 'reload_required' });
        this.finalize('unsupported_version', code);
        return;
      case 4004:
        this.finalize('kicked', code);
        return;
      case 4005:
        this.finalize('banned', code);
        return;
      case 4006:
        this.finalize('room_closed', code);
        return;
      case 4007:
        this.finalize('superseded', code); // MUST NOT auto-resume: `restart()` is the user's "use here"
        return;
      case 4012:
        // not an end: the session was idle in the prejoin; the client waits, `idle`, and reconnects at the next request
        this.opts.onNotice?.({ kind: 'idle_timeout' });
        this.finalize('server_closed', code, 'idle');
        return;
      case 1009:
        this.log.error('signaling: the server refused a frame as too big (1009): this is a client bug');
        this.scheduleReconnect({});
        return;
      case 4001:
        if (!this.reauthRetried) {
          this.reauthRetried = true;
          this.scheduleReconnect({ immediate: true });
        } else {
          this.opts.onNotice?.({ kind: 'auth_required' });
          this.finalize('auth_failed', code);
        }
        return;
      case 4008:
        this.scheduleReconnect({ immediate: this.attempt === 0 });
        return;
      case 4000:
      case 4011:
        this.freshNext = true;
        this.scheduleReconnect({});
        return;
      case 4009:
        this.freshNext = true;
        this.scheduleReconnect({ minDelayMs: ABUSE_RECONNECT_MS });
        return;
      case 4010:
        this.scheduleReconnect({ minDelayMs: this.shutdownDelayMs ?? 1000 + Math.floor(this.random() * 4000), exact: true });
        return;
      default:
        // 1006, 1008, 1009, 1011, 4002, 4013, 4014 and anything unknown: reconnect with backoff, resume if possible
        this.scheduleReconnect({});
    }
  }

  private onAttemptFailed(error: MintError): void {
    if (error.kind === 'auth') {
      this.opts.onNotice?.({ kind: 'auth_required' });
      this.finalize('auth_failed', 0);
      return;
    }
    if (error.kind === 'rejected') {
      this.mintRejections++;
      if (this.mintRejections >= MINT_REJECTED_MAX) {
        this.log.error('signaling: the connect-token endpoint keeps refusing the request, giving up');
        this.finalize('mint_rejected', 0);
        return;
      }
    }
    this.scheduleReconnect({ minDelayMs: error.retryAfterMs });
  }

  private scheduleReconnect(o: { immediate?: boolean; minDelayMs?: number; exact?: boolean }): void {
    if (this.stateValue === 'closed') return;
    this.cancelBackoff();
    if (this.stateValue === 'open' || this.stateValue === 'connecting') this.transition('reconnecting');
    if (this.failingSince === null) {
      this.failingSince = this.clock.now();
      this.armOfflineTimer(OFFLINE_AFTER_MS);
    }
    if (this.frozen || (this.page && !this.page.isOnline())) {
      if (!this.frozen) this.pollOnline();
      return; // resumes on `online` / `resume` / `pageshow` / manual retry / the poll above

    }
    const base = o.immediate === true ? 0 : o.exact === true ? 0 : backoffDelay(this.attempt, this.random);
    const delay = Math.max(base, o.minDelayMs ?? 0);
    this.attempt++;
    this.backoffTimer = this.clock.setTimeout(() => {
      this.backoffTimer = null;
      this.begin();
    }, delay);
  }

  private cancelBackoff(): void {
    if (this.backoffTimer !== null) {
      this.clock.clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
  }

  private armOfflineTimer(ms: number): void {
    this.cancelOfflineTimer();
    this.offlineTimer = this.clock.setTimeout(() => {
      this.offlineTimer = null;
      if (this.offlineValue || this.stateValue !== 'reconnecting') return;
      this.offlineValue = true;
      this.opts.onNotice?.({ kind: 'offline', offline: true });
    }, ms);
  }

  private cancelOfflineTimer(): void {
    if (this.offlineTimer !== null) {
      this.clock.clearTimeout(this.offlineTimer);
      this.offlineTimer = null;
    }
  }

  /** Definitive closure: everything is released, pending requests are rejected, `closed` is emitted once. */
  private finalize(reason: CloseReason, code: number, target: 'closed' | 'idle' = 'closed'): void {
    if (this.stateValue === 'closed' || this.stateValue === 'idle') return;
    this.epoch++;
    this.phase = 'idle';
    this.cancelBackoff();
    this.cancelIdle();
    this.cancelOfflineTimer();
    this.mintAbort?.abort();
    this.mintAbort = null;
    this.cancelMintTimer();
    this.cancelConnectTimer();
    this.cancelStableTimer();
    this.cancelGraceTimer();
    this.cancelOnlinePoll();
    if (this.ws) {
      const socket = this.ws;
      this.detach(socket);
      try {
        socket.close(1000, 'client_closed');
      } catch {
        /* already closed */
      }
    }
    const gone = (): SignalingRequestError => new SignalingRequestError('client.disconnected', 'the signaling client was closed');
    this.clearBuffer(gone);
    this.tracker.rejectAll(gone);
    this.inFlight.clear();
    this.probeId = null;
    this.join = null;
    this.pendingJoin = null;
    this.currentRoomId = null;
    this.selfPeerId = null;
    this.sessionId = null;
    this.clockSamples = [];
    this.seen.clear();
    this.buckets.clear();
    this.offlineValue = false;
    this.failingSince = null;
    this.dropStored();
    this.unsubPage?.();
    this.unsubPage = null;
    this.closeChannel();
    if (target === 'idle') {
      this.idleSuspended = true;
      this.closeInfoValue = null;
      this.transition('idle');
      return;
    }
    this.closeInfoValue = { reason, code };
    this.transition('closed');
    this.opts.onNotice?.({ kind: 'closed', info: this.closeInfoValue });
  }

  // ---- page lifecycle -------------------------------------------------------------------------------------------

  private subscribePage(): void {
    if (!this.page || this.unsubPage) return;
    this.unsubPage = this.page.subscribe({
      online: () => {
        if (this.stateValue === 'reconnecting' && this.phase === 'idle') this.reconnectNow();
      },
      offline: () => {
        // paused while offline: a pending backoff timer is cancelled, `online` restarts the attempt
        if (this.stateValue === 'reconnecting' && this.phase === 'idle' && this.backoffTimer !== null) {
          this.cancelBackoff();
        }
      },
      visible: () => {
        if (this.stateValue === 'reconnecting' && this.phase === 'idle' && !this.frozen && this.page?.isOnline() === true) this.reconnectNow();
      },
      hidden: () => undefined,
      pageHide: (persisted) => {
        if (persisted) this.suspendForFreeze();
        else this.close('navigate');
      },
      pageShow: (persisted) => {
        if (persisted) this.wake();
        else if (this.stateValue === 'reconnecting' && this.phase === 'idle' && !this.frozen && this.page?.isOnline() === true) this.reconnectNow();
      },
      freeze: () => {
        this.suspendForFreeze();
      },
      resume: () => {
        this.wake();
      },
    });
  }

  private reconnectNow(): void {
    this.cancelBackoff();
    this.cancelOnlinePoll();
    this.begin();
  }

  /** bfcache / freeze (02 section 4.4): close with 4013 and resume when the page comes back. */
  private suspendForFreeze(): void {
    if (this.stateValue !== 'open' && this.stateValue !== 'reconnecting') return;
    this.frozen = true;
    const socket = this.ws;
    if (socket) this.dropSocket(socket, 4013, 'page_frozen');
    else this.cancelBackoff();
  }

  private wake(): void {
    if (!this.frozen) return;
    this.frozen = false;
    if (this.stateValue === 'reconnecting' && this.phase === 'idle') this.reconnectNow();
  }

  // ---- resume token, duplicate tabs -----------------------------------------------------------------------------

  private readStored(): StoredSession | null {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(SESSION_STORAGE_KEY);
      if (raw === null) return null;
      const v: unknown = JSON.parse(raw);
      if (!isRecord(v)) return null;
      const { t, s, g, ts } = v;
      if (typeof t !== 'string' || t.length < 16 || t.length > 128 || typeof s !== 'string') return null;
      if (typeof g !== 'number' || typeof ts !== 'number') return null;
      return { token: t, sessionId: s, graceMs: g, ts };
    } catch {
      return null;
    }
  }

  private saveStored(s: StoredSession): void {
    this.storageTouchedAt = s.ts;
    try {
      this.storage?.setItem(SESSION_STORAGE_KEY, JSON.stringify({ t: s.token, s: s.sessionId, g: s.graceMs, ts: s.ts }));
    } catch {
      /* storage full or blocked: resume across reloads is simply unavailable */
    }
  }

  /** Keeps the "last frame" time of the stored session fresh (throttled): a reload within the grace can still resume. */
  private touchStored(): void {
    const now = this.clock.now();
    if (!this.storage || now - this.storageTouchedAt < STORAGE_TOUCH_EVERY_MS) return;
    const s = this.readStored();
    if (s) this.saveStored({ ...s, ts: now });
  }

  private dropStored(): void {
    try {
      this.storage?.removeItem(SESSION_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }

  private openChannel(): void {
    if (this.channel || this.opts.createBroadcastChannel === null) return;
    const factory = this.opts.createBroadcastChannel ?? defaultBroadcastChannel();
    if (!factory) return;
    let channel: BroadcastChannelLike;
    try {
      channel = factory(BROADCAST_CHANNEL_NAME);
    } catch {
      return;
    }
    this.channel = channel;
    const stored = this.readStored();
    this.startSessionId = stored?.sessionId ?? null;
    channel.onmessage = (ev) => {
      this.onChannelMessage(ev.data);
    };
    // 02 section 4.7: announce the session we are about to resume; whoever really owns it answers
    if (this.startSessionId !== null) channel.postMessage({ k: 'announce', tab: this.tabId, sid: this.startSessionId });
  }

  private onChannelMessage(data: unknown): void {
    if (!isRecord(data) || typeof data['sid'] !== 'string' || typeof data['tab'] !== 'string') return;
    const sid = data['sid'];
    if (data['k'] === 'announce' && data['tab'] !== this.tabId) {
      // another tab claims a session that is live here: tell it, it must not resume (we keep the session)
      if (this.sessionId === sid && (this.stateValue === 'open' || this.stateValue === 'reconnecting')) {
        this.channel?.postMessage({ k: 'owned', tab: this.tabId, to: data['tab'], sid });
      }
    } else if (data['k'] === 'owned' && data['to'] === this.tabId && sid === this.startSessionId && this.sessionId !== sid) {
      // we hold a copy of a session another tab owns (duplicated tab): discard the token, start a fresh session
      this.freshNext = true;
      this.dropStored();
      this.startSessionId = null;
      this.opts.onNotice?.({ kind: 'duplicate_tab' });
    }
  }

  private closeChannel(): void {
    if (!this.channel) return;
    this.channel.onmessage = null;
    try {
      this.channel.close();
    } catch {
      /* ignore */
    }
    this.channel = null;
  }

  // ---- misc ----------------------------------------------------------------------------------------------------------

  private newId(): string {
    return uuidV7(this.clock.now(), this.randomBytes(10));
  }

  /** True once the client has been open at least once in this lifetime (distinguishes first connect from reconnect). */
  get hasBeenOpen(): boolean {
    return this.everOpened;
  }
}

function safeSessionStorage(): SessionStorageLike | null {
  try {
    return globalThis.sessionStorage;
  } catch {
    return null; // blocked storage (third-party iframe, privacy mode)
  }
}

function defaultBroadcastChannel(): ((name: string) => BroadcastChannelLike) | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  return (name) => {
    const bc = new BroadcastChannel(name);
    const like: BroadcastChannelLike = {
      onmessage: null,
      postMessage: (m) => {
        bc.postMessage(m);
      },
      close: () => {
        bc.close();
      },
    };
    bc.addEventListener('message', (ev: MessageEvent) => like.onmessage?.({ data: ev.data }));
    return like;
  };
}

