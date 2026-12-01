import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEventBus, type CoreEventName, type EventBus } from '../events/EventBus';
import { SignalingRequestError } from './ack';
import type { RelayCodec } from './codec';
import {
  BACKOFF_CAP_MS,
  OFFLINE_AFTER_MS,
  OFFLINE_BUFFER_MAX,
  OFFLINE_BUFFER_TTL_MS,
  SESSION_STORAGE_KEY,
  STABLE_AFTER_MS,
  ONLINE_POLL_MS,
  MINT_REJECTED_MAX,
  SignalingClient,
  backoffDelay,
  type SignalingClientOptions,
  type SignalingNotice,
} from './SignalingClient';
import {
  FakeBroadcastHub,
  FakePageEnv,
  FakeStorage,
  MockSignalingBus,
  OTHER_PEER,
  SELF_PEER,
  mockId,
  roomJoinedPayload,
  welcomePayload,
  type ParsedFrame,
} from './testing/MockSignalingBus';
import { C2S_SPECS, type RoomJoin } from './protocol.gen';

const META = { app: 'aedes-web', version: '0.0.0-test' };
const TOKEN = 'q8w0bD6c1Yv0tq9mJp1o5x0b0H5u2tQ1d3Zx9mQwE2k';
const JOIN: RoomJoin = {
  displayName: 'Ada',
  clientUuid: '3f2b8c1e-5d4a-4b7e-9c11-0a1b2c3d4e5f',
  media: { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false },
  client: {},
};

interface Rig {
  client: SignalingClient;
  bus: EventBus;
  mock: MockSignalingBus;
  storage: FakeStorage;
  page: FakePageEnv;
  hub: FakeBroadcastHub;
  states: string[];
  notices: SignalingNotice[];
  warnings: string[];
  events: { type: string; payload: unknown }[];
}

function rig(over: Partial<SignalingClientOptions> = {}, shared?: { mock?: MockSignalingBus; storage?: FakeStorage; hub?: FakeBroadcastHub }): Rig {
  const mock = shared?.mock ?? new MockSignalingBus();
  const storage = shared?.storage ?? new FakeStorage();
  const hub = shared?.hub ?? new FakeBroadcastHub();
  const page = new FakePageEnv();
  const bus = createEventBus();
  const states: string[] = [];
  const notices: SignalingNotice[] = [];
  const warnings: string[] = [];
  const events: { type: string; payload: unknown }[] = [];
  bus.on('signaling.state', (e) => states.push(e.state));
  for (const t of ['session.welcome', 'room.joined', 'room.exit', 'room.denied', 'webrtc.offer', 'chat.relay', 'session.kicked', 'session.shutdown', 'session.pong', 'lobby.waiting', 'file.abort'] as CoreEventName[]) {
    bus.on(t, (payload: unknown) => events.push({ type: t, payload }));
  }
  const client = new SignalingClient({
    bus,
    client: META,
    baseUrl: mock.baseUrl,
    ...mock.options(),
    storage,
    pageEnv: page,
    createBroadcastChannel: hub.factory,
    random: () => 0,
    onNotice: (n) => notices.push(n),
    logger: {
      debug: () => undefined,
      warn: (m) => {
        warnings.push(m);
      },
      error: (m) => {
        warnings.push(m);
      },
    },
    ...over,
  });
  return { client, bus, mock, storage, page, hub, states, notices, warnings, events };
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a value');
  return v;
}

const tick = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};

/** connect() and run the handshake to `open`. */
async function openRig(over: Partial<SignalingClientOptions> = {}, shared?: Parameters<typeof rig>[1]): Promise<Rig> {
  const r = rig(over, shared);
  r.client.connect();
  await tick();
  expect(r.client.state).toBe('open');
  return r;
}

async function joinRoom(r: Rig, roomId = 'room-1'): Promise<void> {
  r.mock.onFrame = (socket, frame) => {
    if (frame.type !== 'room.join') return false;
    r.mock.push(socket, 'room.joined', roomJoinedPayload(roomId), { ackOf: frame.id, roomId });
    return true;
  };
  const res = await Promise.all([r.client.request('room.join', JOIN, { roomId }), tick()]);
  expect(res[0].kind).toBe('typed');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_794_825_600_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('handshake and connect ticket', () => {
  it('mints a ticket (POST, credentials, no Authorization), opens aedes.v1 and handshakes', async () => {
    const r = await openRig();
    expect(r.mock.mints).toHaveLength(1);
    const mint = must(r.mock.mints[0]);
    expect(mint.url).toBe('https://aedes.test/api/v1/session/connect-token');
    expect(mint.init.method).toBe('POST');
    expect(mint.init.credentials).toBe('include');
    expect(Object.keys(mint.init.headers as Record<string, string>).map((k) => k.toLowerCase())).not.toContain('authorization');
    expect(mint.body).toEqual({});
    const sock = r.mock.socket;
    expect(sock.url).toMatch(/^wss:\/\/aedes\.test\/ws\?t=ticket-/);
    expect(sock.protocols).toEqual(['aedes.v1']);
    const hello = sock.framesOf('session.hello');
    expect(hello).toHaveLength(1);
    expect(must(hello[0]).payload).toMatchObject({ protocol: { major: 1, minor: 0 }, client: META });
    expect(r.states).toEqual(['connecting', 'open']);
    expect(r.client.peerId).toBe(SELF_PEER);
  });

  it('sends the peer JWT and service tokens only in the mint body, never in the WebSocket URL or frames', async () => {
    const r = await openRig({ getPeerToken: () => 'JWT.PEER.TOKEN', getServiceTokens: () => ({ presenter: 'SVC.PRESENTER' }) });
    expect(must(r.mock.mints[0]).body).toEqual({ peerToken: 'JWT.PEER.TOKEN', serviceTokens: { presenter: 'SVC.PRESENTER' } });
    expect(r.mock.socket.url).not.toContain('JWT');
    expect(r.mock.socket.url).not.toContain('SVC');
    expect(r.mock.socket.sent.join('')).not.toContain('JWT.PEER.TOKEN');
  });

  it('keeps the welcome event free of the resume token, which only lives in sessionStorage', async () => {
    const r = await openRig();
    const welcome = must(r.events.find((e) => e.type === 'session.welcome'));
    expect(JSON.stringify(welcome.payload)).not.toContain(TOKEN);
    const stored = JSON.parse(must(r.storage.getItem(SESSION_STORAGE_KEY))) as { t: string };
    expect(stored.t).toBe(TOKEN);
  });

  it('ignores a mint `url` that is not a path of this origin', async () => {
    const r = rig();
    r.mock.mintScript.push(() => new Response(JSON.stringify({ ticket: 'ticket-evil-abcdefghijklmnop', url: 'wss://evil.example/ws' }), { status: 200 }));
    r.client.connect();
    await tick();
    expect(r.mock.socket.url.startsWith('wss://aedes.test/ws?t=')).toBe(true);
  });

  it('mints a fresh ticket for every connection', async () => {
    const r = await openRig();
    const first = r.mock.socket.url;
    r.mock.socket.serverClose(1006);
    await tick(500);
    expect(r.mock.sockets).toHaveLength(2);
    expect(r.mock.socket.url).not.toBe(first);
    expect(r.mock.mints).toHaveLength(2);
  });

  it('a mint refused with 401 closes for good and reports auth_required', async () => {
    const r = rig();
    r.mock.mintScript.push(() => new Response('{}', { status: 401 }));
    r.client.connect();
    await tick();
    expect(r.client.state).toBe('closed');
    expect(r.client.closeInfo).toEqual({ reason: 'auth_failed', code: 0 });
    expect(r.notices).toContainEqual({ kind: 'auth_required' });
    expect(r.mock.sockets).toHaveLength(0);
    await tick(60_000);
    expect(r.mock.mints).toHaveLength(1);
  });

  it('retries a mint that fails (network, 5xx, garbage) with backoff', async () => {
    const r = rig();
    r.mock.mintScript.push(
      () => Promise.reject(new TypeError('network')),
      () => new Response('nope', { status: 503 }),
      () => new Response('not json', { status: 200 }),
    );
    r.client.connect();
    await tick();
    expect(r.client.state).toBe('reconnecting');
    expect(r.mock.mints).toHaveLength(1);
    await tick(249);
    expect(r.mock.mints).toHaveLength(1);
    await tick(1); // 250 ms = 500/2 with random 0
    expect(r.mock.mints).toHaveLength(2);
    await tick(500);
    expect(r.mock.mints).toHaveLength(3);
    await tick(1000);
    expect(r.mock.mints).toHaveLength(4);
    expect(r.client.state).toBe('open');
  });

  it('honours Retry-After of a throttled mint', async () => {
    const r = rig();
    r.mock.mintScript.push(() => new Response('{}', { status: 429, headers: { 'Retry-After': '7' } }));
    r.client.connect();
    await tick(6_999);
    expect(r.mock.mints).toHaveLength(1);
    await tick(1);
    expect(r.mock.mints).toHaveLength(2);
  });
});

describe('backoff', () => {
  it('is equal jitter with base 500 ms and cap 15 s', () => {
    const seq = (rnd: number): number[] => [0, 1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffDelay(n, () => rnd));
    expect(seq(0)).toEqual([250, 500, 1000, 2000, 4000, 7500, 7500, 7500, 7500]);
    expect(seq(1)).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000]);
    expect(Math.max(...seq(0.5))).toBeLessThanOrEqual(BACKOFF_CAP_MS);
  });

  it('follows the schedule between attempts and resets after a welcome', async () => {
    const r = await openRig();
    r.mock.autoOpen = false; // sockets never open: every attempt fails by close
    r.mock.socket.serverClose(1006);
    const delays = [250, 500, 1000, 2000];
    for (const d of delays) {
      const before = r.mock.sockets.length;
      await tick(d - 1);
      expect(r.mock.sockets.length).toBe(before);
      await tick(1);
      expect(r.mock.sockets.length).toBe(before + 1);
      r.mock.socket.serverClose(1006);
    }
    r.mock.autoOpen = true;
    await tick(4000);
    expect(r.client.state).toBe('open');
    // a drop right after the welcome does NOT restart the schedule: the next delay keeps growing (7.5 s here)
    r.mock.socket.serverClose(1006);
    const n = r.mock.sockets.length;
    await tick(7_499);
    expect(r.mock.sockets.length).toBe(n);
    await tick(1);
    expect(r.mock.sockets.length).toBe(n + 1);
    expect(r.client.state).toBe('open');
    // a connection that stayed up for STABLE_AFTER_MS restarts it from the base
    await tick(STABLE_AFTER_MS);
    r.mock.socket.serverClose(1006);
    const m = r.mock.sockets.length;
    await tick(250);
    expect(r.mock.sockets.length).toBe(m + 1);
  });

  it('welcome-then-drop in a loop for a minute stays bounded by the backoff', async () => {
    const r = await openRig();
    for (let t = 0; t < 60_000; ) {
      r.mock.socket.serverClose(1011);
      await tick(250);
      t += 250;
      if (r.client.state !== 'open') {
        await tick(250);
        t += 250;
      }
    }
    // base 250 ms with the old reset would be ~240 mints; the growing backoff allows about a dozen
    expect(r.mock.mints.length).toBeLessThanOrEqual(14);
  });
});

describe('requests and acks', () => {
  it('resolves with the ack result and the typed responses', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = (socket, f) => {
      if (f.type === 'room.password.check') r.mock.ack(socket, f.id, true, { locked: true, ok: false });
      return f.type === 'room.password.check';
    };
    const p = r.client.request('room.password.check', { password: 'x' }, { roomId: 'room-1' });
    await tick();
    await expect(p).resolves.toEqual({ kind: 'ack', result: { locked: true, ok: false } });
    expect(r.events.some((e) => e.type === 'room.joined')).toBe(true);
  });

  it('rejects with the server error code and detail', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = (socket, f) => {
      if (f.type === 'room.lock') r.mock.ack(socket, f.id, false, undefined, 'auth.forbidden');
      return f.type === 'room.lock';
    };
    const p = r.client.request('room.lock', { password: 'p' });
    const err = (await Promise.all([p.catch((e: unknown) => e), tick()]))[0];
    expect(err).toBeInstanceOf(SignalingRequestError);
    expect((err as SignalingRequestError).code).toBe('auth.forbidden');
    expect((err as SignalingRequestError).detail?.code).toBe('auth.forbidden');
  });

  it('times out per type with client.timeout (10 s default, 20 s room.join)', async () => {
    const r = await openRig();
    expect(C2S_SPECS['room.join'].timeoutMs).toBe(20000);
    const join = r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch((e: unknown) => e);
    const pw = r.client.request('room.password.check', { password: '' }, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick(9_999);
    r.mock.push(r.mock.socket, 'session.pong', { serverTime: 1 }); // keep the link alive, irrelevant to the requests
    await tick(1);
    expect(((await pw) as SignalingRequestError).code).toBe('client.timeout');
    let joinSettled = false;
    void join.then(() => {
      joinSettled = true;
    });
    await tick(5_000);
    expect(joinSettled).toBe(false);
    await tick(5_000);
    expect(((await join) as SignalingRequestError).code).toBe('client.timeout');
  });

  it('ignores a late duplicate ack and an ack for an unknown id', async () => {
    const r = await openRig();
    let seen: ParsedFrame | undefined;
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.password.check') return false;
      seen = f;
      r.mock.ack(socket, f.id, true, { locked: false, ok: true });
      r.mock.ack(socket, f.id, false, undefined, 'internal'); // duplicate, must not flip the outcome
      return true;
    };
    const res = await Promise.all([r.client.request('room.password.check', { password: '' }, { roomId: 'room-1' }), tick()]);
    expect(res[0]).toMatchObject({ kind: 'ack' });
    r.mock.ack(r.mock.socket, mockId(), true);
    r.mock.ack(r.mock.socket, must(seen).id, true);
    expect(r.client.state).toBe('open');
    expect(r.client.getStats().discarded).toEqual({});
  });

  it('validates ack results that drive state (malformed ICE refresh is rejected)', async () => {
    const r = await openRig();
    r.mock.onFrame = (socket, f) => {
      if (f.type === 'session.ice_refresh') r.mock.ack(socket, f.id, true, { servers: [{ urls: ['javascript:1'] }], transportPolicy: 'all', expiresAt: 1 });
      return f.type === 'session.ice_refresh';
    };
    const [err] = await Promise.all([r.client.request('session.ice_refresh', {}).catch((e: unknown) => e), tick()]);
    expect((err as SignalingRequestError).code).toBe('protocol.invalid_payload');
  });

  it('fills the room from the current room and refuses room-scoped requests outside one', async () => {
    const r = await openRig();
    await expect(r.client.request('room.lock', { password: 'p' })).rejects.toMatchObject({ code: 'room.not_joined' });
    await joinRoom(r, 'sala-7');
    void r.client.request('room.lock', { password: 'p' }).catch(() => undefined);
    await tick();
    expect(r.mock.socket.framesOf('room.lock')[0]).toMatchObject({ roomId: 'sala-7' });
    await expect(r.client.request('room.join', JOIN)).rejects.toMatchObject({ code: 'room.mismatch' });
    await expect(r.client.request('moderation.kick', {})).rejects.toMatchObject({ code: 'protocol.invalid_envelope' }); // target required
  });

  it('keeps events and requests apart', async () => {
    const r = await openRig();
    await expect(r.client.request('webrtc.ice', { gen: 1, candidate: '' }, { targetPeerId: OTHER_PEER })).rejects.toBeInstanceOf(TypeError);
    expect(() => r.client.send('room.lock', { password: 'p' })).toThrow(TypeError);
    await expect(r.client.request('session.hello', { protocol: { major: 1, minor: 0 }, client: META })).rejects.toBeInstanceOf(TypeError);
  });

  it('refuses a frame over the budget of its type before sending it', async () => {
    const r = await openRig();
    await joinRoom(r);
    const err = await r.client.request('room.lock', { password: 'x'.repeat(70_000) }).catch((e: unknown) => e);
    expect((err as SignalingRequestError).code).toBe('protocol.too_large');
    expect(r.mock.socket.framesOf('room.lock')).toHaveLength(0);
  });

  it('applies the client-side rate hint: requests fail with rate.limited, events are dropped', async () => {
    const r = await openRig();
    const burst = C2S_SPECS['room.password.check'].burst;
    const calls = Array.from({ length: burst + 1 }, () => r.client.request('room.password.check', { password: '' }, { roomId: 'r' }).catch((e: unknown) => e));
    await tick();
    const limited = (await Promise.race([must(calls[burst]), Promise.resolve(null)])) as SignalingRequestError | null;
    expect(limited?.code).toBe('rate.limited');
    expect(limited?.detail?.retryAfterMs).toBeGreaterThan(0);
    expect(r.mock.socket.framesOf('room.password.check')).toHaveLength(burst);

    await joinRoom(r);
    const cap = C2S_SPECS['webrtc.ice'].burst;
    let sent = 0;
    for (let i = 0; i < cap + 20; i++) if (r.client.send('webrtc.ice', { gen: 1, candidate: `c${String(i)}` }, { targetPeerId: OTHER_PEER })) sent++;
    expect(sent).toBe(cap);
    expect(r.client.getStats().rateLimited).toBeGreaterThanOrEqual(21);
    await tick(1000); // the bucket refills
    expect(r.client.send('webrtc.ice', { gen: 1, candidate: 'again' }, { targetPeerId: OTHER_PEER })).toBe(true);
  });
});

describe('inbound validation', () => {
  it('discards invalid frames, counts them and keeps the connection', async () => {
    const r = await openRig();
    const s = r.mock.socket;
    s.receive('{not json');
    s.receive(JSON.stringify({ id: 'x', type: 'session.pong', payload: {}, timestamp: 1 }));
    s.receive(JSON.stringify({ id: mockId(), type: 'session.pong', payload: { serverTime: 'late' }, timestamp: 1 }));
    s.receiveRaw(new ArrayBuffer(4));
    expect(r.client.state).toBe('open');
    expect(r.client.getStats().discarded).toMatchObject({ 'protocol.bad_json': 2, 'protocol.invalid_envelope': 1, 'protocol.invalid_payload': 1 });
    expect(r.events.filter((e) => e.type === 'session.pong')).toHaveLength(0);
    r.mock.push(s, 'session.pong', { serverTime: 5 });
    expect(r.events.filter((e) => e.type === 'session.pong')).toHaveLength(1);
  });

  it('ignores an unknown server type, logging it once', async () => {
    const r = await openRig();
    r.mock.push(r.mock.socket, 'future.thing', { a: 1 });
    r.mock.push(r.mock.socket, 'future.thing', { a: 2 });
    r.mock.push(r.mock.socket, 'other.thing', {});
    expect(r.warnings.filter((w) => w.includes('future.thing'))).toHaveLength(1);
    expect(r.client.getStats().unknownTypes).toEqual(['future.thing', 'other.thing']);
    expect(r.client.getStats().discarded).toEqual({});
  });

  it('normalises a missing payload to {} before it reaches the bus', async () => {
    const r = await openRig();
    r.mock.socket.receive({ id: mockId(), type: 'file.abort', senderId: OTHER_PEER, timestamp: 1 });
    expect(r.events.find((e) => e.type === 'file.abort')).toBeDefined();
    expect((must(r.events.find((e) => e.type === 'file.abort')).payload as { payload: unknown }).payload).toEqual({});
  });

  it('dedupes relays on (senderId, id) with a 256-entry LRU', async () => {
    const r = await openRig();
    await joinRoom(r);
    const offer = (id: string, sender = OTHER_PEER): Record<string, unknown> => ({
      id, type: 'webrtc.offer', roomId: 'room-1', senderId: sender, targetPeerId: SELF_PEER,
      payload: { gen: 1, sdp: 'v=0\r\n', transceivers: { '0': 'mic' } }, timestamp: 1,
    });
    const id = mockId();
    r.mock.socket.receive(offer(id));
    r.mock.socket.receive(offer(id));
    expect(r.events.filter((e) => e.type === 'webrtc.offer')).toHaveLength(1);
    expect(r.client.getStats().duplicates).toBe(1);
    r.mock.socket.receive(offer(id, '0190a5c2-7e00-7000-8000-00000000f003')); // same id, other sender: not a duplicate
    expect(r.events.filter((e) => e.type === 'webrtc.offer')).toHaveLength(2);
    for (let i = 0; i < 300; i++) r.mock.socket.receive(offer(mockId()));
    r.mock.socket.receive(offer(id)); // evicted by now: delivered again
    expect(r.events.filter((e) => e.type === 'webrtc.offer')).toHaveLength(2 + 300 + 1);
  });

  it('does not trust a senderId on server-origin frames nor a relay from itself or for someone else', async () => {
    const r = await openRig();
    r.mock.socket.receive({ id: mockId(), type: 'session.pong', senderId: OTHER_PEER, payload: { serverTime: 1 }, timestamp: 1 });
    const base = { type: 'webrtc.offer', roomId: 'room-1', payload: { gen: 1, sdp: 'v=0\r\n', transceivers: {} }, timestamp: 1 };
    r.mock.socket.receive({ ...base, id: mockId(), senderId: SELF_PEER, targetPeerId: SELF_PEER });
    r.mock.socket.receive({ ...base, id: mockId(), senderId: OTHER_PEER, targetPeerId: '0190a5c2-7e00-7000-8000-00000000f099' });
    r.mock.socket.receive({ ...base, id: mockId(), targetPeerId: SELF_PEER });
    expect(r.events.filter((e) => e.type === 'webrtc.offer' || e.type === 'session.pong')).toHaveLength(0);
    expect(r.client.getStats().discarded['protocol.invalid_envelope']).toBe(4);
  });

  it('refuses a welcome in the middle of a session', async () => {
    const r = await openRig();
    r.mock.push(r.mock.socket, 'session.welcome', welcomePayload());
    expect(r.client.getStats().discarded['protocol.duplicate_handshake']).toBe(1);
    expect(r.events.filter((e) => e.type === 'session.welcome')).toHaveLength(1);
  });
});

describe('reconnect and resume', () => {
  it('resumes with the stored token, re-sends retry:yes requests with the same id, rejects the others', async () => {
    const r = await openRig();
    await joinRoom(r);
    const firstSocket = r.mock.socket;
    r.mock.onFrame = () => true; // the server never answers: requests stay pending
    const lock = r.client.request('room.lock', { password: 'p' }); // retry: yes
    const check = r.client.request('room.password.check', { password: '' }, { roomId: 'room-1' }); // retry: no
    const lockOutcome = lock.then(() => 'ok', (e: unknown) => e);
    const checkOutcome = check.then(() => 'ok', (e: unknown) => e);
    await tick();
    const lockFrame = must(firstSocket.framesOf('room.lock')[0]);
    r.mock.onFrame = null;

    firstSocket.serverClose(1006);
    await tick();
    expect(((await checkOutcome) as SignalingRequestError).code).toBe('client.disconnected');
    expect(r.client.state).toBe('reconnecting');
    await tick(250);
    expect(r.client.state).toBe('open');
    const second = r.mock.socket;
    expect(second).not.toBe(firstSocket);
    const resume = second.framesOf('session.resume');
    expect(resume).toHaveLength(1);
    expect(must(resume[0]).payload).toMatchObject({ resumeToken: TOKEN, protocol: { major: 1, minor: 0 } });
    expect(second.framesOf('session.hello')).toHaveLength(0);
    // same id, byte for byte
    const resent = second.framesOf('room.lock');
    expect(resent).toHaveLength(1);
    expect(must(resent[0]).id).toBe(lockFrame.id);
    expect(second.sent.filter((s) => s.includes(lockFrame.id))[0]).toBe(firstSocket.sent.filter((s) => s.includes(lockFrame.id))[0]);
    r.mock.ack(second, lockFrame.id, true);
    await tick();
    expect(await lockOutcome).toBe('ok');
    // the resumed welcome rotated the token
    expect((JSON.parse(must(r.storage.getItem(SESSION_STORAGE_KEY))) as { t: string }).t).not.toBe(TOKEN);
    // a resumed session does not re-join by itself
    expect(second.framesOf('room.join')).toHaveLength(0);
  });

  it('a refused resume falls back to hello on the same connection and re-joins the room, rejecting pending retry requests', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = () => true;
    const lock = r.client.request('room.lock', { password: 'p' }).then(() => 'ok', (e: unknown) => e);
    await tick();
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'expired';
    r.mock.socket.serverClose(1006);
    await tick(250);
    const s = r.mock.socket;
    expect(s.framesOf('session.resume')).toHaveLength(1);
    expect(s.framesOf('session.hello')).toHaveLength(1);
    expect(s.sent.indexOf(must(s.sent.find((x) => x.includes('session.hello'))))).toBeGreaterThan(0);
    expect(r.mock.sockets).toHaveLength(2); // same connection, no extra socket
    expect(r.client.state).toBe('open');
    expect(((await lock) as SignalingRequestError).code).toBe('client.disconnected');
    const rejoin = s.framesOf('room.join');
    expect(rejoin).toHaveLength(1);
    expect(rejoin[0]).toMatchObject({ roomId: 'room-1', payload: { displayName: 'Ada' } });
    expect(must(rejoin[0]).id).not.toBe(must(must(r.mock.sockets[0]).framesOf('room.join')[0]).id);
    expect(r.storage.getItem(SESSION_STORAGE_KEY)).not.toBeNull(); // the new welcome stored the new token
  });

  it('uses hello, not resume, when the grace has elapsed since the last frame', async () => {
    const r = await openRig();
    r.page.online = false;
    must(r.page.handlers).offline();
    r.mock.socket.serverClose(1006);
    await tick(31_000);
    r.page.online = true;
    must(r.page.handlers).online();
    await tick(0);
    expect(r.client.state).toBe('open');
    const s = r.mock.socket;
    expect(s.framesOf('session.resume')).toHaveLength(0);
    expect(s.framesOf('session.hello')).toHaveLength(1);
  });

  it('resumes just inside the grace', async () => {
    const r = await openRig();
    r.page.online = false;
    must(r.page.handlers).offline();
    r.mock.socket.serverClose(1006);
    await tick(29_000);
    r.page.online = true;
    must(r.page.handlers).online();
    await tick(0);
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(1);
  });

  it('never leaves a room on its own after a fresh session when nothing was joined', async () => {
    const r = await openRig();
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(1006);
    await tick(250);
    expect(r.mock.socket.framesOf('room.join')).toHaveLength(0);
  });

  it('does not leak handlers across repeated reconnections (Fix 16)', async () => {
    const r = await openRig();
    const welcomeBefore = r.bus.listenerCount('session.welcome');
    const total = r.bus.listenerCount();
    for (let i = 0; i < 6; i++) {
      const s = r.mock.socket;
      s.serverClose(1006);
      await tick(15_000);
      expect(r.client.state).toBe('open');
      expect(s.onmessage).toBeNull();
      expect(s.onclose).toBeNull();
    }
    expect(r.bus.listenerCount('session.welcome')).toBe(welcomeBefore);
    expect(r.bus.listenerCount()).toBe(total);
    expect(r.events.filter((e) => e.type === 'session.welcome')).toHaveLength(7);
    expect(r.page.active).toBe(1);
    expect(r.hub.open).toBe(1);
    // each push is delivered exactly once, whatever the number of reconnections
    r.mock.push(r.mock.socket, 'session.pong', { serverTime: 1 });
    expect(r.events.filter((e) => e.type === 'session.pong')).toHaveLength(1);
    // a stale socket cannot speak any more
    const stale = must(r.mock.sockets[0]);
    stale.onmessage?.({ data: JSON.stringify({ id: mockId(), type: 'session.pong', payload: { serverTime: 1 }, timestamp: 1 }) });
    expect(r.events.filter((e) => e.type === 'session.pong')).toHaveLength(1);
  });

  it('never emits the same state twice in a row', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(1006);
    await tick(250);
    r.mock.socket.serverClose(1006);
    r.mock.autoOpen = false;
    await tick(300);
    r.mock.socket.serverClose(1006);
    await tick(600);
    r.client.connect(); // no-op
    expect(r.states.every((s, i) => i === 0 || s !== r.states[i - 1])).toBe(true);
    expect(r.states).toEqual(['connecting', 'open', 'reconnecting', 'open', 'reconnecting']);
  });
});

describe('close codes (02 section 1.8)', () => {
  const terminal: [number, string][] = [
    [1000, 'server_closed'],
    [4003, 'unsupported_version'],
    [4004, 'kicked'],
    [4005, 'banned'],
    [4006, 'room_closed'],
    [4007, 'superseded'],
  ];
  it.each(terminal)('%i closes for good as %s, with no reconnection', async (code, reason) => {
    const r = await openRig();
    r.mock.socket.serverClose(code);
    await tick();
    expect(r.client.state).toBe('closed');
    expect(r.client.closeInfo).toEqual({ reason, code });
    expect(r.notices).toContainEqual({ kind: 'closed', info: { reason, code } });
    await tick(120_000);
    expect(r.mock.mints).toHaveLength(1);
    expect(r.states).toEqual(['connecting', 'open', 'closed']);
    expect(vi.getTimerCount()).toBe(0);
  });

  const reconnecting = [1006, 1008, 1009, 1011, 4002, 4013, 4014, 4999];
  it.each(reconnecting)('%i reconnects with backoff and tries to resume', async (code) => {
    const r = await openRig();
    r.mock.socket.serverClose(code);
    await tick();
    expect(r.client.state).toBe('reconnecting');
    await tick(250);
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(1);
  });

  it('4008 reconnects at once (no backoff) and resumes', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(4008);
    await tick(0);
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(1);
  });

  it('4000 and 4011 reconnect with a fresh session (resume token discarded)', async () => {
    for (const code of [4000, 4011]) {
      const r = await openRig();
      r.mock.socket.serverClose(code);
      await tick(250);
      expect(r.client.state).toBe('open');
      expect(r.mock.socket.framesOf('session.resume')).toHaveLength(0);
      expect(r.mock.socket.framesOf('session.hello')).toHaveLength(1);
    }
  });

  it('4009 waits at least 30 s and starts a fresh session', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(4009);
    await tick(29_999);
    expect(r.mock.mints).toHaveLength(1);
    await tick(1);
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('session.hello')).toHaveLength(1);
  });

  it('4010 waits the reconnectAfterMs announced by session.shutdown, then tries to resume', async () => {
    const r = await openRig();
    r.mock.push(r.mock.socket, 'session.shutdown', { reason: 'restart', message: 'bye', reconnectAfterMs: 3500 });
    r.mock.socket.serverClose(4010);
    await tick(3_499);
    expect(r.mock.mints).toHaveLength(1);
    await tick(1);
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(1);
  });

  it('4001 re-mints once at once; a second 4001 asks for authentication', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(4001);
    await tick(0);
    expect(r.client.state).toBe('open'); // second mint worked
    r.mock.autoWelcome = false;
    r.mock.socket.serverClose(4001);
    await tick(0);
    r.mock.socket.serverClose(4001);
    await tick(0);
    expect(r.client.state).toBe('closed');
    expect(r.client.closeInfo?.reason).toBe('auth_failed');
    expect(r.notices).toContainEqual({ kind: 'auth_required' });
  });

  it('4007 does not auto-resume; restart() ("use here") starts a fresh session', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(4007);
    await tick(60_000);
    expect(r.client.state).toBe('closed');
    expect(r.storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    r.client.restart();
    await tick();
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(0);
    expect(r.mock.socket.framesOf('session.hello')).toHaveLength(1);
    expect(r.states).toEqual(['connecting', 'open', 'closed', 'connecting', 'open']);
  });

  it('4012 is not an end: state idle (no closed event), lazy reconnect at the next request', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(4012);
    await tick();
    expect(r.client.state).toBe('idle');
    expect(r.client.closeInfo).toBeNull();
    expect(r.states).toEqual(['connecting', 'open', 'idle']);
    expect(r.notices).toContainEqual({ kind: 'idle_timeout' });
    await tick(120_000);
    expect(r.mock.mints).toHaveLength(1);
    const p = r.client.request('room.password.check', { password: '' }, { roomId: 'r' }).catch((e: unknown) => e);
    await tick();
    expect(r.client.state).toBe('open');
    r.mock.ack(r.mock.socket, must(r.mock.socket.framesOf('room.password.check')[0]).id, true, { locked: false, ok: true });
    expect(await p).toMatchObject({ kind: 'ack' });
  });

  it('4003 asks for a reload; 1009 is logged as a bug and reconnects', async () => {
    const a = await openRig();
    a.mock.socket.serverClose(4003);
    expect(a.notices).toContainEqual({ kind: 'reload_required' });
    const b = await openRig();
    b.mock.socket.serverClose(1009);
    expect(b.warnings.some((w) => w.includes('1009'))).toBe(true);
    expect(b.client.state).toBe('reconnecting');
  });

  it('a kick keeps the join record out of any later re-join', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.push(r.mock.socket, 'session.kicked', { kind: 'kick', banned: false });
    r.mock.socket.serverClose(4004);
    await tick();
    expect(r.client.closeInfo?.reason).toBe('kicked');
    expect(r.events.some((e) => e.type === 'session.kicked')).toBe(true);
    r.client.connect();
    await tick();
    expect(r.mock.socket.framesOf('room.join')).toHaveLength(0);
  });
});

describe('liveness probe and clock', () => {
  it('probes after 20 s of silence; a pong keeps the connection', async () => {
    const r = await openRig();
    await tick(19_999);
    expect(r.mock.socket.framesOf('session.ping')).toHaveLength(0);
    await tick(1);
    expect(r.mock.socket.framesOf('session.ping')).toHaveLength(1);
    await tick(0);
    expect(r.client.state).toBe('open');
    await tick(9_000);
    expect(r.mock.sockets).toHaveLength(1);
  });

  it('any inbound frame postpones the probe', async () => {
    const r = await openRig();
    await tick(15_000);
    r.mock.push(r.mock.socket, 'file.abort', {}, { senderId: OTHER_PEER });
    await tick(15_000);
    expect(r.mock.socket.framesOf('session.ping')).toHaveLength(0);
    await tick(5_000);
    expect(r.mock.socket.framesOf('session.ping')).toHaveLength(1);
  });

  it('closes with 4013 and reconnects when the pong does not come in 10 s', async () => {
    const r = await openRig();
    r.mock.autoWelcome = false;
    const first = r.mock.socket;
    await tick(20_000);
    expect(first.framesOf('session.ping')).toHaveLength(1);
    await tick(9_999);
    expect(first.closedWith).toBeNull();
    await tick(1);
    expect(first.closedWith?.code).toBe(4013);
    expect(r.client.state).toBe('reconnecting');
    r.mock.autoWelcome = true;
    await tick(250);
    expect(r.client.state).toBe('open');
    // 30 s without a frame is the whole grace: the old session cannot be resumed any more
    expect(r.mock.socket.framesOf('session.hello')).toHaveLength(1);
  });

  it('keeps the offset of the lowest-RTT sample among the last 8', async () => {
    // manual skew on top of the fake timers' clock: lets the test choose the RTT of every exchange
    let skew = 0;
    const now = (): number => Date.now() + skew;
    const clock = { now, setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: ReturnType<typeof setTimeout>) => { clearTimeout(h); } };
    const r = rig({ clock });
    const t0 = now();
    // welcome: server says t0 + 500 when we are at t0 + 100 (rtt 100, offset 450)
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'session.hello') return false;
      skew += 100;
      r.mock.push(socket, 'session.welcome', welcomePayload({ serverTime: t0 + 500 }), { ackOf: f.id });
      return true;
    };
    r.client.connect();
    await tick();
    expect(r.client.clockOffsetMs).toBe(450);
    expect(r.client.serverNow()).toBe(now() + 450);
    expect(r.client.toLocalTime(2_000_000)).toBe(2_000_000 - 450);
    // a pong with a smaller RTT (40 ms) and offset 480 wins
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'session.ping') return false;
      const sent = now();
      skew += 40;
      r.mock.push(socket, 'session.pong', { serverTime: sent + 20 + 480 }, { ackOf: f.id });
      return true;
    };
    await tick(20_000);
    expect(r.client.clockOffsetMs).toBe(480);
    // a slower sample does not replace it
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'session.ping') return false;
      const sent = now();
      skew += 300;
      r.mock.push(socket, 'session.pong', { serverTime: sent + 150 + 5000 }, { ackOf: f.id });
      return true;
    };
    await tick(20_000);
    expect(r.client.clockOffsetMs).toBe(480);
  });
});

describe('connectivity and page lifecycle', () => {
  it('pauses while offline and reconnects at once on `online`', async () => {
    const r = await openRig();
    r.page.online = false;
    must(r.page.handlers).offline();
    r.mock.socket.serverClose(1006);
    await tick(120_000);
    expect(r.mock.mints).toHaveLength(1); // nothing was attempted while offline
    expect(r.client.state).toBe('reconnecting');
    r.page.online = true;
    must(r.page.handlers).online();
    await tick(0);
    expect(r.client.state).toBe('open');
  });

  it('a pending backoff is cancelled by `offline` and restarted by `online`', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(1006);
    await tick(10);
    r.page.online = false;
    must(r.page.handlers).offline();
    await tick(10_000);
    expect(r.mock.mints).toHaveLength(1);
    r.page.online = true;
    must(r.page.handlers).online();
    await tick(0);
    expect(r.client.state).toBe('open');
  });

  it('starts offline without attempting anything until `online`', async () => {
    const r = rig();
    r.page.online = false;
    r.client.connect();
    await tick(60_000);
    expect(r.mock.mints).toHaveLength(0);
    expect(r.client.state).toBe('reconnecting');
    r.page.online = true;
    must(r.page.handlers).online();
    await tick(0);
    expect(r.client.state).toBe('open');
  });

  it('reconnects at once when the page becomes visible during a backoff, not during an attempt', async () => {
    const r = await openRig();
    r.mock.autoOpen = false;
    r.mock.socket.serverClose(1006);
    await tick(250);
    r.mock.socket.serverClose(1006); // next delay 500 ms
    await tick(100);
    const before = r.mock.sockets.length;
    must(r.page.handlers).visible();
    await tick(0);
    expect(r.mock.sockets.length).toBe(before + 1);
    must(r.page.handlers).visible(); // an attempt is in flight (socket not open yet): ignored
    await tick(0);
    expect(r.mock.sockets.length).toBe(before + 1);
  });

  it('shows the offline state after 10 minutes of failure; a manual retry works and the state clears on success', async () => {
    const r = await openRig();
    r.mock.autoOpen = false;
    r.mock.socket.serverClose(1006);
    await tick(OFFLINE_AFTER_MS - 1_000);
    expect(r.client.offline).toBe(false);
    await tick(1_000);
    expect(r.client.offline).toBe(true);
    expect(r.notices).toContainEqual({ kind: 'offline', offline: true });
    expect(r.client.state).toBe('reconnecting'); // attempts continue at the cap
    const attempts = r.mock.sockets.length;
    await tick(BACKOFF_CAP_MS);
    expect(r.mock.sockets.length).toBeGreaterThan(attempts);
    r.mock.autoOpen = true;
    const n = r.mock.sockets.length;
    r.client.retryNow();
    await tick(0);
    expect(r.mock.sockets.length).toBe(n + 1);
    expect(r.client.state).toBe('open');
    expect(r.client.offline).toBe(false);
    expect(r.notices).toContainEqual({ kind: 'offline', offline: false });
  });

  it('pagehide leaves the room, closes with 1001 and ends the client', async () => {
    const r = await openRig();
    await joinRoom(r);
    const s = r.mock.socket;
    must(r.page.handlers).pageHide(false);
    expect(s.framesOf('room.leave')).toHaveLength(1);
    expect(s.framesOf('room.leave')[0]).toMatchObject({ roomId: 'room-1', payload: { reason: 'navigate' } });
    expect(s.closedWith?.code).toBe(1001);
    expect(r.client.closeInfo).toEqual({ reason: 'navigate', code: 1001 });
    expect(r.events.map((e) => e.type)).toContain('room.exit');
  });

  it('a page entering the bfcache closes with 4013 and resumes on pageshow', async () => {
    const r = await openRig();
    must(r.page.handlers).pageHide(true);
    await tick(5_000);
    expect(r.mock.socket.closedWith?.code).toBe(4013);
    expect(r.client.state).toBe('reconnecting');
    expect(r.mock.mints).toHaveLength(1); // frozen: no attempt
    must(r.page.handlers).pageShow(true);
    await tick(0);
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('session.resume')).toHaveLength(1);
  });

  it('a stalled connection that never opens is abandoned after 10 s and retried', async () => {
    const r = rig();
    r.mock.autoOpen = false;
    r.client.connect();
    await tick();
    expect(r.mock.sockets).toHaveLength(1);
    await tick(9_999);
    expect(must(r.mock.sockets[0]).closedWith).toBeNull();
    await tick(1);
    expect(must(r.mock.sockets[0]).closedWith?.code).toBe(4013);
    await tick(250);
    expect(r.mock.sockets).toHaveLength(2);
  });
});

describe('offline buffer', () => {
  it('buffers ack-able requests while reconnecting and flushes them after a resume; events are dropped', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.socket.serverClose(1006);
    await tick();
    const p = r.client.request('room.lock', { password: 'p' }).then(() => 'ok', (e: unknown) => e);
    expect(r.client.send('webrtc.ice', { gen: 1, candidate: '' }, { targetPeerId: OTHER_PEER })).toBe(false);
    expect(r.client.getStats().droppedOffline).toBe(1);
    await tick(250);
    const s = r.mock.socket;
    const lock = s.framesOf('room.lock');
    expect(lock).toHaveLength(1);
    r.mock.ack(s, must(lock[0]).id, true);
    await tick();
    expect(await p).toBe('ok');
    expect(s.framesOf('webrtc.ice')).toHaveLength(0);
  });

  it('holds at most 50 items (the oldest is rejected) and each for at most 10 s', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.autoOpen = false;
    r.mock.socket.serverClose(1006);
    await tick();
    const outcomes: unknown[] = [];
    // four buckets with a large enough burst so that the client-side rate hint does not interfere
    const body = { msgId: mockId(), text: 'x', kind: 'text' as const, private: false };
    const send = [
      () => r.client.request('chat.relay', { body }),
      () => r.client.request('lobby.accept', {}, { targetPeerId: OTHER_PEER }),
      () => r.client.request('moderation.mute', {}),
      () => r.client.request('room.lock', { password: 'p' }),
    ];
    const quota = [20, 20, 10, 5];
    let sent = 0;
    for (let k = 0; k < send.length; k++) {
      for (let i = 0; i < must(quota[k]); i++) {
        must(send[k])().then(() => outcomes.push('ok'), (e: unknown) => outcomes.push(e));
        sent++;
      }
    }
    expect(sent).toBeGreaterThan(OFFLINE_BUFFER_MAX);
    await tick();
    expect(outcomes).toHaveLength(sent - OFFLINE_BUFFER_MAX);
    expect((outcomes[0] as SignalingRequestError).code).toBe('client.disconnected');
    await tick(OFFLINE_BUFFER_TTL_MS);
    expect(outcomes).toHaveLength(sent);
    expect(outcomes.every((o) => o instanceof SignalingRequestError && o.code === 'client.disconnected')).toBe(true);
  });

  it('does not buffer into a fresh session what only makes sense in the old room', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(1006);
    await tick();
    const room = r.client.request('room.lock', { password: 'p' }).catch((e: unknown) => e);
    const check = r.client.request('room.password.check', { password: '' }, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick(250);
    expect(((await room) as SignalingRequestError).code).toBe('client.disconnected');
    expect(r.mock.socket.framesOf('room.lock')).toHaveLength(0);
    expect(r.mock.socket.framesOf('room.password.check')).toHaveLength(1);
    r.mock.ack(r.mock.socket, must(r.mock.socket.framesOf('room.password.check')[0]).id, true, { locked: false, ok: true });
    expect(await check).toMatchObject({ kind: 'ack' });
  });

  it('buffers a request issued before the first welcome and sends it after the handshake', async () => {
    const r = rig();
    r.client.connect();
    const p = r.client.request('room.password.check', { password: '' }, { roomId: 'r' }).then(() => 'ok', (e: unknown) => e);
    expect(r.mock.sockets).toHaveLength(0);
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.password.check') return false;
      r.mock.ack(socket, f.id, true, { locked: false, ok: true });
      return true;
    };
    await tick();
    expect(await p).toBe('ok');
  });

  it('refuses requests on a client that was never started or was closed', async () => {
    const r = rig();
    await expect(r.client.request('room.password.check', { password: '' }, { roomId: 'r' })).rejects.toMatchObject({ code: 'client.disconnected' });
    r.client.connect();
    await tick();
    r.client.close();
    await expect(r.client.request('room.password.check', { password: '' }, { roomId: 'r' })).rejects.toMatchObject({ code: 'client.disconnected' });
  });
});

describe('leaving and closing', () => {
  it('leave() resets the room-scoped stores via room.exit and keeps the connection', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = (socket, f) => {
      if (f.type === 'room.leave') r.mock.ack(socket, f.id, true);
      return f.type === 'room.leave';
    };
    await Promise.all([r.client.leave('user'), tick()]);
    expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(1);
    expect(r.client.state).toBe('open');
    expect(r.mock.socket.framesOf('room.leave')).toHaveLength(1);
    // after leaving, a fresh session does not bring us back
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(1006);
    await tick(250);
    expect(r.mock.socket.framesOf('room.join')).toHaveLength(0);
  });

  it('leave("breakout") does not reset the stores', async () => {
    const r = await openRig();
    await joinRoom(r);
    void r.client.leave('breakout');
    await tick();
    expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(0);
    expect(r.mock.socket.framesOf('room.leave')[0]).toMatchObject({ payload: { reason: 'breakout' } });
  });

  it('close() in a room: room.leave, room.exit before closed, close 1000, everything released', async () => {
    const r = await openRig();
    await joinRoom(r);
    const order: string[] = [];
    r.bus.on('room.exit', () => order.push('exit'));
    r.bus.on('signaling.state', (e) => order.push(e.state));
    r.mock.onFrame = () => true; // pending request that will never be answered
    const pending = r.client.request('room.password.check', { password: '' }, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick();
    const s = r.mock.socket;
    r.client.close();
    expect(order).toEqual(['exit', 'closed']);
    expect(s.framesOf('room.leave')).toHaveLength(1);
    expect(s.closedWith?.code).toBe(1000);
    expect(((await pending) as SignalingRequestError).code).toBe('client.disconnected');
    expect(vi.getTimerCount()).toBe(0);
    expect(r.page.active).toBe(0);
    expect(r.hub.open).toBe(0);
    expect(s.onmessage).toBeNull();
    r.client.close(); // idempotent
    expect(order).toEqual(['exit', 'closed']);
    expect(r.storage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });

  it('close() while reconnecting or minting cancels the attempt and every timer', async () => {
    const r = await openRig();
    r.mock.socket.serverClose(1006);
    await tick();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    r.client.close();
    expect(vi.getTimerCount()).toBe(0);
    await tick(60_000);
    expect(r.mock.mints).toHaveLength(1);

    const q = rig();
    let signal: AbortSignal | null | undefined;
    q.mock.mintScript.push(() => new Promise<Response>(() => undefined)); // a mint that never answers
    const realFetch = q.mock.fetch;
    const spy = vi.fn((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      signal = init?.signal;
      return realFetch(input, init);
    });
    const q2 = rig({ fetch: spy }, { mock: q.mock });
    q2.client.connect();
    await tick();
    expect(signal?.aborted).toBe(false);
    q2.client.close();
    expect(signal?.aborted).toBe(true);
    expect(q2.client.state).toBe('closed');
    expect(vi.getTimerCount()).toBe(0);
    expect(q2.mock.sockets).toHaveLength(0);
  });

  it('a closed client can start a new session with connect()', async () => {
    const r = await openRig();
    r.client.close();
    r.client.connect();
    await tick();
    expect(r.client.state).toBe('open');
    expect(r.states).toEqual(['connecting', 'open', 'closed', 'connecting', 'open']);
    expect(r.page.active).toBe(1);
  });
});

describe('duplicate tabs', () => {
  it('a tab holding a copy of a live session discards it and starts fresh', async () => {
    const mock = new MockSignalingBus();
    const hub = new FakeBroadcastHub();
    const a = await openRig({}, { mock, hub });
    // duplicating the tab copies sessionStorage
    const copy = new FakeStorage();
    copy.setItem(SESSION_STORAGE_KEY, must(a.storage.getItem(SESSION_STORAGE_KEY)));
    const b = rig({}, { mock, hub, storage: copy });
    b.client.connect();
    await tick();
    expect(b.notices).toContainEqual({ kind: 'duplicate_tab' });
    expect(b.client.state).toBe('open');
    const sock = mock.socket;
    expect(sock.framesOf('session.hello')).toHaveLength(1);
    expect(sock.framesOf('session.resume')).toHaveLength(0);
    expect(a.client.state).toBe('open'); // the original is untouched
  });

  it('a reloaded tab (nobody else owns the session) resumes', async () => {
    const mock = new MockSignalingBus();
    const hub = new FakeBroadcastHub();
    const storage = new FakeStorage();
    const a = await openRig({}, { mock, hub, storage });
    a.client.close('navigate');
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ t: TOKEN, s: '0190a5c2-7e00-7000-8000-00000000abcd', g: 30000, ts: Date.now() }));
    const b = rig({}, { mock, hub, storage });
    b.client.connect();
    await tick();
    expect(mock.socket.framesOf('session.resume')).toHaveLength(1);
    expect(b.notices).not.toContainEqual({ kind: 'duplicate_tab' });
  });
});

describe('relay codec hook (#clavis, P4-T18)', () => {
  it('wraps outbound frames and unwraps inbound ones, in order, with an asynchronous codec', async () => {
    const wrapped: string[] = [];
    const codec: RelayCodec = {
      wrap: async (frame) => {
        await Promise.resolve();
        wrapped.push(frame.type);
        return frame.type === 'chat.relay' ? { ...frame, payload: { ...frame.payload, body: { enc: 'A256GCM', iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(32) } } } : frame;
      },
      unwrap: async (msg) => {
        await Promise.resolve();
        if (msg.type === 'file.abort' && 'drop' in msg.payload) return null;
        return msg;
      },
    };
    const r = await openRig({ relayCodec: codec });
    await joinRoom(r);
    const body = { msgId: mockId(), text: 'secret text', kind: 'text' as const, private: false };
    void r.client.request('chat.relay', { body }).catch(() => undefined);
    void r.client.request('room.lock', { password: 'p' }).catch(() => undefined);
    await tick();
    const sent = r.mock.socket.frames.filter((f) => f.type === 'chat.relay' || f.type === 'room.lock').map((f) => f.type);
    expect(sent).toEqual(['chat.relay', 'room.lock']); // order kept
    expect(r.mock.socket.sent.join('')).not.toContain('secret text');
    expect(wrapped).toContain('chat.relay');
    // inbound: dropped frame never reaches the bus, order of the others is kept
    r.mock.push(r.mock.socket, 'file.abort', { n: 1 }, { senderId: OTHER_PEER });
    r.mock.push(r.mock.socket, 'file.abort', { drop: true }, { senderId: OTHER_PEER });
    r.mock.push(r.mock.socket, 'file.abort', { n: 2 }, { senderId: OTHER_PEER });
    await tick();
    const got = r.events.filter((e) => e.type === 'file.abort').map((e) => (e.payload as { payload: { n: number } }).payload.n);
    expect(got).toEqual([1, 2]);
  });
});

describe('secrets and #clavis', () => {
  it('never puts the ticket, the resume token or the clavis fragment in logs, bus events or frames', async () => {
    const clavis = 'Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFy';
    const url = new URL(globalThis.location.href);
    url.hash = `#clavis=${clavis}`;
    globalThis.history.replaceState(null, '', url);
    expect(globalThis.location.hash).toContain(clavis);

    const logs: string[] = [];
    const r = await openRig({
      getPeerToken: () => 'PEER.JWT.VALUE',
      logger: { debug: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    });
    await joinRoom(r);
    r.mock.socket.receive('{bad');
    r.mock.push(r.mock.socket, 'future.type', {});
    r.mock.socket.serverClose(1006);
    await tick(250);
    void r.client.request('room.lock', { password: 'p' }).catch(() => undefined);
    await tick();
    r.client.close();

    const ticket = must(/\?t=(.+)$/.exec(must(r.mock.sockets[0]).url)?.[1]);
    const everything = [
      logs.join('\n'),
      JSON.stringify(r.events),
      r.mock.sockets.map((s) => s.url.replace(ticket, '') + s.sent.join('')).join('\n'),
      r.mock.mints.map((m) => m.url).join('\n'),
      r.mock.mints.map((m) => JSON.stringify(m.body)).join('\n'),
      JSON.stringify(r.client.getStats()),
    ].join('\n');
    expect(everything).not.toContain(clavis);
    expect(everything).not.toContain('clavis');
    expect(everything).not.toContain(ticket);
    // the resume token goes to the server in `session.resume` (its only legitimate destination) and nowhere else
    const local = [logs.join('\n'), JSON.stringify(r.events), JSON.stringify(r.client.getStats()), r.mock.mints.map((m) => m.url + JSON.stringify(m.body)).join('\n')].join('\n');
    expect(local).not.toContain(TOKEN);
    expect(r.mock.sockets.map((s) => s.url).join('\n')).not.toContain(TOKEN);
    expect(logs.join('\n')).not.toContain('PEER.JWT.VALUE');
    expect(JSON.stringify(r.events)).not.toContain('PEER.JWT.VALUE');
    // the mint URL has no fragment/query and the WebSocket URL only the ticket
    for (const s of r.mock.sockets) expect(new URL(s.url).hash).toBe('');
    globalThis.history.replaceState(null, '', url.pathname);
  });
});

describe('join bookkeeping', () => {
  it('a denied join is not retried on a fresh session; a lobby wait is', async () => {
    const denied = await openRig();
    denied.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      denied.mock.push(socket, 'room.denied', { reason: 'locked', detail: 'password_required' }, { ackOf: f.id });
      return true;
    };
    const [res] = await Promise.all([denied.client.request('room.join', JOIN, { roomId: 'room-1' }), tick()]);
    expect(res).toMatchObject({ kind: 'typed', message: { type: 'room.denied' } });
    denied.mock.onFrame = null;
    denied.mock.resumeAnswer = 'unknown';
    denied.mock.socket.serverClose(1006);
    await tick(250);
    expect(denied.mock.socket.framesOf('room.join')).toHaveLength(0);

    const lobby = await openRig();
    lobby.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      lobby.mock.push(socket, 'lobby.waiting', { position: 1, since: 1 }, { ackOf: f.id });
      return true;
    };
    await Promise.all([lobby.client.request('room.join', JOIN, { roomId: 'room-1' }), tick()]);
    lobby.mock.onFrame = null;
    lobby.mock.resumeAnswer = 'unknown';
    lobby.mock.socket.serverClose(1006);
    await tick(250);
    expect(lobby.mock.socket.framesOf('room.join')).toHaveLength(1);
  });

  it('after leave() a room-scoped request is refused instead of being sent to the old room', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = null;
    void r.client.leave('user');
    await tick();
    await expect(r.client.request('room.lock', { password: 'p' })).rejects.toMatchObject({ code: 'room.not_joined' });
  });

  it('a new client resumes the stored session at start-up and does not join by itself', async () => {
    const mock = new MockSignalingBus();
    const storage = new FakeStorage();
    const first = await openRig({}, { mock, storage });
    first.client.close('navigate'); // a reload: the token is dropped by close(), so put it back like a crash would leave it
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ t: TOKEN, s: '0190a5c2-7e00-7000-8000-00000000abcd', g: 30000, ts: Date.now() }));
    const second = rig({}, { mock, storage });
    second.client.connect();
    await tick();
    expect(second.client.state).toBe('open');
    expect(mock.socket.framesOf('session.resume')).toHaveLength(1);
    expect(mock.socket.framesOf('room.join')).toHaveLength(0);
  });

  it('bounds the memory spent on unknown server types', async () => {
    const r = await openRig();
    for (let i = 0; i < 200; i++) r.mock.push(r.mock.socket, `future.t${String(i)}`, {});
    expect(r.client.getStats().unknownTypes.length).toBe(64);
    expect(r.warnings.length).toBe(64);
  });
});

describe('review fixes', () => {
  const joinFrames = (r: Rig): ParsedFrame[] => r.mock.sockets.flatMap((s) => s.framesOf('room.join'));

  it('a join refused by an error ack is not replayed after a fresh session and leaves nothing behind', async () => {
    const r = await openRig();
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      r.mock.ack(socket, f.id, false, undefined, 'server.busy');
      return true;
    };
    const [err] = await Promise.all([r.client.request('room.join', { ...JOIN, password: 'hunter2' }, { roomId: 'room-1' }).catch((e: unknown) => e), tick()]);
    expect((err as SignalingRequestError).code).toBe('server.busy');
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(1011);
    await tick(250);
    expect(joinFrames(r)).toHaveLength(1); // only the original attempt
    expect(r.mock.sockets[1]?.sent.join('')).not.toContain('hunter2');
    expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(0);
    void r.client.leave('user');
    r.client.close();
    expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(0); // it never believed to be in a room
  });

  it('a join that times out, or is cut by a disconnection followed by a fresh session, is not replayed', async () => {
    const timeout = await openRig();
    timeout.mock.onFrame = (_s, f) => f.type === 'room.join';
    const p = timeout.client.request('room.join', JOIN, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick(20_000);
    expect(((await p) as SignalingRequestError).code).toBe('client.timeout');
    timeout.mock.onFrame = null;
    timeout.mock.resumeAnswer = 'unknown';
    timeout.mock.socket.serverClose(1011);
    await tick(250);
    expect(joinFrames(timeout)).toHaveLength(1);

    const cut = await openRig();
    cut.mock.onFrame = (_s, f) => f.type === 'room.join';
    const q = cut.client.request('room.join', JOIN, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick();
    cut.mock.onFrame = null;
    cut.mock.resumeAnswer = 'unknown';
    cut.mock.socket.serverClose(1011);
    await tick(250);
    expect(((await q) as SignalingRequestError).code).toBe('client.disconnected');
    expect(joinFrames(cut)).toHaveLength(1);
  });

  it('webrtc.restart is limited per target: 7 peers get one each, a 4th to the same peer is dropped and logged once', async () => {
    const r = await openRig();
    await joinRoom(r);
    const peers = Array.from({ length: 7 }, (_, i) => `0190a5c2-7e00-7000-8000-00000000e00${String(i)}`);
    for (const p of peers) expect(r.client.send('webrtc.restart', { gen: 2, reason: 'rebuild' }, { targetPeerId: p })).toBe(true);
    expect(r.mock.socket.framesOf('webrtc.restart')).toHaveLength(7);
    const first = must(peers[0]);
    expect(r.client.send('webrtc.restart', { gen: 3, reason: 'rebuild' }, { targetPeerId: first })).toBe(true);
    expect(r.client.send('webrtc.restart', { gen: 4, reason: 'rebuild' }, { targetPeerId: first })).toBe(true);
    expect(r.client.send('webrtc.restart', { gen: 5, reason: 'rebuild' }, { targetPeerId: first })).toBe(false);
    expect(r.client.send('webrtc.restart', { gen: 6, reason: 'rebuild' }, { targetPeerId: first })).toBe(false);
    expect(r.client.getStats().rateLimited).toBe(2);
    expect(r.warnings.filter((w) => w.includes('webrtc.restart'))).toHaveLength(1);
  });

  it('retry:yes requests left pending offline are rejected when the resume grace is over (30 minutes offline)', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = (_s, f) => f.type === 'room.lock';
    const p = r.client.request('room.lock', { password: 'p' }).catch((e: unknown) => e);
    await tick();
    r.page.online = false;
    r.page.handlers?.offline();
    r.mock.socket.serverClose(1006);
    await tick(29_000);
    let settled = false;
    void p.then(() => {
      settled = true;
    });
    await tick(0);
    expect(settled).toBe(false);
    await tick(1_001);
    expect(((await p) as SignalingRequestError).code).toBe('client.disconnected');
    await tick(30 * 60_000);
    expect(r.mock.mints).toHaveLength(1);
  });

  it('notices a lost `online` event by polling, and resumes on pageshow; the poll stops at close()', async () => {
    const r = await openRig();
    r.page.online = false;
    r.page.handlers?.offline();
    r.mock.socket.serverClose(1006);
    await tick(ONLINE_POLL_MS);
    expect(r.mock.mints).toHaveLength(1);
    r.page.online = true; // no `online` event is delivered
    await tick(ONLINE_POLL_MS);
    expect(r.client.state).toBe('open');

    const s = await openRig();
    s.page.online = false;
    s.page.handlers?.offline();
    s.mock.socket.serverClose(1006);
    await tick(10);
    s.page.online = true;
    s.page.handlers?.pageShow(false);
    await tick(0);
    expect(s.client.state).toBe('open');

    r.client.close();
    s.client.close();
    const c = await openRig();
    c.page.online = false;
    c.page.handlers?.offline();
    c.mock.socket.serverClose(1006);
    await tick(10);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    c.client.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up after repeated refusals of the mint (HTTP 400), but not after transient errors', async () => {
    const r = rig();
    for (let i = 0; i < MINT_REJECTED_MAX; i++) r.mock.mintScript.push(() => new Response('{}', { status: 400 }));
    r.client.connect();
    await tick(60_000);
    expect(r.mock.mints).toHaveLength(MINT_REJECTED_MAX);
    expect(r.client.closeInfo).toEqual({ reason: 'mint_rejected', code: 0 });
    expect(r.warnings.some((w) => w.includes('refusing'))).toBe(true);
  });

  it('validates the results of poll.create / breakout.state / translate.request and hands the others over as unknown', async () => {
    const r = await openRig();
    await joinRoom(r);
    const snapshotAck: unknown[] = [{ snapshotId: 's1', version: 7, parts: 2 }, { snapshotId: 's1', version: 'x', parts: 2 }];
    r.mock.onFrame = (socket, f) => {
      if (f.type === 'poll.create') r.mock.ack(socket, f.id, true, { pollId: 'nope' });
      else if (f.type === 'translate.request') r.mock.ack(socket, f.id, true, { text: 'ciao', targetLanguage: 'it' });
      else if (f.type === 'player.close') r.mock.ack(socket, f.id, true, { anything: [1, 2] });
      else if (f.type === 'wb.snapshot.get') r.mock.ack(socket, f.id, true, snapshotAck.shift());
      else return false;
      return true;
    };
    const bad = r.client.request('poll.create', { question: 'Q?', options: ['a', 'b'], anonymous: false }).catch((e: unknown) => e);
    const good = r.client.request('translate.request', { text: 'hello', targetLanguage: 'it' });
    const raw = r.client.request('player.close', {});
    const snap = r.client.request('wb.snapshot.get', {});
    await tick();
    expect(await snap).toEqual({ kind: 'ack', result: { snapshotId: 's1', version: 7, parts: 2 } });
    const snapBad = r.client.request('wb.snapshot.get', {}).catch((e: unknown) => e);
    await tick();
    expect(((await snapBad) as SignalingRequestError).code).toBe('protocol.invalid_payload');
    expect(((await bad) as SignalingRequestError).code).toBe('protocol.invalid_payload');
    expect(await good).toEqual({ kind: 'ack', result: { text: 'ciao', targetLanguage: 'it' } });
    const unchecked = await raw;
    expect(unchecked.kind === 'ack' && unchecked.result).toEqual({ anything: [1, 2] });
  });
});

describe('pending vs confirmed join', () => {
  const room2 = (r: Rig, answer: 'busy' | 'ok'): void => {
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      if (answer === 'busy') r.mock.ack(socket, f.id, false, undefined, 'server.busy');
      else r.mock.push(socket, 'room.joined', roomJoinedPayload('room-2'), { ackOf: f.id, roomId: 'room-2' });
      return true;
    };
  };

  it('a refused join to another room keeps the current room: replay after a fresh session, close() leaves it', async () => {
    const r = await openRig();
    await joinRoom(r, 'room-1');
    room2(r, 'busy');
    const [err] = await Promise.all([r.client.request('room.join', { ...JOIN, password: 'p2' }, { roomId: 'room-2' }).catch((e: unknown) => e), tick()]);
    expect((err as SignalingRequestError).code).toBe('server.busy');
    expect(r.client.roomId).toBe('room-1');
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    const replays = r.mock.socket.framesOf('room.join');
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({ roomId: 'room-1' });
    expect(r.mock.socket.sent.join('')).not.toContain('p2');
    const s = r.mock.socket;
    r.client.close();
    expect(s.framesOf('room.leave')).toHaveLength(1);
    expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(1);
  });

  it('a successful join to another room replaces the confirmed one and drops the old password', async () => {
    const r = await openRig();
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      r.mock.push(socket, 'room.joined', roomJoinedPayload('room-1'), { ackOf: f.id, roomId: 'room-1' });
      return true;
    };
    await Promise.all([r.client.request('room.join', { ...JOIN, password: 'pw-room-1' }, { roomId: 'room-1' }), tick()]);
    room2(r, 'ok');
    await Promise.all([r.client.request('room.join', JOIN, { roomId: 'room-2' }), tick()]);
    expect(r.client.roomId).toBe('room-2');
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    const replays = r.mock.socket.framesOf('room.join');
    expect(replays).toHaveLength(1);
    expect(replays[0]).toMatchObject({ roomId: 'room-2' });
    expect(r.mock.socket.sent.join('')).not.toContain('pw-room-1');
  });

  it('two pending joins in a row: the last wins, the late answer of the first touches nothing', async () => {
    const r = await openRig();
    await joinRoom(r, 'room-1');
    const answers: { id: string; roomId: string }[] = [];
    r.mock.onFrame = (_s, f) => {
      if (f.type === 'room.join') answers.push({ id: f.id, roomId: f.roomId ?? '' });
      return f.type === 'room.join';
    };
    void r.client.request('room.join', JOIN, { roomId: 'room-2' }).catch(() => undefined);
    void r.client.request('room.join', JOIN, { roomId: 'room-3' }).catch(() => undefined);
    await tick();
    const [first, second] = answers;
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('room-3'), { ackOf: must(second).id, roomId: 'room-3' });
    expect(r.client.roomId).toBe('room-3');
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('room-2'), { ackOf: must(first).id, roomId: 'room-2' }); // late
    expect(r.client.roomId).toBe('room-3');
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    expect(r.mock.socket.framesOf('room.join')).toMatchObject([{ roomId: 'room-3' }]);
  });
});

describe('backoff after a stable phase', () => {
  it('stable 31 s, drop, welcome, immediate drop, in a loop for a minute: mints stay bounded by the backoff', async () => {
    const r = await openRig();
    await tick(STABLE_AFTER_MS + 1_000);
    for (let t = 0; t < 60_000; ) {
      r.mock.socket.serverClose(1011);
      await tick(250);
      t += 250;
      if (r.client.state !== 'open') {
        await tick(250);
        t += 250;
      }
    }
    expect(r.mock.mints.length).toBeLessThanOrEqual(14);
  });
});

describe('cancelled and unsolicited join frames', () => {
  const swallowJoins = (r: Rig): void => {
    r.mock.onFrame = (_s, f) => f.type === 'room.join';
  };
  const joinedEvents = (r: Rig): number => r.events.filter((e) => e.type === 'room.joined').length;

  it('leave() with only a pending join cancels it: promise rejected, room.leave sent, late room.joined discarded', async () => {
    const r = await openRig();
    swallowJoins(r);
    const p = r.client.request('room.join', { ...JOIN, password: 'secret-pw' }, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick();
    const joinFrame = must(r.mock.socket.framesOf('room.join')[0]);
    void r.client.leave('user');
    await tick();
    expect(((await p) as SignalingRequestError).code).toBe('client.disconnected');
    expect(r.mock.socket.framesOf('room.leave')).toMatchObject([{ roomId: 'room-1' }]);
    // the server had processed the join: its late answer must not bring us in, and the room is left again
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('room-1'), { ackOf: joinFrame.id, roomId: 'room-1' });
    expect(r.client.roomId).toBeNull();
    expect(joinedEvents(r)).toBe(0);
    expect(r.client.getStats().discarded['unsolicited_join_frame']).toBe(1);
    expect(r.mock.socket.framesOf('room.leave')).toHaveLength(2);
    // nothing is replayed later, and the password is not on the wire again
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    expect(r.mock.socket.framesOf('room.join')).toHaveLength(0);
    expect(r.mock.socket.sent.join('')).not.toContain('secret-pw');
  });

  it('a buffered join that is cancelled is never sent', async () => {
    const r = rig();
    r.client.connect();
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    void r.client.leave('user');
    await tick();
    expect(r.mock.socket.framesOf('room.join')).toHaveLength(0);
  });

  it('refuses unsolicited room.joined / lobby.waiting / room.denied for other rooms', async () => {
    const r = await openRig();
    await joinRoom(r, 'room-1');
    const before = joinedEvents(r);
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('evil'), { ackOf: mockId(), roomId: 'evil' });
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('evil2'), { roomId: 'evil2' });
    r.mock.push(r.mock.socket, 'lobby.waiting', { position: 1, since: 1 }, { roomId: 'evil2' });
    r.mock.push(r.mock.socket, 'room.denied', { reason: 'banned' }, { roomId: 'evil2' });
    r.mock.push(r.mock.socket, 'room.denied', { reason: 'banned' });
    expect(r.client.roomId).toBe('room-1');
    expect(joinedEvents(r)).toBe(before);
    expect(r.events.filter((e) => e.type === 'room.denied' || e.type === 'lobby.waiting')).toHaveLength(0);
    expect(r.client.getStats().discarded['unsolicited_join_frame']).toBe(5);
    // the same room without ackOf is a resume push: accepted
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('room-1', { resumed: true }), { roomId: 'room-1' });
    expect(joinedEvents(r)).toBe(before + 1);
    // still in room-1 after a fresh session
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    expect(r.mock.socket.framesOf('room.join')).toMatchObject([{ roomId: 'room-1' }]);
  });

  it('an unsolicited room.joined while only a join is pending (no confirmed room) is refused', async () => {
    const r = await openRig();
    swallowJoins(r);
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    await tick();
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('evil3'), { roomId: 'evil3' });
    expect(r.client.roomId).toBeNull();
    expect(joinedEvents(r)).toBe(0);
  });

  it('a typed response that the pending request type does not have settles nothing', async () => {
    const r = await openRig();
    await joinRoom(r);
    r.mock.onFrame = (_s, f) => f.type === 'room.lock';
    let settled = false;
    const p = r.client.request('room.lock', { password: 'p' }).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await tick();
    const id = must(r.mock.socket.framesOf('room.lock')[0]).id;
    r.mock.push(r.mock.socket, 'session.pong', { serverTime: 1 }, { ackOf: id });
    await tick();
    expect(settled).toBe(false);
    r.mock.ack(r.mock.socket, id, true);
    await p;
    expect(settled).toBe(true);
  });

  it('a refused replay after a fresh session emits room.exit once and leaves a clean client', async () => {
    for (const how of ['denied', 'ack'] as const) {
      const r = await openRig();
      await joinRoom(r, 'room-1');
      r.mock.onFrame = (socket, f) => {
        if (f.type !== 'room.join') return false;
        if (how === 'denied') r.mock.push(socket, 'room.denied', { reason: 'banned' }, { ackOf: f.id, roomId: 'room-1' });
        else r.mock.ack(socket, f.id, false, undefined, 'server.busy');
        return true;
      };
      r.mock.resumeAnswer = 'unknown';
      r.mock.socket.serverClose(4011);
      await tick(250);
      expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(1);
      expect(r.client.roomId).toBeNull();
      const s = r.mock.socket;
      r.client.close();
      expect(s.framesOf('room.leave')).toHaveLength(0);
      expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(1);
    }
  });

  it('a replay refused only for its breakout ticket announces no room.exit (the owner joins the main room), the denial still reaches the bus (P5-T11)', async () => {
    const r = await openRig();
    await joinRoom(r, 'room-1');
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      r.mock.push(socket, 'room.denied', { reason: 'unauthorized', detail: 'breakout_ticket' }, { ackOf: f.id, roomId: 'room-1' });
      return true;
    };
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    expect(r.events.filter((e) => e.type === 'room.exit')).toHaveLength(0);
    expect(r.events.filter((e) => e.type === 'room.denied')).toHaveLength(1);
    expect(r.client.roomId).toBeNull();
    // the owner's join of the main room is a plain join on the same connection
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'room.join') return false;
      r.mock.push(socket, 'room.joined', roomJoinedPayload('room-1'), { ackOf: f.id, roomId: 'room-1' });
      return true;
    };
    const [res] = await Promise.all([r.client.request('room.join', JOIN, { roomId: 'room-1' }), tick()]);
    expect(res.kind).toBe('typed');
    expect(r.client.roomId).toBe('room-1');
  });

  it('a resume push for the room of our pending hop answers it, although another room is confirmed (P5-T11)', async () => {
    const r = await openRig();
    await joinRoom(r, 'room-1');
    const target = 'room-1~b1-0123456789ab';
    r.mock.onFrame = (_s, f) => f.type === 'room.join'; // the server never answers: the connection drops first
    const hop = r.client.request('room.join', JOIN, { roomId: target }).catch((e: unknown) => e);
    await tick();
    r.mock.socket.serverClose(1006);
    await tick(1000);
    expect(r.client.state).toBe('open');
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload(target, { mainRoomId: 'room-1', resumed: true }), { roomId: target });
    await tick();
    expect(r.client.roomId).toBe(target);
    expect(r.events.filter((e) => e.type === 'room.joined' && (e.payload as { payload: { roomId: string } }).payload.roomId === target)).toHaveLength(1);
    await hop;
  });

  it('a kick or close() while a join is pending cancels it; the late answer changes nothing', async () => {
    const kicked = await openRig();
    swallowJoins(kicked);
    const p = kicked.client.request('room.join', JOIN, { roomId: 'room-1' }).catch((e: unknown) => e);
    await tick();
    const id = must(kicked.mock.socket.framesOf('room.join')[0]).id;
    kicked.mock.push(kicked.mock.socket, 'session.kicked', { kind: 'kick', banned: false });
    expect(((await p) as SignalingRequestError).code).toBe('client.disconnected');
    kicked.mock.push(kicked.mock.socket, 'room.joined', roomJoinedPayload('room-1'), { ackOf: id, roomId: 'room-1' });
    expect(kicked.client.roomId).toBeNull();
    expect(joinedEvents(kicked)).toBe(0);

    const closing = await openRig();
    swallowJoins(closing);
    void closing.client.request('room.join', JOIN, { roomId: 'room-9' }).catch(() => undefined);
    await tick();
    const s = closing.mock.socket;
    closing.client.close();
    expect(s.framesOf('room.leave')).toMatchObject([{ roomId: 'room-9' }]);
  });
});

describe('repairing leave and cold resume (join gate in the client)', () => {
  const swallowJoins = (r: Rig): void => {
    r.mock.onFrame = (_s, f) => f.type === 'room.join';
  };
  const wire = (r: Rig): string[] => r.mock.socket.frames.filter((f) => f.type === 'room.join' || f.type === 'room.leave').map((f) => `${f.type}:${f.roomId ?? ''}`);
  const joinedCount = (r: Rig): number => r.events.filter((e) => e.type === 'room.joined').length;
  const answer = (r: Rig, id: string, room: string): void => {
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload(room), { ackOf: id, roomId: room });
  };

  it('join, leave, join again in the same room, late answer of the first: one leave, the new join survives', async () => {
    const r = await openRig();
    swallowJoins(r);
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    await tick();
    void r.client.leave('user');
    await tick(1_100);
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    await tick();
    const [first, second] = r.mock.socket.framesOf('room.join');
    answer(r, must(second).id, 'room-1');
    expect(r.client.roomId).toBe('room-1');
    answer(r, must(first).id, 'room-1'); // late
    expect(wire(r)).toEqual(['room.join:room-1', 'room.leave:room-1', 'room.join:room-1']);
    expect(r.client.roomId).toBe('room-1');
    expect(joinedCount(r)).toBe(1);
    // still in the room after a fresh session
    r.mock.onFrame = null;
    r.mock.resumeAnswer = 'unknown';
    r.mock.socket.serverClose(4011);
    await tick(250);
    expect(r.mock.socket.framesOf('room.join')).toMatchObject([{ roomId: 'room-1' }]);
  });

  it('the late answer arriving while the second join to the same room is still pending sends nothing', async () => {
    const r = await openRig();
    swallowJoins(r);
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    await tick();
    void r.client.leave('user');
    await tick(1_100);
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    await tick();
    const [first, second] = r.mock.socket.framesOf('room.join');
    answer(r, must(first).id, 'room-1');
    expect(wire(r)).toEqual(['room.join:room-1', 'room.leave:room-1', 'room.join:room-1']);
    answer(r, must(second).id, 'room-1');
    expect(r.client.roomId).toBe('room-1');
  });

  it('rejoining a DIFFERENT room: the repairing leave for the first room is sent', async () => {
    const r = await openRig();
    swallowJoins(r);
    void r.client.request('room.join', JOIN, { roomId: 'room-1' }).catch(() => undefined);
    await tick();
    void r.client.leave('user');
    await tick(1_100);
    void r.client.request('room.join', JOIN, { roomId: 'room-2' }).catch(() => undefined);
    await tick();
    const [first, second] = r.mock.socket.framesOf('room.join');
    answer(r, must(second).id, 'room-2');
    answer(r, must(first).id, 'room-1');
    expect(wire(r)).toEqual(['room.join:room-1', 'room.leave:room-1', 'room.join:room-2', 'room.leave:room-1']);
    expect(r.client.roomId).toBe('room-2');
  });

  it('the evicted entry of a cancelled join (more than 16 cancellations) is still repaired', async () => {
    const r = await openRig();
    swallowJoins(r);
    for (let i = 0; i < 18; i++) {
      void r.client.request('room.join', JOIN, { roomId: `room-${String(i)}` }).catch(() => undefined);
      await tick(1_100);
      void r.client.leave('user');
      await tick(1_100);
    }
    const first = must(r.mock.socket.framesOf('room.join')[0]);
    const leavesBefore = r.mock.socket.framesOf('room.leave').length;
    answer(r, first.id, 'room-0');
    expect(r.mock.socket.framesOf('room.leave')).toHaveLength(leavesBefore + 1);
    expect(r.client.roomId).toBeNull();
    expect(joinedCount(r)).toBe(0);
  });

  /** A client that starts with a valid resume token (crash without pagehide): the server resumes and pushes the room. */
  const coldRig = (): Rig => {
    const storage = new FakeStorage();
    storage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ t: TOKEN, s: '0190a5c2-7e00-7000-8000-00000000abcd', g: 30000, ts: Date.now() }));
    return rig({}, { storage });
  };
  const resumeWithRoom = (r: Rig, room: string): void => {
    r.mock.onFrame = (socket, f) => {
      if (f.type !== 'session.resume') return f.type === 'room.join';
      r.mock.push(socket, 'session.welcome', welcomePayload({ resumed: true }), { ackOf: f.id });
      r.mock.push(socket, 'room.joined', roomJoinedPayload(room, { resumed: true }), { roomId: room });
      return true;
    };
  };

  it('cold resume without a join of the app: the pushed room is dropped, left once, nothing reaches the bus', async () => {
    const r = coldRig();
    resumeWithRoom(r, 'room-9');
    r.client.connect();
    await tick();
    expect(r.client.state).toBe('open');
    expect(r.client.roomId).toBeNull();
    expect(joinedCount(r)).toBe(0);
    expect(r.mock.socket.framesOf('room.leave')).toMatchObject([{ roomId: 'room-9' }]);
    r.mock.push(r.mock.socket, 'room.joined', roomJoinedPayload('room-9', { resumed: true }), { roomId: 'room-9' });
    expect(r.mock.socket.framesOf('room.leave')).toHaveLength(1); // once
    r.mock.push(r.mock.socket, 'lobby.waiting', { position: 1, since: 1 }, { roomId: 'room-8' });
    expect(r.mock.socket.framesOf('room.leave')).toHaveLength(2); // another room: its own single leave
    expect(r.events.filter((e) => e.type === 'lobby.waiting')).toHaveLength(0);
  });

  it('cold resume with the app join already pending for the same room: no leave, the push answers the pending join', async () => {
    const r = coldRig();
    resumeWithRoom(r, 'room-9');
    r.client.connect();
    const res = r.client.request('room.join', JOIN, { roomId: 'room-9' });
    await tick();
    expect((await res).kind).toBe('typed');
    expect(r.mock.socket.framesOf('room.leave')).toHaveLength(0);
    expect(r.client.roomId).toBe('room-9');
    expect(joinedCount(r)).toBe(1);
    // the server's late already_joined for our request changes nothing
    r.mock.ack(r.mock.socket, must(r.mock.socket.framesOf('room.join')[0]).id, false, undefined, 'room.already_joined');
    expect(r.client.roomId).toBe('room-9');
  });

  it('cold resume with the app join pending for ANOTHER room: the resumed room is left, the pending join goes on', async () => {
    const r = coldRig();
    resumeWithRoom(r, 'room-9');
    r.client.connect();
    const res = r.client.request('room.join', JOIN, { roomId: 'room-1' });
    await tick();
    expect(r.mock.socket.framesOf('room.leave')).toMatchObject([{ roomId: 'room-9' }]);
    answer(r, must(r.mock.socket.framesOf('room.join')[0]).id, 'room-1');
    expect((await res).kind).toBe('typed');
    expect(r.client.roomId).toBe('room-1');
    expect(joinedCount(r)).toBe(1);
  });
});
