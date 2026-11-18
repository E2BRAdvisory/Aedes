import { describe, expect, it } from 'vitest';

import { FakeTimers, FakeTrack } from '../testing/fakes';
import type { CanvasLike, Ctx2D, MaskData } from './compositor';
import { SafariFallback, type FallbackDeps, type VideoLike } from './safariFallback';
import type { Segmenter } from './segmenter';

class PxCtx implements Ctx2D {
  globalCompositeOperation = 'source-over';
  imageSmoothingEnabled = true;
  last: { data: Uint8ClampedArray; width: number; height: number } | null = null;
  drawn: string[] = [];
  constructor(private readonly c: PxCanvas) {}
  clearRect(): void { /* unused */ }
  drawImage(image: unknown): void {
    this.drawn.push((image as { tag?: string }).tag ?? 'video');
    const src = image as { fill?: number };
    const v = typeof src.fill === 'number' ? src.fill : 50;
    this.last = { data: new Uint8ClampedArray(this.c.width * this.c.height * 4).fill(v), width: this.c.width, height: this.c.height };
  }
  putImageData(d: unknown): void { this.last = d as PxCtx['last']; this.c.puts++; }
  getImageData(): { data: Uint8ClampedArray; width: number; height: number } {
    return this.last ?? { data: new Uint8ClampedArray(this.c.width * this.c.height * 4), width: this.c.width, height: this.c.height };
  }
}
class PxCanvas implements CanvasLike {
  puts = 0;
  private readonly cx: PxCtx;
  constructor(public width: number, public height: number, readonly tag: string) { this.cx = new PxCtx(this); }
  getContext(): Ctx2D { return this.cx; }
}

function setup(over: { segmenter?: () => Promise<Segmenter>; capture?: boolean; ready?: boolean } = {}) {
  const timers = new FakeTimers();
  const canvases: PxCanvas[] = [];
  const out = new FakeTrack('video', 'captured');
  const video = { videoWidth: 1280, videoHeight: 720, readyState: over.ready === false ? 0 : 4, played: 0, disposed: 0 };
  const segCalls: unknown[] = [];
  const segClosed = { n: 0 };
  const errors: string[] = [];
  const visible = { listeners: new Set<() => void>() };
  const deps: FallbackDeps = {
    timers,
    now: () => timers.now,
    onVisible: (l) => { visible.listeners.add(l); return () => { visible.listeners.delete(l); }; },
    createCanvas: (w, h) => { const c = new PxCanvas(w, h, `c${String(canvases.length)}`); canvases.push(c); return c; },
    captureTrack: () => (over.capture === false ? null : out.asTrack()),
    createVideo: () => ({
      get videoWidth() { return video.videoWidth; }, get videoHeight() { return video.videoHeight; }, get readyState() { return video.readyState; },
      play: () => { video.played++; return Promise.resolve(); },
      dispose: () => { video.disposed++; },
    }) satisfies VideoLike,
    createSegmenter: over.segmenter ?? (() => Promise.resolve({
      segment: (img: unknown) => { segCalls.push(img); const m: MaskData = { data: new Float32Array(4).fill(1), width: 2, height: 2 }; return m; },
      close: () => { segClosed.n++; },
    })),
  };
  const fb = new SafariFallback(deps, { modelUrl: '/vbg/m.tflite', wasmBase: '/vbg/wasm', fps: 15, maxHeight: 480, blurPx: 12, onError: (c) => errors.push(c) });
  const raw = new FakeTrack('video', 'cam');
  return { fb, timers, canvases, out, video, segCalls, segClosed, errors, raw, visible };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** Start and run the first tick (the promise resolves with the first processed frame). */
async function go(s: ReturnType<typeof setup>, mode: 'blur' | 'image' = 'blur', image: { bitmap: unknown; width: number; height: number } | null = null): Promise<MediaStreamTrack> {
  const p = s.fb.start(s.raw.asTrack(), mode, image);
  await flush();
  s.timers.advance(0);
  return p;
}

describe('SafariFallback', () => {
  it('starts: <= 480p canvas, CPU segmenter, setTimeout loop at 15 fps; resolves with the captured track only after a processed frame', async () => {
    const s = setup();
    const started = s.fb.start(s.raw.asTrack(), 'blur', null);
    await flush();
    let resolved = false;
    void started.then(() => { resolved = true; });
    await flush();
    expect(resolved).toBe(false); // not before a processed frame exists
    expect(s.canvases[0]).toMatchObject({ width: 854, height: 480 });
    expect(s.video.played).toBe(1);
    s.timers.advance(0);
    const track = await started;
    expect(track).toBe(s.out.asTrack());
    expect(s.segCalls).toHaveLength(1);
    expect(s.canvases[0]?.puts).toBe(1);
    expect(s.timers.pendingCount).toBe(1); // next tick is scheduled only after this one finished
    s.timers.advance(70);
    expect(s.segCalls.length).toBeGreaterThanOrEqual(2);
    s.fb.stop();
  });

  it('image mode composites the cover-cropped image', async () => {
    const s = setup();
    await go(s, 'image', { bitmap: { tag: 'bg', fill: 10 }, width: 100, height: 50 });
    expect(s.canvases[0]?.puts).toBe(1);
    s.fb.stop();
  });

  it('waits for a first video frame without segmenting', async () => {
    const s = setup({ ready: false });
    const started = s.fb.start(s.raw.asTrack(), 'blur', null);
    await flush();
    s.timers.advance(100);
    expect(s.segCalls).toHaveLength(0);
    expect(s.timers.pendingCount).toBe(1);
    s.video.readyState = 4;
    s.timers.advance(100);
    await started;
    expect(s.segCalls.length).toBeGreaterThan(0);
    s.fb.stop();
  });

  it('stop releases timer, track, video, segmenter and canvases; idempotent', async () => {
    const s = setup();
    await go(s);
    s.fb.stop();
    expect(s.timers.pendingCount).toBe(0);
    expect(s.out.readyState).toBe('ended');
    expect(s.video.disposed).toBe(1);
    expect(s.segClosed.n).toBe(1);
    expect(s.canvases.every((c) => c.width === 0)).toBe(true);
    s.fb.stop();
    expect(s.segClosed.n).toBe(1);
    expect(s.errors).toEqual([]);
  });

  it('a stop before the first frame rejects the pending start', async () => {
    const s = setup({ ready: false });
    const started = s.fb.start(s.raw.asTrack(), 'blur', null);
    await flush();
    s.fb.stop();
    await expect(started).rejects.toThrow();
    expect(s.timers.pendingCount).toBe(0);
  });

  it('a failing segmenter at runtime reports once and stops the loop', async () => {
    let n = 0;
    const s = setup({ segmenter: () => Promise.resolve({ segment: () => { if (++n > 1) throw new Error('wasm abort'); return { data: new Float32Array(4), width: 2, height: 2 }; }, close: () => undefined }) });
    const started = s.fb.start(s.raw.asTrack(), 'blur', null);
    await flush();
    s.timers.advance(0);
    await started;
    s.timers.advance(100);
    expect(s.errors).toEqual(['frame']);
    expect(s.timers.pendingCount).toBe(0);
    expect(s.out.readyState).toBe('ended');
  });

  it('start rejects and releases everything when the model does not load, or captureStream is missing', async () => {
    const s = setup({ segmenter: () => Promise.reject(new Error('404')) });
    await expect(s.fb.start(s.raw.asTrack(), 'blur', null)).rejects.toThrow();
    expect(s.timers.pendingCount).toBe(0);

    const s2 = setup({ capture: false });
    await expect(s2.fb.start(s2.raw.asTrack(), 'blur', null)).rejects.toThrow(/captureStream/);
    expect(s2.video.disposed).toBe(1);
    expect(s2.segClosed.n).toBe(1);
    expect(s2.canvases.every((c) => c.width === 0)).toBe(true);
  });

  it('a start superseded while the model loads closes the late segmenter', async () => {
    let resolve: (s: Segmenter) => void = () => undefined;
    const closed = { n: 0 };
    const s = setup({ segmenter: () => new Promise((r) => { resolve = r; }) });
    const started = s.fb.start(s.raw.asTrack(), 'blur', null);
    s.fb.stop();
    resolve({ segment: () => null, close: () => { closed.n++; } });
    await expect(started).rejects.toThrow();
    await flush();
    expect(closed.n).toBe(1);
    expect(s.timers.pendingCount).toBe(0);
  });

  it('resumes the loop at once when the page becomes visible, and removes the listener on stop', async () => {
    const s = setup();
    await go(s);
    expect(s.visible.listeners.size).toBe(1);
    const before = s.segCalls.length;
    expect(s.timers.pendingCount).toBe(1); // the (throttled) timer of a hidden tab, not fired yet
    for (const l of [...s.visible.listeners]) l();
    expect(s.segCalls.length).toBe(before + 1);
    expect(s.timers.pendingCount).toBe(1); // the loop continues with a fresh timer, never two
    s.fb.stop();
    expect(s.visible.listeners.size).toBe(0);
    expect(s.timers.pendingCount).toBe(0);
  });
});
