import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUFFERED_HIGH_BYTES,
  DataChannelMux,
  FALLBACK_AFTER_MS,
  FRAG_TIMEOUT_MS,
  MALFORMED_LIMIT,
  MALFORMED_WINDOW_MS,
  MAX_QUEUED_BYTES,
  MAX_REASSEMBLIES_PER_PEER,
  MuxError,
  STALL_TIMEOUT_MS,
  decodeYjsFrame,
  effectiveMaxMessageSize,
  encodeYjsFrame,
  fragmentJson,
  type CollabMessage,
  type MuxEvent,
  type MuxSession,
  type YjsFrame,
} from './DataChannelMux';
import type { DataChannelLike, PeerSessionEvents } from './PeerSession';
import { FakeClock, type FakeDataChannel } from './testing/FakePeerConnection';
import { makePair, ID_A } from './testing/harness';
import { normalizeText } from '../signaling/normalize';
import { DCFrameMaxBytes, DCFragReassembledMaxBytes } from '../signaling/protocol.gen';

// ---- fakes ---------------------------------------------------------------------------------------------------

class Chan {
  readyState: RTCDataChannelState = 'connecting';
  binaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  closeCalls = 0;
  sent: unknown[] = [];
  private readonly ls = new Map<string, Set<(e: unknown) => void>>();
  constructor(
    readonly label: string,
    readonly id: number,
  ) {}
  send(d: unknown): void {
    this.sent.push(d);
  }
  close(): void {
    this.closeCalls++;
    this.readyState = 'closed';
  }
  addEventListener(t: string, f: (e: unknown) => void): void {
    let s = this.ls.get(t);
    if (!s) this.ls.set(t, (s = new Set()));
    s.add(f);
  }
  removeEventListener(t: string, f: (e: unknown) => void): void {
    this.ls.get(t)?.delete(f);
  }
  count(): number {
    let n = 0;
    for (const s of this.ls.values()) n += s.size;
    return n;
  }
  fire(t: string, ev: unknown = {}): void {
    for (const f of [...(this.ls.get(t) ?? [])]) f(ev);
  }
  open(): void {
    this.readyState = 'open';
    this.fire('open');
  }
  recv(data: unknown): void {
    this.fire('message', { data });
  }
  asLike(): DataChannelLike {
    return this as unknown as DataChannelLike;
  }
}

class Session implements MuxSession {
  maxMessageSize: number | null = 262144;
  retries = 0;
  private readonly hs: { [K in keyof PeerSessionEvents]?: Set<(p: never) => void> } = {};
  on<K extends 'channel' | 'channel.closed'>(type: K, fn: (p: PeerSessionEvents[K]) => void): () => void {
    let s = this.hs[type];
    if (!s) this.hs[type] = s = new Set();
    s.add(fn);
    return () => void s.delete(fn);
  }
  rebuildAfterAbuse(): 'rebuilt' | 'failed' | 'ignored' {
    this.retries++;
    return 'rebuilt';
  }
  listeners(): number {
    return (this.hs.channel?.size ?? 0) + (this.hs['channel.closed']?.size ?? 0);
  }
  create(gen: number): { collab: Chan; file: Chan } {
    const collab = new Chan('reliable-collab', 0);
    const file = new Chan('file-transfer', 1);
    for (const [kind, c] of [['collab', collab], ['file', file]] as const) for (const f of [...(this.hs.channel ?? [])]) (f as (p: unknown) => void)({ gen, kind, channel: c });
    return { collab, file };
  }
  closeGen(gen: number): void {
    for (const kind of ['collab', 'file']) for (const f of [...(this.hs['channel.closed'] ?? [])]) (f as (p: unknown) => void)({ gen, kind });
  }
}

const PEER = '0198e4a0-0000-7000-8000-000000000001';
const PEER2 = '0198e4a0-0000-7000-8000-000000000002';
const MSG = '0198e4a0-0000-7000-8000-0000000000aa';
const TID = 'ab'.repeat(16);

interface Rig {
  clock: FakeClock;
  mux: DataChannelMux;
  s: Session;
  c: { collab: Chan; file: Chan };
  events: MuxEvent[];
  got: [string, CollabMessage][];
}
function rig(opts: { open?: boolean } = {}): Rig {
  const clock = new FakeClock();
  const mux = new DataChannelMux({ clock, logger: { warn: () => undefined } });
  const s = new Session();
  mux.attach(PEER, s);
  const events: MuxEvent[] = [];
  mux.onEvent((e) => events.push(e));
  const got: [string, CollabMessage][] = [];
  for (const t of ['chat.msg', 'mic.volume', 'file.done', 'speech', 'chat.edit'] as const) mux.on(t, (p, m) => got.push([p, m]));
  const c = s.create(1);
  if (opts.open !== false) {
    c.collab.open();
    c.file.open();
  }
  return { clock, mux, s, c, events, got };
}
const chat = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ t: 'chat.msg', msgId: MSG, text: 'hi', kind: 'text', private: false, sentAt: 1, ...over });
const blob = (u: Uint8Array): Blob => new Blob([u as unknown as BlobPart]);
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const unhandled: unknown[] = [];
const onUnhandled = (r: unknown): void => void unhandled.push(r);
process.on('unhandledRejection', onUnhandled);
afterEach(async () => {
  await flush();
  expect(unhandled).toEqual([]);
});

// ---- tests ---------------------------------------------------------------------------------------------------

describe('channels', () => {
  it('uses negotiated ids 0/1, sets binaryType and the low threshold, ignores other ids', () => {
    const r = rig({ open: false });
    expect(r.c.collab.binaryType).toBe('arraybuffer');
    expect(r.c.file.binaryType).toBe('arraybuffer');
    expect(r.c.collab.bufferedAmountLowThreshold).toBeGreaterThan(0);
    const rogue = new Chan('reliable-collab', 5);
    const before = r.c.collab.count();
    (r.s as unknown as { hs: { channel: Set<(p: unknown) => void> } }).hs.channel.forEach((f) => { f({ gen: 1, kind: 'collab', channel: rogue }); });
    expect(rogue.count()).toBe(0);
    expect(r.c.collab.count()).toBe(before);
  });

  it('emits open per channel and exposes state', () => {
    const r = rig();
    expect(r.events).toEqual([
      { type: 'open', peerId: PEER, channel: 'collab' },
      { type: 'open', peerId: PEER, channel: 'file' },
    ]);
    expect(r.mux.isOpen(PEER)).toBe(true);
    expect(r.mux.openPeers()).toEqual([PEER]);
  });

  it('treats a channel that is already open when handed over as open', () => {
    const clock = new FakeClock();
    const mux = new DataChannelMux({ clock });
    const s = new Session();
    mux.attach(PEER, s);
    const spy = vi.spyOn(Chan.prototype, 'addEventListener');
    const c = new Chan('reliable-collab', 0);
    c.readyState = 'open';
    (s as unknown as { hs: { channel: Set<(p: unknown) => void> } }).hs.channel.forEach((f) => { f({ gen: 1, kind: 'collab', channel: c }); });
    spy.mockRestore();
    expect(mux.isOpen(PEER)).toBe(true);
  });

  it('after a rebuild the reopened channel re-emits open and the old partial reassemblies are gone', () => {
    const r = rig();
    const frags = fragmentJson(JSON.stringify(chat({ text: 'x'.repeat(3500) })), 1024, MSG);
    r.c.collab.recv(frags[0]);
    r.s.closeGen(1);
    expect(r.events.at(-1)).toEqual({ type: 'close', peerId: PEER, channel: 'file' });
    expect(r.c.collab.count()).toBe(0);
    const n = r.s.create(2);
    n.collab.open();
    expect(r.events.filter((e) => e.type === 'open' && e.channel === 'collab')).toHaveLength(2);
    for (const f of frags.slice(1)) n.collab.recv(f); // the rest alone never completes
    expect(r.got).toEqual([]);
    for (const f of frags) n.collab.recv(f);
    expect(r.got).toHaveLength(1);
  });

  it('ignores events from a replaced generation', () => {
    const r = rig();
    r.s.closeGen(7); // unknown generation
    expect(r.mux.isOpen(PEER)).toBe(true);
  });
});

describe('fallback hook', () => {
  it('fires after 3 s without an open collab channel and clears on open', () => {
    const r = rig({ open: false });
    r.clock.advance(FALLBACK_AFTER_MS - 1);
    expect(r.mux.fallbackActive(PEER)).toBe(false);
    r.clock.advance(1);
    expect(r.mux.fallbackActive(PEER)).toBe(true);
    expect(r.events).toContainEqual({ type: 'fallback', peerId: PEER, active: true });
    r.c.collab.open();
    expect(r.mux.fallbackActive(PEER)).toBe(false);
    expect(r.events).toContainEqual({ type: 'fallback', peerId: PEER, active: false });
  });
  it('re-arms when an open channel closes and is cleaned on detach', () => {
    const r = rig();
    expect(r.clock.pending).toBe(0);
    r.c.collab.readyState = 'closed';
    r.c.collab.fire('close');
    expect(r.clock.pending).toBe(1);
    r.clock.advance(FALLBACK_AFTER_MS);
    expect(r.mux.fallbackActive(PEER)).toBe(true);
    r.mux.detach(PEER);
    expect(r.clock.pending).toBe(0);
  });
});

describe('inbound identity and validation', () => {
  it('delivers the channel owner and drops forged identity fields', () => {
    const r = rig();
    r.c.collab.recv(JSON.stringify(chat({ from: PEER2, senderId: PEER2, name: 'Mallory', avatar: 'x', extra: { a: 1 } })));
    expect(r.got).toHaveLength(1);
    const [peerId, m] = r.got[0] as unknown as [string, Record<string, unknown>];
    expect(peerId).toBe(PEER);
    expect(m).toEqual(chat());
    expect('from' in m).toBe(false);
  });

  it('attributes messages to each channel owner', () => {
    const r = rig();
    const s2 = new Session();
    r.mux.attach(PEER2, s2);
    const c2 = s2.create(1);
    c2.collab.open();
    c2.collab.recv(JSON.stringify(chat({ from: PEER })));
    expect(r.got.map((g) => g[0])).toEqual([PEER2]);
  });

  it('drops an unknown t silently without counting it', () => {
    const r = rig();
    for (let i = 0; i < 400; i++) r.c.collab.recv(JSON.stringify({ t: 'nope', i }));
    r.c.collab.recv(JSON.stringify({ t: 'wb.delta', x: 1 }));
    expect(r.c.collab.closeCalls).toBe(0);
    expect(r.s.retries).toBe(0);
    expect(r.got).toEqual([]);
  });

  it.each([
    ['bad text', chat({ text: '' })],
    ['bad uuid', chat({ msgId: 'x' })],
    ['gif without url', chat({ kind: 'gif' })],
    ['url on text', chat({ gifUrl: 'https://example.com/a.gif' })],
    ['bad kind', chat({ kind: 'x' })],
    ['volume range', { t: 'mic.volume', v: 101 }],
    ['volume float', { t: 'mic.volume', v: 1.5 }],
    ['done sha', { t: 'file.done', transferId: TID, totalBytes: 1, chunks: 1, sha256: 'AB' }],
    ['done transfer id', { t: 'file.done', transferId: 'zz', totalBytes: 1, chunks: 1 }],
    ['text too long', chat({ text: 'a'.repeat(4001) })],
  ])('rejects an invalid payload: %s', (_n, body) => {
    const r = rig();
    r.c.collab.recv(JSON.stringify(body));
    expect(r.got).toEqual([]);
  });

  it('accepts valid payloads of other types', () => {
    const r = rig();
    r.c.collab.recv(JSON.stringify({ t: 'mic.volume', v: 40 }));
    r.c.collab.recv(JSON.stringify({ t: 'file.done', transferId: TID, totalBytes: 10, chunks: 1, sha256: 'a'.repeat(64) }));
    r.c.collab.recv(JSON.stringify(chat({ kind: 'gif', gifUrl: 'https://media.example.com/a.gif' })));
    expect(r.got.map((g) => g[1].t)).toEqual(['mic.volume', 'file.done', 'chat.msg']);
  });

  it('never throws on hostile frames and counts them as malformed', () => {
    const r = rig();
    const nested = '['.repeat(40) + ']'.repeat(40);
    const frames: unknown[] = ['{', '[]', '"s"', '123', 'null', nested, '{"t":5}', '{"t":"chat.msg"}', 'x'.repeat(DCFrameMaxBytes + 1), new ArrayBuffer(2), new Uint8Array(4), 42, null, { t: 'chat.msg' }];
    for (const f of frames) expect(() => { r.c.collab.recv(f); }).not.toThrow();
    expect(r.got).toEqual([]);
  });

  it('treats text on the file channel and an empty file frame as malformed, passes binary frames through', () => {
    const r = rig();
    const frames: ArrayBuffer[] = [];
    r.mux.onFileFrame((p, f) => {
      expect(p).toBe(PEER);
      frames.push(f);
    });
    r.c.file.recv(new Uint8Array([1, 2, 3]).buffer);
    r.c.file.recv('text');
    r.c.file.recv(new ArrayBuffer(0));
    r.c.file.recv(new ArrayBuffer(65537));
    expect(frames).toHaveLength(1);
  });

  it('isolates a throwing consumer', () => {
    const r = rig();
    r.mux.on('mic.volume', () => {
      throw new Error('boom');
    });
    expect(() => { r.c.collab.recv(JSON.stringify({ t: 'mic.volume', v: 1 })); }).not.toThrow();
    expect(r.got).toHaveLength(1);
  });
});

describe('malformed rate limit', () => {
  it('closes the channel and asks for a restart past 200 per minute', () => {
    const r = rig();
    for (let i = 0; i < MALFORMED_LIMIT; i++) r.c.collab.recv('{');
    expect(r.c.collab.closeCalls).toBe(0);
    r.c.collab.recv('{');
    expect(r.c.collab.closeCalls).toBe(1);
    expect(r.s.retries).toBe(1);
    expect(r.events).toContainEqual({ type: 'flood', peerId: PEER });
    expect(r.c.collab.count()).toBe(0);
  });
  it('uses a sliding window with the injected clock', () => {
    const r = rig();
    for (let i = 0; i < MALFORMED_LIMIT; i++) r.c.collab.recv('{');
    r.clock.advance(MALFORMED_WINDOW_MS);
    for (let i = 0; i < MALFORMED_LIMIT; i++) r.c.collab.recv('{');
    expect(r.c.collab.closeCalls).toBe(0);
  });
  it('bounds the memory of the window', () => {
    const r = rig();
    for (let i = 0; i < 150; i++) r.c.collab.recv('{');
    const peer = (r.mux as unknown as { peers: Map<string, { malformed: number[] }> }).peers.get(PEER);
    expect(peer?.malformed.length).toBeLessThanOrEqual(MALFORMED_LIMIT + 1);
  });
});

describe('Yjs frames', () => {
  it('round-trips and delivers with the channel owner', () => {
    const r = rig();
    const out: [string, YjsFrame][] = [];
    r.mux.onYjs((p, f) => out.push([p, f]));
    const frame = encodeYjsFrame('update', 'editor', new Uint8Array([9, 8, 7]));
    expect([...frame.slice(0, 3)]).toEqual([0xa1, 0x01, 6]);
    r.c.collab.recv(frame.buffer);
    expect(out).toHaveLength(1);
    expect(out[0]?.[0]).toBe(PEER);
    expect(out[0]?.[1].kind).toBe('update');
    expect(out[0]?.[1].docId).toBe('editor');
    expect([...(out[0]?.[1].data ?? [])]).toEqual([9, 8, 7]);
  });
  it.each([
    ['marker', new Uint8Array([0xa2, 0, 1, 0x61])],
    ['kind', new Uint8Array([0xa1, 9, 1, 0x61])],
    ['zero doc length', new Uint8Array([0xa1, 0, 0])],
    ['doc length beyond frame', new Uint8Array([0xa1, 0, 5, 0x61])],
    ['doc id not ascii', new Uint8Array([0xa1, 0, 1, 0xff])],
    ['too short', new Uint8Array([0xa1])],
  ])('rejects a bad frame: %s', (_n, bytes) => {
    expect(decodeYjsFrame(bytes.buffer)).toBeNull();
  });
  it('rejects a doc id above 32 and an update above 4 MiB when encoding', () => {
    expect(() => encodeYjsFrame('sync', 'x'.repeat(33), new Uint8Array(1))).toThrow(MuxError);
    expect(() => encodeYjsFrame('sync', '', new Uint8Array(1))).toThrow(MuxError);
    expect(() => encodeYjsFrame('sync', 'd', new Uint8Array(DCFragReassembledMaxBytes + 1))).toThrow(MuxError);
  });
  it('sends a Yjs frame and refuses one above maxMessageSize', async () => {
    const r = rig();
    await r.mux.sendYjs(PEER, 'sync', 'editor', new Uint8Array([1]));
    expect(r.c.collab.sent).toHaveLength(1);
    r.s.maxMessageSize = 100;
    await expect(r.mux.sendYjs(PEER, 'update', 'editor', new Uint8Array(200))).rejects.toMatchObject({ code: 'too_large' });
    expect(r.c.collab.sent).toHaveLength(1);
  });
  it('counts a bad Yjs frame as malformed', () => {
    const r = rig();
    for (let i = 0; i <= MALFORMED_LIMIT; i++) r.c.collab.recv(new Uint8Array([1, 2, 3]).buffer);
    expect(r.s.retries).toBe(1);
  });
});

describe('Firefox Blob fallback', () => {
  it('converts Blob frames and keeps the order of the frames behind them', async () => {
    const r = rig();
    const yjs: number[] = [];
    r.mux.onYjs((_p, f) => yjs.push(f.data[0] ?? -1));
    r.c.collab.recv(blob(encodeYjsFrame('update', 'd', new Uint8Array([1]))));
    r.c.collab.recv(JSON.stringify({ t: 'mic.volume', v: 3 }));
    r.c.collab.recv(blob(encodeYjsFrame('update', 'd', new Uint8Array([2]))));
    expect(r.got).toHaveLength(0); // the text frame waits behind the Blob
    await vi.waitFor(() => { expect(yjs).toEqual([1, 2]); });
    expect(r.got).toHaveLength(1);
  });
  it('converts Blob frames on the file channel', async () => {
    const r = rig();
    const f: ArrayBuffer[] = [];
    r.mux.onFileFrame((_p, b) => f.push(b));
    r.c.file.recv(blob(new Uint8Array([5, 6])));
    await vi.waitFor(() => { expect(f).toHaveLength(1); });
    expect(new Uint8Array(f[0] as ArrayBuffer)).toEqual(new Uint8Array([5, 6]));
  });
  it('drops a Blob that completes after the channel was released', async () => {
    const r = rig();
    const out: unknown[] = [];
    r.mux.onYjs((_p, f) => out.push(f));
    r.c.collab.recv(blob(encodeYjsFrame('update', 'd', new Uint8Array([1]))));
    r.mux.detach(PEER);
    await flush();
    expect(out).toEqual([]);
  });
  it('rejects an oversized Blob as malformed', () => {
    const r = rig();
    r.c.file.recv(blob(new Uint8Array(70000)));
    expect(r.got).toEqual([]);
  });
});

describe('sending', () => {
  it('sends JSON to one peer and reports unknown / not open peers', async () => {
    const r = rig();
    await r.mux.send(PEER, { t: 'mic.volume', v: 5 });
    expect(JSON.parse(r.c.collab.sent[0] as string)).toEqual({ t: 'mic.volume', v: 5 });
    await expect(r.mux.send(PEER2, { t: 'mic.volume', v: 5 })).rejects.toMatchObject({ code: 'unknown_peer' });
    const r2 = rig({ open: false });
    await expect(r2.mux.send(PEER, { t: 'mic.volume', v: 5 })).rejects.toMatchObject({ code: 'not_open' });
  });

  it('sends a private message only on the recipient channel and refuses to broadcast it', async () => {
    const r = rig();
    const s2 = new Session();
    r.mux.attach(PEER2, s2);
    const c2 = s2.create(1);
    c2.collab.open();
    const priv = chat({ private: true }) as unknown as CollabMessage;
    await r.mux.send(PEER2, priv);
    expect(c2.collab.sent).toHaveLength(1);
    expect(r.c.collab.sent).toHaveLength(0);
    const res = await r.mux.broadcast(priv);
    expect([...res.values()].every((e) => e?.code === 'private_broadcast')).toBe(true);
    expect(c2.collab.sent).toHaveLength(1);
    expect(r.c.collab.sent).toHaveLength(0);
  });

  it('broadcasts to every open channel and reports the others per peer', async () => {
    const r = rig();
    const s2 = new Session();
    r.mux.attach(PEER2, s2);
    s2.create(1); // not open
    const res = await r.mux.broadcast({ t: 'mic.volume', v: 7 });
    expect(res.get(PEER)).toBeNull();
    expect(res.get(PEER2)?.code).toBe('not_open');
    expect(r.c.collab.sent).toHaveLength(1);
  });

  it('fragments above the effective size and the receiver reassembles', async () => {
    const r = rig();
    r.s.maxMessageSize = 2048;
    const text = 'é€𝄞"\\\n'.repeat(500); // multi-byte, escapes, astral
    const msg = chat({ text }) as unknown as CollabMessage;
    await r.mux.send(PEER, msg);
    const frames = r.c.collab.sent as string[];
    expect(frames.length).toBeGreaterThan(1);
    for (const f of frames) expect(new TextEncoder().encode(f).length).toBeLessThanOrEqual(2048);
    for (const f of frames) r.c.collab.recv(f);
    expect(r.got).toHaveLength(1);
    expect((r.got[0]?.[1] as { text: string }).text).toBe(normalizeText(text, { min: 1, max: 4000, multiline: true }));
  });

  it('caps frames at 64 KiB even when maxMessageSize is larger', async () => {
    const r = rig();
    r.s.maxMessageSize = Infinity;
    await r.mux.send(PEER, chat({ text: 'a'.repeat(4000) }) as unknown as CollabMessage);
    expect(r.c.collab.sent).toHaveLength(1);
    const big = { t: 'chat.edit', msgId: MSG, text: 'a'.repeat(4000) } as CollabMessage;
    r.s.maxMessageSize = 1000;
    await r.mux.send(PEER, big);
    for (const f of r.c.collab.sent.slice(1) as string[]) expect(f.length).toBeLessThanOrEqual(1000);
  });

  it('rejects instead of truncating: above 4 MiB, too many fragments, tiny maxMessageSize', async () => {
    const r = rig();
    const huge = { t: 'chat.edit', msgId: MSG, text: 'a'.repeat(DCFragReassembledMaxBytes + 10) } as CollabMessage;
    await expect(r.mux.send(PEER, huge)).rejects.toMatchObject({ code: 'too_large' });
    r.s.maxMessageSize = 100;
    await expect(r.mux.send(PEER, { t: 'chat.edit', msgId: MSG, text: 'a'.repeat(1000) })).rejects.toMatchObject({ code: 'unsendable' });
    r.s.maxMessageSize = 1024;
    // 3 MiB over ~900-byte fragments is above 1024 fragments
    await expect(r.mux.send(PEER, { t: 'chat.edit', msgId: MSG, text: 'a'.repeat(3 << 20) })).rejects.toMatchObject({ code: 'too_large' });
    expect(r.c.collab.sent).toEqual([]);
  });

  it.each([
    [null, 65536],
    [0, 65536],
    [undefined, 65536],
    [NaN, 65536],
    [Infinity, Infinity],
    [262144, 262144],
  ])('effective max message size %s', (v, want) => {
    expect(effectiveMaxMessageSize(v as number | null)).toBe(want);
  });

  it('wraps a synchronous channel.send failure in a MuxError', async () => {
    const r = rig();
    r.c.collab.send = () => {
      throw new TypeError('too big');
    };
    await expect(r.mux.send(PEER, { t: 'mic.volume', v: 1 })).rejects.toMatchObject({ code: 'send_failed' });
  });
});

describe('backpressure', () => {
  it('waits for bufferedamountlow instead of polling and keeps the order', async () => {
    const r = rig();
    r.c.file.bufferedAmount = BUFFERED_HIGH_BYTES + 1;
    const a = r.mux.sendFileFrame(PEER, new Uint8Array(10));
    const b = r.mux.sendFileFrame(PEER, new Uint8Array(20));
    await flush();
    expect(r.c.file.sent).toHaveLength(0);
    expect(r.clock.pending).toBe(1); // the stall timer only
    r.c.file.bufferedAmount = 0;
    r.c.file.fire('bufferedamountlow');
    await Promise.all([a, b]);
    expect((r.c.file.sent as Uint8Array[]).map((x) => x.byteLength)).toEqual([10, 20]);
    expect(r.clock.pending).toBe(0);
  });
  it('bounds the queue', async () => {
    const r = rig();
    r.c.file.bufferedAmount = BUFFERED_HIGH_BYTES + 1;
    const pending: Promise<void>[] = [];
    const frame = new Uint8Array(65536);
    for (let i = 0; i < MAX_QUEUED_BYTES / frame.byteLength; i++) pending.push(r.mux.sendFileFrame(PEER, frame));
    await expect(r.mux.sendFileFrame(PEER, frame)).rejects.toMatchObject({ code: 'queue_full' });
    expect(r.mux.bufferedAmount(PEER)).toBeGreaterThan(MAX_QUEUED_BYTES - 1);
    r.mux.detach(PEER);
    await Promise.all(pending.map((p) => p.catch((e: unknown) => e)));
  });
  it('rejects the queue as stalled when the buffer never drains', async () => {
    const r = rig();
    r.c.file.bufferedAmount = BUFFERED_HIGH_BYTES + 1;
    const p = r.mux.sendFileFrame(PEER, new Uint8Array(4));
    const settled = p.catch((e: unknown) => e);
    r.clock.advance(STALL_TIMEOUT_MS);
    expect(await settled).toMatchObject({ code: 'stalled' });
  });
  it('rejects oversized file frames', async () => {
    const r = rig();
    await expect(r.mux.sendFileFrame(PEER, new Uint8Array(65537))).rejects.toMatchObject({ code: 'too_large' });
  });
});

describe('reassembly caps', () => {
  const frag = (fid: string, i: number, n: number, d: string): string => JSON.stringify({ t: 'frag', fid, i, n, d });
  const fid = (k: number): string => `0198e4a0-0000-7000-8000-${String(k).padStart(12, '0')}`;
  const parts = (): string[] => fragmentJson(JSON.stringify({ t: 'mic.volume', v: 9 }), 512, fid(1)).concat();

  it('reassembles out of order and ignores identical duplicates', () => {
    const r = rig();
    const json = JSON.stringify(chat({ text: 'y'.repeat(3000) }));
    const fr = fragmentJson(json, 600, fid(1));
    expect(fr.length).toBeGreaterThan(3);
    for (const f of [...fr].reverse()) {
      r.c.collab.recv(f);
      r.c.collab.recv(f);
    }
    expect(r.got).toHaveLength(1);
    r.c.collab.recv(fr[0]); // late duplicate of a delivered message: no new reassembly
    expect((r.mux as unknown as { peers: Map<string, { channels: { collab: { reassemblies: Map<string, unknown> } } }> }).peers.get(PEER)?.channels.collab.reassemblies.size).toBe(0);
  });
  it('drops a reassembly after 30 s and frees its timer', () => {
    const r = rig();
    r.c.collab.recv(frag(fid(1), 0, 2, 'ab'));
    expect(r.clock.pending).toBe(1);
    r.clock.advance(FRAG_TIMEOUT_MS);
    expect(r.clock.pending).toBe(0);
    r.c.collab.recv(frag(fid(1), 1, 2, 'cd'));
    expect(r.got).toEqual([]);
  });
  it('limits the reassemblies in flight per peer', () => {
    const r = rig();
    for (let k = 0; k < MAX_REASSEMBLIES_PER_PEER + 5; k++) r.c.collab.recv(frag(fid(k), 0, 2, 'ab'));
    expect(r.clock.pending).toBe(MAX_REASSEMBLIES_PER_PEER);
  });
  it('limits the bytes of a message and of a peer', () => {
    const r = rig();
    const slice = 'a'.repeat(60000);
    // one logical message beyond 4 MiB
    for (let i = 0; i < 80; i++) r.c.collab.recv(frag(fid(1), i, 1024, slice));
    const peer = (r.mux as unknown as { peers: Map<string, { channels: { collab: { reassemblyBytes: number; reassemblies: Map<string, unknown> } } }> }).peers.get(PEER);
    expect(peer?.channels.collab.reassemblyBytes ?? 0).toBeLessThanOrEqual(DCFragReassembledMaxBytes);
    // all messages together beyond the per-peer cap
    for (let k = 10; k < 10 + MAX_REASSEMBLIES_PER_PEER; k++) for (let i = 0; i < 60; i++) r.c.collab.recv(frag(fid(k), i, 1024, slice));
    expect(peer?.channels.collab.reassemblyBytes ?? 0).toBeLessThanOrEqual(2 * DCFragReassembledMaxBytes);
  });
  it('drops the message when n changes midway, on a conflicting duplicate and on incoherent indices', () => {
    const r = rig();
    const fr = parts();
    r.c.collab.recv(frag(fid(2), 0, 3, 'a'));
    r.c.collab.recv(frag(fid(2), 1, 4, 'b')); // n changed
    expect(r.clock.pending).toBe(0);
    r.c.collab.recv(frag(fid(3), 0, 3, 'a'));
    r.c.collab.recv(frag(fid(3), 0, 3, 'different'));
    expect(r.clock.pending).toBe(0);
    r.c.collab.recv(frag(fid(4), 3, 3, 'a')); // i >= n
    r.c.collab.recv(frag(fid(4), -1, 3, 'a'));
    r.c.collab.recv(frag(fid(4), 0, 0, 'a'));
    r.c.collab.recv(frag(fid(4), 0, 1025, 'a'));
    r.c.collab.recv(frag(fid(4), 0.5, 3, 'a'));
    r.c.collab.recv(frag('nope', 0, 3, 'a'));
    r.c.collab.recv(JSON.stringify({ t: 'frag', fid: fid(4), i: 0, n: 2, d: 7 }));
    expect(r.clock.pending).toBe(0);
    for (const f of fr) r.c.collab.recv(f);
    expect(r.got.map((g) => g[1].t)).toEqual(['mic.volume']);
  });
  it('rejects a reassembled message that is not an object, is a frag or has bad content', () => {
    const r = rig();
    r.c.collab.recv(frag(fid(5), 0, 2, '[1,'));
    r.c.collab.recv(frag(fid(5), 1, 2, '2]'));
    r.c.collab.recv(frag(fid(6), 0, 1, JSON.stringify({ t: 'frag', fid: fid(7), i: 0, n: 1, d: '{"t":"mic.volume","v":1}' })));
    r.c.collab.recv(frag(fid(8), 0, 1, JSON.stringify({ t: 'mic.volume', v: 999 })));
    expect(r.got).toEqual([]);
  });
});

describe('property: fragment + reassemble', () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const alphabet = ['a', 'Z', ' ', '"', '\\', '\n', 'é', '€', '𝄞', '😀', '{', '}', '\u0000x'.slice(1)];

  it('delivers the original message intact or nothing, whatever the reordering, duplication and loss', () => {
    const rand = rng(0x1ced1);
    for (let round = 0; round < 150; round++) {
      const r = rig();
      const len = 1 + Math.floor(rand() * 3900);
      let text = '';
      for (let i = 0; i < len; i++) text += alphabet[Math.floor(rand() * alphabet.length)] ?? '';
      const message = { t: 'chat.edit', msgId: MSG, text } as const;
      const json = JSON.stringify(message);
      const frameMax = 512 + Math.floor(rand() * 2000);
      const frames = fragmentJson(json, frameMax, fid());
      for (const f of frames) expect(new TextEncoder().encode(f).length).toBeLessThanOrEqual(frameMax);
      // shuffle, duplicate, lose
      const order = frames.map((_, i) => i).sort(() => rand() - 0.5);
      const lose = rand() < 0.4;
      const lost = lose ? Math.floor(rand() * frames.length) : -1;
      for (const i of order) {
        if (i === lost) continue;
        r.c.collab.recv(frames[i]);
        if (rand() < 0.3) r.c.collab.recv(frames[i]);
      }
      const delivered = r.got.length;
      const want = normalizeText(text, { min: 1, max: 4000, multiline: true });
      if (lose || want === null) expect(delivered).toBe(0);
      else {
        expect(delivered).toBe(1);
        expect(r.got[0]?.[1]).toEqual({ ...message, text: want });
      }
      r.mux.dispose();
    }
    function fid(): string {
      return `0198e4a0-${Math.floor(rand() * 0xffff).toString(16).padStart(4, '0')}-7000-8000-${Math.floor(rand() * 0xffffffffff).toString(16).padStart(12, '0')}`;
    }
  });
});

describe('cleanup', () => {
  it('detach removes listeners, timers and queues and rejects pending sends with a known error', async () => {
    const r = rig();
    r.c.collab.bufferedAmount = BUFFERED_HIGH_BYTES + 1;
    r.c.collab.recv(JSON.stringify({ t: 'frag', fid: MSG, i: 0, n: 2, d: 'a' }));
    const pending = r.mux.send(PEER, { t: 'mic.volume', v: 1 });
    const settled = pending.catch((e: unknown) => e);
    r.mux.detach(PEER);
    const err = await settled;
    expect(err).toBeInstanceOf(MuxError);
    expect((err as MuxError).code).toBe('closed');
    expect(r.c.collab.count()).toBe(0);
    expect(r.c.file.count()).toBe(0);
    expect(r.s.listeners()).toBe(0);
    expect(r.clock.pending).toBe(0);
    expect(r.mux.openPeers()).toEqual([]);
    expect(r.events.filter((e) => e.type === 'close')).toHaveLength(2);
  });
  it('dispose releases every peer and is idempotent; later calls are inert', async () => {
    const r = rig();
    r.mux.dispose();
    r.mux.dispose();
    expect(r.c.collab.count()).toBe(0);
    expect(r.clock.pending).toBe(0);
    await expect(r.mux.send(PEER, { t: 'mic.volume', v: 1 })).rejects.toMatchObject({ code: 'unknown_peer' });
    r.mux.attach(PEER, new Session());
    expect(r.mux.openPeers()).toEqual([]);
  });
  it('re-attaching a peer releases the previous session', () => {
    const r = rig();
    r.mux.attach(PEER, new Session());
    expect(r.s.listeners()).toBe(0);
    expect(r.c.collab.count()).toBe(0);
  });
  it('unsubscribed handlers stop receiving', () => {
    const r = rig();
    const fn = vi.fn();
    const off = r.mux.on('editor.open', fn);
    off();
    r.c.collab.recv(JSON.stringify({ t: 'editor.open' }));
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('review round 1', () => {
  const offer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    t: 'file.offer',
    transferId: TID,
    name: 'a.txt',
    size: 10,
    mime: 'text/plain',
    chunkBytes: 16384,
    sha256: false,
    private: false,
    ...over,
  });
  const collect = (r: Rig): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = [];
    r.mux.on('file.offer', (_p, m) => out.push(m as unknown as Record<string, unknown>));
    r.mux.on('chat.reaction', (_p, m) => out.push(m as unknown as Record<string, unknown>));
    return out;
  };

  it('delivers normalised text: bidi/zero-width removed, trimmed, NFD to NFC; blank text is malformed', () => {
    const r = rig();
    r.c.collab.recv(JSON.stringify(chat({ text: '  a\u202eb\u200bc e\u0301 ' })));
    expect((r.got[0]?.[1] as { text: string }).text).toBe('abc \u00e9');
    r.c.collab.recv(JSON.stringify(chat({ text: '   \u200b ' })));
    r.c.collab.recv(JSON.stringify(chat({ text: 'x\ud800' })));
    expect(r.got).toHaveLength(1);
    r.c.collab.recv(JSON.stringify(chat({ text: '\u00e9'.repeat(2500) })));
    expect(r.got).toHaveLength(2);
  });

  it('normalises file names like validFileName and rejects C1 / forbidden characters', () => {
    const r = rig();
    const out = collect(r);
    r.c.collab.recv(JSON.stringify(offer({ name: 'invoice\u202etxt.exe' })));
    expect(out.map((m) => m['name'])).toEqual(['invoicetxt.exe']);
    r.c.collab.recv(JSON.stringify(offer({ name: 'a\u0085b' })));
    r.c.collab.recv(JSON.stringify(offer({ name: 'a/b' })));
    r.c.collab.recv(JSON.stringify(offer({ name: '   ' })));
    expect(out).toHaveLength(1);
  });

  it('file.offer.size is 1..max like FileMeta.ValidateMax', () => {
    const clock = new FakeClock();
    const mux = new DataChannelMux({ clock, fileMaxBytes: 100 });
    const s = new Session();
    mux.attach(PEER, s);
    const c = s.create(1);
    c.collab.open();
    const sizes: number[] = [];
    mux.on('file.offer', (_p, m) => sizes.push(m.size));
    for (const size of [0, 1, 100, 101, -1, 1.5]) c.collab.recv(JSON.stringify(offer({ size })));
    expect(sizes).toEqual([1, 100]);
  });

  it('frag envelope: no fragment exceeds frameMax with n near 1024 and a small maxMessageSize', () => {
    for (const frameMax of [512, 600, 1024]) {
      const json = JSON.stringify({ t: 'chat.edit', msgId: MSG, text: 'a'.repeat((frameMax - 90) * 1000) });
      const frames = fragmentJson(json, frameMax, MSG);
      expect(frames.length).toBeGreaterThan(800);
      expect(frames.length).toBeLessThanOrEqual(1024);
      for (const f of frames) expect(new TextEncoder().encode(f).length).toBeLessThanOrEqual(frameMax);
    }
  });

  it('a handler that detaches the peer stops the dispatch of the remaining handlers', () => {
    const r = rig();
    const later = vi.fn();
    r.mux.on('editor.open', () => {
      r.mux.detach(PEER);
    });
    r.mux.on('editor.open', later);
    r.c.collab.recv(JSON.stringify({ t: 'editor.open' }));
    expect(later).not.toHaveBeenCalled();
    const r2 = rig();
    const later2 = vi.fn();
    r2.mux.onYjs(() => {
      r2.mux.dispose();
    });
    r2.mux.onYjs(later2);
    r2.c.collab.recv(encodeYjsFrame('update', 'd', new Uint8Array([1])).buffer);
    expect(later2).not.toHaveBeenCalled();
    const r3 = rig();
    const later3 = vi.fn();
    r3.mux.onFileFrame(() => {
      r3.mux.detach(PEER);
    });
    r3.mux.onFileFrame(later3);
    r3.c.file.recv(new Uint8Array([1]).buffer);
    expect(later3).not.toHaveBeenCalled();
  });

  it('three floods against a real PeerSession: at most 2 rebuilds, then a visible terminal state', async () => {
    const pair = makePair();
    const clock = new FakeClock();
    const mux = new DataChannelMux({ clock, logger: { warn: () => undefined } });
    mux.attach(ID_A, pair.a.session);
    await pair.connect();
    const fire = (ch: unknown, type: string, ev: unknown = {}): void => {
      const ls = (ch as { listeners: Map<string, Set<(e: unknown) => void>> }).listeners.get(type);
      for (const f of [...(ls ?? [])]) f(ev);
    };
    const flood = (): void => {
      const ch = pair.a.session.channels.collab as unknown as FakeDataChannel;
      ch.readyState = 'open';
      fire(ch, 'open');
      for (let i = 0; i <= MALFORMED_LIMIT; i++) fire(ch, 'message', { data: '{' });
    };
    flood();
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(2);
    flood();
    await pair.link.drain();
    expect(pair.a.session.gen).toBe(3);
    flood();
    expect(pair.a.session.snapshot().rebuilds).toBe(2);
    expect(pair.a.session.status).toBe('failed');
    expect(mux.isOpen(ID_A)).toBe(false);
    mux.dispose();
  });
});
