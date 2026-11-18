/**
 * RNNoise noise suppression for the microphone (01 section 5.10): raw mic track -> AudioContext(48 kHz) -> RNNoise
 * AudioWorklet -> MediaStreamDestination. The processed track replaces the raw one on the mic sender through the
 * `TrackChangePort` (`replaceTrack`, no renegotiation).
 *
 * Integration: `LocalMedia` keeps publishing its raw mic track through the port returned by `port(downstream)`; this
 * object forwards every other role untouched and, for `mic`, publishes either the processed track (suppression on and
 * the graph running) or the raw one. A device switch only re-points the source node: the processed track stays the same.
 *
 * Fallbacks (the mic is never left silent): a context that cannot run at 48 kHz (iOS), no AudioWorklet/WebAssembly, a
 * worklet or WASM that fails to load or answer within 10 s, a runtime worklet error, all end in the browser's own
 * `noiseSuppression` constraint plus a `media.notice`. A context that is not running (autoplay policy, interruption) keeps
 * the raw track published until it runs again.
 *
 * Lifecycle: enable/disable calls are serialized (the last wish wins, an init in flight is cancelled by a newer wish);
 * `setEnabled(false)`, `destroy()` and a stopped mic close the context and every node, stop the processed track and
 * drop every listener and timer.
 */
import type { EventBus } from '../../events/EventBus';
import { createAudioContext, isRnnoiseCompatible } from '../audioMix';
import type { AudioUnlock } from '../audioUnlock';
import { REAL_TIMERS, type Timers } from '../devices';
import type { TrackChangePort } from '../types';
import {
  parseWorkletMessage,
  RNNOISE_INIT_TIMEOUT_MS,
  RNNOISE_PROCESSOR_NAME,
  RNNOISE_SAMPLE_RATE,
  RNNOISE_WASM_MAX_BYTES,
  RNNOISE_WASM_URL,
  RNNOISE_WORKLET_ENTRY,
  type MainToWorklet,
} from './protocol';

export type NoiseMode = 'off' | 'rnnoise' | 'native';

export type NoiseFailure = 'unsupported' | 'sample_rate' | 'load_failed' | 'wasm_missing' | 'timeout' | 'worklet_error';

/** Client-only notice codes; the UI text is the `toasts` entry `notice.<code>` (`message` is the English fallback). */
export const NOISE_NOTICES: Record<'media.noise_unsupported' | 'media.noise_load_failed' | 'media.noise_suspended', { level: 'info' | 'warn'; message: string }> = {
  'media.noise_unsupported': { level: 'info', message: 'Advanced noise suppression is not available on this device, the browser filter is used instead.' },
  'media.noise_load_failed': { level: 'warn', message: 'Advanced noise suppression could not be started, the browser filter is used instead.' },
  'media.noise_suspended': { level: 'info', message: 'Audio is paused by the browser: tap anywhere to resume advanced noise suppression.' },
};

const FAILURE_NOTICE: Record<NoiseFailure, keyof typeof NOISE_NOTICES> = {
  unsupported: 'media.noise_unsupported',
  sample_rate: 'media.noise_unsupported',
  load_failed: 'media.noise_load_failed',
  wasm_missing: 'media.noise_load_failed',
  timeout: 'media.noise_load_failed',
  worklet_error: 'media.noise_load_failed',
};

class NoiseError extends Error {
  constructor(readonly reason: NoiseFailure | 'cancelled') {
    super(`noise suppression: ${reason}`);
  }
}

/** Subset of `AudioUnlock` used here. */
type UnlockPort = Pick<AudioUnlock, 'watchContext' | 'forget'>;

export interface NoiseSuppressorOptions {
  bus: Pick<EventBus, 'emit'>;
  /** Context factory (default: `createAudioContext`, a request for 48 kHz that iOS may not honour). */
  createContext?: (options: { sampleRate: number }) => AudioContext;
  /** URL of the worklet module (default: looked up in `/asset-manifest.json`, the build hashes the file name). */
  resolveWorkletUrl?: () => Promise<string>;
  /** Bytes of `rnnoise.wasm` (default: `fetch('/rnnoise.wasm')`). */
  fetchWasm?: () => Promise<ArrayBuffer>;
  createWorkletNode?: (ctx: AudioContext) => AudioWorkletNode;
  createStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  audioUnlock?: UnlockPort;
  timers?: Timers;
  initTimeoutMs?: number;
  /** Native suppression to restore on the raw track when RNNoise is off (the acquisition default is on). */
  nativeDefault?: boolean;
}

interface Graph {
  ctx: AudioContext;
  node: AudioWorkletNode | null;
  source: MediaStreamAudioSourceNode | null;
  dest: MediaStreamAudioDestinationNode | null;
  processed: MediaStreamTrack | null;
  ready: boolean;
  closed: boolean;
  suspendedNoticed: boolean;
  onState: () => void;
  hooks: { ready: () => void; error: (e: NoiseError) => void; request: () => void };
}

let manifestPromise: Promise<string> | null = null;

/**
 * Worklet URL from a parsed `asset-manifest.json`, whose shape is `{ version: 1, entries: { <name>: { js } } }`
 * (`build.mjs`, production and dev server). Throws on any other shape or on a URL that is not a same-origin path.
 */
export function workletUrlFromManifest(json: unknown): string {
  const root = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
  const entries = typeof root['entries'] === 'object' && root['entries'] !== null ? (root['entries'] as Record<string, unknown>) : null;
  if (root['version'] !== 1 || entries === null) throw new Error('asset-manifest: unsupported shape');
  const entry = entries[RNNOISE_WORKLET_ENTRY];
  const js = typeof entry === 'object' && entry !== null ? (entry as { js?: unknown }).js : undefined;
  if (typeof js !== 'string' || !js.startsWith('/') || js.startsWith('//')) throw new Error('worklet missing from the manifest');
  return js;
}

/** Worklet URL from the build manifest; cached. Dev builds use the same manifest shape (`tools/devServer`). */
export function resolveWorkletUrlFromManifest(): Promise<string> {
  manifestPromise ??= fetch('/asset-manifest.json', { credentials: 'same-origin' })
    .then((res) => {
      if (!res.ok) throw new Error(`asset-manifest ${String(res.status)}`);
      return res.json() as Promise<unknown>;
    })
    .then((json) => workletUrlFromManifest(json))
    .catch((e: unknown) => {
      manifestPromise = null; // retry next time
      throw e;
    });
  return manifestPromise;
}

async function fetchWasmBytes(): Promise<ArrayBuffer> {
  const res = await fetch(RNNOISE_WASM_URL, { credentials: 'same-origin' });
  if (!res.ok) throw new NoiseError('wasm_missing');
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > RNNOISE_WASM_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new NoiseError('wasm_missing');
  }
  if (res.body === null) return res.arrayBuffer(); // checked against the cap by the caller
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > RNNOISE_WASM_MAX_BYTES) {
      await reader.cancel().catch(() => undefined); // stop downloading
      throw new NoiseError('wasm_missing');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

function isWasm(bytes: ArrayBuffer): boolean {
  const h = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return h.length === 4 && h[0] === 0x00 && h[1] === 0x61 && h[2] === 0x73 && h[3] === 0x6d; // "\0asm" (a SPA 200 for a missing file is HTML)
}

export class NoiseSuppressor {
  private downstream: TrackChangePort | null = null;
  private raw: MediaStreamTrack | null = null;
  private published: MediaStreamTrack | null = null;
  private wanted = false;
  private fellBack = false;
  private mode: NoiseMode = 'off';
  private graph: Graph | null = null;
  private destroyedFlag = false;
  private chain: Promise<void> = Promise.resolve();
  private cancelInit: (() => void) | null = null;
  private wasm: Promise<ArrayBuffer> | null = null;
  private readonly timers: Timers;
  private readonly timeoutMs: number;

  constructor(private readonly opts: NoiseSuppressorOptions) {
    this.timers = opts.timers ?? REAL_TIMERS;
    this.timeoutMs = opts.initTimeoutMs ?? RNNOISE_INIT_TIMEOUT_MS;
  }

  /** Effective mode: `rnnoise` (graph live), `native` (fallback) or `off`. */
  get state(): NoiseMode {
    return this.mode;
  }

  /** What the user (or the moderator, or the join default) asked for. */
  get enabled(): boolean {
    return this.wanted;
  }

  /** True once `destroy()` ran. */
  get destroyed(): boolean {
    return this.destroyedFlag;
  }

  /** Wrap the port given to `LocalMedia`: the `mic` role goes through the suppressor, the others pass through. */
  port(downstream: TrackChangePort): TrackChangePort {
    this.downstream = downstream;
    return (role, track) => {
      if (role !== 'mic') {
        downstream(role, track);
        return;
      }
      this.onRawTrack(track);
    };
  }

  /**
   * Turn suppression on or off (user setting, `moderation.noise_suppression`, `noiseSuppression` join parameter). Safe to
   * call at any time and concurrently: resolves when this wish has been applied or superseded. Never rejects.
   */
  setEnabled(enabled: boolean): Promise<void> {
    if (this.destroyedFlag) return Promise.resolve();
    if (enabled) this.fellBack = false; // an explicit retry
    this.wanted = enabled;
    if (!enabled) this.cancelInit?.();
    return this.reconcile();
  }

  /** Join parameter default: only a boolean decides, `undefined` keeps the current wish. */
  applyJoinDefault(value: boolean | undefined): Promise<void> {
    return value === undefined ? Promise.resolve() : this.setEnabled(value);
  }

  /** Release everything. Idempotent. The raw track belongs to `LocalMedia` and is left running. */
  destroy(): void {
    if (this.destroyedFlag) return;
    this.destroyedFlag = true;
    this.wanted = false;
    this.cancelInit?.();
    const g = this.graph;
    if (g !== null) {
      if (this.raw !== null) this.publish(this.raw); // the sender must not keep a track that is about to be stopped
      this.teardown(g);
    }
    this.wasm = null;
    this.downstream = null;
    this.raw = null;
    this.published = null;
  }

  // ------------------------------------------------------------------------------------------------ mic track
  private onRawTrack(track: MediaStreamTrack | null): void {
    if (this.destroyedFlag) {
      this.downstream?.('mic', track);
      return;
    }
    const previous = this.raw;
    this.raw = track;
    if (track === null) {
      this.cancelInit?.();
      if (this.graph !== null) this.teardown(this.graph);
      this.publish(null);
      return;
    }
    const g = this.graph;
    if (g !== null && !g.closed) {
      // device switch while the graph is live or starting: keep the graph (and the processed track), only change the source
      if (g.source !== null) this.rewire(g, track);
      if (g.ready) this.onContextState(g);
      else this.publish(track);
      return;
    }
    if (previous !== track && this.mode === 'native') this.applyNative(track, true); // fell back: the browser filter is the suppressor
    this.publish(track); // raw first; the processed track takes over when the graph is ready
    void this.reconcile();
  }

  private rewire(g: Graph, track: MediaStreamTrack): void {
    if (g.node === null) return;
    g.source?.disconnect();
    try {
      g.source = g.ctx.createMediaStreamSource(this.makeStream([track]));
      g.source.connect(g.node);
    } catch {
      void this.fail(g, 'unsupported');
    }
  }

  private makeStream(tracks: MediaStreamTrack[]): MediaStream {
    return this.opts.createStream ? this.opts.createStream(tracks) : new MediaStream(tracks);
  }

  private publish(track: MediaStreamTrack | null): void {
    if (this.published === track || this.downstream === null) return;
    this.published = track;
    this.downstream('mic', track);
  }

  private applyNative(track: MediaStreamTrack, on: boolean): void {
    if (typeof track.applyConstraints !== 'function' || track.readyState === 'ended') return;
    track.applyConstraints({ noiseSuppression: on }).catch(() => undefined); // best effort: not every browser/device allows it live
  }

  // ------------------------------------------------------------------------------------------------ reconcile
  private reconcile(): Promise<void> {
    this.chain = this.chain.then(() => this.run());
    return this.chain;
  }

  private async run(): Promise<void> {
    try {
      while (await this.step()) {
        /* converge */
      }
    } catch {
      /* step never throws on purpose; this keeps the chain alive whatever happens */
    }
  }

  /** One convergence step; true when another step is needed. */
  private async step(): Promise<boolean> {
    const raw = this.raw;
    const want = this.wanted && !this.destroyedFlag && raw !== null;
    const g = this.graph;
    if (!want) {
      if (g !== null) {
        if (raw !== null) this.publish(raw);
        this.teardown(g);
      }
      if (!this.wanted && !this.destroyedFlag) {
        if (raw !== null && this.mode !== 'off') this.applyNative(raw, this.opts.nativeDefault !== false);
        this.setMode('off');
      }
      return false;
    }
    if (g !== null || this.fellBack) return false;
    const started = await this.startGraph(raw);
    return started !== 'settled';
  }

  /** `settled`: nothing more to do now; `again`: the wish changed during the start, re-evaluate. */
  private async startGraph(raw: MediaStreamTrack): Promise<'settled' | 'again'> {
    let g: Graph | null = null;
    let timer: unknown = null;
    try {
      const ctx = this.openContext();
      g = {
        ctx,
        node: null,
        source: null,
        dest: null,
        processed: null,
        ready: false,
        closed: false,
        suspendedNoticed: false,
        onState: () => undefined,
        hooks: { ready: () => undefined, error: () => undefined, request: () => undefined },
      };
      const live = g;
      this.graph = live;
      this.opts.audioUnlock?.watchContext(ctx);
      live.onState = (): void => {
        this.onContextState(live);
      };
      ctx.addEventListener('statechange', live.onState);

      const init = new Promise<void>((resolve, reject) => {
        live.hooks.ready = resolve;
        live.hooks.error = reject;
        timer = this.timers.setTimeout(() => {
          reject(new NoiseError('timeout'));
        }, this.timeoutMs);
        this.cancelInit = (): void => {
          reject(new NoiseError('cancelled'));
        };
      });
      init.catch(() => undefined); // rejections are consumed by the awaits below; never "unhandled"
      const wasm = this.loadWasm();
      wasm.catch(() => undefined);
      live.hooks.request = (): void => {
        void wasm.then(
          (bytes) => {
            if (live.closed || live.node === null) return;
            const copy = bytes.slice(0); // the cached bytes stay usable for a later restart
            const message: MainToWorklet = { type: 'wasm', bytes: copy };
            live.node.port.postMessage(message, [copy]);
          },
          (e: unknown) => {
            live.hooks.error(e instanceof NoiseError ? e : new NoiseError('wasm_missing'));
          },
        );
      };

      ctx.resume().catch(() => undefined); // a user gesture may be active right now; otherwise AudioUnlock takes over
      const urlP = (this.opts.resolveWorkletUrl ?? resolveWorkletUrlFromManifest)();
      urlP.catch(() => undefined);
      const worklet = ctx.audioWorklet as AudioWorklet | undefined;
      if (worklet === undefined) throw new NoiseError('unsupported');
      await Promise.race([
        urlP.then((url) => worklet.addModule(url)).catch((e: unknown) => {
          throw e instanceof NoiseError ? e : new NoiseError('load_failed');
        }),
        init, // cancellation / timeout while the module loads
      ]);
      if (this.isClosed(live)) throw new NoiseError('cancelled');

      const node = this.opts.createWorkletNode
        ? this.opts.createWorkletNode(ctx)
        : new AudioWorkletNode(ctx, RNNOISE_PROCESSOR_NAME, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit' });
      live.node = node;
      node.port.onmessage = (e: MessageEvent): void => {
        this.onWorkletMessage(live, e.data);
      };
      node.onprocessorerror = (): void => {
        void this.fail(live, 'worklet_error');
      };
      live.dest = ctx.createMediaStreamDestination();
      node.connect(live.dest);
      live.processed = live.dest.stream.getAudioTracks()[0] ?? null;
      if (live.processed === null) throw new NoiseError('unsupported');
      live.source = ctx.createMediaStreamSource(this.makeStream([this.raw ?? raw]));
      live.source.connect(node);

      await init;
      if (this.isClosed(live)) throw new NoiseError('cancelled');
      live.ready = true;
      this.setMode('rnnoise');
      this.onContextState(live); // sets the native filter off only while the processed track is the one sent
      return 'settled';
    } catch (e) {
      const reason: NoiseFailure | 'cancelled' = e instanceof NoiseError ? e.reason : 'load_failed';
      if (g !== null) {
        if (this.graph === g && this.raw !== null) this.publish(this.raw);
        this.teardown(g);
      }
      if (reason === 'cancelled') return 'again';
      this.enterFallback(reason);
      return 'settled';
    } finally {
      if (timer !== null) this.timers.clearTimeout(timer);
      this.cancelInit = null;
    }
  }

  /** Read through a method so that TypeScript does not narrow the flag across `await`s. */
  private isClosed(g: Graph): boolean {
    return g.closed;
  }

  private openContext(): AudioContext {
    if (typeof AudioWorkletNode === 'undefined' && this.opts.createWorkletNode === undefined) throw new NoiseError('unsupported');
    if (typeof WebAssembly === 'undefined') throw new NoiseError('unsupported');
    let ctx: AudioContext;
    try {
      ctx = (this.opts.createContext ?? createAudioContext)({ sampleRate: RNNOISE_SAMPLE_RATE });
    } catch {
      throw new NoiseError('unsupported');
    }
    if (!isRnnoiseCompatible(ctx)) {
      ctx.close().catch(() => undefined);
      throw new NoiseError('sample_rate'); // iOS Safari may ignore the requested rate
    }
    return ctx;
  }

  private loadWasm(): Promise<ArrayBuffer> {
    this.wasm ??= (this.opts.fetchWasm ?? fetchWasmBytes)()
      .then((bytes) => {
        if (!isWasm(bytes) || bytes.byteLength > RNNOISE_WASM_MAX_BYTES) throw new NoiseError('wasm_missing');
        return bytes;
      })
      .catch((e: unknown) => {
        this.wasm = null; // retry on the next start
        throw e instanceof NoiseError ? e : new NoiseError('wasm_missing');
      });
    return this.wasm;
  }

  private onWorkletMessage(g: Graph, data: unknown): void {
    if (g.closed) return;
    const m = parseWorkletMessage(data);
    if (m === null) return;
    if (m.type === 'request-wasm') g.hooks.request();
    else if (m.type === 'ready') g.hooks.ready();
    else if (m.type === 'error') {
      if (g.ready) void this.fail(g, 'worklet_error');
      else g.hooks.error(new NoiseError('load_failed'));
    }
  }

  /** Context state decides which track the mic sender carries: a context that is not running would send silence. */
  private onContextState(g: Graph): void {
    if (g.closed || this.graph !== g || !g.ready || this.raw === null) return;
    if (g.ctx.state === 'running') {
      this.publish(g.processed);
      this.applyNative(this.raw, false);
    } else {
      this.publish(this.raw);
      this.applyNative(this.raw, true); // the raw track is on the wire: the browser filter protects it
      if (g.ctx.state === 'suspended' && !g.suspendedNoticed) {
        g.suspendedNoticed = true;
        this.notice('media.noise_suspended');
      }
    }
  }

  /** A live graph broke (processor error, source could not be re-pointed): fall back, serialized with everything else. */
  private fail(g: Graph, reason: NoiseFailure): Promise<void> {
    if (!g.ready) {
      g.hooks.error(new NoiseError(reason)); // still starting: `startGraph` owns the cleanup and the fallback
      return Promise.resolve();
    }
    this.chain = this.chain.then(() => {
      if (g.closed || this.graph !== g || this.destroyedFlag) return;
      if (this.raw !== null) this.publish(this.raw);
      this.teardown(g);
      this.enterFallback(reason);
    });
    return this.chain;
  }

  private enterFallback(reason: NoiseFailure): void {
    this.fellBack = true;
    if (this.raw !== null) this.applyNative(this.raw, true);
    this.setMode('native');
    this.notice(FAILURE_NOTICE[reason]);
  }

  private setMode(mode: NoiseMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.opts.bus.emit('media.effect', { effect: 'noise', value: mode });
  }

  private notice(code: keyof typeof NOISE_NOTICES): void {
    const n = NOISE_NOTICES[code];
    this.opts.bus.emit('media.notice', { level: n.level, code, source: 'audio', message: n.message });
  }

  /** Close one graph: tell the worklet to destroy itself, disconnect, stop the processed track, close the context. Idempotent. */
  private teardown(g: Graph): void {
    if (g.closed) return;
    g.closed = true;
    if (this.graph === g) this.graph = null;
    g.ctx.removeEventListener('statechange', g.onState);
    if (g.node !== null) {
      g.node.port.onmessage = null;
      g.node.onprocessorerror = null;
      try {
        const message: MainToWorklet = { type: 'destroy' };
        g.node.port.postMessage(message);
      } catch {
        /* port already closed */
      }
      g.node.disconnect();
    }
    g.source?.disconnect();
    g.dest?.disconnect();
    if (g.dest !== null) for (const t of g.dest.stream.getTracks()) t.stop();
    this.opts.audioUnlock?.forget(g.ctx);
    if (g.ctx.state !== 'closed') g.ctx.close().catch(() => undefined);
  }
}
