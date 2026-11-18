/**
 * Test double of the whole signaling transport: a `fetch` for the connect-token endpoint, a `WebSocket` factory and a
 * scripted server behind them. No network, no timers of its own (tests drive time with fake timers).
 *
 *   const mock = new MockSignalingBus();
 *   const client = new SignalingClient({ bus, client: META, baseUrl: mock.baseUrl, ...mock.options() });
 *   client.connect();
 *   await mock.settle();                // mint -> socket -> hello -> welcome
 *
 * With `autoWelcome` (default) the server answers `session.hello`/`session.resume` with a valid `session.welcome`
 * (ack-correlated); `welcomeResumed`/`failResume` change what a `session.resume` gets. Everything the client wrote is
 * in `MockSocket.frames`, parsed. Also exported: `FakePageEnv`, `FakeStorage`, `FakeBroadcastHub`, `welcomePayload`,
 * `roomJoinedPayload` (valid payloads that pass the real decoder).
 */
import type { BroadcastChannelLike, PageEnv, PageHandlers, SessionStorageLike, SocketLike } from '../SignalingClient';

export const MOCK_ORIGIN = 'https://aedes.test';
const TS = 1_794_825_600_000;
let counter = 0;

/** A canonical UUIDv7 that is unique within the test run. */
export function mockId(): string {
  counter++;
  return `0190a5c2-7e00-7000-8000-${counter.toString(16).padStart(12, '0')}`;
}

export const SELF_PEER = '0190a5c2-7e00-7000-8000-00000000f001';
export const OTHER_PEER = '0190a5c2-7e00-7000-8000-00000000f002';

export function welcomePayload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: '0190a5c2-7e00-7000-8000-00000000abcd',
    peerId: SELF_PEER,
    resumeToken: 'q8w0bD6c1Yv0tq9mJp1o5x0b0H5u2tQ1d3Zx9mQwE2k',
    resumeGraceMs: 30000,
    resumed: false,
    serverTime: TS,
    protocol: { major: 1, minor: 0 },
    server: { version: '1.0.0' },
    identity: { authenticated: false, kind: 'anonymous', nameLocked: false, presenterHint: false },
    features: { lobby: true, breakout: true, fileTransfer: { enabled: true, maxBytes: 1 << 30 } },
    limits: { maxEnvelopeBytes: 65536, ackTimeoutMs: 10000 },
    ice: { servers: [{ urls: ['stun:turn.example.com:3478'] }], transportPolicy: 'all', expiresAt: TS + 3_600_000 },
    heartbeat: { pingIntervalMs: 15000, clientIdleProbeMs: 20000, clientProbeTimeoutMs: 10000 },
    ...over,
  };
}

export function roomJoinedPayload(roomId = 'room-1', over: Record<string, unknown> = {}): Record<string, unknown> {
  const media = { hasAudio: true, hasVideo: true, audio: true, video: true, screen: false, hand: false, rec: false, privacy: false };
  return {
    roomId,
    mainRoomId: roomId,
    resumed: false,
    self: { peerId: SELF_PEER, displayName: 'Ada', role: 'guest', media, joinedAt: TS, connection: 'online', authenticated: false, nameVerified: false },
    peers: [],
    room: { locked: false, joinLocked: false, lobbyEnabled: false, maxParticipants: 8, createdAt: TS },
    ice: { servers: [{ urls: ['stun:turn.example.com:3478'] }], transportPolicy: 'all', expiresAt: TS + 3_600_000 },
    polls: [],
    wb: { locked: false, objectCount: 0, open: false, participantNames: false, version: 0 },
    annotations: { disabled: [], shapes: [], texts: [] },
    aiPolicy: { enabled: false, broadcastAllowed: false, broadcastProviders: [], byokAllowed: false, privateAllowed: false },
    apiToken: { apiToken: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwIn0.c2lnbmF0dXJl', expiresAt: TS + 900_000 },
    ...over,
  };
}

export interface ParsedFrame {
  id: string;
  type: string;
  roomId?: string;
  targetPeerId?: string;
  payload: Record<string, unknown>;
  timestamp: number;
  [k: string]: unknown;
}

export class MockSocket implements SocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  closedWith: { code: number | undefined; reason: string | undefined } | null = null;
  failNextSend = false;

  constructor(
    readonly url: string,
    readonly protocols: string[],
    private readonly bus: MockSignalingBus,
  ) {}

  send(data: string): void {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('send failed');
    }
    this.sent.push(data);
    this.bus.onClientFrame(this, JSON.parse(data) as ParsedFrame);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.closedWith = { code, reason };
    this.readyState = 3;
    // like a browser: the close event follows asynchronously, handlers may already be detached
    queueMicrotask(() => this.onclose?.({ code: code ?? 1005, reason: reason ?? '' }));
  }

  get frames(): ParsedFrame[] {
    return this.sent.map((s) => JSON.parse(s) as ParsedFrame);
  }
  framesOf(type: string): ParsedFrame[] {
    return this.frames.filter((f) => f.type === type);
  }

  // ---- server side ----
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Delivers `data` as is (a binary frame, for instance). */
  receiveRaw(data: unknown): void {
    this.onmessage?.({ data });
  }
  receive(data: unknown): void {
    this.onmessage?.({ data: typeof data === 'string' ? data : JSON.stringify(data) });
  }
  /** The server (or the network) ends the connection. */
  serverClose(code: number, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

export interface MintCall {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

export class MockSignalingBus {
  readonly baseUrl = MOCK_ORIGIN;
  readonly sockets: MockSocket[] = [];
  readonly mints: MintCall[] = [];
  /** Responses of the next mints, consumed in order; when empty a valid ticket is minted. */
  mintScript: (() => Response | Promise<Response>)[] = [];
  autoOpen = true;
  autoWelcome = true;
  /** Server answer to `session.resume`: resumed welcome (default) or an error ack. */
  resumeAnswer: 'resumed' | 'expired' | 'unknown' = 'resumed';
  welcomeOver: Record<string, unknown> = {};
  /** Hook to answer other client frames (`room.join`, ...). Return true when handled. */
  onFrame: ((socket: MockSocket, frame: ParsedFrame) => boolean) | null = null;
  private ticketSeq = 0;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    this.mints.push({ url, init: init ?? {}, body });
    const scripted = this.mintScript.shift();
    if (scripted) return scripted();
    this.ticketSeq++;
    return new Response(JSON.stringify({ ticket: `ticket-${String(this.ticketSeq).padStart(8, '0')}-abcdefghijklmnop`, expiresAt: TS + 60_000, url: '/ws' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  readonly createSocket = (url: string, protocols: string[]): SocketLike => {
    const s = new MockSocket(url, protocols, this);
    this.sockets.push(s);
    if (this.autoOpen) {
      queueMicrotask(() => {
        s.open();
      });
    }
    return s;
  };

  options(): { fetch: typeof fetch; createSocket: (url: string, protocols: string[]) => SocketLike } {
    return { fetch: this.fetch, createSocket: this.createSocket };
  }

  get socket(): MockSocket {
    const s = this.sockets[this.sockets.length - 1];
    if (!s) throw new Error('no socket was created yet');
    return s;
  }

  /** Lets pending promises/microtasks (mint, open, welcome) run. */
  async settle(rounds = 12): Promise<void> {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  }

  // ---- server behaviour ----
  onClientFrame(socket: MockSocket, frame: ParsedFrame): void {
    if (this.onFrame?.(socket, frame) === true) return;
    if (!this.autoWelcome) return;
    if (frame.type === 'session.hello') {
      this.push(socket, 'session.welcome', welcomePayload(this.welcomeOver), { ackOf: frame.id });
    } else if (frame.type === 'session.resume') {
      if (this.resumeAnswer === 'resumed') {
        this.push(socket, 'session.welcome', welcomePayload({ resumed: true, resumeToken: 'rotated0000000000000000000000000000000000AA', ...this.welcomeOver }), { ackOf: frame.id });
      } else {
        this.ack(socket, frame.id, false, undefined, this.resumeAnswer === 'expired' ? 'session.resume_expired' : 'session.resume_unknown');
      }
    } else if (frame.type === 'session.ping') {
      this.push(socket, 'session.pong', { serverTime: TS }, { ackOf: frame.id });
    }
  }

  push(socket: MockSocket, type: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
    const id = mockId();
    socket.receive({ id, type, payload, timestamp: TS, ...extra });
    return id;
  }

  ack(socket: MockSocket, ackOf: string, ok: boolean, result?: unknown, code = 'internal'): void {
    this.push(socket, 'ack', ok ? { ok: true, ...(result !== undefined ? { result } : {}) } : { ok: false, error: { code, message: code } }, { ackOf });
  }
}

// ---- other fakes -----------------------------------------------------------------------------------------------

export class FakeStorage implements SessionStorageLike {
  readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

export class FakePageEnv implements PageEnv {
  online = true;
  handlers: PageHandlers | null = null;
  subscriptions = 0;
  unsubscriptions = 0;
  isOnline(): boolean {
    return this.online;
  }
  subscribe(h: PageHandlers): () => void {
    this.subscriptions++;
    this.handlers = h;
    return () => {
      this.unsubscriptions++;
      this.handlers = null;
    };
  }
  get active(): number {
    return this.subscriptions - this.unsubscriptions;
  }
}

/** Connects several `BroadcastChannelLike` instances by name, like tabs of one browser. */
export class FakeBroadcastHub {
  private readonly channels = new Set<FakeChannel>();
  factory = (name: string): BroadcastChannelLike => {
    const c = new FakeChannel(name, this);
    this.channels.add(c);
    return c;
  };
  deliver(from: FakeChannel, name: string, message: unknown): void {
    for (const c of this.channels) if (c !== from && c.name === name && !c.closed) c.onmessage?.({ data: message });
  }
  remove(c: FakeChannel): void {
    this.channels.delete(c);
  }
  get open(): number {
    return this.channels.size;
  }
}

class FakeChannel implements BroadcastChannelLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(
    readonly name: string,
    private readonly hub: FakeBroadcastHub,
  ) {}
  postMessage(message: unknown): void {
    this.hub.deliver(this, this.name, message);
  }
  close(): void {
    this.closed = true;
    this.hub.remove(this);
  }
}
