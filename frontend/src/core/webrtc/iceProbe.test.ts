import { describe, expect, it, vi } from 'vitest';

import { clampRetryAfterSec, isIpLiteral, parseCandidate, startIceProbe, type ProbeCandidateEvent, type ProbePc, type ProbeTimers } from './iceProbe';

const CONFIG = {
  servers: [
    { urls: ['stun:turn.example:3478'] },
    { urls: ['turn:turn.example:3478?transport=udp', 'turns:turn.example:5349?transport=tcp'], username: '1:peer', credential: 'SECRET-CRED' },
  ],
  transportPolicy: 'relay',
  expiresAt: 1,
};

const SRFLX = 'candidate:1 1 udp 1686052607 203.0.113.9 51000 typ srflx raddr 0.0.0.0 rport 0';
const RELAY = 'candidate:2 1 udp 41885439 198.51.100.4 49152 typ relay raddr 0.0.0.0 rport 0';
const HOST = 'candidate:0 1 udp 2122260223 192.168.1.5 50000 typ host';

class FakePc implements ProbePc {
  onicecandidate: ((ev: ProbeCandidateEvent) => void) | null = null;
  onicegatheringstatechange: (() => void) | null = null;
  iceGatheringState = 'new';
  closed = 0;
  channels: string[] = [];
  config: RTCConfiguration;
  constructor(config: RTCConfiguration) { this.config = config; }
  createDataChannel(l: string) { this.channels.push(l); return {}; }
  createOffer() { return Promise.resolve({ type: 'offer', sdp: 'x' }); }
  setLocalDescription() { return Promise.resolve(); }
  close() { this.closed++; }
  emit(candidate: string | null, relayProtocol?: string) {
    this.onicecandidate?.({ candidate: candidate === null ? null : { candidate, ...(relayProtocol ? { relayProtocol } : {}) } });
  }
}

function harness(response: () => Promise<Response> = () => Promise.resolve(Response.json(CONFIG))) {
  let clock = 1000;
  const pcs: FakePc[] = [];
  const timeouts = new Map<number, () => void>();
  let id = 0;
  const timers: ProbeTimers = {
    setTimeout: (fn) => { timeouts.set(++id, fn); return id; },
    clearTimeout: (h) => { timeouts.delete(h as number); },
  };
  const fetchMock = vi.fn<(...args: unknown[]) => Promise<Response>>(() => response());
  const fetchImpl = fetchMock as unknown as typeof fetch;
  const start = (extra = {}) => startIceProbe({ fetchImpl, timers, now: () => clock, createPc: (c) => { const p = new FakePc(c); pcs.push(p); return p; }, ...extra });
  const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const pc = (i = 0): FakePc => { const p = pcs[i]; if (p === undefined) throw new Error('no pc'); return p; };
  const fire = (): void => { const f = [...timeouts.values()][0]; if (f === undefined) throw new Error('no timer'); f(); };
  return { start, pcs, timeouts, fetchImpl, fetchMock, pc, fire, advance: (ms: number) => { clock += ms; }, tick };
}

describe('parseCandidate', () => {
  it('parses well-formed candidates', () => {
    expect(parseCandidate(SRFLX)).toEqual({ kind: 'srflx', protocol: 'udp', address: '203.0.113.9' });
    expect(parseCandidate(`a=${RELAY}`)?.kind).toBe('relay');
    expect(parseCandidate('candidate:3 1 udp 1 abcd-1234.local 5000 typ host')).toEqual({ kind: 'host', protocol: 'udp', address: null });
    expect(parseCandidate('candidate:4 1 tcp 1 2001:db8::1 9 typ srflx')?.address).toBe('2001:db8::1');
  });
  it('ignores hostile or malformed input', () => {
    for (const bad of [null, 5, '', 'x'.repeat(600), 'candidate:1 1 udp 1 1.2.3.4 99999 typ host', 'candidate:1 1 sctp 1 1.2.3.4 9 typ host', 'candidate:1 1 udp 1 1.2.3.4 9 typ evil', 'candidate:1 1 udp x 1.2.3.4 9 typ host', '<script>alert(1)</script> 1 2 3 4 5 6 7', 'candidate:<b> 1 udp 1 1.2.3.4 9 typ host']) {
      expect(parseCandidate(bad)).toBeNull();
    }
    expect(parseCandidate('candidate:1 1 udp 1 <img/onerror=1> 9 typ srflx')?.address).toBeNull();
  });
  it('isIpLiteral', () => {
    expect(isIpLiteral('1.2.3.4')).toBe(true);
    expect(isIpLiteral('999.1.1.1')).toBe(false);
    expect(isIpLiteral('::1')).toBe(true);
    expect(isIpLiteral('a:b')).toBe(false);
  });
});

describe('clampRetryAfterSec', () => {
  it('is finite, positive and capped', () => {
    expect(clampRetryAfterSec('30')).toBe(30);
    expect(clampRetryAfterSec('0')).toBeUndefined();
    expect(clampRetryAfterSec('-4')).toBeUndefined();
    expect(clampRetryAfterSec('abc')).toBeUndefined();
    expect(clampRetryAfterSec(null)).toBeUndefined();
    expect(clampRetryAfterSec('99999999')).toBe(3600);
    expect(clampRetryAfterSec(Infinity)).toBeUndefined();
  });
});

describe('startIceProbe', () => {
  it('gathers srflx and relay, reports the IP and closes the PC; media-free and policy forced to all', async () => {
    const h = harness();
    const probe = h.start();
    await h.tick();
    const pc = h.pc();
    expect(h.pcs).toHaveLength(1);
    expect(pc.channels).toEqual(['aedes-probe']);
    expect(pc.config.iceTransportPolicy).toBe('all');
    pc.emit(HOST);
    h.advance(40);
    pc.emit(SRFLX);
    h.advance(60);
    pc.emit(RELAY, 'tls');
    const out = await probe.result;
    expect(out).toEqual({ kind: 'done', result: { stunConfigured: true, turnConfigured: true, stun: true, turn: true, publicIp: '203.0.113.9', stunMs: 40, turnMs: 100, totalMs: 100, turnTransports: ['tls'], timedOut: false, relayOnly: true } });
    expect(pc.closed).toBe(1);
    expect(h.timeouts.size).toBe(0);
    expect(JSON.stringify(out)).not.toContain('SECRET-CRED');
  });

  it('TURN unreachable: the timeout concludes explicitly with turn=false', async () => {
    const h = harness();
    const probe = h.start();
    await h.tick();
    h.pc().emit(SRFLX);
    h.advance(8000);
    h.fire();
    const out = await probe.result;
    expect(out).toMatchObject({ kind: 'done', result: { stun: true, turn: false, timedOut: true, totalMs: 8000 } });
    expect(h.pc().closed).toBe(1);
    expect(h.timeouts.size).toBe(0);
  });

  it('end of gathering ends the probe before the timeout', async () => {
    const h = harness();
    const probe = h.start();
    await h.tick();
    h.pc().emit(null);
    expect(await probe.result).toMatchObject({ kind: 'done', result: { stun: false, turn: false, timedOut: false, relayOnly: true } });
    expect(h.pc().closed).toBe(1);
  });

  it('cancel closes the PC and the timer; late events are ignored', async () => {
    const h = harness();
    const probe = h.start();
    await h.tick();
    probe.cancel();
    expect(await probe.result).toEqual({ kind: 'cancelled' });
    expect(h.pc().closed).toBe(1);
    expect(h.timeouts.size).toBe(0);
    h.pc().emit(SRFLX);
    probe.cancel();
    expect(h.pc().closed).toBe(1);
  });

  it('cancel while the request is in flight creates no PC', async () => {
    let resolve: (r: Response) => void = () => undefined;
    const h = harness(() => new Promise<Response>((r) => { resolve = r; }));
    const probe = h.start();
    probe.cancel();
    resolve(Response.json(CONFIG));
    await h.tick();
    expect(await probe.result).toEqual({ kind: 'cancelled' });
    expect(h.pcs).toHaveLength(0);
  });

  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [500, 'server'],
    [503, 'server'],
  ])('HTTP %i is %s, no PC', async (status, reason) => {
    const h = harness(() => Promise.resolve(new Response('{}', { status })));
    expect(await h.start().result).toEqual({ kind: 'error', reason });
    expect(h.pcs).toHaveLength(0);
  });

  it('429 carries a clamped Retry-After', async () => {
    const h = harness(() => Promise.resolve(new Response('{}', { status: 429, headers: { 'Retry-After': '999999' } })));
    expect(await h.start().result).toEqual({ kind: 'error', reason: 'rate_limited', retryAfterSec: 3600 });
    const h2 = harness(() => Promise.resolve(new Response('{}', { status: 429, headers: { 'Retry-After': 'soon' } })));
    expect(await h2.start().result).toEqual({ kind: 'error', reason: 'rate_limited' });
  });

  it('network failure, invalid body and unsupported PC are errors', async () => {
    expect(await harness(() => Promise.reject(new TypeError('x'))).start().result).toEqual({ kind: 'error', reason: 'network' });
    expect(await harness(() => Promise.resolve(Response.json({ servers: 'no' }))).start().result).toEqual({ kind: 'error', reason: 'invalid' });
    expect(await harness(() => Promise.resolve(new Response('not json'))).start().result).toEqual({ kind: 'error', reason: 'invalid' });
    const h = harness();
    expect(await h.start({ createPc: () => { throw new Error('no rtc'); } }).result).toEqual({ kind: 'error', reason: 'unsupported' });
  });

  it('a failing offer closes the PC', async () => {
    const h = harness();
    const probe = h.start({ createPc: (c: RTCConfiguration) => { const p = new FakePc(c); p.createOffer = () => Promise.reject(new Error('boom')); h.pcs.push(p); return p; } });
    expect(await probe.result).toEqual({ kind: 'error', reason: 'internal' });
    expect(h.pc().closed).toBe(1);
    expect(h.timeouts.size).toBe(0);
  });

  it('no TURN in the configuration is reported as not configured', async () => {
    const h = harness(() => Promise.resolve(Response.json({ servers: [{ urls: ['stun:s:3478'] }], transportPolicy: 'all', expiresAt: 1 })));
    const probe = h.start();
    await h.tick();
    h.pc().emit(null);
    expect(await probe.result).toMatchObject({ kind: 'done', result: { turnConfigured: false, turn: false } });
  });

  it('requests a short TTL from the same origin without caching', () => {
    const h = harness();
    h.start().cancel();
    const call = h.fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('/api/v1/turn/credentials?ttl=300');
    expect(call[1]).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
  });
});

describe('startIceProbe (HTTP phase)', () => {
  it('a fetch that never answers ends with timeout and aborts the request', async () => {
    let signal: AbortSignal | undefined;
    const h = harness(() => new Promise<Response>(() => undefined));
    const probe = h.start({ fetchImpl: ((_u: string, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => undefined); }) as unknown as typeof fetch });
    await h.tick();
    h.fire();
    expect(await probe.result).toEqual({ kind: 'error', reason: 'timeout' });
    expect(signal?.aborted).toBe(true);
    expect(h.timeouts.size).toBe(0);
    expect(h.pcs).toHaveLength(0);
  });

  it('a body that never arrives ends with timeout', async () => {
    const hanging = { ok: true, status: 200, headers: new Headers(), json: () => new Promise<unknown>(() => undefined) } as unknown as Response;
    const h = harness(() => Promise.resolve(hanging));
    const probe = h.start();
    await h.tick();
    h.fire();
    expect(await probe.result).toEqual({ kind: 'error', reason: 'timeout' });
  });

  it('cancel and abort: the request signal is aborted', () => {
    let signal: AbortSignal | undefined;
    const h = harness();
    const probe = h.start({ fetchImpl: ((_u: string, init?: RequestInit) => { signal = init?.signal ?? undefined; return new Promise<Response>(() => undefined); }) as unknown as typeof fetch });
    expect(signal?.aborted).toBe(false);
    probe.cancel();
    expect(signal?.aborted).toBe(true);
  });

  it('503 turn.disabled is turn_disabled; other 503 bodies and messages are not trusted', async () => {
    const mk = (body: unknown) => harness(() => Promise.resolve(new Response(JSON.stringify(body), { status: 503 })));
    expect(await mk({ code: 'turn.disabled', message: '<b>x</b>' }).start().result).toEqual({ kind: 'error', reason: 'turn_disabled' });
    expect(await mk({ code: 'server.busy' }).start().result).toEqual({ kind: 'error', reason: 'server' });
    expect(await mk({ code: '<script>' }).start().result).toEqual({ kind: 'error', reason: 'server' });
    expect(await harness(() => Promise.resolve(new Response('nope', { status: 503 }))).start().result).toEqual({ kind: 'error', reason: 'server' });
    expect(await harness(() => Promise.resolve(new Response(JSON.stringify({ code: 'turn.disabled' }), { status: 500 }))).start().result).toEqual({ kind: 'error', reason: 'server' });
  });

  it('sends the session credential only when well formed, and never returns it', async () => {
    const h = harness();
    const probe = h.start({ getAuthorization: () => 'Bearer tok.en-1' });
    await h.tick();
    const init = h.fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer tok.en-1');
    h.pc().emit(null);
    expect(JSON.stringify(await probe.result)).not.toContain('tok.en-1');
    for (const bad of ['tok', 'Bearer a b', 'Bearer x\r\nX: y', `Bearer ${'a'.repeat(3000)}`, undefined]) {
      const g = harness();
      g.start({ getAuthorization: () => bad }).cancel();
      const i = g.fetchMock.mock.calls[0]?.[1] as RequestInit;
      expect((i.headers as Record<string, string>)['Authorization']).toBeUndefined();
    }
  });

  it('a valid held configuration skips the endpoint; an expired or hostile one does not', async () => {
    const now = 1_000_000;
    const held = { ...CONFIG, transportPolicy: 'all', expiresAt: now + 60_000 };
    const h = harness();
    const probe = h.start({ iceConfig: () => held, now: () => now });
    await h.tick();
    expect(h.fetchMock).not.toHaveBeenCalled();
    h.pc().emit(null);
    expect(await probe.result).toMatchObject({ kind: 'done', result: { relayOnly: false } });
    for (const bad of [{ ...held, expiresAt: now - 1 }, { servers: 'x' }, 'x']) {
      const g = harness();
      g.start({ iceConfig: () => bad, now: () => now }).cancel();
      expect(g.fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('reports relay-only policy', async () => {
    const h = harness();
    const probe = h.start();
    await h.tick();
    h.pc().emit(null);
    expect(await probe.result).toMatchObject({ result: { relayOnly: true } });
  });
});
