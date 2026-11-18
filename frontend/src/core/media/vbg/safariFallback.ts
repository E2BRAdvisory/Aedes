/**
 * Main-thread virtual background for browsers without `MediaStreamTrackProcessor`/`Generator` in workers (Safari): a hidden
 * `<video>` plays the raw camera track, a `setTimeout` loop (not `requestAnimationFrame`: the tab may be in the background)
 * segments each frame on the CPU and composites it with a box blur (or the chosen image) into a canvas whose
 * `captureStream()` track is the processed camera track.
 *
 * Background tabs: browsers throttle main-thread timers of hidden pages (typically to one tick per second, much less after a
 * few minutes), so in a hidden tab this path degrades to a low frame rate; unlike the worker path it cannot do better. The
 * loop resumes immediately (no waiting for the throttled timer) when the page becomes visible again.
 *
 * Work is bounded: <= 480p (iOS) / 720p, 15 fps, one tick at a time, the next tick is scheduled only after the previous one
 * finished (a slow device lowers its own frame rate instead of piling up work).
 */
import { boxBlurRGBA, compositePixels, coverRect, fitSize, type CanvasFactory, type CanvasLike, type Ctx2D, type MaskData } from './compositor';
import type { VbgEffectMode, VbgErrorCode } from './messages';
import type { Segmenter, SegmenterFactory } from './segmenter';

export interface VideoLike {
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly readyState: number;
  play(): Promise<void>;
  /** Pause and drop the stream. */
  dispose(): void;
}

export interface FallbackTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface FallbackDeps {
  createVideo(track: MediaStreamTrack): VideoLike;
  createCanvas: CanvasFactory;
  /** `canvas.captureStream(fps)`'s video track, or `null` when unsupported. */
  captureTrack(canvas: CanvasLike, fps: number): MediaStreamTrack | null;
  createSegmenter: SegmenterFactory;
  timers: FallbackTimers;
  now(): number;
  /** Page visibility: `listener(true)` when the page becomes visible. Returns the unsubscribe function. */
  onVisible?: (listener: () => void) => () => void;
}

export interface FallbackOptions {
  modelUrl: string;
  wasmBase: string;
  fps: number;
  maxHeight: number;
  blurPx: number;
  /** A fatal runtime error (never called after `stop`). */
  onError(code: VbgErrorCode): void;
}

export interface BitmapSource {
  bitmap: unknown;
  width: number;
  height: number;
}

const BLUR_DOWNSCALE = 4;

export class SafariFallback {
  private video: VideoLike | null = null;
  private segmenter: Segmenter | null = null;
  private out: CanvasLike | null = null;
  private work: CanvasLike | null = null;
  private small: CanvasLike | null = null;
  private bg: CanvasLike | null = null;
  private timer: unknown = null;
  private track: MediaStreamTrack | null = null;
  private mode: VbgEffectMode = 'blur';
  private image: BitmapSource | null = null;
  private imageBg: { data: Uint8ClampedArray; width: number; height: number } | null = null;
  private run = 0;
  private stamp = 0;
  private size = { width: 0, height: 0 };
  private unsubscribeVisible: (() => void) | null = null;
  private first: { resolve: () => void; reject: (e: Error) => void } | null = null;

  constructor(
    private readonly deps: FallbackDeps,
    private readonly opts: FallbackOptions,
  ) {}

  /** Start for `raw`; resolves with the track to publish. Rejects (after releasing everything) when it cannot run. */
  async start(raw: MediaStreamTrack, mode: VbgEffectMode, image: BitmapSource | null): Promise<MediaStreamTrack> {
    this.stop();
    const run = ++this.run;
    this.mode = mode;
    this.image = image;
    try {
      const segmenter = await this.deps.createSegmenter({ modelUrl: this.opts.modelUrl, wasmBase: this.opts.wasmBase, delegate: 'CPU' });
      if (run !== this.run) {
        segmenter.close();
        throw new Error('superseded');
      }
      this.segmenter = segmenter;
      const video = this.deps.createVideo(raw);
      this.video = video;
      await video.play();
      if (run !== this.run) throw new Error('superseded');
      const settings = raw.getSettings();
      const first = fitSize(video.videoWidth || settings.width || 640, video.videoHeight || settings.height || 480, this.opts.maxHeight);
      this.allocate(first.width, first.height);
      const out = this.out;
      if (out === null) throw new Error('no canvas');
      const track = this.deps.captureTrack(out, this.opts.fps);
      if (track === null) throw new Error('captureStream unsupported');
      this.track = track;
      // resolve only after a processed frame was drawn: the sender never swaps to an empty (black) track
      const firstFrame = new Promise<void>((resolve, reject) => { this.first = { resolve, reject }; });
      this.unsubscribeVisible = this.deps.onVisible?.(() => { this.resume(run); }) ?? null;
      this.schedule(run, 0);
      await firstFrame;
      return track;
    } catch (e) {
      if (run === this.run) this.stop();
      throw e;
    }
  }

  setConfig(mode: VbgEffectMode, image: BitmapSource | null): void {
    this.mode = mode;
    this.image = image;
    this.imageBg = null;
  }

  private allocate(width: number, height: number): void {
    this.release();
    this.size = { width, height };
    this.out = this.deps.createCanvas(width, height);
    this.work = this.deps.createCanvas(width, height);
    this.bg = this.deps.createCanvas(width, height);
    this.small = this.deps.createCanvas(Math.max(2, Math.round(width / BLUR_DOWNSCALE)), Math.max(2, Math.round(height / BLUR_DOWNSCALE)));
    this.imageBg = null;
  }

  private release(): void {
    for (const c of [this.out, this.work, this.bg, this.small]) {
      if (c !== null) {
        c.width = 0;
        c.height = 0;
      }
    }
    this.out = this.work = this.bg = this.small = null;
    this.imageBg = null;
  }

  /** The page is visible again: run the next tick now instead of waiting for a throttled timer. */
  private resume(run: number): void {
    if (run !== this.run || this.timer === null) return;
    this.deps.timers.clearTimeout(this.timer);
    this.timer = null;
    this.tick(run);
  }

  private schedule(run: number, delay: number): void {
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = null;
      this.tick(run);
    }, delay);
  }

  private tick(run: number): void {
    if (run !== this.run) return;
    const begin = this.deps.now();
    try {
      if (this.renderOnce()) {
        this.first?.resolve();
        this.first = null;
      }
    } catch {
      if (run === this.run) {
        this.stop();
        this.opts.onError('frame');
      }
      return;
    }
    if (run !== this.run) return;
    const spent = this.deps.now() - begin;
    this.schedule(run, Math.max(0, 1000 / this.opts.fps - spent));
  }

  /** Draw one frame; `true` when a processed frame was written to the output canvas. */
  private renderOnce(): boolean {
    const { video, segmenter, work, small, bg, out } = this;
    if (video === null || segmenter === null || work === null || small === null || bg === null || out === null) return false;
    if (video.readyState < 2 || video.videoWidth === 0) return false; // no frame yet: wait for the next tick
    // a camera that changes resolution mid-run keeps the canvas size (the captured track must not change): frames are scaled
    const { width, height } = this.size;
    const workCtx = ctx(work);
    const outCtx = ctx(out);
    workCtx.drawImage(video, 0, 0, width, height);
    this.stamp = Math.max(this.stamp + 1, Math.floor(this.deps.now()));
    const mask: MaskData | null = segmenter.segment(video, this.stamp);
    if (mask === null) return false;
    const frame = getPixels(workCtx, width, height);
    const background = this.mode === 'image' && this.image !== null ? this.imageBackground(this.image) : this.blurredBackground(video);
    compositePixels(frame.data, background.data, mask, width, height, frame.data);
    outCtx.putImageData(frame, 0, 0);
    return true;
  }

  private blurredBackground(video: VideoLike): { data: Uint8ClampedArray; width: number; height: number } {
    const small = this.small;
    const bg = this.bg;
    if (small === null || bg === null) throw new Error('released');
    const smallCtx = ctx(small);
    smallCtx.imageSmoothingEnabled = true;
    smallCtx.drawImage(video, 0, 0, small.width, small.height);
    const px = getPixels(smallCtx, small.width, small.height);
    const radius = Math.max(1, Math.round(this.opts.blurPx / BLUR_DOWNSCALE / 2));
    boxBlurRGBA(px.data, px.width, px.height, radius, 2);
    smallCtx.putImageData(px, 0, 0);
    const bgCtx = ctx(bg);
    bgCtx.imageSmoothingEnabled = true;
    bgCtx.drawImage(small, 0, 0, this.size.width, this.size.height);
    return getPixels(bgCtx, this.size.width, this.size.height);
  }

  private imageBackground(image: BitmapSource): { data: Uint8ClampedArray; width: number; height: number } {
    if (this.imageBg !== null) return this.imageBg;
    const bg = this.bg;
    if (bg === null) throw new Error('released');
    const bgCtx = ctx(bg);
    const r = coverRect(image.width, image.height, this.size.width, this.size.height);
    bgCtx.imageSmoothingEnabled = true;
    bgCtx.drawImage(image.bitmap, r.sx, r.sy, r.sw, r.sh, 0, 0, this.size.width, this.size.height);
    this.imageBg = getPixels(bgCtx, this.size.width, this.size.height);
    return this.imageBg;
  }

  /** Stop the loop and release the video, segmenter, canvases and the generated track. Idempotent. */
  stop(): void {
    this.run++;
    this.unsubscribeVisible?.();
    this.unsubscribeVisible = null;
    this.first?.reject(new Error('stopped'));
    this.first = null;
    if (this.timer !== null) this.deps.timers.clearTimeout(this.timer);
    this.timer = null;
    this.track?.stop();
    this.track = null;
    this.video?.dispose();
    this.video = null;
    try {
      this.segmenter?.close();
    } catch {
      /* already gone */
    }
    this.segmenter = null;
    this.release();
    this.image = null;
  }
}

function ctx(canvas: CanvasLike): Ctx2D {
  const c = canvas.getContext('2d', { willReadFrequently: true });
  if (c === null) throw new Error('no 2d context');
  return c;
}

function getPixels(c: Ctx2D, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number } {
  if (c.getImageData === undefined) throw new Error('getImageData unavailable');
  return c.getImageData(0, 0, w, h);
}
