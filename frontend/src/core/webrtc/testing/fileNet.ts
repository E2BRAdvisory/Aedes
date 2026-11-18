/**
 * In-memory network for the file-transfer tests (never bundled): N nodes, each with a REAL `DataChannelMux` and a
 * `FileTransfer`, joined pairwise by fake DataChannels. Channels deliver only when `settle()`/`flush()` runs, so a test controls
 * what is in flight, can hold frames to model a slow receiver, and can rebuild a pair (new generation) to test resume.
 */
import { DataChannelMux, type MuxSession } from '../DataChannelMux';
import { FileTransfer, type FileSignalPort, type FileSource, type FileTransferOptions, type TransferInfo } from '../FileTransfer';
import type { DataChannelLike, PeerSessionEvents } from '../PeerSession';
import { FakeClock } from './FakePeerConnection';

const enc = new TextEncoder();

export class Chan {
  readyState: RTCDataChannelState = 'connecting';
  binaryType = 'blob';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  peer: Chan | null = null;
  out: { data: unknown; size: number }[] = [];
  /** Everything ever sent (for assertions). */
  sent: unknown[] = [];
  /** Largest `bufferedAmount` right after a `send`. */
  maxBuffered = 0;
  hold = false;
  private readonly ls = new Map<string, Set<(e: unknown) => void>>();
  constructor(
    readonly label: string,
    readonly id: number,
  ) {}
  send(data: unknown): void {
    const size = typeof data === 'string' ? enc.encode(data).length : (data as ArrayBuffer).byteLength;
    this.sent.push(data);
    this.out.push({ data, size });
    this.bufferedAmount += size;
    this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
  }
  close(): void {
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
  listenerCount(): number {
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
  /** Delivers up to `maxBytes` of what is queued to the other end; fires `bufferedamountlow` when the buffer falls under the threshold. */
  flush(maxBytes = Infinity): number {
    const before = this.bufferedAmount;
    let moved = 0;
    while (this.out.length > 0 && moved < maxBytes && this.peer !== null && this.peer.readyState === 'open') {
      const item = this.out.shift() as { data: unknown; size: number };
      this.bufferedAmount -= item.size;
      moved += item.size;
      this.peer.recv(item.data);
    }
    if (moved > 0 && before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.fire('bufferedamountlow');
    return moved;
  }
  asLike(): DataChannelLike {
    return this as unknown as DataChannelLike;
  }
}

export class Session implements MuxSession {
  maxMessageSize: number | null = 262144;
  private readonly hs: { [K in keyof PeerSessionEvents]?: Set<(p: never) => void> } = {};
  on<K extends 'channel' | 'channel.closed'>(type: K, fn: (p: PeerSessionEvents[K]) => void): () => void {
    let s = this.hs[type];
    if (!s) this.hs[type] = s = new Set();
    s.add(fn);
    return () => void s.delete(fn);
  }
  rebuildAfterAbuse(): 'rebuilt' | 'failed' | 'ignored' {
    return 'rebuilt';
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

export interface SignalCall {
  kind: 'announce' | 'abort' | 'receiveAbort';
  transferId: string;
  peerId: string;
  meta?: { name: string; size: number; mime: string; sha256: boolean };
}

export interface Node {
  id: string;
  clock: FakeClock;
  mux: DataChannelMux;
  engine: FileTransfer;
  infos: Map<string, TransferInfo>;
  signals: SignalCall[];
  downloads: { blob: Blob; name: string }[];
  /** Largest `heldBytes` seen after any delivery (receiver memory bound). */
  maxHeld: number;
  sessions: Map<string, Session>;
  chans: Map<string, { collab: Chan; file: Chan; gen: number }>;
}

export interface NetOptions {
  /** Peers that get no `FileTransfer` (a test builds its own on their mux). */
  noEngine?: string[];
  maxBytes?: number;
  engine?: Partial<FileTransferOptions>;
}

export class FileNet {
  readonly clock = new FakeClock();
  readonly nodes = new Map<string, Node>();
  constructor(
    peerIds: string[],
    readonly options: NetOptions = {},
  ) {
    for (const id of peerIds) this.nodes.set(id, this.makeNode(id));
  }

  node(id: string): Node {
    return this.nodes.get(id) as Node;
  }

  /** The channels `from` holds towards `to`. */
  chan(from: string, to: string): { collab: Chan; file: Chan; gen: number } {
    return this.node(from).chans.get(to) as { collab: Chan; file: Chan; gen: number };
  }

  sess(from: string, to: string): Session {
    return this.node(from).sessions.get(to) as Session;
  }

  private makeNode(id: string): Node {
    const mux = new DataChannelMux({ clock: this.clock, logger: { warn: () => undefined } });
    const infos = new Map<string, TransferInfo>();
    const signals: SignalCall[] = [];
    const downloads: { blob: Blob; name: string }[] = [];
    const signal: FileSignalPort = {
      announce: (transferId, meta, peerId) => void signals.push({ kind: 'announce', transferId, peerId, meta }),
      abort: (transferId, peerId) => void signals.push({ kind: 'abort', transferId, peerId }),
      receiveAbort: (transferId, peerId) => void signals.push({ kind: 'receiveAbort', transferId, peerId }),
    };
    const node = { id, clock: this.clock, mux, infos, signals, downloads, maxHeld: 0, sessions: new Map(), chans: new Map() } as unknown as Node;
    if (this.options.noEngine?.includes(id) === true) return node;
    let n = 0;
    node.engine = new FileTransfer({
      transport: mux,
      signal,
      clock: this.clock,
      logger: { warn: () => undefined },
      onChange: (info) => void infos.set(info.id, info),
      picker: null,
      download: (blob, name) => void downloads.push({ blob, name }),
      yieldTurn: () => new Promise<void>((r) => setTimeout(r, 0)),
      randomBytes: (len) => {
        const b = new Uint8Array(len);
        n++;
        b[0] = id.charCodeAt(id.length - 1);
        b[1] = n & 255;
        b[2] = (n >> 8) & 255;
        for (let i = 3; i < len; i++) b[i] = (i * 17 + n) & 255;
        return b;
      },
      getMaxBytes: () => this.options.maxBytes ?? 2 ** 31,
      ...this.options.engine,
    });
    return node;
  }

  /** Joins `a` and `b` with a pair of negotiated channels of generation `gen`; `open: false` leaves them connecting. */
  connect(a: string, b: string, o: { gen?: number; open?: boolean } = {}): void {
    const gen = o.gen ?? 1;
    const na = this.node(a);
    const nb = this.node(b);
    let sa = na.sessions.get(b);
    let sb = nb.sessions.get(a);
    if (sa === undefined) {
      sa = new Session();
      na.sessions.set(b, sa);
      na.mux.attach(b, sa);
    }
    if (sb === undefined) {
      sb = new Session();
      nb.sessions.set(a, sb);
      nb.mux.attach(a, sb);
    }
    const ca = sa.create(gen);
    const cb = sb.create(gen);
    ca.collab.peer = cb.collab;
    cb.collab.peer = ca.collab;
    ca.file.peer = cb.file;
    cb.file.peer = ca.file;
    na.chans.set(b, { ...ca, gen });
    nb.chans.set(a, { ...cb, gen });
    if (o.open !== false) {
      for (const c of [ca.collab, ca.file, cb.collab, cb.file]) c.open();
    }
  }

  /** Closes the pair's channels of generation `gen` (both ends), as a PC rebuild does. */
  closePair(a: string, b: string): void {
    for (const [x, y] of [[a, b], [b, a]] as const) {
      const n = this.node(x);
      const c = n.chans.get(y);
      if (c === undefined) continue;
      c.collab.readyState = 'closed';
      c.file.readyState = 'closed';
      c.collab.out = [];
      c.file.out = [];
      c.collab.bufferedAmount = 0;
      c.file.bufferedAmount = 0;
      n.sessions.get(y)?.closeGen(c.gen);
    }
  }

  allChans(): Chan[] {
    const out: Chan[] = [];
    for (const n of this.nodes.values()) for (const c of n.chans.values()) out.push(c.collab, c.file);
    return out;
  }

  private measure(): void {
    for (const n of this.nodes.values()) for (const info of n.infos.values()) n.maxHeld = Math.max(n.maxHeld, n.engine.heldBytes(info.id));
  }

  /** Delivers everything in flight (except held channels) until the network is quiet. */
  async settle(maxRounds = 4000): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      await new Promise<void>((r) => setTimeout(r, 0));
      let moved = 0;
      for (const c of this.allChans()) if (!c.hold) moved += c.flush();
      this.measure();
      if (moved === 0) {
        await new Promise<void>((r) => setTimeout(r, 0));
        if (this.allChans().every((c) => c.hold || c.out.length === 0)) return;
      }
    }
    throw new Error('network did not settle');
  }

  /** Injects a raw message as if `from` had sent it to `to` on its collab (JSON text) or file (binary) channel. */
  inject(to: string, from: string, kind: 'collab' | 'file', data: unknown): void {
    (this.node(to).chans.get(from) as { collab: Chan; file: Chan })[kind].recv(data);
  }
}

// ---- sources -------------------------------------------------------------------------------------------------

export const byteAt = (i: number): number => (i * 131 + (i >>> 8) * 7 + 3) & 255;

export function bytesOf(start: number, end: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(end - start);
  for (let i = 0; i < out.length; i++) out[i] = byteAt(start + i);
  return out;
}

/** A file that exists only as a generator: reads are counted, never materialised whole, and can be gated. */
export class FakeFile implements FileSource {
  reads: number[] = [];
  gate: Promise<void> | null = null;
  /** Called at each read (to sample engine state). */
  onRead: (() => void) | null = null;
  fail = false;
  constructor(
    readonly size: number,
    readonly name = 'data.bin',
    readonly type = 'application/octet-stream',
  ) {}
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } {
    return {
      arrayBuffer: async () => {
        this.reads.push(end - start);
        this.onRead?.();
        if (this.gate !== null) await this.gate;
        if (this.fail) throw new DOMException('gone', 'NotReadableError');
        return bytesOf(start, end).buffer;
      },
    };
  }
}

/** SHA-256 of the first `size` bytes of the generated content, by WebCrypto (an independent reference; use for small sizes). */
export async function sha256Of(size: number): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytesOf(0, size));
  return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('');
}

export async function blobBytes(b: Blob): Promise<Uint8Array> {
  return new Uint8Array(await b.arrayBuffer());
}
