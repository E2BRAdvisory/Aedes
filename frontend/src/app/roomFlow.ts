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
import { BreakoutTicketMaxLen, type BreakoutMoveOrder, type BreakoutMoveReason, type DenyReason, type PeerClient, type PeerMedia, type RoomJoin, type RoomLeaveReason } from '../core/signaling/protocol.gen';
import { breakoutStore } from '../store/breakoutStore';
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
    waiting: () => go(state('lobby')), // a move whose ticket no longer works lands in the lobby of the main room (P5-T11)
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
// Breakout migration: tickets and the pure rules (P5-T11)
// ---------------------------------------------------------------------------------------------------------------

/** `sessionStorage['aedes.bo.<mainRoomId>']`: the latest ticket of this tab for the family of a main room (02 section 5.16). */
export const BREAKOUT_TICKET_KEY_PREFIX = 'aedes.bo.';
/** A move that was in doubt (the connection dropped with the join on the wire) is given up after this long without any answer. */
export const MOVE_ANSWER_WAIT_MS = 60_000;

/** The ticket of the room the tab is in or is going to. A bearer secret of its holder: only storage and the join payload see it. */
export interface StoredTicket {
  roomId: string;
  ticket: string;
  /** Server time, ms. */
  expiresAt: number;
}

export interface TicketStorage {
  get(mainRoomId: string): StoredTicket | null;
  set(mainRoomId: string, ticket: StoredTicket): void;
  clear(mainRoomId: string): void;
}

/** What the ticket storage needs of `sessionStorage` (`SessionStorageLike` of the signaling client has the same three methods). */
export interface TicketBacking {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `roomId` is the main room itself or one of its sub-rooms (`<main>~b<n>-<12 hex>`, n in 1..20): never a room of another family. */
export function isFamilyRoomId(mainRoomId: string, roomId: string): boolean {
  if (roomId === mainRoomId) return true;
  return roomId.startsWith(`${mainRoomId}~b`) && /^~b([1-9]|1[0-9]|20)-[0-9a-f]{12}$/.test(roomId.slice(mainRoomId.length));
}

function parseStored(main: string, raw: string | null): StoredTicket | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { roomId, ticket, expiresAt } = value as Record<string, unknown>;
  if (typeof roomId !== 'string' || !isFamilyRoomId(main, roomId)) return null;
  if (typeof ticket !== 'string' || ticket === '' || ticket.length > BreakoutTicketMaxLen) return null;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt < 0) return null;
  return { roomId, ticket, expiresAt };
}

/** Ticket storage over a `sessionStorage`-like (`null` = blocked storage: no ticket survives a reload, nothing else changes). Never throws. */
export function createTicketStorage(backing: TicketBacking | null): TicketStorage {
  const key = (main: string): string => `${BREAKOUT_TICKET_KEY_PREFIX}${main}`;
  return {
    get: (main) => {
      try {
        return backing === null ? null : parseStored(main, backing.getItem(key(main)));
      } catch {
        return null;
      }
    },
    set: (main, ticket) => {
      try {
        backing?.setItem(key(main), JSON.stringify({ roomId: ticket.roomId, ticket: ticket.ticket, expiresAt: ticket.expiresAt }));
      } catch {
        /* storage full or blocked: a reload simply cannot return to the sub-room */
      }
    },
    clear: (main) => {
      try {
        backing?.removeItem(key(main));
      } catch {
        /* ignore */
      }
    },
  };
}

/** A denial of a join because of its ticket: it is never an end screen, the join is repeated without the ticket. */
export const isTicketDenial = (p: { reason: DenyReason; detail?: string | undefined }): boolean => p.reason === 'unauthorized' && p.detail === 'breakout_ticket';

/** What the user is told about a move (the wiring turns it into a toast and an announcement). */
export type MoveNotice =
  | { kind: 'moved'; roomName: string | null; isMain: boolean; reason: BreakoutMoveReason | null }
  /** The ticket no longer worked: the user is in the main room instead. */
  | { kind: 'returned_to_main' }
  | { kind: 'refused'; roomName: string | null; reason: DenyReason | null; code: string | null }
  | { kind: 'transfers_aborted'; count: number };

export interface TransferSnapshot {
  readonly running: readonly string[];
  readonly finished: readonly string[];
}

/** The seams of the migration. Without them the flow ignores every `breakout.*` frame of the migration (the prejoin builds none). */
export interface BreakoutPorts {
  tickets: TicketStorage;
  /** The ids of the file transfers when a move starts: the ones still running, and the finished ones (their files are held until forgotten). */
  snapshotTransfers(): TransferSnapshot;
  /** The move is over (the user is in the new room): cancels the transfers that were running, forgets every one of the snapshot. */
  dropTransfers(snapshot: TransferSnapshot): void;
  /** The move ended in the lobby of the main room: nothing of the old room may stay (its connections, its document, its room state). */
  releaseRoom(): void;
  /** Name of the local user now: a rename made in the room is not lost by the move (the join request still carries the old one). */
  selfName(): string | undefined;
  notify(notice: MoveNotice): void;
  /** Local time (ms) of a server time: the tickets expire in server time. */
  toLocalTime(serverMs: number): number;
  now(): number;
}

/** A move to do: what `breakout.move` said, or what a stored ticket says. */
export interface MoveTarget {
  roomId: string;
  /** `null` when only a ticket is known. */
  roomName: string | null;
  isMain: boolean;
  reason: BreakoutMoveReason | null;
  ticket: string;
  expiresAt: number;
}

export const targetOfOrder = (order: BreakoutMoveOrder, mainRoomId: string): MoveTarget => ({
  roomId: order.roomId,
  roomName: order.roomName,
  isMain: order.roomId === mainRoomId,
  reason: order.reason,
  ticket: order.ticket,
  expiresAt: order.expiresAt,
});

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
  /**
   * The join of a "Use here" / "Join again" (`restart()`) was refused for a reason the user can fix or retry: the name is taken by another
   * session (the one that superseded this tab still holds it), or the request failed (a refused avatar is reported as `error`). There is no prejoin in that path, so without this the
   * tab would sit on "Connecting..." for good. The owner takes the user back to the prejoin. Not called for a denial (the end screen
   * says it), nor when the wait was replaced or the flow left.
   */
  onRestartRefused?(outcome: Extract<FlowJoinOutcome, { kind: 'name_taken' } | { kind: 'error' }>): void;
  /** Close 4003 (stale bundle): tell the user. Nothing reloads by itself. */
  onReloadNeeded?(): void;
  /** The user asked to rejoin after 4003: reload the page. */
  reload?(): void;
  /** P5-T11: the breakout migration (tickets, the move, the fallback to the main room). Absent: a \`breakout.move\` is ignored. */
  breakout?: BreakoutPorts;
  /** Timers (a join that is not answered after a resume). Default: the global ones. */
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** Console-level diagnostics of an ignored event (no payload, no secret). */
  log?(message: string): void;
}

/** A move in progress (P5-T11). `viaTicket` false = the fallback join of the main room. */
interface Hop {
  seq: number;
  target: MoveTarget;
  viaTicket: boolean;
  /** The connection dropped with the join on the wire. */
  doubt: boolean;
  /** The file transfers when the move started: cancelled only once the move has succeeded. */
  transfers: TransferSnapshot;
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
  // ---- breakout migration (P5-T11)
  private hop: Hop | null = null;
  private hopSeq = 0;
  private hopTimer: unknown = null;
  /** The latest order not carried out yet (it arrived during a move, a reconnection, the lobby...). */
  private wanted: MoveTarget | null = null;
  /** The room the server last confirmed to this tab (a `room.joined`): the main room or one of its sub-rooms. */
  private inRoom: string | null = null;
  /** A join was repeated without its ticket: the next `room.joined` tells the user. */
  private fellBack = false;
  /** The ticket of the last join this flow sent, and the one of the join the server last confirmed (what a replay of the session carries). */
  private sentTicket: string | null = null;
  private confirmedTicket: string | null = null;

  constructor(private readonly ports: FlowPorts) {
    const bus = ports.bus;
    this.offs.push(
      bus.on('signaling.state', ({ state: s }) => {
        // the bus is shared by consecutive visits: the state change of ANOTHER client (the visit that is still leaving) is not ours
        if (this.ports.client.state !== s) return;
        if (s === 'open') {
          this.dispatch({ type: 'open' });
          this.maybeHop(); // P5-T11: the client announces \`open\` AFTER the welcome that ended the flow's wait: an order kept meanwhile goes now
        } else if (s === 'reconnecting') this.dispatch({ type: 'lost' });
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
      bus.on('room.joined', ({ payload }) => {
        this.dispatch({ type: 'joined' });
        this.afterJoined(payload.roomId); // P5-T11
      }),
      bus.on('lobby.waiting', () => {
        this.dispatch({ type: 'waiting' });
      }),
      bus.on('room.denied', ({ payload }) => {
        // P5-T11: a ticket that no longer works is never an end screen; a move that was refused is told by its own request
        if (isTicketDenial(payload) && this.onTicketDenied()) return;
        if (this.hop !== null) return;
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
    if (ports.breakout !== undefined) {
      this.offs.push(
        bus.on('breakout.move', ({ payload }) => {
          this.onMoveOrder(payload);
        }),
        bus.on('breakout.ticket', ({ payload }) => {
          this.onTicketPush(payload);
        }),
      );
    }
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
    const waiter = this.newWaiter();
    void waiter.promise.then((answer) => {
      // the prejoin has the avatar to drop and retry; here nobody does: a refused avatar is a failed request like any other, or the tab would sit on "Connecting..."
      const outcome: FlowJoinOutcome = answer.kind === 'avatar_rejected' ? { kind: 'error', code: 'protocol.invalid_payload' } : answer;
      // `client.disconnected` is how a replaced, abandoned or left wait ends: not a refusal
      if (outcome.kind === 'name_taken' || (outcome.kind === 'error' && outcome.code !== 'client.disconnected')) this.ports.onRestartRefused?.(outcome);
    });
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
    this.endHop();
    this.wanted = null;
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
    if (event.type === 'resumed' && next.phase === 'joined') this.maybeHop(); // P5-T11: an order that came while the connection was down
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
        this.forgetTickets(); // P5-T11: whatever the end, the next visit starts from the main room
        if (event.type === 'ended') {
          this.ports.onEnded(event.reason);
          this.settle({ kind: 'error', code: 'client.disconnected' });
        } else {
          // the client gave up for lack of a session (`auth_failed`): the prejoin sends the user to the login
          this.settle({ kind: 'denied', reason: 'unauthorized', loginUrl: '/login' });
        }
        return;
      case 'leave-room':
        this.forgetTickets(); // P5-T11: leaving is a choice: the next visit starts from the main room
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
      // P5-T11: a tab that was in a breakout room (a reload, a connection that could not be resumed) goes back to it with its ticket
      const ticket = this.liveTicket(request.roomId);
      const payload = this.ports.buildJoin(request, ticket === null ? this.password : undefined);
      if (ticket !== null) payload.breakoutTicket = ticket.ticket;
      this.sentTicket = ticket === null ? null : ticket.ticket;
      promise = this.ports.client.request('room.join', payload, { roomId: ticket === null ? request.roomId : ticket.roomId });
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

  // ---- breakout migration (P5-T11) ---------------------------------------------------------------------------------
  //
  // `breakout.move` orders THIS session to another room of the family; the move is a `room.join{roomId, breakoutTicket}` on the same
  // connection (02 section 5.16: the server transfers the session atomically, so it is never in two rooms). The flow stays `joined`:
  // a move is not a phase of the join, it is one request whose answer is `room.joined` of another room. What the stores and the mesh
  // do with that snapshot is already settled elsewhere (`bindStores` clears the room-scoped stores for a new room id, the
  // `PeerManager` destroys every session of the old room and offers to the peers of the new one; the local media is not touched). The
  // sessions of the old room are NOT destroyed before the answer: a move that is refused (full family, locked room) leaves the user
  // in a working room.

  /** The stored ticket of the family of `main`, unless it has expired (an expired one is forgotten). */
  private liveTicket(main: string): StoredTicket | null {
    const port = this.ports.breakout;
    if (port === undefined) return null;
    const stored = port.tickets.get(main);
    if (stored === null) return null;
    if (port.toLocalTime(stored.expiresAt) <= port.now()) {
      port.tickets.clear(main);
      return null;
    }
    return stored;
  }

  private forgetTickets(): void {
    const main = this.request?.roomId;
    if (main !== undefined) this.ports.breakout?.tickets.clear(main);
    this.wanted = null;
    this.endHop();
  }

  private onMoveOrder(order: BreakoutMoveOrder): void {
    const port = this.ports.breakout;
    const main = this.request?.roomId;
    if (port === undefined || main === undefined || this.disposed) return;
    if (!isFamilyRoomId(main, order.roomId)) {
      this.ports.log?.('room flow: breakout.move for a room of another family ignored'); // never the ticket, never the room id
      return;
    }
    const target = targetOfOrder(order, main);
    // kept at once: a connection that is lost during the move, or a reload, goes back to this room with this ticket
    port.tickets.set(main, { roomId: target.roomId, ticket: target.ticket, expiresAt: target.expiresAt });
    if (this.hop?.target.roomId === target.roomId) return; // the same order again (a buffered one replayed after a resume)
    this.wanted = target;
    this.maybeHop();
  }

  /** `breakout.ticket`: the ticket for the room the peer is in (or the main room, when a session opens). Kept; it never starts a move. */
  private onTicketPush(p: { roomId: string; ticket: string; expiresAt: number }): void {
    const main = this.request?.roomId;
    if (this.ports.breakout === undefined || main === undefined || this.disposed || !isFamilyRoomId(main, p.roomId)) return;
    this.ports.breakout.tickets.set(main, { roomId: p.roomId, ticket: p.ticket, expiresAt: p.expiresAt });
  }

  /** What `room.joined` means for a move in progress, and the repair of a move that a lost connection interrupted. */
  private afterJoined(roomId: string): void {
    if (this.ports.breakout === undefined) return;
    this.inRoom = roomId;
    const hop = this.hop;
    if (hop !== null) {
      if (roomId === hop.target.roomId) {
        this.finishHop();
        return;
      }
      // the push of the old room while the move is on the wire: the answer of the move decides, unless the move is already in doubt
      // (the connection dropped with it) and the session came back in the old room: then the move is repeated from the stored ticket
      if (!hop.doubt) return;
      this.endHop();
      this.sentTicket = this.confirmedTicket;
    }
    this.confirmedTicket = this.sentTicket;
    this.noteFallback();
    this.maybeHop();
  }

  private noteFallback(): void {
    if (!this.fellBack) return;
    this.fellBack = false;
    this.ports.breakout?.notify({ kind: 'returned_to_main' });
  }

  /** The move to make now, if there is one and the flow can make it. */
  private maybeHop(): void {
    const port = this.ports.breakout;
    const main = this.request?.roomId;
    if (port === undefined || main === undefined || this.disposed || this.hop !== null || this.inRoom === null) return;
    if (this.current.phase !== 'joined' || this.ports.client.state !== 'open') return;
    let target = this.wanted;
    this.wanted = null;
    if (target === null) {
      const stored = this.liveTicket(main);
      target = stored === null ? null : { roomId: stored.roomId, roomName: null, isMain: stored.roomId === main, reason: null, ticket: stored.ticket, expiresAt: stored.expiresAt };
    }
    if (target === null || target.roomId === this.inRoom) return;
    this.startHop(target);
  }

  private startHop(target: MoveTarget): void {
    const port = this.ports.breakout;
    if (port === undefined) return;
    // a transfer cannot survive the move (its peers are in the room being left), but a move that is refused must not cost the user their
    // transfers: they are only noted now, and cancelled by `finishHop`
    this.hop = { seq: 0, target, viaTicket: true, doubt: false, transfers: port.snapshotTransfers() };
    breakoutStore.getState().setMigration({ status: 'moving', roomName: target.roomName, isMain: target.isMain, reason: target.reason });
    this.sendHop();
  }

  /** The `room.join` of the move: with the ticket of the order, or (`viaTicket` false) to the main room without one. */
  private sendHop(): void {
    const hop = this.hop;
    const port = this.ports.breakout;
    const request = this.request;
    if (hop === null || port === undefined || request === null) return;
    const seq = ++this.hopSeq;
    hop.seq = seq;
    // the live state of the local user wins over the parameters of the link that opened the page: the camera and microphone as they
    // are now, the name as it is now, no time limit to start in a sub-room
    const params: JoinParams = { ...request };
    delete params.audio;
    delete params.video;
    delete params.durationSec;
    const name = port.selfName();
    if (name !== undefined && name !== '') params.name = name;
    let promise: Promise<RequestResponse<'room.join'>>;
    try {
      const payload = this.ports.buildJoin(params, hop.viaTicket ? undefined : this.password);
      if (hop.viaTicket) payload.breakoutTicket = hop.target.ticket;
      this.sentTicket = hop.viaTicket ? hop.target.ticket : null;
      promise = this.ports.client.request('room.join', payload, { roomId: hop.viaTicket ? hop.target.roomId : request.roomId });
    } catch {
      this.failHop({ reason: null, code: 'unknown' });
      return;
    }
    promise.then(
      (response) => {
        this.onHopAnswer(seq, response);
      },
      (error: unknown) => {
        this.onHopError(seq, error);
      },
    );
  }

  private onHopAnswer(seq: number, response: RequestResponse<'room.join'>): void {
    if (this.hop?.seq !== seq || response.kind !== 'typed') {
      if (this.hop?.seq === seq) this.failHop({ reason: null, code: 'unknown' });
      return;
    }
    const message = response.message;
    if (message.type === 'room.joined') {
      this.finishHop();
    } else if (message.type === 'lobby.waiting') {
      // the main room put the user in its lobby: the flow follows (`waiting`). Nothing has told the engines that the old room is over (no
      // `room.joined`, no `room.exit`): the mesh, the document and the room state of the old room go now; there is no room to announce
      this.fellBack = false;
      const transfers = this.hop.transfers;
      this.endHop();
      this.inRoom = null;
      this.ports.breakout?.releaseRoom();
      this.ports.breakout?.dropTransfers(transfers);
    } else if (message.type === 'room.denied') {
      // a ticket denial is being repeated without the ticket by the listener of the bus (`onTicketDenied`); anything else ends the move
      if (!isTicketDenial(message.payload)) this.failHop({ reason: message.payload.reason, code: null });
    } else {
      this.failHop({ reason: null, code: 'unknown' });
    }
  }

  private onHopError(seq: number, error: unknown): void {
    if (this.hop?.seq !== seq) return;
    const code = codeOf(error) ?? 'unknown';
    if (code === 'client.disconnected' && this.ports.client.state === 'reconnecting') {
      // the connection dropped with the join on the wire: the server may have moved the session. Wait for what comes after the resume:
      // the push of the new room finishes the move, the push of the old one repeats it (see `afterJoined`)
      this.hop.doubt = true;
      this.armHopTimer();
      return;
    }
    this.failHop({ reason: null, code });
  }

  /** The ticket of the move was refused: the main room, without it. Returns whether the denial was taken care of. */
  private onTicketDenied(): boolean {
    const port = this.ports.breakout;
    const main = this.request?.roomId;
    if (port === undefined || main === undefined) return false;
    const hop = this.hop;
    // which ticket was refused: the one of the move on the wire; but a move in doubt (the connection dropped with it and the session could
    // not be resumed) has no answer to come, and the denial is the one of the REPLAY of the room that was left, with ITS ticket: the
    // ticket of the destination (kept in storage) is untouched and is tried next
    const rejected = hop !== null && hop.doubt ? this.confirmedTicket : hop !== null && hop.viaTicket ? hop.target.ticket : this.sentTicket;
    this.forgetTicket(rejected);
    if (hop !== null) {
      // a newer order (waiting, or already stored in place of the refused ticket) is the one to carry out, not the main room
      const stored = this.liveTicket(main);
      const next: MoveTarget | null =
        this.wanted ?? (stored !== null && stored.ticket !== rejected ? { roomId: stored.roomId, roomName: null, isMain: stored.roomId === main, reason: null, ticket: stored.ticket, expiresAt: stored.expiresAt } : null);
      if (next !== null && next.roomId !== this.inRoom && hop.viaTicket) {
        this.wanted = null;
        // the stored ticket knows no name: the room that was already the destination keeps the one the order gave it
        hop.target = next.roomName === null && next.roomId === hop.target.roomId ? { ...next, roomName: hop.target.roomName, reason: hop.target.reason } : next;
        hop.doubt = false;
        breakoutStore.getState().setMigration({ status: 'moving', roomName: hop.target.roomName, isMain: hop.target.isMain, reason: hop.target.reason });
        this.sendHop();
      } else if (this.inRoom === null || this.inRoom === main) {
        this.failHop({ reason: 'unauthorized', code: null }); // already in the main room: there is nowhere to fall back to
      } else {
        hop.viaTicket = false;
        hop.doubt = false;
        hop.target = { roomId: main, roomName: null, isMain: true, reason: null, ticket: '', expiresAt: 0 };
        this.fellBack = true;
        breakoutStore.getState().setMigration({ status: 'moving', roomName: null, isMain: true, reason: null });
        this.sendHop();
      }
      return true;
    }
    const phase = this.current.phase;
    if (phase === 'joining' || phase === 'reconnecting') {
      // the first join of this visit, or the replay of a session that could not be resumed: the stored ticket was stale
      this.fellBack = true;
      this.runJoin();
    }
    return true;
  }

  private finishHop(): void {
    const hop = this.hop;
    if (hop === null) return;
    this.endHop();
    this.confirmedTicket = this.sentTicket;
    const fellBack = this.fellBack;
    this.fellBack = false;
    this.ports.breakout?.notify(fellBack ? { kind: 'returned_to_main' } : { kind: 'moved', roomName: hop.target.roomName, isMain: hop.target.isMain, reason: hop.target.reason });
    this.ports.breakout?.dropTransfers(hop.transfers);
    if (hop.transfers.running.length > 0) this.ports.breakout?.notify({ kind: 'transfers_aborted', count: hop.transfers.running.length });
    this.maybeHop(); // an order that arrived during the move
  }

  private failHop(failure: { reason: DenyReason | null; code: string | null }): void {
    const hop = this.hop;
    if (hop === null) return;
    this.endHop();
    this.fellBack = false;
    this.sentTicket = this.confirmedTicket; // the join that failed is not the one a replay would carry
    // the ticket was refused or never worked: it must not be tried again (unless a newer order has replaced it in the meantime); a
    // transient error keeps it for the next `room.joined`
    if (failure.reason !== null) this.forgetTicket(hop.target.ticket);
    this.ports.breakout?.notify({ kind: 'refused', roomName: hop.target.roomName, reason: failure.reason, code: failure.code });
    // an order that arrived during the move is carried out now (never the stored ticket again: that would loop on a persistent error)
    if (this.wanted !== null) this.maybeHop();
  }

  /** Forgets the stored ticket, but only if it is the one that was refused: a newer order keeps its own. */
  private forgetTicket(rejected: string | null): void {
    const main = this.request?.roomId;
    const port = this.ports.breakout;
    if (main === undefined || port === undefined) return;
    const stored = port.tickets.get(main);
    if (stored !== null && (rejected === null || stored.ticket === rejected)) port.tickets.clear(main);
  }

  /** Ends the move without telling anyone (an exit, an end, a repaired move). */
  private endHop(): void {
    if (this.hopTimer !== null) {
      const timers = this.ports.timers ?? { clearTimeout: (h: unknown): void => { globalThis.clearTimeout(h as ReturnType<typeof setTimeout>); } };
      timers.clearTimeout(this.hopTimer);
      this.hopTimer = null;
    }
    if (this.hop === null) return;
    this.hop = null;
    breakoutStore.getState().endMigration();
  }

  private armHopTimer(): void {
    if (this.hopTimer !== null) return;
    const timers = this.ports.timers ?? { setTimeout: (fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms), clearTimeout: (h: unknown): void => { globalThis.clearTimeout(h as ReturnType<typeof setTimeout>); } };
    this.hopTimer = timers.setTimeout(() => {
      this.hopTimer = null;
      if (this.hop?.doubt === true) this.failHop({ reason: null, code: 'client.timeout' });
    }, MOVE_ANSWER_WAIT_MS);
  }
}

/** The request as the flow keeps it: no token (it stays in `joinToken.ts`, bound to the room). */
function stripSecrets(request: JoinParams): JoinParams {
  const rest = { ...request };
  delete rest.token;
  return rest;
}
