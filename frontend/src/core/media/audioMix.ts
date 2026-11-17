/**
 * Mix of several audio streams into one destination track (01 section 5.10): the fallback path for tab/system
 * audio when the screen-audio transceiver is not used, and the source of the recording mix. Owns its AudioContext
 * and every node: `dispose()` disconnects them, stops the destination track(s) and closes the context.
 */
export class AudioMixer {
  private ctx: AudioContext | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private readonly sources = new Map<string, MediaStreamAudioSourceNode>();
  private disposed = false;

  constructor(private readonly createContext: () => AudioContext) {}

  private ensure(): MediaStreamAudioDestinationNode {
    if (this.dest !== null) return this.dest;
    this.ctx = this.createContext();
    this.dest = this.ctx.createMediaStreamDestination();
    return this.dest;
  }

  /** The mixed output; created on first use. */
  get stream(): MediaStream {
    return this.ensure().stream;
  }

  has(key: string): boolean {
    return this.sources.has(key);
  }

  /** Add (or replace) the audio of `stream`; streams without an audio track are ignored. Returns whether it was added. */
  add(key: string, stream: MediaStream): boolean {
    if (this.disposed || stream.getAudioTracks().length === 0) return false;
    this.remove(key);
    const dest = this.ensure();
    const src = (this.ctx as AudioContext).createMediaStreamSource(stream);
    src.connect(dest);
    this.sources.set(key, src);
    return true;
  }

  remove(key: string): void {
    const src = this.sources.get(key);
    if (src === undefined) return;
    src.disconnect();
    this.sources.delete(key);
  }

  get size(): number {
    return this.sources.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const src of this.sources.values()) src.disconnect();
    this.sources.clear();
    if (this.dest !== null) for (const t of this.dest.stream.getTracks()) t.stop();
    const ctx = this.ctx;
    this.ctx = null;
    this.dest = null;
    if (ctx !== null && ctx.state !== 'closed') ctx.close().catch(() => undefined);
  }
}

/** Browser AudioContext constructor (WebKit prefix included), or `null` when there is none. */
function contextConstructor(): (new (options?: AudioContextOptions) => AudioContext) | null {
  const g = globalThis as { AudioContext?: new (o?: AudioContextOptions) => AudioContext; webkitAudioContext?: new (o?: AudioContextOptions) => AudioContext };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

/**
 * Default context factory. `sampleRate` is a request: iOS Safari may still run at 44.1 kHz, so RNNoise (48 kHz
 * only) must check `isRnnoiseCompatible(ctx)` and stay off otherwise.
 */
export function createAudioContext(options: { sampleRate?: number } = {}): AudioContext {
  const Ctor = contextConstructor();
  if (Ctor === null) throw new Error('AudioContext is not supported');
  if (options.sampleRate !== undefined) {
    try {
      return new Ctor({ sampleRate: options.sampleRate, latencyHint: 'interactive' });
    } catch {
      /* unsupported rate: fall back to the hardware default */
    }
  }
  return new Ctor({ latencyHint: 'interactive' });
}

export function isRnnoiseCompatible(ctx: Pick<AudioContext, 'sampleRate'>): boolean {
  return ctx.sampleRate === 48000;
}
