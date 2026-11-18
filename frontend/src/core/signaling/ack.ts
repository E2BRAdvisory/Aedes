/**
 * Request/response correlation of the signaling client (02 section 3).
 *
 * `AckTracker` owns the pending requests: one entry per request `id`, settled by the first envelope whose `ackOf`
 * matches (an `ack` or one of the typed responses of the type), rejected on timeout, on disconnection or on teardown.
 * A response for an id that is already settled is ignored (late duplicate, 02 section 3.2); one for an id never seen
 * is reported as `unknown` so that the caller can log it at debug level (02 section 3.7).
 *
 * Timers belong to the tracker and are armed only while the request is on the wire: a request that waits for a
 * reconnection (`retry: yes`, 02 section 3.4) does not time out meanwhile; `rearm` starts the clock again when it is
 * re-sent with the same id.
 */
import type { ValidatedAckType } from './payloads';
import type { AckResultMap, C2SMessageType, ErrorBody, ErrorCode, ServerToClient } from './protocol.gen';

export type TimerHandle = ReturnType<typeof setTimeout>;

/** Injectable time source (tests drive it with fake timers or a manual clock). */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => {
    clearTimeout(h);
  },
};

/** Failure of a request: a server `ack{ok:false}` (`detail` set) or a client-side one (`client.*`, `protocol.too_large`). */
export class SignalingRequestError extends Error {
  readonly code: ErrorCode;
  readonly detail: ErrorBody | undefined;
  constructor(code: ErrorCode, message: string, detail?: ErrorBody) {
    super(message);
    this.name = 'SignalingRequestError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Result of a request. Typed (`AckResultMap`) only for the types whose result the client validates
 * (`ACK_RESULT_CHECKS`); for every other type it is `unknown` and the consumer has to validate it before use.
 */
export type AckResultFor<T extends C2SMessageType> = T extends ValidatedAckType ? AckResultMap[T] | undefined : unknown;

/** Outcome of a request: the `ack` result or a typed response (`session.welcome`, `room.joined`, `room.denied`, ...). */
export type RequestResponse<T extends C2SMessageType> =
  | { readonly kind: 'ack'; readonly result: AckResultFor<T> }
  | { readonly kind: 'typed'; readonly message: Exclude<ServerToClient, { type: 'ack' }> };

export interface PendingRequest {
  readonly id: string;
  readonly type: C2SMessageType;
  /** The serialized frame, kept verbatim so that a re-send after resume carries the same bytes (and id). */
  text: string;
  readonly retry: boolean;
  readonly timeoutMs: number;
}

interface Entry {
  readonly info: PendingRequest;
  timer: TimerHandle | null;
  readonly resolve: (r: RequestResponse<C2SMessageType>) => void;
  readonly reject: (e: SignalingRequestError) => void;
}

export type SettleOutcome = 'settled' | 'late' | 'unknown';

const LATE_MEMORY = 128;

export class AckTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly settled = new Set<string>();

  constructor(private readonly clock: Clock) {}

  get size(): number {
    return this.entries.size;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Type of a pending request (the response validator depends on it). */
  typeOf(id: string): C2SMessageType | undefined {
    return this.entries.get(id)?.info.type;
  }

  /**
   * Registers a request. `arm: false` for a request that is not on the wire yet (buffered while offline); call
   * `rearm(id)` when it is sent.
   */
  track(info: PendingRequest, arm: boolean): Promise<RequestResponse<C2SMessageType>> {
    return new Promise((resolve, reject) => {
      const entry: Entry = { info, timer: null, resolve, reject };
      this.entries.set(info.id, entry);
      if (arm) this.arm(entry);
    });
  }

  private arm(entry: Entry): void {
    this.disarm(entry);
    entry.timer = this.clock.setTimeout(() => {
      entry.timer = null;
      this.finish(entry.info.id);
      entry.reject(new SignalingRequestError('client.timeout', `${entry.info.type}: no response in ${String(entry.info.timeoutMs)} ms`));
    }, entry.info.timeoutMs);
  }

  private disarm(entry: Entry): void {
    if (entry.timer !== null) {
      this.clock.clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private finish(id: string): void {
    this.entries.delete(id);
    this.settled.add(id);
    if (this.settled.size > LATE_MEMORY) {
      const oldest = this.settled.values().next();
      if (oldest.done !== true) this.settled.delete(oldest.value);
    }
  }

  /** Starts (or restarts) the timeout of a request that is on the wire. */
  rearm(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.arm(entry);
  }

  /** Stops every timeout without settling anything (the connection is gone; retryable requests wait for the next one). */
  suspendTimers(): void {
    for (const entry of this.entries.values()) this.disarm(entry);
  }

  settle(ackOf: string, msg: ServerToClient): SettleOutcome {
    const entry = this.entries.get(ackOf);
    if (!entry) return this.settled.has(ackOf) ? 'late' : 'unknown';
    this.disarm(entry);
    this.finish(ackOf);
    if (msg.type !== 'ack') {
      entry.resolve({ kind: 'typed', message: msg });
      return 'settled';
    }
    const p = msg.payload;
    if (p.ok) {
      entry.resolve({ kind: 'ack', result: p.result });
    } else {
      const err = p.error;
      entry.reject(
        err
          ? new SignalingRequestError(err.code, err.message, err)
          : new SignalingRequestError('internal', `${entry.info.type}: refused without an error body`),
      );
    }
    return 'settled';
  }

  reject(id: string, error: SignalingRequestError): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.disarm(entry);
    this.finish(id);
    entry.reject(error);
    return true;
  }

  /** Pending requests that satisfy `predicate`, in registration order. */
  pending(predicate: (info: PendingRequest) => boolean = () => true): PendingRequest[] {
    const out: PendingRequest[] = [];
    for (const entry of this.entries.values()) if (predicate(entry.info)) out.push(entry.info);
    return out;
  }

  rejectWhere(predicate: (info: PendingRequest) => boolean, error: () => SignalingRequestError): number {
    let n = 0;
    for (const info of this.pending(predicate)) if (this.reject(info.id, error())) n++;
    return n;
  }

  rejectAll(error: () => SignalingRequestError): number {
    return this.rejectWhere(() => true, error);
  }
}
