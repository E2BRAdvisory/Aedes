/**
 * ICE connectivity probe (P5-T20; `/icetest` and the settings "connectivity" section). Pure TypeScript, no React.
 *
 * One run: `GET /api/v1/turn/credentials` (short TTL) -> `sanitizeIceConfig` -> ONE `RTCPeerConnection` with a DataChannel
 * (no media, no `getUserMedia`) -> gather candidates until both a `srflx` and a `relay` candidate are seen, gathering is
 * complete, or the timeout fires. The probe reports whether STUN and TURN answered (relay transport udp/tcp/tls when the
 * browser tells), the public IP (from the `srflx` candidate) and timings.
 *
 * Guarantees:
 *  - the PC, the timer and the request are released on every outcome (success, timeout, error, `cancel()`, re-run through
 *    the service which cancels the previous probe);
 *  - TURN credentials live only in local variables of `run()`: never in a log, an error, an outcome or a store;
 *  - the public IP is returned to the caller only; this module never logs or sends it;
 *  - candidate strings are untrusted: a defensive parser ignores anything that is not a well-formed candidate line.
 */
import { sanitizeIceConfig, toRtcConfiguration } from './iceServers';

export type ProbeTransport = 'udp' | 'tcp' | 'tls';

export interface IceProbeResult {
  /** The configuration listed at least one `stun:`/`turn:` server able to answer a binding request. */
  stunConfigured: boolean;
  turnConfigured: boolean;
  /** A `srflx` candidate was gathered. */
  stun: boolean;
  /** A `relay` candidate was gathered (the TURN allocation succeeded). */
  turn: boolean;
  /** Relay transports seen; empty when the browser does not expose them. */
  turnTransports: ProbeTransport[];
  /** Validated IP text from the `srflx` candidate; personal data, shown to the user only. */
  publicIp: string | null;
  stunMs: number | null;
  turnMs: number | null;
  totalMs: number;
  /** The timeout ended the gathering before it completed. */
  timedOut: boolean;
  /** The server's policy is relay-only (calls never use STUN candidates); the probe gathers everything anyway. */
  relayOnly: boolean;
}

export type IceProbeErrorReason = 'auth' | 'rate_limited' | 'turn_disabled' | 'timeout' | 'server' | 'network' | 'invalid' | 'unsupported' | 'internal';

export type IceProbeOutcome =
  | { kind: 'done'; result: IceProbeResult }
  | { kind: 'error'; reason: IceProbeErrorReason; retryAfterSec?: number }
  | { kind: 'cancelled' };

export interface IceProbeHandle {
  readonly result: Promise<IceProbeOutcome>;
  cancel(): void;
}

export const PROBE_TIMEOUT_MS = 8_000;
/** Budget of the HTTP phase (request + body); an endpoint that never answers ends the test with `timeout`. */
export const PROBE_HTTP_TIMEOUT_MS = 10_000;
const AUTH_MAX = 2_048;
export const PROBE_CREDENTIAL_TTL_SEC = 300;
export const RETRY_AFTER_MAX_SEC = 3_600;

/** `Retry-After` from the server: finite, > 0, capped; anything else is unknown. */
export function clampRetryAfterSec(raw: unknown): number | undefined {
  const n = typeof raw === 'string' ? (/^\d{1,9}$/.test(raw.trim()) ? Number(raw.trim()) : NaN) : typeof raw === 'number' ? raw : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.ceil(n), RETRY_AFTER_MAX_SEC);
}

export type CandidateKind = 'host' | 'srflx' | 'prflx' | 'relay';

export interface ParsedCandidate {
  kind: CandidateKind;
  protocol: 'udp' | 'tcp';
  /** Validated literal IP (v4 or v6) or null (mDNS name, hostile text). */
  address: string | null;
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6 = /^[0-9a-f:.]{2,45}$/i;

/** True for a literal IPv4/IPv6 text; false for hostnames, mDNS names and everything else. */
export function isIpLiteral(s: string): boolean {
  if (IPV4.test(s)) return true;
  return s.includes(':') && IPV6.test(s) && /^[0-9a-f]{0,4}(?::[0-9a-f.]{0,4}){2,7}$/i.test(s);
}

/**
 * Defensive parser of an SDP candidate attribute (`candidate:<f> <comp> <proto> <prio> <addr> <port> typ <type> ...`).
 * Bounded length, strict token shapes; returns `null` for anything else.
 */
export function parseCandidate(line: unknown): ParsedCandidate | null {
  if (typeof line !== 'string' || line.length === 0 || line.length > 512) return null;
  const body = line.startsWith('a=') ? line.slice(2) : line;
  const parts = body.split(' ');
  if (parts.length < 8 || !/^candidate:[\w+/-]{1,32}$/.test(parts[0] ?? '')) return null;
  const proto = (parts[2] ?? '').toLowerCase();
  const address = parts[4] ?? '';
  const port = parts[5] ?? '';
  if ((proto !== 'udp' && proto !== 'tcp') || !/^\d{1,5}$/.test(port) || Number(port) > 65535) return null;
  if (!/^\d{1,10}$/.test(parts[3] ?? '') || parts[6] !== 'typ') return null;
  const kind = parts[7];
  if (kind !== 'host' && kind !== 'srflx' && kind !== 'prflx' && kind !== 'relay') return null;
  return { kind, protocol: proto, address: address.length <= 45 && isIpLiteral(address) ? address : null };
}

// ---- ports -------------------------------------------------------------------------------------------------------

export interface ProbeCandidateEvent {
  candidate: { candidate?: string; relayProtocol?: string | null } | null;
}

/** The subset of `RTCPeerConnection` the probe uses. */
export interface ProbePc {
  onicecandidate: ((ev: ProbeCandidateEvent) => void) | null;
  onicegatheringstatechange: (() => void) | null;
  readonly iceGatheringState: string;
  createDataChannel(label: string): unknown;
  createOffer(): Promise<unknown>;
  setLocalDescription(description?: unknown): Promise<void>;
  close(): void;
}

export interface ProbeTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface IceProbeOptions {
  fetchImpl?: typeof fetch;
  createPc?: (configuration: RTCConfiguration) => ProbePc;
  timers?: ProbeTimers;
  now?: () => number;
  timeoutMs?: number;
  httpTimeoutMs?: number;
  /**
   * Session credential for participants who are not signed in with the cookie: returns the full header value
   * (`Bearer <apiToken>`). Never logged, stored or echoed. Absent by default.
   */
  getAuthorization?: () => string | undefined;
  /**
   * An `ICEConfig` the caller already holds (the room welcome): when valid and not expired the endpoint is not called.
   * Untrusted: it goes through `sanitizeIceConfig` like a server answer.
   */
  iceConfig?: () => unknown;
  /** Credentials endpoint; same origin only. */
  url?: string;
}

const REAL_TIMERS: ProbeTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

function defaultCreatePc(configuration: RTCConfiguration): ProbePc {
  return new RTCPeerConnection(configuration) as unknown as ProbePc;
}

const TURN_URL = /^turns?:/i;
const STUN_URL = /^(?:stuns?|turns?):/i;

function transportOf(v: unknown): ProbeTransport | null {
  return v === 'udp' || v === 'tcp' || v === 'tls' ? v : null;
}

/** Stable error code of an error body (`{code}`), only when it is a known short token; never the server's message. */
async function errorCodeOf(res: Response): Promise<string | null> {
  try {
    const b: unknown = await res.json();
    const c = typeof b === 'object' && b !== null ? (b as { code?: unknown }).code : undefined;
    return typeof c === 'string' && /^[a-z_]{1,32}\.[a-z_]{1,48}$/.test(c) ? c : null;
  } catch {
    return null;
  }
}

/** Starts a probe. Never throws: every failure is an outcome. */
export function startIceProbe(options: IceProbeOptions = {}): IceProbeHandle {
  const timers = options.timers ?? REAL_TIMERS;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const createPc = options.createPc ?? defaultCreatePc;
  const url = options.url ?? `/api/v1/turn/credentials?ttl=${String(PROBE_CREDENTIAL_TTL_SEC)}`;
  const abort = new AbortController();
  const httpTimeoutMs = options.httpTimeoutMs ?? PROBE_HTTP_TIMEOUT_MS;
  let httpTimer: unknown = null;
  let pc: ProbePc | null = null;
  let timer: unknown = null;
  const fin = { settled: false };
  /** A function, so that narrowing from an earlier check does not survive an `await`. */
  const isSettled = (): boolean => fin.settled;
  let finish: (outcome: IceProbeOutcome) => void = () => undefined;

  const release = (): void => {
    if (httpTimer !== null) {
      timers.clearTimeout(httpTimer);
      httpTimer = null;
    }
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    const p = pc;
    pc = null;
    if (p !== null) {
      p.onicecandidate = null;
      p.onicegatheringstatechange = null;
      try {
        p.close();
      } catch {
        // already closed
      }
    }
  };

  const result = new Promise<IceProbeOutcome>((resolve) => {
    finish = (outcome) => {
      if (fin.settled) return;
      fin.settled = true;
      release();
      abort.abort();
      resolve(outcome);
    };
  });

  const run = async (): Promise<void> => {
    const t0 = now();
    let body: unknown;
    const held = options.iceConfig?.();
    const heldClean = held === undefined ? null : sanitizeIceConfig(held);
    let clean = heldClean !== null && heldClean.config.expiresAt > now() ? heldClean : null;
    if (clean === null) {
      httpTimer = timers.setTimeout(() => {
        finish({ kind: 'error', reason: 'timeout' });
      }, httpTimeoutMs);
      const headers: Record<string, string> = { Accept: 'application/json' };
      const auth = options.getAuthorization?.();
      if (typeof auth === 'string' && auth.length <= AUTH_MAX && /^Bearer [\w.~+/=-]+$/.test(auth)) headers['Authorization'] = auth;
      let res: Response;
      try {
        res = await doFetch(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers, signal: abort.signal });
      } catch {
        finish({ kind: 'error', reason: 'network' });
        return;
      }
      if (isSettled()) return;
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) finish({ kind: 'error', reason: 'auth' });
        else if (res.status === 429) {
          const retry = clampRetryAfterSec(res.headers.get('Retry-After'));
          finish({ kind: 'error', reason: 'rate_limited', ...(retry === undefined ? {} : { retryAfterSec: retry }) });
        } else if (res.status === 503 && (await errorCodeOf(res)) === 'turn.disabled') finish({ kind: 'error', reason: 'turn_disabled' });
        else finish({ kind: 'error', reason: 'server' });
        return;
      }
      try {
        body = await res.json();
      } catch {
        finish({ kind: 'error', reason: 'invalid' });
        return;
      }
      if (isSettled()) return;
      clean = sanitizeIceConfig(body);
      body = undefined;
      timers.clearTimeout(httpTimer);
      httpTimer = null;
    }
    if (clean === null) {
      finish({ kind: 'error', reason: 'invalid' });
      return;
    }
    const urls = clean.config.servers.flatMap((s) => s.urls);
    const stunConfigured = urls.some((u) => STUN_URL.test(u));
    const turnConfigured = urls.some((u) => TURN_URL.test(u));
    const relayOnly = clean.config.transportPolicy === 'relay';
    // Relay-only policy would hide the srflx candidate: the probe always gathers everything.
    const configuration: RTCConfiguration = { ...toRtcConfiguration(clean.config), iceTransportPolicy: 'all' };

    const state = { srflxAt: null as number | null, relayAt: null as number | null, ip: null as string | null, transports: new Set<ProbeTransport>(), timedOut: false };
    const conclude = (): void => {
      const end = now();
      finish({
        kind: 'done',
        result: {
          stunConfigured,
          turnConfigured,
          stun: state.srflxAt !== null,
          turn: state.relayAt !== null,
          turnTransports: [...state.transports],
          publicIp: state.ip,
          stunMs: state.srflxAt === null ? null : Math.max(0, state.srflxAt - t0),
          turnMs: state.relayAt === null ? null : Math.max(0, state.relayAt - t0),
          totalMs: Math.max(0, end - t0),
          timedOut: state.timedOut,
          relayOnly,
        },
      });
    };

    try {
      const p = createPc(configuration);
      pc = p;
      p.onicecandidate = (ev) => {
        if (fin.settled) return;
        if (ev.candidate === null) {
          conclude();
          return;
        }
        const parsed = parseCandidate(ev.candidate.candidate);
        if (parsed === null) return;
        if (parsed.kind === 'srflx' && state.srflxAt === null) {
          state.srflxAt = now();
          state.ip = parsed.address;
        } else if (parsed.kind === 'relay') {
          state.relayAt ??= now();
          const tr = transportOf(ev.candidate.relayProtocol);
          if (tr !== null) state.transports.add(tr);
        }
        if (state.srflxAt !== null && state.relayAt !== null) conclude();
      };
      p.onicegatheringstatechange = () => {
        if (!fin.settled && p.iceGatheringState === 'complete') conclude();
      };
      timer = timers.setTimeout(() => {
        state.timedOut = true;
        conclude();
      }, timeoutMs);
      p.createDataChannel('aedes-probe');
      const offer = await p.createOffer();
      if (isSettled()) return;
      await p.setLocalDescription(offer);
    } catch {
      finish({ kind: 'error', reason: pc === null ? 'unsupported' : 'internal' });
    }
  };

  void run().catch(() => {
    finish({ kind: 'error', reason: 'internal' });
  });

  return {
    result,
    cancel: () => {
      finish({ kind: 'cancelled' });
    },
  };
}
