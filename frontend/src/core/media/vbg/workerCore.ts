/**
 * Logic of the virtual-background worker, free of globals so that tests drive it with fakes (`vbg.worker.ts` only wires the
 * real `self`, `OffscreenCanvas`, `VideoFrame` and MediaPipe into it).
 *
 * `ready` is posted after the FIRST processed frame was written (model loaded and pixels flowing), not after the model load.
 *
 * Frame discipline: every `VideoFrame` read from the camera stream is closed in a `finally`, whatever happens (throttled,
 * backpressure, error, stop). The loop handles ONE frame at a time and a frame that arrives while the output stream is
 * saturated (`desiredSize <= 0`) or sooner than the target frame rate is dropped on the spot: no queue of our own, and the
 * `MediaStreamTrackProcessor` buffer is bounded by the pipeline.
 */
import { CanvasCompositor, fitSize, type Background, type CanvasFactory, type MaskData } from './compositor';
import { parseCommand, type VbgConfigMessage, type VbgEffectMode, type VbgErrorCode, type VbgInitMessage, type VbgWorkerEvent } from './messages';
import type { Segmenter, SegmenterFactory } from './segmenter';

export interface FrameLike {
  readonly displayWidth: number;
  readonly displayHeight: number;
  readonly timestamp: number;
  close(): void;
}
export interface ReaderLike {
  read(): Promise<{ done: boolean; value?: FrameLike | undefined }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}
export interface WriterLike {
  readonly desiredSize: number | null;
  write(frame: FrameLike): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}
export interface BitmapLike {
  readonly width: number;
  readonly height: number;
  close(): void;
}

export interface WorkerDeps {
  post(event: VbgWorkerEvent): void;
  createSegmenter: SegmenterFactory;
  createCanvas: CanvasFactory;
  createImageData(width: number, height: number): { data: Uint8ClampedArray; width: number; height: number };
  /** `new VideoFrame(canvas, { timestamp })`. */
  makeFrame(canvas: unknown, timestamp: number): FrameLike;
  getReader(readable: unknown): ReaderLike | null;
  getWriter(writable: unknown): WriterLike | null;
  /** Narrow an incoming `image` to a bitmap (an `ImageBitmap`), or `null`. */
  asBitmap(value: unknown): BitmapLike | null;
  now(): number;
}

const STATS_EVERY = 30;

export class VbgWorkerCore {
  private run = 0;
  private active = false;
  private mode: VbgEffectMode = 'blur';
  private bitmap: BitmapLike | null = null;
  private blurPx = 12;
  private segmenter: Segmenter | null = null;
  private compositor: CanvasCompositor | null = null;
  private reader: ReaderLike | null = null;
  private writer: WriterLike | null = null;
  private processed = 0;
  private dropped = 0;
  private lastAdmit = Number.NEGATIVE_INFINITY;
  private lastStamp = 0;
  private readyPosted = false;

  constructor(private readonly deps: WorkerDeps) {}

  /** Entry point for `onmessage`: unknown or malformed messages are ignored. */
  handle(data: unknown): void {
    const cmd = parseCommand(data);
    if (cmd === null) return;
    if (cmd.type === 'stop') this.stop();
    else if (cmd.type === 'config') this.configure(cmd);
    else void this.start(cmd);
  }

  get isActive(): boolean {
    return this.active;
  }

  private setBitmap(next: BitmapLike | null): void {
    if (this.bitmap !== null && this.bitmap !== next) this.bitmap.close();
    this.bitmap = next;
  }

  private configure(cmd: VbgConfigMessage): void {
    if (!this.active) {
      // nothing to configure (and the transferred bitmap must not leak)
      this.deps.asBitmap(cmd.image)?.close();
      return;
    }
    if (cmd.mode === 'image') {
      const bmp = this.deps.asBitmap(cmd.image);
      if (bmp === null) {
        this.fail(this.run, 'internal');
        return;
      }
      this.setBitmap(bmp);
    } else {
      this.setBitmap(null);
    }
    this.mode = cmd.mode;
  }

  private async start(cmd: VbgInitMessage): Promise<void> {
    this.stop();
    const run = ++this.run;
    this.active = true;
    this.mode = cmd.mode;
    this.blurPx = cmd.blurPx;
    this.processed = 0;
    this.dropped = 0;
    this.lastAdmit = Number.NEGATIVE_INFINITY;
    this.lastStamp = 0;
    this.readyPosted = false;
    const reader = this.deps.getReader(cmd.readable);
    const writer = this.deps.getWriter(cmd.writable);
    const bitmap = cmd.mode === 'image' ? this.deps.asBitmap(cmd.image) : null;
    if (reader === null || writer === null || (cmd.mode === 'image' && bitmap === null)) {
      bitmap?.close();
      this.fail(run, 'internal');
      return;
    }
    this.reader = reader;
    this.writer = writer;
    this.bitmap = bitmap;

    let segmenter: Segmenter;
    try {
      segmenter = await this.load(cmd);
    } catch {
      this.fail(run, 'model');
      return;
    }
    if (run !== this.run) {
      segmenter.close();
      return;
    }
    this.segmenter = segmenter;
    this.compositor = new CanvasCompositor((w, h) => this.deps.createCanvas(w, h), (w, h) => this.deps.createImageData(w, h));
    await this.loop(run, cmd.fps, cmd.maxHeight);
  }

  /** GPU first; a browser without a usable GPU context (or without the delegate) falls back to CPU once. */
  private async load(cmd: VbgInitMessage): Promise<Segmenter> {
    const base = { modelUrl: cmd.modelUrl, wasmBase: cmd.wasmBase };
    try {
      return await this.deps.createSegmenter({ ...base, delegate: 'GPU' });
    } catch {
      return this.deps.createSegmenter({ ...base, delegate: 'CPU' });
    }
  }

  private async loop(run: number, fps: number, maxHeight: number): Promise<void> {
    const interval = 1000 / fps;
    const reader = this.reader;
    const writer = this.writer;
    if (reader === null || writer === null) return;
    while (run === this.run) {
      let frame: FrameLike | undefined;
      try {
        const r = await reader.read();
        if (r.done) {
          // the camera track ended: keep the output stream open so that a track still on a sender holds its last frame
          if (run === this.run) this.fail(run, 'frame', true);
          return;
        }
        frame = r.value;
      } catch {
        if (run === this.run) this.fail(run, 'frame', true);
        return;
      }
      if (frame === undefined) continue;
      try {
        if (run !== this.run) return;
        const now = this.deps.now();
        const saturated = writer.desiredSize !== null && writer.desiredSize <= 0;
        if (saturated || now - this.lastAdmit < interval * 0.9) {
          this.dropped++;
          continue;
        }
        this.lastAdmit = now;
        const code = await this.process(run, frame, maxHeight, now);
        if (code !== null) {
          this.fail(run, code);
          return;
        }
      } finally {
        frame.close();
      }
    }
  }

  /** Returns an error code, or `null` on success. The input frame is closed by the caller. */
  private async process(run: number, frame: FrameLike, maxHeight: number, now: number): Promise<VbgErrorCode | null> {
    const segmenter = this.segmenter;
    const compositor = this.compositor;
    const writer = this.writer;
    if (segmenter === null || compositor === null || writer === null) return 'internal';
    const size = fitSize(frame.displayWidth, frame.displayHeight, maxHeight);
    let mask: MaskData | null;
    try {
      this.lastStamp = Math.max(this.lastStamp + 1, Math.floor(now));
      mask = segmenter.segment(frame, this.lastStamp);
    } catch {
      return 'gpu';
    }
    if (mask === null) {
      this.dropped++;
      return null;
    }
    let out: FrameLike | null = null;
    try {
      compositor.resize(size.width, size.height);
      const bg: Background =
        this.mode === 'image' && this.bitmap !== null
          ? { kind: 'image', bitmap: this.bitmap, width: this.bitmap.width, height: this.bitmap.height }
          : { kind: 'blur', px: this.blurPx };
      const canvas = compositor.render(frame, mask, bg);
      out = this.deps.makeFrame(canvas, frame.timestamp);
      if (run !== this.run) return null;
      await writer.write(out);
    } catch {
      return 'frame';
    } finally {
      out?.close(); // the sink closes what it consumed; closing twice is a no-op, and on a failed write this is the release
    }
    this.processed++;
    if (!this.readyPosted) {
      // the effect is announced only once a processed frame exists: the sender never swaps to an empty (black) track
      this.readyPosted = true;
      this.deps.post({ type: 'ready' });
    }
    if (this.processed % STATS_EVERY === 0) this.deps.post({ type: 'stats', processed: this.processed, dropped: this.dropped });
    return null;
  }

  private fail(run: number, code: VbgErrorCode, keepWriter = false): void {
    if (run !== this.run) return;
    this.deps.post({ type: 'error', code });
    this.stop(keepWriter);
  }

  /**
   * Stop the loop and release every resource. Idempotent. `keepWriter`: leave the output stream open (the pipeline ends the
   * worker, which releases it, when the processed track is no longer on a sender).
   */
  stop(keepWriter = false): void {
    this.run++;
    this.active = false;
    const { reader, writer, segmenter, compositor } = this;
    this.reader = this.writer = this.segmenter = this.compositor = null;
    this.setBitmap(null);
    void reader?.cancel().catch(() => undefined);
    if (!keepWriter) void writer?.close().catch(() => undefined);
    try {
      segmenter?.close();
    } catch {
      /* already gone */
    }
    compositor?.dispose();
  }
}
