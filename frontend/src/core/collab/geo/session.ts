/**
 * Geolocation with consent (02 section 5.14), both sides, as plain TypeScript.
 *
 * Requester (a presenter-level member): `request(peerId)` sends `geo.request{requestId}` (UUIDv7) to ONE peer and waits for its answer, at
 * most `GEO_WAIT_MS`. The answer is a `geo.grant` with the position or a `geo.deny{reason}`. An answer counts only when its request id is one
 * of ours that is still waiting AND the envelope `senderId` (set by the hub) is the peer that was asked: nobody can hand a position to
 * someone who did not ask, or answer in the name of another.
 *
 * Target: a `geo.request` becomes a PROMPT. Nothing is read from the browser until the user chooses to share (a user gesture, so the
 * browser's own permission prompt follows). The answer is `geo.grant` (the position travels sealed by the relay codec when the room has
 * `#clavis`) or `geo.deny{denied|unavailable|timeout}`. A prompt lives as long as the hub keeps the request (`GEO_REQUEST_TTL_MS`): after
 * that nothing is sent. The same request id is acted on once (a repeat, also after it was answered, is ignored); a sender that is not
 * presenter-level is ignored (the hub already refuses it: this is the second line); at most `GEO_INCOMING_MAX` prompts are open (more are
 * declined at once, so the asker is not left waiting); a newer request from the same asker replaces its unanswered prompt.
 *
 * The identity of the asker is the envelope `senderId`, never the payload. The position is kept in memory only (the requester's cards),
 * dropped on dismissal and on every end of the session, and never logged. Everything is released on `room.exit`, a kick, a closed
 * signaling client and `dispose()`; a change of room (breakout) drops the requests of the old one.
 */
import type { EventBus } from '../../events/EventBus';
import { SignalingRequestError } from '../../signaling/ack';
import { sanitizeGeoPosition } from '../../signaling/sealedFields';
import type { SignalingClient } from '../../signaling/SignalingClient';
import type { ErrorCode, GeoDeny, GeoDenyReason, GeoGrant, GeoPosition } from '../../signaling/protocol.gen';
import type { Locate } from './locate';

/** How long the hub keeps a request (`geoRequestTTL`). A prompt older than this is gone, and nothing is sent for it. */
export const GEO_REQUEST_TTL_MS = 120_000;
/** The requester's own timer: the hub TTL plus a margin for an answer sent at the last moment. */
export const GEO_WAIT_MS = GEO_REQUEST_TTL_MS + 5_000;
/** Open prompts at once. */
export const GEO_INCOMING_MAX = 8;
/** Request ids remembered to ignore a repeat. */
export const GEO_SEEN_MAX = 128;
/** Cards of the requester kept (waiting or answered). */
export const GEO_OUTGOING_MAX = 16;

export type GeoPort = Pick<SignalingClient, 'request'>;

export interface GeoClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const REAL_GEO_CLOCK: GeoClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** What the session reads about the room (the facade answers from the stores). */
export interface GeoEnv {
  selfId(): string | null;
  /** The display name of a peer, or `null` when it is not in the room. */
  nameOf(peerId: string): string | null;
  /** The peer is host or presenter. */
  isPresenterLevel(peerId: string): boolean;
}

export interface GeoSessionOptions {
  bus: EventBus;
  client: GeoPort;
  env: GeoEnv;
  locate: Locate;
  clock?: GeoClock;
  /** A fresh UUIDv7. */
  newRequestId: () => string;
}

/** A request waiting for the local user. */
export interface GeoIncoming {
  readonly requestId: string;
  readonly requesterId: string;
  readonly requesterName: string;
  /** `asking`: waiting for the user. `locating`: the user agreed, the browser is working. `sending`: the answer is on its way. */
  readonly state: 'asking' | 'locating' | 'sending';
}

export type GeoOutgoingStatus = 'waiting' | 'granted' | 'denied' | 'unavailable' | 'timeout' | 'expired' | 'left' | 'unreadable';

/** A request of the local user (a card). */
export interface GeoOutgoing {
  readonly requestId: string;
  readonly targetId: string;
  readonly targetName: string;
  readonly status: GeoOutgoingStatus;
  /** Only with `granted`. */
  readonly position?: GeoPosition;
}

export interface GeoSnapshot {
  readonly incoming: readonly GeoIncoming[];
  readonly outgoing: readonly GeoOutgoing[];
}

export type GeoRequestResult = { readonly ok: true; readonly requestId: string } | { readonly ok: false; readonly code: ErrorCode; readonly retryAfterMs?: number };

export type GeoAnswer =
  | { readonly ok: true; readonly sent: 'grant' }
  | { readonly ok: true; readonly sent: 'deny'; readonly reason: GeoDenyReason }
  | { readonly ok: false; readonly code: ErrorCode | 'geo.expired' };

const EMPTY: GeoSnapshot = { incoming: [], outgoing: [] };

interface IncomingEntry {
  requestId: string;
  requesterId: string;
  requesterName: string;
  state: GeoIncoming['state'];
  abort: AbortController | null;
}

function failureOf(e: unknown): { code: ErrorCode; retryAfterMs?: number } {
  if (e instanceof SignalingRequestError) {
    const retry = e.detail?.retryAfterMs;
    return retry !== undefined ? { code: e.code, retryAfterMs: retry } : { code: e.code };
  }
  return { code: 'internal' };
}

export class GeoSession {
  private readonly clock: GeoClock;
  private readonly offs: (() => void)[] = [];
  private readonly incoming: IncomingEntry[] = [];
  private outgoing: GeoOutgoing[] = [];
  private readonly timers = new Map<string, unknown>();
  private readonly seen = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private cached: GeoSnapshot = EMPTY;
  private roomId: string | null = null;
  private disposed = false;

  constructor(private readonly o: GeoSessionOptions) {
    this.clock = o.clock ?? REAL_GEO_CLOCK;
    const bus = o.bus;
    this.offs.push(
      bus.on('geo.request', (ev) => {
        this.onRequest(ev.payload.requestId, ev.senderId);
      }),
      bus.on('geo.grant', (ev) => {
        this.onGrant(ev.payload.requestId, ev.payload.position, ev.senderId);
      }),
      bus.on('geo.deny', (ev) => {
        this.onDeny(ev.payload.requestId, ev.payload.reason, ev.senderId);
      }),
      bus.on('room.peer.left', ({ payload }) => {
        this.onPeerLeft(payload.peerId);
      }),
      bus.on('room.joined', ({ payload }) => {
        // another room (a breakout): the requests of the old one are not answered in this one
        if (this.roomId !== null && this.roomId !== payload.roomId) this.clearAll();
        this.roomId = payload.roomId;
      }),
      bus.on('room.exit', () => {
        this.dispose();
      }),
      bus.on('session.kicked', () => {
        this.dispose();
      }),
      bus.on('signaling.state', ({ state }) => {
        if (state === 'closed') this.dispose();
      }),
    );
  }

  // ---- state ------------------------------------------------------------------------------------------------------------

  /** Read after an await: the flag may have changed meanwhile, which the compiler cannot see through a field. */
  private isDisposed(): boolean {
    return this.disposed;
  }

  snapshot(): GeoSnapshot {
    return this.cached;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(): void {
    this.cached = this.disposed
      ? EMPTY
      : {
          incoming: this.incoming.map((e) => ({ requestId: e.requestId, requesterId: e.requesterId, requesterName: e.requesterName, state: e.state })),
          outgoing: [...this.outgoing],
        };
    for (const l of [...this.listeners]) l();
  }

  private setTimer(key: string, ms: number, fn: () => void): void {
    this.cancelTimer(key);
    this.timers.set(
      key,
      this.clock.setTimeout(() => {
        this.timers.delete(key);
        if (!this.disposed) fn();
      }, ms),
    );
  }

  private cancelTimer(key: string): void {
    const t = this.timers.get(key);
    if (t === undefined) return;
    this.timers.delete(key);
    this.clock.clearTimeout(t);
  }

  // ---- requester ------------------------------------------------------------------------------------------------------

  /** Asks `peerId` for its position. One waiting request per peer: asking again while it waits returns the same one. */
  async request(peerId: string): Promise<GeoRequestResult> {
    if (this.disposed) return { ok: false, code: 'client.disconnected' };
    const self = this.o.env.selfId();
    if (self === null) return { ok: false, code: 'client.disconnected' };
    if (peerId === self) return { ok: false, code: 'peer.self_target' };
    const name = this.o.env.nameOf(peerId);
    if (name === null) return { ok: false, code: 'peer.not_found' };
    if (!this.o.env.isPresenterLevel(self)) return { ok: false, code: 'auth.forbidden' };
    const open = this.outgoing.find((r) => r.targetId === peerId && r.status === 'waiting');
    if (open !== undefined) return { ok: true, requestId: open.requestId };
    const requestId = this.o.newRequestId();
    this.addOutgoing({ requestId, targetId: peerId, targetName: name, status: 'waiting' });
    this.setTimer(requestId, GEO_WAIT_MS, () => {
      this.settleOutgoing(requestId, { status: 'expired' });
    });
    try {
      await this.o.client.request('geo.request', { requestId }, { targetPeerId: peerId });
    } catch (e) {
      // refused (rate limit, not presenter-level, the peer left) or not sent: no card, the caller tells the user
      this.dropOutgoing(requestId);
      return { ok: false, ...failureOf(e) };
    }
    return { ok: true, requestId };
  }

  private addOutgoing(card: GeoOutgoing): void {
    this.outgoing.push(card);
    // the oldest card that is not waiting goes first; waiting ones keep their timer
    while (this.outgoing.length > GEO_OUTGOING_MAX) {
      const i = this.outgoing.findIndex((r) => r.status !== 'waiting');
      const gone = this.outgoing.splice(i === -1 ? 0 : i, 1)[0];
      if (gone !== undefined) this.cancelTimer(gone.requestId);
    }
    this.publish();
  }

  /** Replaces a card that is still waiting by its outcome; anything else is left alone. */
  private settleOutgoing(requestId: string, outcome: Pick<GeoOutgoing, 'status'> & Partial<Pick<GeoOutgoing, 'position'>>): void {
    const i = this.outgoing.findIndex((r) => r.requestId === requestId && r.status === 'waiting');
    const card = this.outgoing[i];
    if (card === undefined) return;
    this.cancelTimer(requestId);
    this.outgoing = this.outgoing.map((r, k) => (k === i ? { requestId: card.requestId, targetId: card.targetId, targetName: card.targetName, ...outcome } : r));
    this.publish();
  }

  /**
   * Forgets a card (and the position it holds). A card that still WAITS stays: an answer that arrives for a card that was closed
   * would be ignored and its position lost, and the asker would read "did not answer" for a participant who did.
   */
  dismiss(requestId: string): void {
    if (this.outgoing.some((r) => r.requestId === requestId && r.status === 'waiting')) return;
    this.dropOutgoing(requestId);
  }

  private dropOutgoing(requestId: string): void {
    const before = this.outgoing.length;
    this.outgoing = this.outgoing.filter((r) => r.requestId !== requestId);
    if (this.outgoing.length === before) return;
    this.cancelTimer(requestId);
    this.publish();
  }

  private onGrant(requestId: string, position: unknown, senderId: string | undefined): void {
    if (this.disposed || senderId === undefined) return;
    const card = this.outgoing.find((r) => r.requestId === requestId && r.status === 'waiting');
    if (card === undefined || card.targetId !== senderId) return; // not asked, or not by this peer
    const clean = sanitizeGeoPosition(position);
    this.settleOutgoing(requestId, clean === null ? { status: 'unreadable' } : { status: 'granted', position: clean });
  }

  private onDeny(requestId: string, reason: GeoDenyReason, senderId: string | undefined): void {
    if (this.disposed || senderId === undefined) return;
    const card = this.outgoing.find((r) => r.requestId === requestId && r.status === 'waiting');
    if (card === undefined || card.targetId !== senderId) return;
    this.settleOutgoing(requestId, { status: reason });
  }

  // ---- target ---------------------------------------------------------------------------------------------------------

  private onRequest(requestId: string, senderId: string | undefined): void {
    if (this.disposed || senderId === undefined || senderId === this.o.env.selfId()) return;
    if (this.seen.has(requestId)) return; // a repeat: acted on once
    this.seen.add(requestId);
    if (this.seen.size > GEO_SEEN_MAX) {
      const oldest = this.seen.values().next();
      if (oldest.done !== true) this.seen.delete(oldest.value);
    }
    const name = this.o.env.nameOf(senderId);
    if (name === null || !this.o.env.isPresenterLevel(senderId)) return;
    const same = this.incoming.findIndex((e) => e.requesterId === senderId);
    const previous = this.incoming[same];
    if (previous !== undefined) {
      if (previous.state !== 'asking') {
        // the user is already answering this asker: the newer request is declined AT ONCE, so the asker is not left waiting for it
        void this.send(senderId, { requestId, reason: 'denied' });
        return;
      }
      this.removeIncoming(previous.requestId); // the newer request replaces the unanswered one
    }
    if (this.incoming.length >= GEO_INCOMING_MAX) {
      void this.send(senderId, { requestId, reason: 'denied' });
      return;
    }
    this.incoming.push({ requestId, requesterId: senderId, requesterName: name, state: 'asking', abort: null });
    this.setTimer(requestId, GEO_REQUEST_TTL_MS, () => {
      this.removeIncoming(requestId); // the hub forgot it: nothing is sent
    });
    this.publish();
  }

  private removeIncoming(requestId: string): void {
    const i = this.incoming.findIndex((e) => e.requestId === requestId);
    const entry = this.incoming[i];
    if (entry === undefined) return;
    this.incoming.splice(i, 1);
    this.cancelTimer(requestId);
    entry.abort?.abort();
    this.publish();
  }

  /** The answer to the asker. Resolves, never rejects. */
  private send(to: string, answer: GeoGrant | GeoDeny): Promise<{ ok: true } | { ok: false; code: ErrorCode }> {
    const opts = { targetPeerId: to };
    const call = 'position' in answer ? this.o.client.request('geo.grant', answer, opts) : this.o.client.request('geo.deny', answer, opts);
    return call.then(
      () => ({ ok: true as const }),
      (e: unknown) => ({ ok: false as const, code: failureOf(e).code }),
    );
  }

  /** The user agreed: asks the browser for ONE fix and answers with it, or with the reason it could not be had. */
  async allow(requestId: string): Promise<GeoAnswer> {
    const entry = this.incoming.find((e) => e.requestId === requestId);
    if (this.disposed || entry === undefined) return { ok: false, code: 'geo.expired' };
    if (entry.state !== 'asking') return { ok: false, code: 'geo.expired' }; // a second click
    const abort = new AbortController();
    entry.state = 'locating';
    entry.abort = abort;
    this.publish();
    const outcome = await this.o.locate(abort.signal);
    // the request ended meanwhile (it expired, the asker left, the room changed, the session ended): nothing is sent
    if (this.isDisposed() || abort.signal.aborted || !this.incoming.includes(entry)) return { ok: false, code: 'geo.expired' };
    entry.state = 'sending';
    entry.abort = null;
    this.publish();
    const sent = outcome.ok
      ? await this.send(entry.requesterId, { requestId, position: outcome.position })
      : await this.send(entry.requesterId, { requestId, reason: outcome.reason });
    this.finish(entry);
    if (!sent.ok) return sent;
    return outcome.ok ? { ok: true, sent: 'grant' } : { ok: true, sent: 'deny', reason: outcome.reason };
  }

  /** The user said no (also while the browser is still working: that fix is dropped). */
  async decline(requestId: string): Promise<GeoAnswer> {
    const entry = this.incoming.find((e) => e.requestId === requestId);
    if (this.disposed || entry === undefined || entry.state === 'sending') return { ok: false, code: 'geo.expired' };
    entry.abort?.abort();
    entry.abort = null;
    entry.state = 'sending';
    this.publish();
    const sent = await this.send(entry.requesterId, { requestId, reason: 'denied' });
    this.finish(entry);
    return sent.ok ? { ok: true, sent: 'deny', reason: 'denied' } : sent;
  }

  private finish(entry: IncomingEntry): void {
    if (this.incoming.includes(entry)) this.removeIncoming(entry.requestId);
  }

  // ---- ends ------------------------------------------------------------------------------------------------------------

  private onPeerLeft(peerId: string): void {
    if (this.disposed) return;
    for (const e of [...this.incoming]) if (e.requesterId === peerId) this.removeIncoming(e.requestId);
    for (const r of [...this.outgoing]) if (r.targetId === peerId && r.status === 'waiting') this.settleOutgoing(r.requestId, { status: 'left' });
  }

  private clearAll(): void {
    for (const e of this.incoming.splice(0)) e.abort?.abort();
    this.outgoing = [];
    for (const key of [...this.timers.keys()]) this.cancelTimer(key);
    this.publish();
  }

  /** Idempotent. Releases the listeners and timers, stops a fix in progress and forgets every request and position. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    for (const e of this.incoming.splice(0)) e.abort?.abort();
    this.outgoing = [];
    this.seen.clear();
    for (const key of [...this.timers.keys()]) this.cancelTimer(key);
    this.publish();
    this.listeners.clear();
  }
}
