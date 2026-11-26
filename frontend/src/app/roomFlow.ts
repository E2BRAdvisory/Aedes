/**
 * Join flow of the room page (02 section 4.1, 01 section 5.9): prejoin -> connect token -> socket -> `session.welcome` ->
 * `room.join` -> `room.joined` -> mesh, with the lobby, denial, kick/ban, closed-room and superseded branches, and the
 * connection-loss / server-shutdown loop around them.
 *
 * Plain TypeScript, no React and no value import from `core/` (the layers forbid it outside `app/services.ts`): the signaling
 * client, the relay-codec installation, the join payload and the teardown of the engines are injected (`FlowPorts`).
 *
 * Two layers, deliberately separate:
 *  - `transition(state, event)` is a pure table (`FLOW_TABLE`, tested row by row): the next state and the effects to run, or
 *    `null` for an event that does not belong to the state (it is ignored and counted, never half-applied);
 *  - `RoomFlow` turns bus events and user commands into `FlowEvent`s and runs the effects. It sends `room.join` ONLY from the
 *    effect of the `connecting -> joining` transition, so a second `start` (double submit, StrictMode, an adopted prejoin)
 *    never produces a second join.
 *
 * What it does NOT do, because `SignalingClient` already does it: the backoff, `session.resume`, the replay of a confirmed
 * room after a fresh session (same parameters, password kept in memory only), the wait of `session.shutdown`
 * (`reconnectAfterMs` is validated to 1000..5000 ms) and `4010` without notice. The flow only follows those states, so the stores
 * (through `bindStores`) and the banner read the same truth, and decides what a terminal close means for the user.
 */
import type { SignalingState, EventBus } from '../core/events/EventBus';
import type { RequestResponse } from '../core/signaling/ack';
import type { CloseInfo, SignalingNotice } from '../core/signaling/SignalingClient';
import type { DenyReason, PeerClient, PeerMedia, RoomJoin, RoomLeaveReason } from '../core/signaling/protocol.gen';
import { moderationStore } from '../store/moderationStore';
import { roomStore, type RoomState } from '../store/roomStore';
import type { JoinParams } from './joinParams';
import { setAutoJoin } from './recentRoom';

// ---------------------------------------------------------------------------------------------------------------
// Pure part: states, events, effects, table
// ---------------------------------------------------------------------------------------------------------------

export type FlowPhase = 'idle' | 'connecting' | 'joining' | 'lobby' | 'joined' | 'reconnecting' | 'denied' | 'ended' | 'left';
export type EndReason = NonNullable<RoomState['endedReason']>;

export const FLOW_PHASES: readonly FlowPhase[] = ['idle', 'connecting', 'joining', 'lobby', 'joined', 'reconnecting', 'denied', 'ended', 'left'];

export interface FlowState {
  readonly phase: FlowPhase;
  /** Where a `reconnecting` flow returns when the session is resumed (`lobby` or `joined`; `joining` = the join was in flight). */
  readonly back: 'joining' | 'lobby' | 'joined' | null;
  /** Why the connection is lost: the network, or an announced server restart. */
  readonly cause: 'network' | 'shutdown' | null;
}

export type FlowEvent =
  /** The page (or the prejoin) wants the room: connect if needed, then join. */
  | { readonly type: 'start' }
  /** "Rejoin" / "use here": a fresh session, then the join with the parameters kept in memory. */
  | { readonly type: 'restart' }
  /** The signaling client reached `open` (`session.welcome`). */
  | { readonly type: 'open' }
  | { readonly type: 'joined' }
  | { readonly type: 'waiting' }
  /** `room.denied` or `lobby.rejected`. */
  | { readonly type: 'denied'; /** What the prejoin shows, when the denial arrived as an event instead of the answer to the request. */ readonly outcome?: FlowJoinOutcome }
  /** The `room.join` request failed without a typed answer (timeout, connection lost, validation). */
  | { readonly type: 'join-failed' }
  | { readonly type: 'lost' }
  | { readonly type: 'shutdown' }
  | { readonly type: 'resumed' }
  /** Kicked, banned, room closed, superseded, or the client closed for good. */
  | { readonly type: 'ended'; readonly reason: EndReason }
  | { readonly type: 'leave' };

export type FlowEventType = FlowEvent['type'];
export const FLOW_EVENT_TYPES: readonly FlowEventType[] = ['start', 'restart', 'open', 'joined', 'waiting', 'denied', 'join-failed', 'lost', 'shutdown', 'resumed', 'ended', 'leave'];

/** How long a join refused as "disconnected" waits, after the session was resumed, for the answer the server may still send. */
export const JOIN_ANSWER_WAIT_MS = 10_000;
/** How long the exit waits for `room.leave` to be written (and answered) before it closes the socket anyway. */
export const LEAVE_FLUSH_MS = 1_000;

export type FlowEffect = 'connect' | 'restart-session' | 'join' | 'leave-room' | 'end' | 'teardown';

export interface Transition {
  readonly next: FlowState;
  readonly effects: readonly FlowEffect[];
}

const state = (phase: FlowPhase, back: FlowState['back'] = null, cause: FlowState['cause'] = null): FlowState => ({ phase, back, cause });
const go = (next: FlowState, ...effects: FlowEffect[]): Transition => ({ next, effects });

type Row = { [K in FlowEventType]?: (s: FlowState, e: Extract<FlowEvent, { type: K }>) => Transition };

/** Phase to return to when the connection is lost in `s`. */
const lostFrom = (s: FlowState, cause: 'network' | 'shutdown'): Transition => {
  const back = s.phase === 'reconnecting' ? s.back : s.phase === 'lobby' ? 'lobby' : s.phase === 'joining' ? 'joining' : 'joined';
  // a shutdown announced during a network loss turns the cause into "shutdown", never back
  const keep = s.phase === 'reconnecting' && s.cause === 'shutdown' ? 'shutdown' : cause;
  return go(state('reconnecting', back, keep));
};

const ended = (): Transition => go(state('ended'), 'end');
const leave = (): Transition => go(state('left'), 'leave-room', 'teardown');
const stay = (s: FlowState): Transition => go(s);

/**
 * The table. A missing cell is an illegal transition. Every row is covered by `roomFlow.test.ts`, which also asserts that
 * no cell outside this table changes anything.
 */
export const FLOW_TABLE: Readonly<Record<FlowPhase, Row>> = {
  idle: {
    start: () => go(state('connecting'), 'connect'),
    restart: () => go(state('connecting'), 'restart-session'),
    open: stay, // the client was connected ahead of the join (prejoin) or reconnected on its own
    lost: stay,
    leave: () => go(state('left'), 'teardown'),
  },
  connecting: {
    start: stay,
    open: () => go(state('joining'), 'join'),
    lost: stay,
    denied: () => go(state('denied'), 'end'),
    ended,
    leave,
  },
  joining: {
    start: stay,
    open: stay, // reconnected while the join is in flight: the answer comes after the resume
    resumed: stay,
    joined: () => go(state('joined')),
    waiting: () => go(state('lobby')),
    denied: () => go(state('denied')),
    'join-failed': () => go(state('idle')),
    lost: stay,
    shutdown: stay,
    ended,
    leave,
  },
  lobby: {
    start: stay,
    waiting: stay,
    joined: () => go(state('joined')),
    denied: () => go(state('denied')),
    lost: (s) => lostFrom(s, 'network'),
    shutdown: (s) => lostFrom(s, 'shutdown'),
    ended,
    leave,
  },
  joined: {
    start: stay,
    joined: stay, // a breakout hop or a resume push: the snapshot replaced the old one, nothing else changes
    lost: (s) => lostFrom(s, 'network'),
    shutdown: (s) => lostFrom(s, 'shutdown'),
    ended,
    leave,
  },
  reconnecting: {
    start: stay,
    lost: (s) => lostFrom(s, 'network'),
    shutdown: (s) => lostFrom(s, 'shutdown'),
    resumed: (s) => go(state(s.back === 'lobby' ? 'lobby' : s.back === 'joining' ? 'joining' : 'joined')),
    joined: () => go(state('joined')),
    waiting: () => go(state('lobby')),
    denied: () => go(state('denied')),
    'join-failed': () => go(state('idle')),
    ended,
    leave,
  },
  denied: {
    start: () => go(state('connecting'), 'connect'),
    restart: () => go(state('connecting'), 'restart-session'),
    open: stay, // the connection is up and may flap while the user types a password
    lost: stay,
    leave,
  },
  ended: {
    start: () => go(state('connecting'), 'connect'),
    restart: () => go(state('connecting'), 'restart-session'),
    leave: () => go(state('left'), 'leave-room', 'teardown'),
  },
  left: {},
};

/** The next state and effects for `event` in `from`, or `null` when the event does not belong to that state. */
export function transition(from: FlowState, event: FlowEvent): Transition | null {
  const row = FLOW_TABLE[from.phase] as Record<string, ((s: FlowState, e: FlowEvent) => Transition) | undefined>;
  const cell = row[event.type];
  return cell === undefined ? null : cell(from, event);
}

export const INITIAL_FLOW_STATE: FlowState = state('idle');

/** `roomStore.connection` that goes with a phase (the stores stay the single source for the components). */
export function connectionOf(phase: FlowPhase): RoomState['connection'] {
  switch (phase) {
    case 'idle':
    case 'left':
      return 'idle';
    case 'connecting':
    case 'joining':
      return 'connecting';
    case 'lobby':
      return 'lobby';
    case 'joined':
      return 'joined';
    case 'reconnecting':
      return 'resuming';
    case 'denied':
      return 'denied';
    case 'ended':
      return 'ended';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers: join payload, outcomes
// ---------------------------------------------------------------------------------------------------------------

/** Result of one join attempt, as the prejoin consumes it (`PrejoinJoinOutcome` of `app/services.ts` has the same shape). */
export type FlowJoinOutcome =
  | { kind: 'accepted' }
  | { kind: 'denied'; reason: DenyReason; detail?: string; retryAfterMs?: number; loginUrl?: string }
  | { kind: 'name_taken' }
  | { kind: 'avatar_rejected' }
  | { kind: 'error'; code: string };

/** The facts of the local media that `room.join.media` reports. */
export interface MediaFacts {
  hasAudio: boolean;
  hasVideo: boolean;
  micOn: boolean;
  camOn: boolean;
  screenOn: boolean;
  /** Privacy blur and recording are not part of the join: they start off. */
}

/**
 * `room.join.media`: the join parameters of the prejoin (`audio`/`video`, already "wanted AND available") win over the live
 * state; with neither, the state of the local media decides. `hand`, `rec` and `privacy` always start off.
 */
export function peerMediaFor(request: Pick<JoinParams, 'audio' | 'video'>, facts: MediaFacts): PeerMedia {
  return {
    hasAudio: facts.hasAudio,
    hasVideo: facts.hasVideo,
    audio: request.audio ?? facts.micOn,
    video: request.video ?? facts.camOn,
    screen: facts.screenOn,
    hand: false,
    rec: false,
    privacy: false,
  };
}

export interface JoinEnv {
  /** Install id of this browser (`localStorage`); never relayed to the other peers. */
  clientUuid: string;
  client: PeerClient;
  media: PeerMedia;
  /** Name used when the request has none (a room entered without the prejoin). */
  fallbackName: string;
}

/**
 * `room.join` payload. `password` is only set when the user typed one in this tab (it lives in the signaling client's memory
 * for the replay after a fresh session, nowhere else). `notify` is left out when the link did not carry it, so the server
 * policy applies (absent = on). The `#clavis` key is not a parameter of the join and never will be.
 */
export function buildRoomJoin(request: JoinParams, password: string | undefined, env: JoinEnv): RoomJoin {
  const payload: RoomJoin = {
    displayName: request.name ?? env.fallbackName,
    clientUuid: env.clientUuid,
    media: env.media,
    client: env.client,
  };
  if (request.avatar !== undefined) payload.avatar = request.avatar;
  if (password !== undefined && password !== '') payload.password = password;
  if (request.durationSec !== undefined) payload.durationSec = request.durationSec;
  if (request.notify !== undefined) payload.notify = request.notify;
  return payload;
}

interface RequestErrorLike {
  code: string;
  detail?: { field?: string } | undefined;
}
const codeOf = (error: unknown): string | undefined => (isRequestError(error) ? error.code : undefined);
const isRequestError = (error: unknown): error is RequestErrorLike => typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string';

function outcomeOfDenied(p: { reason: DenyReason; detail?: string | undefined; retryAfterMs?: number | undefined; loginUrl?: string | undefined }): FlowJoinOutcome {
  const out: Extract<FlowJoinOutcome, { kind: 'denied' }> = { kind: 'denied', reason: p.reason };
  if (p.detail !== undefined) out.detail = p.detail;
  if (p.retryAfterMs !== undefined) out.retryAfterMs = p.retryAfterMs;
  if (p.loginUrl !== undefined) out.loginUrl = p.loginUrl;
  return out;
}

/** Translates the typed answer of `room.join` (02 section 5.3) to what the prejoin shows. */
export function outcomeOfResponse(response: RequestResponse<'room.join'>): FlowJoinOutcome {
  if (response.kind === 'typed') {
    const message = response.message;
    if (message.type === 'room.joined' || message.type === 'lobby.waiting') return { kind: 'accepted' };
    if (message.type === 'room.denied') {
      return outcomeOfDenied(message.payload);
    }
  }
  return { kind: 'error', code: 'unknown' };
}

/** Translates a failed `room.join` request (error ack, timeout, connection lost). Never carries the text of the error. */
export function outcomeOfError(error: unknown): FlowJoinOutcome {
  if (!isRequestError(error)) return { kind: 'error', code: 'unknown' };
  if (error.code === 'room.name_taken') return { kind: 'name_taken' };
  if (error.detail?.field?.startsWith('/payload/avatar') === true) return { kind: 'avatar_rejected' };
  return { kind: 'error', code: error.code };
}

/** What a terminal close of the signaling client means for the room page. */
export function endEventOf(info: CloseInfo | null, current: RoomState['connection'], endedReason: RoomState['endedReason']): FlowEvent {
  switch (info?.reason) {
    case undefined:
    case 'user':
    case 'navigate':
      return { type: 'leave' };
    case 'kicked':
      return { type: 'ended', reason: current === 'ended' && endedReason !== null ? endedReason : 'kick' };
    case 'banned':
      return { type: 'ended', reason: current === 'ended' && endedReason !== null ? endedReason : 'ban' };
    case 'room_closed':
      return { type: 'ended', reason: 'room_closed' };
    case 'superseded':
      return { type: 'ended', reason: 'superseded' };
    case 'auth_failed':
      return { type: 'denied' };
    case 'server_closed':
    case 'unsupported_version':
    case 'mint_rejected':
      return { type: 'ended', reason: 'shutdown' };
  }
}

/** Ends after which the local media is released at once: the user cannot rejoin from the screen they get. */
export function releasesMedia(reason: EndReason): boolean {
  return reason === 'kick' || reason === 'ban' || reason === 'eject_all' || reason === 'duplicate';
}

// ---------------------------------------------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------------------------------------------

/** The part of `SignalingClient` the flow drives. */
export interface FlowClient {
  readonly state: SignalingState;
  readonly closeInfo: CloseInfo | null;
  connect(): void;
  restart(): void;
  leave(reason?: RoomLeaveReason): Promise<void>;
  request(type: 'room.join', payload: RoomJoin, options: { roomId: string }): Promise<RequestResponse<'room.join'>>;
}

export interface FlowPorts {
  bus: Pick<EventBus, 'on'>;
  client: FlowClient;
  /** Before every connect: installs the `#clavis` relay codec on the client (the codec must exist before `connect()`). */
  prepare(): void;
  /** `room.join` payload for the request (media facts and install id come from the wiring). */
  buildJoin(request: JoinParams, password: string | undefined): RoomJoin;
  /** Runs before `room.leave` when the user leaves (the recording is finalised here). Never rejects. */
  beforeLeave(): Promise<void>;
  /** The session ended for the local user (kick, ban, closed room, shutdown...): release what must not outlive it. */
  onEnded(reason: EndReason): void;
  /** Releases every engine, listener, timer and track of the visit. Idempotent; the flow waits for it. */
  teardown(): void | Promise<void>;
  /** Close 4003 (stale bundle): tell the user. Nothing reloads by itself. */
  onReloadNeeded?(): void;
  /** The user asked to rejoin after 4003: reload the page. */
  reload?(): void;
  /** Timers (a join that is not answered after a resume). Default: the global ones. */
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** Console-level diagnostics of an ignored event (no payload, no secret). */
  log?(message: string): void;
}

interface Waiter {
  resolve(outcome: FlowJoinOutcome): void;
  promise: Promise<FlowJoinOutcome>;
}

/**
 * One visit to a room. `join()` is what the prejoin calls; `adopt()` is what the room page calls. Both are idempotent while
 * a join is in flight or done, for the same room.
 */
export class RoomFlow {
  private current: FlowState = INITIAL_FLOW_STATE;
  private request: JoinParams | null = null;
  /** The password typed in this tab. Only in memory, only until the visit ends; never in a store, a log or storage. */
  private password: string | undefined;
  private waiter: Waiter | null = null;
  private joinSeq = 0;
  private ignoredCount = 0;
  private offs: (() => void)[] = [];
  private exitPromise: Promise<void> | null = null;
  private reloadRequired = false;
  /** The request of the join in flight was refused as "disconnected" while the client reconnects: the answer may still come after the resume. */
  private awaitingReplay = false;
  private joinTimer: unknown = null;
  private disposed = false;

  constructor(private readonly ports: FlowPorts) {
    const bus = ports.bus;
    this.offs.push(
      bus.on('signaling.state', ({ state: s }) => {
        // the bus is shared by consecutive visits: the state change of ANOTHER client (the visit that is still leaving) is not ours
        if (this.ports.client.state !== s) return;
        if (s === 'open') this.dispatch({ type: 'open' });
        else if (s === 'reconnecting') this.dispatch({ type: 'lost' });
        else if (s === 'closed') this.onClosed();
      }),
      bus.on('session.welcome', ({ payload }) => {
        if (payload.resumed) {
          this.dispatch({ type: 'resumed' });
          if (this.awaitingReplay) this.armJoinTimer(); // the server may never have seen the join: do not wait for ever
        } else if (this.awaitingReplay) {
          // a fresh session replays no join that was already refused as disconnected: it is lost, the user decides
          this.awaitingReplay = false;
          this.dispatch({ type: 'join-failed' });
          this.settle({ kind: 'error', code: 'client.disconnected' });
        }
      }),
      bus.on('room.joined', () => {
        this.dispatch({ type: 'joined' });
      }),
      bus.on('lobby.waiting', () => {
        this.dispatch({ type: 'waiting' });
      }),
      bus.on('room.denied', ({ payload }) => {
        this.dispatch({ type: 'denied', outcome: outcomeOfDenied(payload) });
      }),
      bus.on('lobby.rejected', () => {
        this.dispatch({ type: 'denied' });
      }),
      bus.on('session.shutdown', () => {
        this.dispatch({ type: 'shutdown' });
      }),
      bus.on('session.kicked', ({ payload }) => {
        this.dispatch({ type: 'ended', reason: payload.kind });
      }),
    );
  }

  get phase(): FlowPhase {
    return this.current.phase;
  }
  get snapshot(): FlowState {
    return this.current;
  }
  /** Events that did not belong to the state they arrived in. */
  get ignored(): number {
    return this.ignoredCount;
  }
  get roomId(): string | null {
    return this.request?.roomId ?? null;
  }

  /**
   * The prejoin's join. Resolves with what the prejoin shows. A join already in flight for the same room is joined (one
   * `room.join` on the wire, both callers get the one answer); a room already joined resolves `accepted` at once.
   */
  join(request: JoinParams, password: string | undefined, signal?: AbortSignal): Promise<FlowJoinOutcome> {
    if (this.disposed) return Promise.resolve({ kind: 'error', code: 'client.disconnected' });
    const phase = this.current.phase;
    // one flow = one room (the wiring builds a new one for another room): a different room is refused, never mixed in
    if (this.request !== null && this.request.roomId !== request.roomId) return Promise.resolve({ kind: 'error', code: 'room.mismatch' });
    if (phase === 'joined' || phase === 'lobby') return Promise.resolve({ kind: 'accepted' });
    if ((phase === 'joining' || phase === 'connecting' || phase === 'reconnecting') && this.waiter !== null) return this.waiter.promise;
    this.request = stripSecrets(request);
    this.password = password;
    const waiter = this.newWaiter();
    const aborted = (): void => {
      if (this.waiter !== waiter) return;
      // the page was left while the join was in flight: nobody will adopt the answer, so the room is left again
      this.waiter = null;
      waiter.resolve({ kind: 'error', code: 'client.disconnected' });
      void this.leave();
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        aborted();
        return waiter.promise;
      }
      signal.addEventListener('abort', aborted, { once: true });
      void waiter.promise.finally(() => {
        signal.removeEventListener('abort', aborted);
      });
    }
    this.dispatch({ type: 'start' });
    return waiter.promise;
  }

  /**
   * The room page takes over a visit: the join of the prejoin is kept (no second `room.join`); without one, the join runs
   * now with the parameters of the request. A request for ANOTHER room than the one in progress starts a new join.
   */
  adopt(request: JoinParams): void {
    if (this.disposed) return;
    const phase = this.current.phase;
    if (this.request?.roomId === request.roomId && (phase === 'joined' || phase === 'lobby' || phase === 'joining' || phase === 'connecting' || phase === 'reconnecting')) return;
    void this.join(request, this.password);
  }

  /** "Rejoin" / "use here": a fresh session and the join with the kept parameters. */
  restart(): void {
    if (this.disposed || this.request === null) return;
    if (this.reloadRequired) {
      this.ports.reload?.();
      return;
    }
    this.newWaiter();
    this.dispatch({ type: 'restart' });
  }

  /** Leaves for good: recording finalised, `room.leave`, close 1000, everything released. Idempotent; resolves once released. */
  leave(): Promise<void> {
    this.exitPromise ??= (async () => {
      this.dispatch({ type: 'leave' });
      // the effects of the transition ran synchronously up to their first await; wait for them
      await this.exiting;
    })();
    return this.exitPromise;
  }

  /** Notices of the signaling client that are not bus events (`SignalingClientOptions.onNotice`). */
  onNotice(notice: SignalingNotice): void {
    switch (notice.kind) {
      case 'reload_required':
        this.reloadRequired = true; // [02] 1.8: "please reload"; the reload is the user's action (restart), never automatic
        this.ports.onReloadNeeded?.();
        return;
      case 'auth_required':
        // the login page returns to this room: only its id is kept (recentRoom), never a parameter or a token
        if (this.request !== null) setAutoJoin(this.request.roomId);
        moderationStore.getState().setEnd({ loginUrl: '/login' });
        return;
      case 'closed':
      case 'offline':
      case 'duplicate_tab':
      case 'idle_timeout':
        return;
    }
  }

  /** Releases the bus listeners. Called by the owner after the visit; safe to call twice. */
  dispose(): void {
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    this.waiter?.resolve({ kind: 'error', code: 'client.disconnected' });
    this.waiter = null;
    this.password = undefined;
  }

  // ---- internals ---------------------------------------------------------------------------------------------------

  private exiting: Promise<void> = Promise.resolve();

  private newWaiter(): Waiter {
    this.waiter?.resolve({ kind: 'error', code: 'client.disconnected' });
    let resolve!: (outcome: FlowJoinOutcome) => void;
    const promise = new Promise<FlowJoinOutcome>((r) => {
      resolve = r;
    });
    const waiter: Waiter = { resolve, promise };
    this.waiter = waiter;
    return waiter;
  }

  private settle(outcome: FlowJoinOutcome): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.resolve(outcome);
  }

  private onClosed(): void {
    // already over (kick, denial, leave): the close that follows the frame is the same fact, not a new one
    const phase = this.current.phase;
    if (phase === 'left' || phase === 'ended' || phase === 'denied') return;
    const info = this.ports.client.closeInfo;
    const store = roomStore.getState();
    const event = endEventOf(info, store.connection, store.endedReason);
    // `closed` for a join that was never answered: the waiter hears about it through the transition below
    this.dispatch(event);
  }

  private dispatch(event: FlowEvent): void {
    if (this.disposed && event.type !== 'leave') return;
    const from = this.current;
    const t = transition(from, event);
    if (t === null) {
      this.ignoredCount++;
      this.ports.log?.(`room flow: ${event.type} ignored in ${from.phase}`);
      return;
    }
    this.current = t.next;
    this.syncStore(from, t.next, event);
    for (const effect of t.effects) this.run(effect, event);
    this.afterTransition(from, t.next, event);
  }

  /** A join that was kept waiting across a connection loss is answered by an event, not by its (already refused) request. */
  private afterTransition(from: FlowState, next: FlowState, event: FlowEvent): void {
    if (next.phase !== 'joining') this.clearJoinTimer();
    if (!this.awaitingReplay || from.phase !== 'joining') return;
    if (next.phase === 'joined' || next.phase === 'lobby') {
      this.awaitingReplay = false;
      this.settle({ kind: 'accepted' });
    } else if (next.phase === 'denied' && event.type === 'denied') {
      this.awaitingReplay = false;
      this.settle(event.outcome ?? { kind: 'error', code: 'unknown' });
    } else if (next.phase === 'idle' || next.phase === 'ended' || next.phase === 'left') {
      this.awaitingReplay = false;
    }
  }

  private armJoinTimer(): void {
    this.clearJoinTimer();
    const timers = this.ports.timers ?? { setTimeout: (fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms), clearTimeout: (h: unknown): void => { globalThis.clearTimeout(h as ReturnType<typeof setTimeout>); } };
    this.joinTimer = timers.setTimeout(() => {
      this.joinTimer = null;
      if (this.current.phase !== 'joining' || !this.awaitingReplay) return;
      this.awaitingReplay = false;
      this.dispatch({ type: 'join-failed' });
      this.settle({ kind: 'error', code: 'client.timeout' });
      // The join is declared failed, so an answer that still comes must not open a room nobody sees: the client forgets the pending
      // join and, when the frame arrives, refuses it with `room.leave` (the server keeps no ghost member); the next click joins afresh.
      void this.ports.client.leave('user').catch(() => undefined);
    }, JOIN_ANSWER_WAIT_MS);
  }

  private clearJoinTimer(): void {
    if (this.joinTimer === null) return;
    const timers = this.ports.timers ?? { clearTimeout: (h: unknown): void => { globalThis.clearTimeout(h as ReturnType<typeof setTimeout>); } };
    timers.clearTimeout(this.joinTimer);
    this.joinTimer = null;
  }

  private syncStore(from: FlowState, next: FlowState, event: FlowEvent): void {
    const store = roomStore.getState();
    if (next.phase === 'connecting' || (next.phase === 'joining' && from.phase !== 'joining')) {
      if (store.connection !== 'connecting') store.setConnection('connecting');
    }
    if (event.type === 'ended' && next.phase === 'ended' && !(store.connection === 'ended' && store.endedReason === event.reason)) {
      // the close handler of the bindings says `shutdown` for any close; the real reason wins
      store.setEnded(event.reason);
    }
    if (event.type === 'denied' && next.phase === 'denied' && from.phase === 'connecting' && store.connection !== 'denied') {
      store.setDenied('unauthorized');
    }
  }

  private run(effect: FlowEffect, event: FlowEvent): void {
    switch (effect) {
      case 'connect':
      case 'restart-session': {
        this.ports.prepare();
        if (effect === 'restart-session') this.ports.client.restart();
        else this.ports.client.connect();
        if (this.ports.client.state === 'open') queueMicrotask(() => { this.dispatch({ type: 'open' }); });
        return;
      }
      case 'join':
        // NOT inside the `open` event: the client is still finishing its welcome (it clears a pending join at the end of it), so the
        // request goes out on the next microtask, once per transition into `joining`
        queueMicrotask(() => {
          if (this.current.phase === 'joining' && !this.disposed) this.runJoin();
        });
        return;
      case 'end':
        if (event.type === 'ended') {
          this.ports.onEnded(event.reason);
          this.settle({ kind: 'error', code: 'client.disconnected' });
        } else {
          // the client gave up for lack of a session (`auth_failed`): the prejoin sends the user to the login
          this.settle({ kind: 'denied', reason: 'unauthorized', loginUrl: '/login' });
        }
        return;
      case 'leave-room':
        this.exiting = this.runLeave();
        return;
      case 'teardown':
        this.exiting = this.exiting
          .then(() => this.ports.teardown())
          .catch(() => undefined)
          .then(() => {
            this.dispose();
          });
        return;
    }
  }

  private runLeave(): Promise<void> {
    this.settle({ kind: 'error', code: 'client.disconnected' });
    // `room.leave` is written and NOT awaited: the exit must not hang on an ack from a server that may be gone (the client closes the
    // socket with 1000 right after, the server ends the session without grace)
    return this.ports.beforeLeave().then(
      () => this.flushLeave(),
      () => undefined,
    );
  }

  /**
   * `room.leave` is written and answered (a sealed relay codec writes asynchronously, so a close right away would overtake it), but
   * the exit waits at most `LEAVE_FLUSH_MS`: a server that is gone must not hold the teardown.
   */
  private flushLeave(): Promise<void> {
    const timers = this.ports.timers ?? { setTimeout: (fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms), clearTimeout: (h: unknown): void => { globalThis.clearTimeout(h as ReturnType<typeof setTimeout>); } };
    let handle: unknown = null;
    const cap = new Promise<void>((resolve) => {
      handle = timers.setTimeout(resolve, LEAVE_FLUSH_MS);
    });
    const sent = this.ports.client.leave('user').then(() => undefined, () => undefined);
    return Promise.race([sent, cap]).then(() => {
      timers.clearTimeout(handle);
    });
  }

  private runJoin(): void {
    const request = this.request;
    if (request === null) return;
    const seq = ++this.joinSeq;
    let promise: Promise<RequestResponse<'room.join'>>;
    try {
      promise = this.ports.client.request('room.join', this.ports.buildJoin(request, this.password), { roomId: request.roomId });
    } catch {
      this.dispatch({ type: 'join-failed' });
      this.settle({ kind: 'error', code: 'unknown' });
      return;
    }
    promise.then(
      (response) => {
        if (seq !== this.joinSeq) return;
        this.settle(outcomeOfResponse(response));
      },
      (error: unknown) => {
        if (seq !== this.joinSeq) return;
        if (codeOf(error) === 'client.disconnected' && this.current.phase === 'joining' && this.ports.client.state === 'reconnecting') {
          // the connection dropped with the join on the wire: it is NOT an outcome. The server may have processed it; after the resume it
          // answers (`room.joined` / `lobby.waiting` / `room.denied`) and that answer settles the prejoin. No second `room.join` meanwhile.
          this.awaitingReplay = true;
          return;
        }
        // the client re-sends nothing for a join that failed: back to idle, the caller decides (the prejoin shows the reason)
        if (this.current.phase === 'joining' || this.current.phase === 'reconnecting') this.dispatch({ type: 'join-failed' });
        this.settle(outcomeOfError(error));
      },
    );
  }
}

/** The request as the flow keeps it: no token (it stays in `joinToken.ts`, bound to the room). */
function stripSecrets(request: JoinParams): JoinParams {
  const rest = { ...request };
  delete rest.token;
  return rest;
}
