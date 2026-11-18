import { describe, expect, it } from 'vitest';

import type { CanvasLike, Ctx2D } from './compositor';
import type { VbgWorkerEvent } from './messages';
import type { Segmenter, SegmenterOptions } from './segmenter';
import { VbgWorkerCore, type BitmapLike, type FrameLike, type ReaderLike, type WriterLike } from './workerCore';

class FFrame implements FrameLike {
  closes = 0;
  constructor(readonly timestamp = 0, readonly displayWidth = 1280, readonly displayHeight = 720) {}
  close(): void { this.closes++; }
}

class FReader implements ReaderLike {
  private readonly queue: (FFrame | null | Error)[] = [];
  private waiter: ((r: { done: boolean; value?: FFrame | undefined }) => void) | null = null;
  private waiterErr: ((e: unknown) => void) | null = null;
  cancelled = false;
  push(f: FFrame): void { this.deliver(f); }
  end(): void { this.deliver(null); }
  fail(e: Error): void { this.deliver(e); }
  private deliver(x: FFrame | null | Error): void {
    if (this.waiter !== null) {
      const w = this.waiter;
      const we = this.waiterErr;
      this.waiter = this.waiterErr = null;
      if (x instanceof Error) we?.(x);
      else w(x === null ? { done: true } : { done: false, value: x });
    } else this.queue.push(x);
  }
  read(): Promise<{ done: boolean; value?: FFrame | undefined }> {
    const x = this.queue.shift();
    if (x !== undefined) return x instanceof Error ? Promise.reject(x) : Promise.resolve(x === null ? { done: true } : { done: false, value: x });
    return new Promise((resolve, reject) => { this.waiter = resolve; this.waiterErr = reject; });
  }
  cancel(): Promise<void> {
    this.cancelled = true;
    this.deliver(null);
    return Promise.resolve();
  }
}

class FWriter implements WriterLike {
  desiredSize: number | null = 1;
  written: FFrame[] = [];
  closed = false;
  failWrite = false;
  write(f: FrameLike): Promise<void> {
    if (this.failWrite) return Promise.reject(new Error('write'));
    this.written.push(f as FFrame);
    return Promise.resolve();
  }
  close(): Promise<void> { this.closed = true; return Promise.resolve(); }
}

class FBitmap implements BitmapLike {
  closes = 0;
  width = 100;
  height = 50;
  close(): void { this.closes++; }
}

const ctx = (): Ctx2D => ({
  globalCompositeOperation: 'source-over', imageSmoothingEnabled: true, filter: 'none',
  clearRect: () => undefined, drawImage: () => undefined, putImageData: () => undefined,
});
const canvas = (w: number, h: number): CanvasLike => ({ width: w, height: h, getContext: () => ctx() });

const tick = async (n = 30): Promise<void> => { for (let i = 0; i < n; i++) await Promise.resolve(); };

function setup(over: { segmenter?: (o: SegmenterOptions) => Promise<Segmenter>; clock?: { t: number } } = {}) {
  const events: VbgWorkerEvent[] = [];
  const reader = new FReader();
  const writer = new FWriter();
  const clock = over.clock ?? { t: 1000 };
  const delegates: string[] = [];
  const segmented: unknown[] = [];
  const segmentersClosed = { n: 0 };
  const outFrames: FFrame[] = [];
  const core = new VbgWorkerCore({
    post: (e) => events.push(e),
    createSegmenter: over.segmenter ?? ((o) => {
      delegates.push(o.delegate);
      return Promise.resolve({
        segment: (img) => { segmented.push(img); return { data: new Float32Array(16).fill(1), width: 4, height: 4 }; },
        close: () => { segmentersClosed.n++; },
      });
    }),
    createCanvas: canvas,
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    makeFrame: (_c, ts) => { const f = new FFrame(ts); outFrames.push(f); return f; },
    getReader: (r) => (r instanceof FReader ? r : null),
    getWriter: (w) => (w instanceof FWriter ? w : null),
    asBitmap: (v) => (v instanceof FBitmap ? v : null),
    now: () => clock.t,
  });
  const init = (extra: Record<string, unknown> = {}): void => {
    core.handle({ type: 'init', modelUrl: '/vbg/m.tflite', wasmBase: '/vbg/wasm', mode: 'blur', fps: 15, maxHeight: 720, blurPx: 12, image: null, readable: reader, writable: writer, ...extra });
  };
  return { core, events, reader, writer, clock, delegates, segmented, segmentersClosed, outFrames, init };
}

describe('VbgWorkerCore', () => {
  it('processes a frame, writes the output and closes input and output frames', async () => {
    const s = setup();
    s.init();
    await tick();
    expect(s.events).toEqual([]); // model loaded, but nothing is announced before a processed frame exists
    const f = new FFrame(10);
    s.reader.push(f);
    await tick();
    expect(s.events).toEqual([{ type: 'ready' }]);
    expect(s.writer.written).toHaveLength(1);
    expect(f.closes).toBe(1);
    expect(s.outFrames[0]?.closes).toBeGreaterThanOrEqual(1);
    expect(s.segmented[0]).toBe(f);
    s.core.stop();
  });

  it('throttles to the target frame rate and closes dropped frames', async () => {
    const s = setup();
    s.init();
    await tick();
    const frames = [0, 1, 2, 3].map((i) => new FFrame(i));
    for (const [i, f] of frames.entries()) {
      s.clock.t = 1000 + i * 33; // 30 fps camera, 15 fps target
      s.reader.push(f);
      await tick();
    }
    expect(s.writer.written.length).toBe(2);
    expect(frames.every((f) => f.closes === 1)).toBe(true);
    s.core.stop();
  });

  it('drops (and closes) frames while the output stream is saturated', async () => {
    const s = setup();
    s.init();
    await tick();
    s.writer.desiredSize = 0;
    const f = new FFrame(1);
    s.reader.push(f);
    await tick();
    expect(s.writer.written).toHaveLength(0);
    expect(f.closes).toBe(1);
    s.core.stop();
  });

  it('a segmenter failure is a gpu error: reported once, input closed, everything released', async () => {
    const s = setup({
      segmenter: () => Promise.resolve({ segment: () => { throw new Error('context lost'); }, close: () => undefined }),
    });
    s.init();
    await tick();
    const f = new FFrame(1);
    s.reader.push(f);
    await tick();
    expect(s.events.filter((e) => e.type === 'error')).toEqual([{ type: 'error', code: 'gpu' }]);
    expect(f.closes).toBe(1);
    expect(s.reader.cancelled).toBe(true);
    expect(s.writer.closed).toBe(true);
    expect(s.core.isActive).toBe(false);
  });

  it('a failed write reports frame and still closes both frames', async () => {
    const s = setup();
    s.init();
    await tick();
    s.writer.failWrite = true;
    const f = new FFrame(1);
    s.reader.push(f);
    await tick();
    expect(s.events).toContainEqual({ type: 'error', code: 'frame' });
    expect(f.closes).toBe(1);
    expect(s.outFrames.every((o) => o.closes >= 1)).toBe(true);
  });

  it('a mask-less frame is dropped without error', async () => {
    const s = setup({ segmenter: () => Promise.resolve({ segment: () => null, close: () => undefined }) });
    s.init();
    await tick();
    const f = new FFrame(1);
    s.reader.push(f);
    await tick();
    expect(f.closes).toBe(1);
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
    s.core.stop();
  });

  it('tries the GPU first, then the CPU; when both fail it reports model', async () => {
    const s = setup();
    s.init();
    await tick();
    expect(s.delegates).toEqual(['GPU']);
    s.core.stop();

    const tried: string[] = [];
    const s2 = setup({ segmenter: (o) => { tried.push(o.delegate); return o.delegate === 'GPU' ? Promise.reject(new Error('no gpu')) : Promise.resolve({ segment: () => null, close: () => undefined }); } });
    s2.init();
    await tick();
    expect(tried).toEqual(['GPU', 'CPU']);
    expect(s2.core.isActive).toBe(true);
    expect(s2.events).toEqual([]);
    s2.core.stop();

    const s3 = setup({ segmenter: () => Promise.reject(new Error('404')) });
    s3.init();
    await tick();
    expect(s3.events).toEqual([{ type: 'error', code: 'model' }]);
    expect(s3.reader.cancelled).toBe(true);
  });

  it('ignores malformed messages and reports bad streams', async () => {
    const s = setup();
    s.core.handle({ type: 'init', modelUrl: 'https://evil/x' });
    s.core.handle(42);
    s.core.handle({ type: 'frame' });
    await tick();
    expect(s.events).toEqual([]);
    s.core.handle({ type: 'init', modelUrl: '/vbg/m.tflite', wasmBase: '/vbg/wasm', mode: 'blur', fps: 15, maxHeight: 720, blurPx: 12, image: null, readable: {}, writable: {} });
    await tick();
    expect(s.events).toEqual([{ type: 'error', code: 'internal' }]);
  });

  it('closes the image bitmaps it owns: on config change, stop, and an init that fails', async () => {
    const s = setup();
    const b1 = new FBitmap();
    s.init({ mode: 'image', image: b1 });
    await tick();
    const b2 = new FBitmap();
    s.core.handle({ type: 'config', mode: 'image', image: b2 });
    expect(b1.closes).toBe(1);
    s.core.handle({ type: 'config', mode: 'blur', image: null });
    expect(b2.closes).toBe(1);
    const b3 = new FBitmap();
    s.core.handle({ type: 'config', mode: 'image', image: b3 });
    s.core.handle({ type: 'stop' });
    expect(b3.closes).toBe(1);
    // config after stop must not leak the transferred bitmap
    const b4 = new FBitmap();
    s.core.handle({ type: 'config', mode: 'image', image: b4 });
    expect(b4.closes).toBe(1);
    // init in image mode with something that is not a bitmap
    const s2 = setup();
    s2.init({ mode: 'image', image: {} });
    await tick();
    expect(s2.events).toEqual([{ type: 'error', code: 'internal' }]);
  });

  it('stop releases the segmenter, cancels the reader and closes the writer; a stop during load closes the late segmenter', async () => {
    const s = setup();
    s.init();
    await tick();
    s.core.stop();
    expect(s.segmentersClosed.n).toBe(1);
    expect(s.reader.cancelled).toBe(true);
    expect(s.writer.closed).toBe(true);
    s.core.stop(); // idempotent
    expect(s.segmentersClosed.n).toBe(1);

    let resolveLoad: (seg: Segmenter) => void = () => undefined;
    const closed = { n: 0 };
    const s2 = setup({ segmenter: () => new Promise((r) => { resolveLoad = r; }) });
    s2.init();
    await tick();
    s2.core.stop();
    resolveLoad({ segment: () => null, close: () => { closed.n++; } });
    await tick();
    expect(closed.n).toBe(1);
    expect(s2.events).toEqual([]);
  });

  it('stop while a frame is being written: the frame is closed and nothing is reported', async () => {
    const s = setup();
    s.init();
    await tick();
    let release: () => void = () => undefined;
    s.writer.write = (f) => new Promise<void>((resolve) => { s.writer.written.push(f as FFrame); release = resolve; });
    const f = new FFrame(1);
    s.reader.push(f);
    await tick();
    s.core.stop();
    release();
    await tick();
    expect(f.closes).toBe(1);
    expect(s.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('a stream that ends or errors is a frame error', async () => {
    const s = setup();
    s.init();
    await tick();
    s.reader.end();
    await tick();
    expect(s.events).toContainEqual({ type: 'error', code: 'frame' });
    expect(s.writer.closed).toBe(false); // the output stays open: a retired track holds its last frame until released
    const s2 = setup();
    s2.init();
    await tick();
    s2.reader.fail(new Error('boom'));
    await tick();
    expect(s2.events).toContainEqual({ type: 'error', code: 'frame' });
  });

  it('gives the segmenter strictly increasing timestamps', async () => {
    const stamps: number[] = [];
    const s = setup({ segmenter: () => Promise.resolve({ segment: (_i, ts) => { stamps.push(ts); return null; }, close: () => undefined }) });
    s.init();
    await tick();
    for (const t of [1000, 1100.4, 1200.9]) {
      s.clock.t = t;
      s.reader.push(new FFrame(1));
      await tick();
    }
    expect(stamps).toHaveLength(3);
    expect(stamps[1]).toBeGreaterThan(stamps[0] ?? 0);
    expect(stamps[2]).toBeGreaterThan(stamps[1] ?? 0);
    s.core.stop();
  });
});
