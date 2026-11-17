/**
 * Microphone level at 10 Hz (01 section 5.10): an AudioWorklet (`/worklets/volume-meter.js`) posts the RMS level;
 * without AudioWorklet support an AnalyserNode is polled every 100 ms with a preallocated buffer. `detach()`
 * (track stopped, replaced or disabled) stops the timer, tells the worklet to end and disconnects the nodes, and the idle
 * context is suspended, so a stopped track costs no CPU. The caller maps `onLevel` to the speaking state.
 */
import type { Timers } from './devices';
import { REAL_TIMERS } from './devices';

export const VOLUME_METER_WORKLET_URL = '/worklets/volume-meter.js';
export const VOLUME_PROCESSOR_NAME = 'aedes-volume-meter';
export const VOLUME_INTERVAL_MS = 100;

export interface VolumeMeterOptions {
  createContext: () => AudioContext;
  onLevel: (level: number) => void;
  /** Poll timers (injected in tests). */
  timers?: Timers;
  /** Called when an owned context has been closed (lets an AudioUnlock forget it). */
  onContextReleased?: (ctx: AudioContext) => void;
  workletUrl?: string;
  /** Builds the worklet node; defaults to `new AudioWorkletNode`. */
  createWorkletNode?: (ctx: AudioContext) => AudioWorkletNode;
}

interface Live {
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode | null;
  analyser: AnalyserNode | null;
  poll: unknown;
}

export class VolumeMeter {
  private live: Live | null = null;
  private ctx: AudioContext | null = null;
  private moduleReady: Promise<void> | null = null;
  private workletFailed = false;
  private generation = 0;
  private disposed = false;
  private readonly timers: Timers;

  constructor(private readonly opts: VolumeMeterOptions) {
    this.timers = opts.timers ?? REAL_TIMERS;
  }

  get active(): boolean {
    return this.live !== null;
  }

  /** Start measuring `track` (replaces a previous attachment, same context). Never rejects. */
  async attach(track: MediaStreamTrack, stream: MediaStream): Promise<void> {
    this.detach();
    if (this.disposed || track.readyState === 'ended') return;
    const gen = ++this.generation;
    let live: Live;
    try {
      const ctx = this.ctx ?? (this.ctx = this.opts.createContext());
      if (ctx.state === 'suspended') ctx.resume().catch(() => undefined);
      live = { source: ctx.createMediaStreamSource(stream), node: null, analyser: null, poll: null };
      this.live = live;
      const worklet = ctx.audioWorklet as AudioWorklet | undefined; // absent on old WebKit
      if (worklet !== undefined && !this.workletFailed) {
        try {
          this.moduleReady ??= worklet.addModule(this.opts.workletUrl ?? VOLUME_METER_WORKLET_URL);
          await this.moduleReady;
          if (gen !== this.generation) return; // detached or replaced meanwhile
          const node = this.opts.createWorkletNode ? this.opts.createWorkletNode(ctx) : new AudioWorkletNode(ctx, VOLUME_PROCESSOR_NAME);
          node.port.onmessage = (e: MessageEvent<unknown>): void => {
            if (typeof e.data === 'number' && gen === this.generation) this.opts.onLevel(e.data);
          };
          live.source.connect(node);
          live.node = node;
          return;
        } catch {
          this.workletFailed = true; // CSP, 404: use the analyser from now on
          if (gen !== this.generation) return;
        }
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      const buf = new Float32Array(analyser.fftSize);
      live.source.connect(analyser);
      live.analyser = analyser;
      const l = live;
      const tick = (): void => {
        if (gen !== this.generation) return;
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        this.opts.onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 2));
        l.poll = this.timers.setTimeout(tick, VOLUME_INTERVAL_MS);
      };
      live.poll = this.timers.setTimeout(tick, VOLUME_INTERVAL_MS);
    } catch {
      // e.g. InvalidStateError on a closed context: stay inactive at level 0, no rejection
      if (gen === this.generation) {
        const had = this.live !== null;
        this.detach();
        if (!had) this.opts.onLevel(0);
      }
    }
  }

  /** Release source and node, suspend the context, report level 0 once. Idempotent. */
  detach(): void {
    this.generation++;
    const live = this.live;
    if (live === null) return;
    this.live = null;
    if (live.poll !== null) this.timers.clearTimeout(live.poll);
    if (live.node !== null) {
      live.node.port.onmessage = null;
      live.node.port.postMessage('stop');
      live.node.disconnect();
    }
    live.source.disconnect();
    const ctx = this.ctx;
    if (ctx !== null && typeof (ctx as { suspend?: unknown }).suspend === 'function' && ctx.state === 'running') ctx.suspend().catch(() => undefined);
    this.opts.onLevel(0);
  }

  /** Detach and close the context for good. */
  dispose(): void {
    if (this.disposed) return;
    this.detach();
    this.disposed = true;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx === null) return;
    if (ctx.state !== 'closed') ctx.close().catch(() => undefined);
    this.opts.onContextReleased?.(ctx);
  }
}
