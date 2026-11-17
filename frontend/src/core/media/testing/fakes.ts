/** Deterministic fakes of the browser media APIs (no device, no AudioContext). Tests only. */
import type { MediaDevicesLike } from '../types';
import type { Timers } from '../devices';

type Listener = () => void;

export class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  contentHint = '';
  readonly id: string;
  private readonly listeners = new Map<string, Set<Listener>>();
  applyResult: 'ok' | 'reject' = 'ok';
  applied: MediaTrackConstraints[] = [];

  constructor(
    readonly kind: 'audio' | 'video',
    readonly label = '',
    readonly deviceId = 'dev',
  ) {
    this.id = `${kind}-${String(++FakeTrack.n)}`;
  }
  static n = 0;

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }
  listenerCount(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
  dispatch(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  /** The device/browser ends the track: fires `ended`. */
  end(): void {
    this.readyState = 'ended';
    this.dispatch('ended');
  }
  stop(): void {
    this.readyState = 'ended';
  }
  getSettings(): MediaTrackSettings {
    return { deviceId: this.deviceId };
  }
  applyConstraints(c: MediaTrackConstraints): Promise<void> {
    this.applied.push(c);
    return this.applyResult === 'ok' ? Promise.resolve() : Promise.reject(new DOMException('x', 'OverconstrainedError'));
  }
  asTrack(): MediaStreamTrack {
    return this as unknown as MediaStreamTrack;
  }
}

export class FakeStream {
  constructor(readonly tracks: FakeTrack[]) {}
  getTracks(): MediaStreamTrack[] {
    return this.tracks.map((t) => t.asTrack());
  }
  getAudioTracks(): MediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio').map((t) => t.asTrack());
  }
  getVideoTracks(): MediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video').map((t) => t.asTrack());
  }
  asStream(): MediaStream {
    return this as unknown as MediaStream;
  }
}

export function domError(name: string, constraint?: string): Error {
  const e = new DOMException('boom', name) as DOMException & { constraint?: string };
  if (constraint !== undefined) e.constraint = constraint;
  return e;
}

export function info(kind: MediaDeviceKind, deviceId: string, label = `${deviceId}-label`): MediaDeviceInfo {
  return { kind, deviceId, label, groupId: `g-${deviceId}`, toJSON: () => ({}) };
}

export interface GumCall {
  constraints: MediaStreamConstraints;
  resolve(stream?: FakeStream): void;
  reject(e: unknown): void;
}

/** `getUserMedia` handler: returns a stream, throws to reject, or `'hold'` to leave the call pending (see `pending`). */
export type GumHandler = (c: MediaStreamConstraints, n: number) => FakeStream | Error | 'hold';

export class FakeMediaDevices {
  devices: MediaDeviceInfo[] = [];
  readonly calls: MediaStreamConstraints[] = [];
  readonly pending: GumCall[] = [];
  readonly tracks: FakeTrack[] = [];
  readonly displayStreams: FakeStream[] = [];
  private readonly listeners = new Set<Listener>();
  handler: GumHandler = (c) => this.fresh(c);
  displayHandler: () => FakeStream | Error | 'hold' = () => this.freshDisplay(true);
  displayPending: { resolve(s?: FakeStream): void; reject(e: unknown): void }[] = [];
  trackLabel = '';
  trackDeviceId = (c: MediaStreamConstraints): string => {
    const t = c.audio ?? c.video;
    const id = typeof t === 'object' ? t.deviceId : undefined;
    const exact = typeof id === 'object' && !Array.isArray(id) ? (id.exact ?? id.ideal) : id;
    return typeof exact === 'string' ? exact : 'default-dev';
  };

  fresh(c: MediaStreamConstraints): FakeStream {
    const kind = c.audio !== undefined ? 'audio' : 'video';
    const tr = new FakeTrack(kind, this.trackLabel, this.trackDeviceId(c));
    this.tracks.push(tr);
    return new FakeStream([tr]);
  }
  freshDisplay(withAudio: boolean): FakeStream {
    const v = new FakeTrack('video', 'screen');
    this.tracks.push(v);
    const ts = [v];
    if (withAudio) {
      const a = new FakeTrack('audio', 'tab');
      this.tracks.push(a);
      ts.push(a);
    }
    const s = new FakeStream(ts);
    this.displayStreams.push(s);
    return s;
  }

  getUserMedia = (c: MediaStreamConstraints): Promise<MediaStream> => {
    this.calls.push(c);
    const r = this.handler(c, this.calls.length - 1);
    if (r instanceof Error) return Promise.reject(r);
    if (r === 'hold') {
      return new Promise<MediaStream>((resolve, reject) => {
        this.pending.push({
          constraints: c,
          resolve: (s) => { resolve((s ?? this.fresh(c)).asStream()); },
          reject,
        });
      });
    }
    return Promise.resolve(r.asStream());
  };
  getDisplayMedia = (): Promise<MediaStream> => {
    const r = this.displayHandler();
    if (r instanceof Error) return Promise.reject(r);
    if (r === 'hold') {
      return new Promise<MediaStream>((resolve, reject) => {
        this.displayPending.push({ resolve: (s) => { resolve((s ?? this.freshDisplay(false)).asStream()); }, reject });
      });
    }
    return Promise.resolve(r.asStream());
  };
  enumerateDevices = (): Promise<MediaDeviceInfo[]> => Promise.resolve(this.devices);
  addEventListener = (_t: 'devicechange', fn: Listener): void => { this.listeners.add(fn); };
  removeEventListener = (_t: 'devicechange', fn: Listener): void => { this.listeners.delete(fn); };
  listenerCount(): number {
    return this.listeners.size;
  }
  fireDeviceChange(): void {
    for (const fn of [...this.listeners]) fn();
  }
  liveTracks(): FakeTrack[] {
    return this.tracks.filter((t) => t.readyState === 'live');
  }
  asDevices(): MediaDevicesLike {
    return this;
  }
}

/** Manual timers. */
export class FakeTimers implements Timers {
  private next = 1;
  private readonly queue = new Map<number, { at: number; fn: () => void }>();
  now = 0;
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.queue.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.queue.delete(h as number);
  }
  get pendingCount(): number {
    return this.queue.size;
  }
  advance(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      let best: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.queue) if (e[1].at <= end && (best === null || e[1].at < best[1].at)) best = e;
      if (best === null) break;
      this.queue.delete(best[0]);
      this.now = best[1].at;
      best[1].fn();
    }
    this.now = end;
  }
}

class FakeNode {
  connections = new Set<unknown>();
  disconnected = false;
  connect(to: unknown): unknown {
    this.connections.add(to);
    return to;
  }
  disconnect(): void {
    this.disconnected = true;
    this.connections.clear();
  }
}

export class FakePort {
  onmessage: ((e: MessageEvent<unknown>) => void) | null = null;
  readonly sent: unknown[] = [];
  postMessage(m: unknown): void {
    this.sent.push(m);
  }
  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}

export class FakeWorkletNode extends FakeNode {
  readonly port = new FakePort();
}

export class FakeAnalyser extends FakeNode {
  fftSize = 0;
  level = 0.25;
  getFloatTimeDomainData(buf: Float32Array): void {
    buf.fill(this.level);
  }
}

export class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state: AudioContextState = 'running';
  sampleRate = 48000;
  closed = false;
  resumeCalls = 0;
  resumeLeavesSuspended = false;
  readonly sources: FakeNode[] = [];
  readonly destinations: { stream: FakeStream; node: FakeNode }[] = [];
  readonly analysers: FakeAnalyser[] = [];
  modules: string[] = [];
  audioWorklet: { addModule(url: string): Promise<void> } | undefined = {
    addModule: (url: string) => {
      this.modules.push(url);
      return Promise.resolve();
    },
  };
  constructor() {
    FakeAudioContext.instances.push(this);
  }
  createMediaStreamSource(): FakeNode {
    const n = new FakeNode();
    this.sources.push(n);
    return n;
  }
  createMediaStreamDestination(): { stream: MediaStream } & FakeNode {
    const node = new FakeNode();
    const stream = new FakeStream([new FakeTrack('audio', 'mix')]);
    this.destinations.push({ stream, node });
    return Object.assign(node, { stream: stream.asStream() });
  }
  createAnalyser(): FakeAnalyser {
    const a = new FakeAnalyser();
    this.analysers.push(a);
    return a;
  }
  resume(): Promise<void> {
    this.resumeCalls++;
    if (!this.resumeLeavesSuspended) this.state = 'running';
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.closed = true;
    this.state = 'closed';
    return Promise.resolve();
  }
  asContext(): AudioContext {
    return this as unknown as AudioContext;
  }
}

export class FakeEventTarget {
  readonly listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void): void {
    let s = this.listeners.get(type);
    if (s === undefined) this.listeners.set(type, (s = new Set()));
    s.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  count(): number {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}
