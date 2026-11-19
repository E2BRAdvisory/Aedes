/**
 * Test double of the mesh for the Yjs provider: nodes joined by ordered, reliable, directed links. Frames are queued
 * per directed link (FIFO, like a DataChannel) and `flush` picks which link delivers next, so a test controls the
 * interleaving between links (never the order inside one link).
 */
import { decodeYjsFrame, encodeYjsFrame } from '../../../webrtc/DataChannelMux';
import type { YProviderTransport, YjsKind } from '../DataChannelYProvider';

type FrameFn = (peerId: string, frame: { kind: YjsKind; docId: string; data: Uint8Array }) => void;
type EventFn = (event: { type: 'open' | 'close'; peerId: string; channel: 'collab' | 'file' }) => void;

export interface SentFrame {
  from: string;
  to: string;
  kind: YjsKind;
  docId: string;
  bytes: number;
}

export class FakeYNode implements YProviderTransport {
  readonly links = new Set<string>();
  readonly frameHandlers = new Set<FrameFn>();
  readonly eventHandlers = new Set<EventFn>();
  failSends = false;
  constructor(
    readonly id: string,
    private readonly net: FakeYNet,
  ) {}

  send(peerId: string, kind: YjsKind, docId: string, data: Uint8Array): Promise<void> {
    if (this.failSends) return Promise.reject(new Error('send_failed'));
    if (!this.links.has(peerId)) return Promise.reject(new Error('not_open'));
    const frame = encodeYjsFrame(kind, docId, data);
    if (frame.byteLength > this.net.maxMessageSize) return Promise.reject(new Error('too_large'));
    this.net.enqueue(this.id, peerId, frame);
    return Promise.resolve();
  }
  onFrame(fn: FrameFn): () => void {
    this.frameHandlers.add(fn);
    return () => void this.frameHandlers.delete(fn);
  }
  onEvent(fn: EventFn): () => void {
    this.eventHandlers.add(fn);
    return () => void this.eventHandlers.delete(fn);
  }
  frameLimit = (): number => Math.min(65_536, this.net.maxMessageSize);
  openPeers(): string[] {
    return [...this.links];
  }
  /** Delivers an arbitrary frame as if `peerId`'s channel had produced it (hostile peer). */
  inject(peerId: string, kind: YjsKind, docId: string, data: Uint8Array): void {
    for (const fn of [...this.frameHandlers]) fn(peerId, { kind, docId, data });
  }
  emit(event: Parameters<EventFn>[0]): void {
    for (const fn of [...this.eventHandlers]) fn(event);
  }
}

export class FakeYNet {
  maxMessageSize = 65_536;
  readonly nodes = new Map<string, FakeYNode>();
  readonly sent: SentFrame[] = [];
  private readonly queues = new Map<string, Uint8Array[]>();

  node(id: string): FakeYNode {
    let n = this.nodes.get(id);
    if (n === undefined) this.nodes.set(id, (n = new FakeYNode(id, this)));
    return n;
  }

  enqueue(from: string, to: string, frame: Uint8Array): void {
    const key = `${from}>${to}`;
    const q = this.queues.get(key) ?? [];
    q.push(frame);
    this.queues.set(key, q);
    const f = decodeYjsFrame(frame.slice().buffer);
    if (f) this.sent.push({ from, to, kind: f.kind, docId: f.docId, bytes: frame.byteLength });
  }

  connect(a: string, b: string): void {
    const na = this.node(a);
    const nb = this.node(b);
    na.links.add(b);
    nb.links.add(a);
    na.emit({ type: 'open', peerId: b, channel: 'collab' });
    nb.emit({ type: 'open', peerId: a, channel: 'collab' });
  }

  disconnect(a: string, b: string): void {
    const na = this.node(a);
    const nb = this.node(b);
    na.links.delete(b);
    nb.links.delete(a);
    this.queues.delete(`${a}>${b}`);
    this.queues.delete(`${b}>${a}`);
    na.emit({ type: 'close', peerId: b, channel: 'collab' });
    nb.emit({ type: 'close', peerId: a, channel: 'collab' });
  }

  pending(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  /** Delivers queued frames until quiet; `pick(keys)` chooses the link that delivers next (default: the first). */
  flush(pick: (links: string[]) => number = () => 0): void {
    for (let guard = 0; guard < 100_000; guard++) {
      const keys = [...this.queues.entries()].filter(([, q]) => q.length > 0).map(([k]) => k);
      if (keys.length === 0) return;
      const key = keys[Math.min(keys.length - 1, Math.max(0, pick(keys)))] as string;
      const frame = this.queues.get(key)?.shift();
      if (frame === undefined) continue;
      const [from, to] = key.split('>') as [string, string];
      const f = decodeYjsFrame(frame.slice().buffer);
      if (f === null) continue;
      const target = this.nodes.get(to);
      if (target === undefined || !target.links.has(from)) continue;
      for (const fn of [...target.frameHandlers]) fn(from, f);
    }
    throw new Error('FakeYNet.flush: no quiescence');
  }
}

/** Small deterministic PRNG (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
