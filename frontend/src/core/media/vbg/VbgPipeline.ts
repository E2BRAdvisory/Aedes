/**
 * Virtual background pipeline (01 section 5.10, R4). It is a `CamProcessor` of `LocalMedia`: `LocalMedia` owns and stops the
 * raw camera track and publishes it first; this pipeline then publishes the processed track through the same port (the
 * mesh does `replaceTrack`, no renegotiation) and publishes `null` (= back to the raw track) whenever the effect ends.
 *
 * Paths:
 *  - browsers with insertable streams (Chromium): raw track -> `MediaStreamTrackProcessor` -> Worker (MediaPipe on GPU) ->
 *    `MediaStreamTrackGenerator` -> published track;
 *  - browsers without `MediaStreamTrackProcessor`/`Generator` (Safari and Firefox): `SafariFallback` on the main thread
 *    (canvas `captureStream`, CPU segmentation, box blur).
 *
 * Privacy: while an effect is configured the REAL background is never put on a sender before the first processed frame exists.
 * `holdsRaw()` tells `LocalMedia` to skip publishing the raw track; the sender keeps the previous track (camera switch) or has
 * no video (camera start) until the first processed frame, or until a failure reverts to off (raw published, user warned).
 *
 * Failure policy: ANY failure (worker crash, model that does not load, GPU context lost, `postMessage` failure, an invalid
 * message from the worker, unsupported browser, a sustained `qualityLimitationReason = 'cpu'`) reverts to `off`: the raw track is
 * published first, then everything is torn down, then `onRevert(reason)` is called once so the UI can warn the user.
 *
 * Nothing here reads WebRTC stats (RK-1): whoever owns the stats calls `reportQualityLimitation()`.
 */
import type { CamProcessor } from '../types';
import type { BitmapSource } from './safariFallback';
import { isSafeAssetUrl, parseEvent, VBG_LIMITS, type VbgEffectMode, type VbgErrorCode } from './messages';

export type VbgMode = 'off' | VbgEffectMode;
export type VbgStatus = 'off' | 'loading' | 'active' | 'error';
export type VbgRevertReason = VbgErrorCode | 'cpu' | 'unsupported';

/** Image owned by the pipeline once handed over: it closes the bitmap when replaced or on `dispose()`. */
export interface VbgImage {
  bitmap: unknown;
  width: number;
  height: number;
}

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
}

export interface InsertableStreams {
  readable: unknown;
  writable: unknown;
  /** The generated track (what is published). Stopping it ends the stream. */
  output: MediaStreamTrack;
}

export interface FallbackLike {
  start(raw: MediaStreamTrack, mode: VbgEffectMode, image: BitmapSource | null): Promise<MediaStreamTrack>;
  setConfig(mode: VbgEffectMode, image: BitmapSource | null): void;
  stop(): void;
}

export interface PipelineTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VbgPipelineDeps {
  /** Spawns the worker (resolves the hashed URL of `vbg.worker`). May reject. */
  createWorker(): Promise<WorkerLike>;
  /** Processor/generator pair for `raw`, or `null` when the browser has no insertable streams. */
  createStreams(raw: MediaStreamTrack, maxBuffer: number): InsertableStreams | null;
  /** Main-thread fallback, or `null` when it cannot run here. */
  createFallback(options: { maxHeight: number; fps: number; blurPx: number; onError: (code: VbgErrorCode) => void }): FallbackLike | null;
  closeBitmap(bitmap: unknown): void;
  timers: PipelineTimers;
  now(): number;
}

export interface VbgPipelineOptions {
  deps: VbgPipelineDeps;
  /** Directory of the self-hosted runtime (default `/vbg`). */
  assetBase?: string;
  /** `selfie_segmenter` file name under `assetBase`. */
  modelFile?: string;
  /** iOS: at most 480p. */
  ios?: boolean;
  /** Called once per revert, after the raw track is back on the sender. */
  onRevert?: (reason: VbgRevertReason) => void;
  onStatus?: (status: VbgStatus) => void;
  /** True while the raw camera is held back and nothing is on the sender yet: the user's video is not transmitted. */
  onHolding?: (holding: boolean) => void;
  /** Diagnostics (default: none). `detail` carries only an error NAME, never data. */
  log?: (event: string, detail: { error: string }) => void;
  /** Worker initialisation budget (wasm + model download + first frame), ms. Default 15 s. */
  readyTimeoutMs?: number;
  /** `cpu` must persist this long (ms) before the effect is switched off. */
  cpuPersistMs?: number;
}

export const DEFAULT_READY_TIMEOUT_MS = 15_000;
export const DEFAULT_CPU_PERSIST_MS = 10_000;

type Session =
  | { kind: 'worker'; worker: WorkerLike; output: MediaStreamTrack; ready: boolean; timer: unknown }
  | { kind: 'fallback'; fallback: FallbackLike; timer: unknown; ready: boolean };

export class VbgPipeline implements CamProcessor {
  private readonly deps: VbgPipelineDeps;
  private readonly assetBase: string;
  private readonly modelUrl: string;
  private readonly maxHeight: number;
  private readonly readyTimeoutMs: number;
  private readonly cpuPersistMs: number;
  private mode: VbgMode = 'off';
  private image: VbgImage | null = null;
  private raw: MediaStreamTrack | null = null;
  private publish: ((track: MediaStreamTrack | null) => void) | null = null;
  private session: Session | null = null;
  /** Previous session whose output is still on the sender (camera switch): released when the new one publishes or ends. */
  private retired: Session | null = null;
  /** What the sender carries: the raw track, the processed track, or nothing yet (raw held back by the effect). */
  private sender: 'raw' | 'out' | 'none' = 'raw';
  private gen = 0;
  private statusValue: VbgStatus = 'off';
  private cpuSince: number | null = null;
  private disposed = false;
  private holding = false;

  constructor(private readonly opts: VbgPipelineOptions) {
    this.deps = opts.deps;
    const base = (opts.assetBase ?? '/vbg').replace(/\/+$/, '');
    assertSafeBase(base);
    this.assetBase = base;
    this.modelUrl = `${base}/${opts.modelFile ?? 'selfie_segmenter.tflite'}`;
    this.maxHeight = opts.ios === true ? VBG_LIMITS.maxHeightIos : VBG_LIMITS.maxHeight;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.cpuPersistMs = opts.cpuPersistMs ?? DEFAULT_CPU_PERSIST_MS;
  }

  get status(): VbgStatus {
    return this.statusValue;
  }
  get currentMode(): VbgMode {
    return this.mode;
  }

  // ------------------------------------------------------------------------------------------------ CamProcessor

  attach(raw: MediaStreamTrack, publish: (track: MediaStreamTrack | null) => void): void {
    if (this.disposed) return;
    this.gen++;
    this.cpuSince = null;
    const old = this.session;
    this.session = null;
    if (old !== null) {
      // the previous output may still be what the peers see (camera switch with the effect on): keep it alive, frozen, until
      // the new session delivers its first frame; never fall back to the new raw track in the meantime
      if (sessionPublished(old)) {
        if (this.retired !== null) this.closeSession(this.retired);
        this.retired = old;
      } else {
        this.closeSession(old);
      }
    }
    this.sender = this.retired !== null ? 'out' : this.mode === 'off' ? 'raw' : 'none';
    this.raw = raw;
    this.publish = publish;
    if (this.mode !== 'off') this.begin();
    else if (this.retired !== null) this.releaseRetired();
    this.notifyHolding();
  }

  /** True while the camera is on, an effect is configured and no frame (raw or processed) is on the sender yet. */
  get holdingVideo(): boolean {
    return this.holding;
  }

  private notifyHolding(): void {
    const now = !this.disposed && this.raw !== null && this.mode !== 'off' && this.sender === 'none';
    if (now === this.holding) return;
    this.holding = now;
    this.opts.onHolding?.(now);
  }

  private logPortFailure(e: unknown): void {
    this.opts.log?.('vbg.port_failed', { error: e instanceof Error ? e.name : typeof e });
  }

  /** True while an effect is configured: `LocalMedia` must not put the raw camera track on a sender before this pipeline does. */
  holdsRaw(): boolean {
    return !this.disposed && this.mode !== 'off';
  }

  detach(): void {
    this.endSession();
    this.sender = 'none';
    this.raw = null;
    this.notifyHolding();
    this.publish = null;
    this.setStatus('off');
  }

  // ------------------------------------------------------------------------------------------------ configuration

  /**
   * Select the effect. `image` (mode `image`) is handed over: the pipeline closes it when replaced or disposed. A `null`
   * image in mode `image` is a programming error and reverts to `off`.
   */
  setConfig(mode: VbgMode, image: VbgImage | null = null): void {
    if (this.disposed) {
      if (image !== null) this.deps.closeBitmap(image.bitmap);
      return;
    }
    const previousImage = this.image;
    this.image = mode === 'image' ? image : null;
    if (image !== null && mode !== 'image') this.deps.closeBitmap(image.bitmap);
    if (previousImage !== null && previousImage !== this.image) this.deps.closeBitmap(previousImage.bitmap);
    const previousMode = this.mode;
    this.mode = mode;
    this.cpuSince = null;
    if (mode === 'image' && this.image === null) {
      this.revert('internal');
      return;
    }
    if (mode === 'off') {
      this.stopEffect();
      return;
    }
    const s = this.session;
    if (s === null) {
      if (this.raw !== null && (previousMode === 'off' || this.statusValue === 'error')) this.begin();
      return;
    }
    this.pushConfig(s);
  }

  /** Feed the codec/encoder stats: `reason` is `RTCOutboundRtpStreamStats.qualityLimitationReason` of the camera sender. */
  reportQualityLimitation(reason: string | null | undefined): void {
    if (this.disposed || this.session === null || this.statusValue !== 'active') {
      this.cpuSince = null;
      return;
    }
    if (reason !== 'cpu') {
      this.cpuSince = null;
      return;
    }
    const now = this.deps.now();
    this.cpuSince ??= now;
    if (now - this.cpuSince >= this.cpuPersistMs) this.revert('cpu');
  }

  /** Stop everything and drop the references. Idempotent; the raw track is NOT stopped here (LocalMedia owns it). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gen++;
    this.endSession();
    if (this.image !== null) this.deps.closeBitmap(this.image.bitmap);
    this.image = null;
    this.raw = null;
    this.publish = null;
    this.mode = 'off';
    this.setStatus('off');
    this.notifyHolding();
  }

  // ------------------------------------------------------------------------------------------------ internals

  private setStatus(next: VbgStatus): void {
    if (this.statusValue === next) return;
    this.statusValue = next;
    this.opts.onStatus?.(next);
  }

  private begin(): void {
    const raw = this.raw;
    if (raw === null || this.mode === 'off' || this.disposed) return;
    const gen = ++this.gen;
    this.cpuSince = null;
    this.setStatus('loading');
    const streams = safely(() => this.deps.createStreams(raw, VBG_LIMITS.maxBuffer));
    if (streams === undefined) {
      this.revert('internal');
      return;
    }
    if (streams === null) {
      this.beginFallback(gen, raw);
      return;
    }
    void this.beginWorker(gen, streams);
  }

  private async beginWorker(gen: number, streams: InsertableStreams): Promise<void> {
    let worker: WorkerLike;
    try {
      worker = await this.deps.createWorker();
    } catch {
      streams.output.stop();
      if (gen === this.gen) this.revert('internal');
      return;
    }
    if (gen !== this.gen) {
      worker.terminate();
      streams.output.stop();
      return;
    }
    const session: Extract<Session, { kind: 'worker' }> = { kind: 'worker', worker, output: streams.output, ready: false, timer: null };
    this.session = session;
    worker.onmessage = (event) => {
      if (gen !== this.gen) return;
      const msg = parseEvent(event.data);
      if (msg === null) {
        this.revert('internal'); // a worker that sends anything else is broken
        return;
      }
      if (msg.type === 'error') {
        this.revert(msg.code);
      } else if (msg.type === 'ready' && !session.ready) {
        session.ready = true;
        if (session.timer !== null) this.deps.timers.clearTimeout(session.timer);
        session.timer = null;
        this.setStatus('active');
        this.sendOutput(session.output, gen);
      }
    };
    worker.onerror = () => {
      if (gen === this.gen) this.revert('internal');
    };
    worker.onmessageerror = () => {
      if (gen === this.gen) this.revert('internal');
    };
    session.timer = this.deps.timers.setTimeout(() => {
      session.timer = null;
      if (gen === this.gen && !session.ready) this.revert('model');
    }, this.readyTimeoutMs);
    const image = this.image;
    try {
      worker.postMessage(
        {
          type: 'init',
          modelUrl: this.modelUrl,
          wasmBase: `${this.assetBase}/wasm`,
          mode: this.mode === 'image' ? 'image' : 'blur',
          fps: VBG_LIMITS.fps,
          maxHeight: this.maxHeight,
          blurPx: VBG_LIMITS.blurPx,
          image: this.mode === 'image' && image !== null ? image.bitmap : null,
          readable: streams.readable,
          writable: streams.writable,
        },
        [streams.readable as Transferable, streams.writable as Transferable],
      );
    } catch {
      if (gen === this.gen) this.revert('internal');
    }
  }

  private beginFallback(gen: number, raw: MediaStreamTrack): void {
    const fallback = safely(() =>
      this.deps.createFallback({
        maxHeight: this.maxHeight,
        fps: VBG_LIMITS.fps,
        blurPx: VBG_LIMITS.blurPx,
        onError: (code) => {
          if (gen === this.gen) this.revert(code);
        },
      }),
    );
    if (fallback === undefined || fallback === null) {
      this.revert('unsupported');
      return;
    }
    const session: Extract<Session, { kind: 'fallback' }> = { kind: 'fallback', fallback, timer: null, ready: false };
    this.session = session;
    session.timer = this.deps.timers.setTimeout(() => {
      session.timer = null;
      if (gen === this.gen && this.statusValue !== 'active') this.revert('model');
    }, this.readyTimeoutMs);
    const mode: VbgEffectMode = this.mode === 'image' ? 'image' : 'blur';
    const image = this.mode === 'image' ? this.image : null;
    fallback.start(raw, mode, image).then(
      (track) => {
        if (gen !== this.gen) {
          track.stop();
          return;
        }
        if (session.timer !== null) this.deps.timers.clearTimeout(session.timer);
        session.timer = null;
        session.ready = true;
        this.setStatus('active');
        this.sendOutput(track, gen);
      },
      () => {
        if (gen === this.gen) this.revert('model');
      },
    );
  }

  private pushConfig(s: Session): void {
    const mode: VbgEffectMode = this.mode === 'image' ? 'image' : 'blur';
    const image = mode === 'image' ? this.image : null;
    if (s.kind === 'fallback') {
      s.fallback.setConfig(mode, image);
      return;
    }
    try {
      s.worker.postMessage({ type: 'config', mode, image: image?.bitmap ?? null });
    } catch {
      this.revert('internal');
    }
  }

  /** Effect switched off by the user: raw track first, then teardown. */
  private stopEffect(): void {
    try {
      this.publishRaw();
    } catch (e) {
      // the sender refused the swap: the teardown below must still happen
      this.logPortFailure(e);
    }
    this.endSession();
    this.setStatus('off');
  }

  /** Put the processed track on the sender, then release the previous session. A throwing port reverts to off. */
  private sendOutput(track: MediaStreamTrack, gen: number): void {
    try {
      this.publish?.(track);
    } catch (e) {
      this.logPortFailure(e);
      if (gen === this.gen) this.revert('internal');
      return;
    }
    this.sender = 'out';
    this.releaseRetired();
    this.notifyHolding();
  }

  /** Effect ended by a failure: raw track first, teardown, state `off`, one notification. */
  private revert(reason: VbgRevertReason): void {
    if (this.disposed) return;
    if (reason === 'frame' && this.raw?.readyState === 'ended') {
      // the camera itself ended (unplugged): LocalMedia handles that, this is not an effect failure to report
      this.endSession();
      this.setStatus('off');
      return;
    }
    try {
      this.publishRaw();
    } catch (e) {
      // the sender refused the swap: worker and processed track must still be closed
      this.logPortFailure(e);
    }
    this.endSession();
    if (this.image !== null) this.deps.closeBitmap(this.image.bitmap);
    this.image = null;
    this.mode = 'off';
    this.setStatus('error');
    this.opts.onRevert?.(reason);
  }

  /** Back to the raw track (`null` = raw) unless the sender already carries it. */
  private publishRaw(): void {
    if (this.raw === null || this.sender === 'raw') return;
    this.sender = 'raw';
    this.notifyHolding();
    this.publish?.(null);
  }

  private releaseRetired(): void {
    const r = this.retired;
    this.retired = null;
    if (r !== null) this.closeSession(r);
  }

  /** Release the sessions (worker, generated track, timers). Invalidates every callback. */
  private endSession(): void {
    this.gen++;
    this.cpuSince = null;
    const s = this.session;
    this.session = null;
    this.releaseRetired();
    if (s !== null) this.closeSession(s);
    this.notifyHolding();
  }

  private closeSession(s: Session): void {
    if (s.timer !== null) this.deps.timers.clearTimeout(s.timer);
    if (s.kind === 'fallback') {
      s.fallback.stop();
      return;
    }
    s.worker.onmessage = null;
    s.worker.onerror = null;
    s.worker.onmessageerror = null;
    try {
      s.worker.postMessage({ type: 'stop' });
    } catch {
      /* terminate below */
    }
    s.worker.terminate();
    s.output.stop();
  }
}

function sessionPublished(s: Session): boolean {
  return s.ready;
}

function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Reject a model/worker/wasm location that is not a same-origin path (defensive: `assetBase` comes from our own code). */
export function assertSafeBase(base: string): void {
  if (!isSafeAssetUrl(base)) throw new Error('vbg: unsafe asset base');
}
