/**
 * ICE server delivery and refresh (02 section 4.9; 01 section 5.5 last row).
 *
 * `room.joined.ice` / `session.welcome.ice` carry ephemeral TURN credentials with an `expiresAt` (unix ms). This module
 *  - converts an `ICEConfig` into an `RTCConfiguration` (`toRtcConfiguration`),
 *  - keeps one timer that sends `session.ice_refresh` when `expiresAt - now < 1 h`, applies the answer and re-arms,
 *  - never retries in a storm: a failed refresh backs off exponentially (capped), a successful one that still lands
 *    inside the lead window waits at least `ICE_REFRESH_MIN_GAP_MS` (the server allows one refresh per minute),
 *  - is cancelled by `dispose()` (room exit) and ignores late answers after it.
 *
 * Plain TypeScript. Credentials (`username`, `credential`) never reach a log line: only error names are logged.
 */
import type { EventBus } from '../events/EventBus';
import type { ICEConfig } from '../signaling/protocol.gen';
import { REAL_CLOCK, type PeerLogger, type SessionClock } from './PeerSession';

export const ICE_REFRESH_LEAD_MS = 60 * 60_000;
export const ICE_REFRESH_MIN_GAP_MS = 60_000;
export const ICE_BACKOFF_BASE_MS = 5_000;
export const ICE_BACKOFF_CAP_MS = 5 * 60_000;
/** `setTimeout` cannot exceed 2^31 - 1 ms (a longer delay fires at once). */
const MAX_TIMER_MS = 2_147_483_647;

/** Limits of what a server-supplied configuration may carry (it is untrusted input for the browser's ICE agent). */
export const ICE_MAX_SERVERS = 8;
export const ICE_MAX_URLS = 16;
export const ICE_MAX_FIELD = 512;
const ICE_URL = /^(?:stun|stuns|turn|turns):[^\s]+$/i;

/**
 * Keeps only well-formed entries: `urls` (a single string becomes a one-element array, never split) with schemes
 * `stun:`/`stuns:`/`turn:`/`turns:`, at most 8 servers and 16 URLs overall, bounded lengths, string `username`/`credential`.
 * Invalid URLs and entries are dropped; the number dropped is returned (counts only: nothing here may reach a log).
 * Returns `null` when the input is not an ICEConfig at all or nothing usable is left.
 */
export function sanitizeIceConfig(value: unknown): { config: ICEConfig; dropped: number } | null {
  if (!isIceConfig(value)) return null;
  const servers: ICEConfig['servers'] = [];
  let dropped = 0;
  let urlCount = 0;
  for (const raw of value.servers as unknown[]) {
    if (servers.length >= ICE_MAX_SERVERS || typeof raw !== 'object' || raw === null) {
      dropped++;
      continue;
    }
    const entry = raw as { urls?: unknown; username?: unknown; credential?: unknown };
    const listed: unknown[] = typeof entry.urls === 'string' ? [entry.urls] : Array.isArray(entry.urls) ? (entry.urls as unknown[]) : [];
    const urls: string[] = [];
    for (const url of listed) {
      if (typeof url === 'string' && url.length <= ICE_MAX_FIELD && ICE_URL.test(url) && urlCount + urls.length < ICE_MAX_URLS) urls.push(url);
    }
    const badField = (v: unknown): boolean => v !== undefined && (typeof v !== 'string' || v.length > ICE_MAX_FIELD);
    if (urls.length === 0 || badField(entry.username) || badField(entry.credential)) {
      dropped++;
      continue;
    }
    urlCount += urls.length;
    servers.push({
      urls,
      ...(typeof entry.username === 'string' ? { username: entry.username } : {}),
      ...(typeof entry.credential === 'string' ? { credential: entry.credential } : {}),
    });
  }
  if (servers.length === 0) return null;
  return { config: { servers, transportPolicy: value.transportPolicy, expiresAt: value.expiresAt }, dropped };
}

/** Applies an `ICEConfig` to the shape the browser wants (call `sanitizeIceConfig` first for server input). */
export function toRtcConfiguration(config: ICEConfig): RTCConfiguration {
  return {
    iceServers: config.servers.map((server) => ({
      urls: [...server.urls],
      ...(server.username !== undefined ? { username: server.username } : {}),
      ...(server.credential !== undefined ? { credential: server.credential } : {}),
    })),
    iceTransportPolicy: config.transportPolicy === 'relay' ? 'relay' : 'all',
  };
}

function isIceConfig(value: unknown): value is ICEConfig {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { servers?: unknown; expiresAt?: unknown; transportPolicy?: unknown };
  return Array.isArray(v.servers) && typeof v.expiresAt === 'number' && Number.isFinite(v.expiresAt) && typeof v.transportPolicy === 'string';
}

function hasCredentials(config: ICEConfig): boolean {
  return config.servers.some((s) => s.credential !== undefined);
}

/** Port to `SignalingClient.request('session.ice_refresh', {})`: resolves the validated result, rejects on failure. */
export interface IceRefreshPort {
  (): Promise<unknown>;
}

/** Adapter from the signaling client (`kind: 'ack'` carries the `ICEConfig`). */
export function iceRefreshPortFor(client: {
  request(type: 'session.ice_refresh', payload: Record<string, never>): Promise<{ kind: string; result?: unknown }>;
}): IceRefreshPort {
  return async () => {
    const response = await client.request('session.ice_refresh', {});
    return response.kind === 'ack' ? response.result : undefined;
  };
}

export interface IceServiceOptions {
  /** Where an applied configuration goes (`PeerManager.setIceConfiguration`). */
  apply: (configuration: RTCConfiguration) => void;
  refresh: IceRefreshPort;
  clock?: SessionClock;
  logger?: PeerLogger;
  random?: () => number;
}

export class IceServerService {
  private readonly applyFn: (configuration: RTCConfiguration) => void;
  private readonly refreshPort: IceRefreshPort;
  private readonly clock: SessionClock;
  private readonly log: PeerLogger;
  private readonly random: () => number;
  private timer: unknown = null;
  private expiresAt = 0;
  private failures = 0;
  private inFlight = false;
  private epoch = 0;
  private disposed = false;
  private offs: (() => void)[] = [];
  private refreshes = 0;

  constructor(options: IceServiceOptions) {
    this.applyFn = options.apply;
    this.refreshPort = options.refresh;
    this.clock = options.clock ?? REAL_CLOCK;
    this.log = options.logger ?? { warn: (message, ...args) => { console.warn(message, ...args); } };
    this.random = options.random ?? Math.random;
  }

  /**
   * Listens to `session.welcome` and `room.joined` (their `ice`). Call it BEFORE `PeerManager.start()` so that the
   * configuration is applied before the manager creates the sessions of the same `room.joined`.
   */
  bind(bus: Pick<EventBus, 'on'>): void {
    this.offs.push(
      bus.on('session.welcome', ({ payload }) => {
        this.accept(payload.ice, false);
      }),
      bus.on('room.joined', ({ payload }) => {
        this.accept(payload.ice, false);
      }),
      // leaving the room (or being thrown out) ends the refresh cycle; a new room.joined re-arms it
      bus.on('room.exit', () => {
        this.stop();
      }),
      bus.on('session.kicked', () => {
        this.stop();
      }),
    );
  }

  /** Number of `session.ice_refresh` requests that were answered with a usable configuration. */
  get refreshCount(): number {
    return this.refreshes;
  }
  get pendingTimers(): number {
    return this.timer === null ? 0 : 1;
  }

  /**
   * Validates and applies a configuration received from the server and arms the refresh timer. Returns false (and
   * keeps the previous configuration and expiry) when nothing usable is left or applying throws.
   */
  accept(raw: unknown, fromRefresh: boolean): boolean {
    if (this.disposed) return false;
    if (isIceConfig(raw) && raw.servers.length === 0) return true; // nothing to apply: the browser defaults stay
    const clean = sanitizeIceConfig(raw);
    if (clean === null) {
      this.log.warn('ice: configuration rejected, keeping the previous one');
      return false;
    }
    if (clean.dropped > 0) this.log.warn('ice: invalid entries dropped', { count: clean.dropped });
    const config = clean.config;
    // an older configuration (a late welcome after a newer refresh) must not shorten what we hold
    if (config.expiresAt < this.expiresAt) return true;
    try {
      this.applyFn(toRtcConfiguration(config));
    } catch (error) {
      this.log.warn('ice: applying the configuration failed', errorName(error));
      return false;
    }
    this.expiresAt = config.expiresAt; // only after a successful application
    this.arm(config, fromRefresh);
    return true;
  }

  /** Immediate refresh (after a resume: the credentials may have aged while offline). No-op while one is in flight. */
  refreshNow(): void {
    void this.runRefresh();
  }

  /** Cancels the timer and forgets the expiry (the next `room.joined` starts over). The service stays usable. */
  stop(): void {
    this.epoch++;
    this.clearTimer();
    this.expiresAt = 0;
    this.failures = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    for (const off of this.offs.splice(0)) off();
  }

  // ---- internals --------------------------------------------------------------------------------------------------

  private arm(config: ICEConfig, fromRefresh: boolean): void {
    this.clearTimer();
    if (!hasCredentials(config) || config.expiresAt <= 0) return; // STUN-only: nothing expires
    const remaining = config.expiresAt - this.clock.now();
    let delay: number;
    if (remaining > ICE_REFRESH_LEAD_MS) delay = remaining - ICE_REFRESH_LEAD_MS;
    else if (fromRefresh) delay = Math.max(ICE_REFRESH_MIN_GAP_MS, Math.floor(Math.max(0, remaining) / 2)); // short server TTL: no storm
    else delay = 0;
    this.schedule(delay);
  }

  private schedule(delay: number): void {
    this.clearTimer();
    if (this.disposed) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.runRefresh();
    }, Math.min(MAX_TIMER_MS, Math.max(0, Math.floor(delay))));
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private async runRefresh(): Promise<void> {
    if (this.disposed || this.inFlight) return;
    this.inFlight = true;
    const epoch = this.epoch;
    try {
      const result = await this.refreshPort();
      if (this.isDisposed() || epoch !== this.epoch) return; // disposed, or the room was left meanwhile
      if (!this.accept(result, true)) throw new TypeError('empty or unusable ice_refresh result');
      this.failures = 0;
      this.refreshes++;
    } catch (error) {
      if (this.isDisposed() || epoch !== this.epoch) return;
      this.failures++;
      const backoff = Math.min(ICE_BACKOFF_CAP_MS, ICE_BACKOFF_BASE_MS * 2 ** Math.min(this.failures - 1, 10));
      const jittered = Math.floor(backoff * (0.8 + 0.4 * this.random()));
      this.log.warn('ice: refresh failed', errorName(error), { attempt: this.failures, retryInMs: jittered });
      this.schedule(jittered);
    } finally {
      this.inFlight = false;
    }
  }
}

/** Error name/code only: request errors may carry server detail that has no business in a log. */
function errorName(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? `${error.name}:${code}` : error.name;
  }
  return 'unknown';
}
