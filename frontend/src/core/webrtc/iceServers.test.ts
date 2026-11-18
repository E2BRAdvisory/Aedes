import { describe, expect, it } from 'vitest';
import { createEventBus, type CoreEvents } from '../events/EventBus';
import type { ICEConfig } from '../signaling/protocol.gen';
import { ICE_MAX_SERVERS, ICE_MAX_URLS, sanitizeIceConfig, ICE_BACKOFF_BASE_MS, ICE_BACKOFF_CAP_MS, ICE_REFRESH_LEAD_MS, ICE_REFRESH_MIN_GAP_MS, IceServerService, iceRefreshPortFor, toRtcConfiguration } from './iceServers';
import { FakeClock, settle } from './testing/FakePeerConnection';
import { MeshNet } from './testing/meshNet';

const HOUR = 3_600_000;
const turn = (expiresAt: number, credential = 'cred-SECRET'): ICEConfig => ({
  servers: [{ urls: ['stun:s.example:3478'] }, { urls: ['turn:t.example:3478'], username: `${String(expiresAt)}:p`, credential }],
  transportPolicy: 'all',
  expiresAt,
});

interface Rig {
  clock: FakeClock;
  applied: RTCConfiguration[];
  warnings: unknown[][];
  requests: number;
  results: unknown[];
  service: IceServerService;
}
function rig(): Rig {
  const clock = new FakeClock();
  const r: Rig = { clock, applied: [], warnings: [], requests: 0, results: [], service: undefined as unknown as IceServerService };
  r.service = new IceServerService({
    clock,
    apply: (c) => r.applied.push(c),
    logger: { warn: (...a) => r.warnings.push(a) },
    random: () => 0.5,
    refresh: () => {
      r.requests++;
      const next = r.results.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
  });
  return r;
}

describe('toRtcConfiguration', () => {
  it('maps servers, credentials and the transport policy', () => {
    expect(toRtcConfiguration(turn(1))).toEqual({
      iceServers: [{ urls: ['stun:s.example:3478'] }, { urls: ['turn:t.example:3478'], username: '1:p', credential: 'cred-SECRET' }],
      iceTransportPolicy: 'all',
    });
    expect(toRtcConfiguration({ ...turn(1), transportPolicy: 'relay' }).iceTransportPolicy).toBe('relay');
  });
});

describe('IceServerService refresh timer', () => {
  it('arms at expiresAt - 1 h, asks once, applies the answer and re-arms from it', async () => {
    const r = rig();
    const now = r.clock.now();
    r.service.accept(turn(now + 12 * HOUR), false);
    expect(r.applied).toHaveLength(1);
    r.clock.advance(11 * HOUR - 1);
    await settle();
    expect(r.requests).toBe(0);
    r.results.push(turn(now + 24 * HOUR, 'cred2'));
    r.clock.advance(1);
    await settle();
    expect(r.requests).toBe(1);
    expect(r.applied).toHaveLength(2);
    expect((r.applied[1]?.iceServers?.[1] as { credential: string }).credential).toBe('cred2');
    expect(r.service.pendingTimers).toBe(1);
    // the answer expires at +24 h: the next refresh is due at +23 h
    r.clock.advance(11 * HOUR);
    await settle();
    expect(r.requests).toBe(1);
    r.results.push(turn(now + 36 * HOUR));
    r.clock.advance(HOUR);
    await settle();
    expect(r.requests).toBe(2);
    expect(r.service.refreshCount).toBe(2);
  });

  it('a configuration that already is inside the last hour refreshes at once (e.g. after a long sleep)', async () => {
    const r = rig();
    r.results.push(turn(r.clock.now() + 11 * HOUR));
    r.service.accept(turn(r.clock.now() + HOUR / 2), false);
    r.clock.advance(0);
    await settle();
    expect(r.requests).toBe(1);
  });

  it('a short server TTL does not turn into a refresh storm (minimum gap, then half the remaining time)', async () => {
    const r = rig();
    const now = r.clock.now();
    for (let i = 0; i < 20; i++) r.results.push(turn(now + 10 * 60_000 + i)); // always 10 min: inside the lead
    r.service.accept(turn(now + 10 * 60_000), false);
    r.clock.advance(0);
    await settle();
    expect(r.requests).toBe(1);
    for (let t = 0; t < 4 * 60; t += 30) {
      r.clock.advance(30_000);
      await settle();
    }
    expect(r.requests).toBeLessThanOrEqual(2); // 1 per max(60 s, remaining/2 = 5 min) at most
    expect(ICE_REFRESH_MIN_GAP_MS).toBe(60_000);
  });

  it('backs off exponentially on failure (5 s, 10 s, 20 s ... capped), resets after a success, never storms', async () => {
    const r = rig();
    const now = r.clock.now();
    r.results.push(new Error('x'), new Error('x'), new Error('x'));
    r.service.accept(turn(now + HOUR / 2), false);
    r.clock.advance(0);
    await settle();
    expect(r.requests).toBe(1);
    r.clock.advance(ICE_BACKOFF_BASE_MS - 1);
    await settle();
    expect(r.requests).toBe(1);
    r.clock.advance(1);
    await settle();
    expect(r.requests).toBe(2);
    r.clock.advance(2 * ICE_BACKOFF_BASE_MS);
    await settle();
    expect(r.requests).toBe(3);
    r.clock.advance(4 * ICE_BACKOFF_BASE_MS - 1);
    await settle();
    expect(r.requests).toBe(3);
    r.results.push(turn(now + 12 * HOUR));
    r.clock.advance(1);
    await settle();
    expect(r.requests).toBe(4);
    expect(r.service.refreshCount).toBe(1);
    // success: the following delay is the normal one (11 h), not a backoff
    r.clock.advance(ICE_REFRESH_LEAD_MS);
    await settle();
    expect(r.requests).toBe(4);
    // cap
    const slow = rig();
    for (let i = 0; i < 30; i++) slow.results.push(new Error('x'));
    slow.service.accept(turn(slow.clock.now() + HOUR / 2), false);
    for (let i = 0; i < 12; i++) {
      slow.clock.advance(ICE_BACKOFF_CAP_MS);
      await settle();
    }
    expect(slow.requests).toBeGreaterThan(8);
    expect(slow.requests).toBeLessThanOrEqual(13); // at most once per cap interval after the ramp-up
  });

  it('an empty or malformed answer counts as a failure', async () => {
    const r = rig();
    r.results.push(undefined, { servers: 'x' });
    r.service.accept(turn(r.clock.now() + HOUR / 2), false);
    r.clock.advance(0);
    await settle();
    r.clock.advance(ICE_BACKOFF_BASE_MS);
    await settle();
    expect(r.requests).toBe(2);
    expect(r.applied).toHaveLength(1);
  });

  it('never logs credentials, usernames or error messages', async () => {
    const r = rig();
    const err = Object.assign(new Error('relay said credential=cred-SECRET'), { name: 'SignalingRequestError', code: 'rate.limited' });
    r.results.push(err);
    r.service.accept(turn(r.clock.now() + HOUR / 2, 'cred-SECRET'), false);
    r.clock.advance(0);
    await settle();
    const logged = JSON.stringify(r.warnings);
    expect(logged).toContain('SignalingRequestError:rate.limited');
    expect(logged).not.toContain('SECRET');
    expect(logged).not.toContain('turn:t.example');
  });

  it('STUN-only configurations have nothing to refresh; an older configuration never shortens the validity', () => {
    const r = rig();
    r.service.accept({ servers: [{ urls: ['stun:s.example'] }], transportPolicy: 'all', expiresAt: r.clock.now() + 1000 }, false);
    expect(r.service.pendingTimers).toBe(0);
    const later = turn(r.clock.now() + 12 * HOUR);
    r.service.accept(later, false);
    r.service.accept(turn(r.clock.now() + HOUR / 2), false); // a late welcome with older credentials
    expect(r.applied).toHaveLength(2);
    expect(r.service.pendingTimers).toBe(1);
  });

  it('dispose() cancels the timer, ignores an answer that arrives later and detaches from the bus', async () => {
    const r = rig();
    const bus = createEventBus();
    r.service.bind(bus);
    expect(bus.listenerCount()).toBe(4);
    let release: (v: unknown) => void = () => undefined;
    const slow = new IceServerService({ clock: r.clock, apply: (c) => r.applied.push(c), refresh: () => new Promise((res) => { release = res; }) });
    slow.accept(turn(r.clock.now() + HOUR / 2), false);
    r.clock.advance(0);
    await settle();
    slow.dispose();
    release(turn(r.clock.now() + 12 * HOUR));
    await settle();
    expect(r.applied).toHaveLength(1); // only the configuration accepted before dispose
    expect(r.clock.pending).toBe(0);
    r.service.accept(turn(r.clock.now() + 12 * HOUR), false);
    expect(r.service.pendingTimers).toBe(1);
    r.service.dispose();
    expect(r.service.pendingTimers).toBe(0);
    expect(bus.listenerCount()).toBe(0);
    r.service.accept(turn(r.clock.now() + 12 * HOUR), false); // disposed: inert
    expect(r.clock.pending).toBe(0);
  });

  it('takes the configuration of session.welcome and room.joined from the bus', () => {
    const r = rig();
    const bus = createEventBus();
    r.service.bind(bus);
    const ice = turn(r.clock.now() + 12 * HOUR);
    bus.emit('session.welcome', { type: 'session.welcome', payload: { ice } } as unknown as CoreEvents['session.welcome']);
    bus.emit('room.joined', { type: 'room.joined', payload: { ice } } as unknown as CoreEvents['room.joined']);
    expect(r.applied).toHaveLength(2);
  });

  it('the signaling adapter resolves the ack result and refuses anything else', async () => {
    const ok = iceRefreshPortFor({ request: () => Promise.resolve({ kind: 'ack', result: { a: 1 } }) });
    await expect(ok()).resolves.toEqual({ a: 1 });
    const typed = iceRefreshPortFor({ request: () => Promise.resolve({ kind: 'typed' }) });
    await expect(typed()).resolves.toBeUndefined();
  });
});

describe('ICE configuration through the mesh engine', () => {
  it('room.joined.ice is applied before the sessions of that frame exist; a refresh reaches every live PC', async () => {
    const net = new MeshNet();
    const n1 = net.add(1, { engine: true });
    const n2 = net.add(2, { engine: true });
    const now = net.clock.now();
    const ice = turn(now + 2 * HOUR);
    const joined = (node: typeof n1, peers: string[]): void => {
      node.joined = true;
      node.bus.emit('room.joined', { type: 'room.joined', payload: { roomId: 'r', mainRoomId: 'r', resumed: false, self: { peerId: node.id }, peers: peers.map((peerId) => ({ peerId })), ice } } as unknown as CoreEvents['room.joined']);
    };
    joined(n1, []);
    n2.joined = true;
    joined(n2, [n1.id]);
    n1.bus.emit('room.peer.joined', { type: 'room.peer.joined', payload: { peer: { peerId: n2.id } } } as unknown as CoreEvents['room.peer.joined']);
    await net.drain();
    expect(n2.factory.created[0]?.configuration).toEqual(toRtcConfiguration(ice));
    expect(n1.factory.created[0]?.configuration).toEqual(toRtcConfiguration(ice));
    // 1 h before expiry: session.ice_refresh, then setConfiguration on every PC
    const fresh = turn(now + 14 * HOUR, 'fresh');
    n2.refreshResult = fresh;
    net.clock.advance(HOUR);
    await net.drain();
    expect(n2.requests).toBe(1);
    expect((n2.factory.created[0]?.configuration.iceServers?.[1] as { credential: string }).credential).toBe('fresh');
    // leaving cancels the timer
    n2.engine?.dispose();
    n1.engine?.dispose();
    expect(net.clock.pending).toBe(0);
  });
});

describe('untrusted ICEConfig is validated', () => {
  const cfg = (servers: unknown, extra: Record<string, unknown> = {}): ICEConfig => ({ servers, transportPolicy: 'all', expiresAt: 5_000_000, ...extra }) as unknown as ICEConfig;

  it('keeps stun/stuns/turn/turns, normalises a single string to a one-element array (never split) and drops http:/javascript:', () => {
    const out = sanitizeIceConfig(cfg([{ urls: 'stun:a.example:3478' }, { urls: ['http://evil.example', 'javascript:alert(1)'] }, { urls: ['turns:t.example:443', 'data:x', 'TURN:up.example'], username: 'u', credential: 'c' }, { urls: [] }, { urls: 7 }, null, 'stun:x']));
    expect(out?.config.servers).toEqual([{ urls: ['stun:a.example:3478'] }, { urls: ['turns:t.example:443', 'TURN:up.example'], username: 'u', credential: 'c' }]);
    expect(out?.dropped).toBe(5);
  });
  it('rejects non-string credentials and oversized fields, and caps servers (8) and urls (16)', () => {
    expect(sanitizeIceConfig(cfg([{ urls: ['turn:t'], username: 5 }, { urls: ['turn:t'], credential: 'x'.repeat(600) }, { urls: ['stun:' + 'a'.repeat(600)] }]))).toBeNull();
    const many = Array.from({ length: 50 }, (_, i) => ({ urls: [`stun:s${String(i)}.example`] }));
    expect(sanitizeIceConfig(cfg(many))?.config.servers).toHaveLength(ICE_MAX_SERVERS);
    const wide = [{ urls: Array.from({ length: 40 }, (_, i) => `stun:w${String(i)}.example`) }, { urls: ['stun:late.example'] }];
    const kept = sanitizeIceConfig(cfg(wide))?.config.servers ?? [];
    expect(kept.flatMap((s) => s.urls)).toHaveLength(ICE_MAX_URLS);
    expect(sanitizeIceConfig({ servers: 'x' })).toBeNull();
  });
  it('a configuration with nothing usable is not applied: the previous one and its expiry stay', () => {
    const r = rig();
    const now = r.clock.now();
    expect(r.service.accept(turn(now + 12 * HOUR), false)).toBe(true);
    expect(r.service.accept(cfg([{ urls: 'http://x' }, { urls: ['javascript:1'] }], { expiresAt: now + 30 * HOUR }), false)).toBe(false);
    expect(r.applied).toHaveLength(1);
    // the rejected expiry (+30 h) was not recorded: a valid +20 h configuration is still newer than what we hold
    expect(r.service.accept(turn(now + 20 * HOUR), false)).toBe(true);
    expect(r.applied).toHaveLength(2);
    expect(JSON.stringify(r.warnings)).not.toContain('javascript');
    expect(JSON.stringify(r.warnings)).not.toContain('http://x');
  });
  it('an apply that throws does not record the expiry and does not re-arm', () => {
    const clock = new FakeClock();
    let fail = true;
    const warnings: unknown[][] = [];
    const service = new IceServerService({ clock, apply: () => { if (fail) throw new Error('InvalidAccessError'); }, refresh: () => Promise.resolve(undefined), logger: { warn: (...a) => warnings.push(a) } });
    expect(service.accept(turn(clock.now() + 12 * HOUR), false)).toBe(false);
    expect(service.pendingTimers).toBe(0);
    fail = false;
    expect(service.accept(turn(clock.now() + HOUR), false)).toBe(true); // lower expiry than the rejected one: still applied
  });
  it('an unusable refresh answer counts as a failure (backoff), not as a success', async () => {
    const r = rig();
    r.results.push({ servers: [{ urls: ['http://x'] }], transportPolicy: 'all', expiresAt: r.clock.now() + 12 * HOUR });
    r.service.accept(turn(r.clock.now() + HOUR / 2), false);
    r.clock.advance(0);
    await settle();
    expect(r.service.refreshCount).toBe(0);
    expect(r.service.pendingTimers).toBe(1);
  });
});

describe('the refresh cycle ends with the room', () => {
  it.each(['room.exit', 'session.kicked'] as const)('%s cancels the timer and ignores an answer still in flight; the next room.joined re-arms', async (type) => {
    const clock = new FakeClock();
    const bus = createEventBus();
    let release: (v: unknown) => void = () => undefined;
    const applied: RTCConfiguration[] = [];
    const service = new IceServerService({ clock, apply: (c) => applied.push(c), refresh: () => new Promise((res) => { release = res; }) });
    service.bind(bus);
    const ice = turn(clock.now() + 12 * HOUR);
    bus.emit('room.joined', { type: 'room.joined', payload: { ice } } as unknown as CoreEvents['room.joined']);
    expect(service.pendingTimers).toBe(1);
    clock.advance(11 * HOUR);
    await settle(); // request in flight
    bus.emit(type, (type === 'room.exit' ? { reason: 'user' } : { type, payload: { kind: 'kick', banned: false } }) as never);
    expect(service.pendingTimers).toBe(0);
    release(turn(clock.now() + 12 * HOUR));
    await settle();
    expect(applied).toHaveLength(1);
    expect(service.pendingTimers).toBe(0);
    expect(clock.pending).toBe(0);
    bus.emit('room.joined', { type: 'room.joined', payload: { ice: turn(clock.now() + 12 * HOUR) } } as unknown as CoreEvents['room.joined']);
    expect(service.pendingTimers).toBe(1);
  });
});
