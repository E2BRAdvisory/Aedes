import { describe, expect, it } from 'vitest';

import { boxBlurRGBA, CanvasCompositor, compositePixels, coverRect, fitSize, maskToAlpha, refineConfidence, type CanvasLike, type Ctx2D } from './compositor';

describe('geometry', () => {
  it('fitSize caps the height, keeps the aspect ratio, even sizes', () => {
    expect(fitSize(1920, 1080, 720)).toEqual({ width: 1280, height: 720 });
    expect(fitSize(1920, 1080, 480)).toEqual({ width: 854, height: 480 });
    expect(fitSize(640, 360, 720)).toEqual({ width: 640, height: 360 });
    expect(fitSize(0, 0, 720)).toEqual({ width: 2, height: 2 });
    expect(fitSize(4000, 100, 720).width).toBeLessThanOrEqual(1280);
  });
  it('coverRect crops the longer side', () => {
    expect(coverRect(200, 100, 100, 100)).toEqual({ sx: 50, sy: 0, sw: 100, sh: 100 });
    expect(coverRect(100, 200, 100, 100)).toEqual({ sx: 0, sy: 50, sw: 100, sh: 100 });
    expect(coverRect(0, 0, 10, 10).sw).toBe(1);
  });
});

describe('mask', () => {
  it('refineConfidence is a soft threshold', () => {
    expect(refineConfidence(0.2)).toBe(0);
    expect(refineConfidence(0.9)).toBe(1);
    expect(refineConfidence(0.5)).toBeCloseTo(0.5, 5);
    expect(refineConfidence(Number.NaN)).toBe(0);
  });
  it('maskToAlpha writes alpha only and never overruns the buffer', () => {
    const out = new Uint8ClampedArray(4 * 4).fill(7);
    maskToAlpha({ data: new Float32Array([0, 1, 1, 0, 1, 1]), width: 3, height: 2 }, out);
    expect(Array.from(out.slice(0, 8))).toEqual([0, 0, 0, 0, 0, 0, 0, 255]);
    expect(out.length).toBe(16);
  });
});

describe('pixel path', () => {
  it('boxBlurRGBA spreads a bright pixel and keeps a flat area flat', () => {
    const w = 9;
    const h = 1;
    const px = new Uint8ClampedArray(w * 4);
    px[4 * 4] = 255;
    boxBlurRGBA(px, w, h, 1, 1);
    expect(px[3 * 4]).toBeGreaterThan(0);
    expect(px[5 * 4]).toBeGreaterThan(0);
    expect(px[4 * 4]).toBeLessThan(255);
    const flat = new Uint8ClampedArray(16).fill(100);
    boxBlurRGBA(flat, 2, 2, 2, 2);
    expect(Array.from(flat)).toEqual(new Array<number>(16).fill(100));
  });

  it('compositePixels keeps the person and replaces the background', () => {
    const frame = new Uint8ClampedArray([200, 0, 0, 255, 200, 0, 0, 255]);
    const bg = new Uint8ClampedArray([0, 0, 100, 255, 0, 0, 100, 255]);
    const out = new Uint8ClampedArray(8);
    compositePixels(frame, bg, { data: new Float32Array([1, 0]), width: 2, height: 1 }, 2, 1, out);
    expect(Array.from(out)).toEqual([200, 0, 0, 255, 0, 0, 100, 255]);
  });
});

class FakeCtx implements Ctx2D {
  globalCompositeOperation = 'source-over';
  imageSmoothingEnabled = false;
  filter: string | undefined;
  readonly ops: string[] = [];
  constructor(filter: boolean) {
    if (filter) this.filter = 'none';
  }
  clearRect(): void { this.ops.push('clear'); }
  drawImage(image: unknown, ...args: number[]): void {
    this.ops.push(`draw:${(image as { tag?: string }).tag ?? '?'}:${this.globalCompositeOperation}:${this.filter ?? '-'}:${String(args.length)}`);
  }
  putImageData(): void { this.ops.push('put'); }
}
class FakeCanvas implements CanvasLike {
  readonly ctx: FakeCtx;
  constructor(public width: number, public height: number, readonly tag: string, filter: boolean) {
    this.ctx = new FakeCtx(filter);
  }
  getContext(): Ctx2D { return this.ctx; }
}

function make(filter: boolean) {
  const canvases: FakeCanvas[] = [];
  const c = new CanvasCompositor(
    (w, h) => {
      const cv = new FakeCanvas(w, h, ['out', 'person', 'small', 'mask'][canvases.length] ?? 'extra', filter);
      canvases.push(cv);
      return cv;
    },
    (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
  );
  return { c, canvases };
}

describe('CanvasCompositor', () => {
  const mask = { data: new Float32Array(16).fill(1), width: 4, height: 4 };

  it('blur: filter on the background, person cut out with destination-in, person drawn last', () => {
    const { c, canvases } = make(true);
    c.resize(64, 36);
    const out = c.render({ tag: 'frame' }, mask, { kind: 'blur', px: 12 });
    expect(out).toBe(canvases[0]);
    expect(canvases[1]?.ctx.ops).toContain('draw:mask:destination-in:none:4');
    const outOps = canvases[0]?.ctx.ops ?? [];
    expect(outOps).toContain('draw:frame:source-over:blur(12px):4');
    expect(outOps.at(-1)).toBe('draw:person:source-over:none:4');
    expect(canvases[0]?.ctx.filter).toBe('none');
  });

  it('blur without canvas filter falls back to a down/up-scale', () => {
    const { c, canvases } = make(false);
    c.resize(64, 36);
    c.render({ tag: 'frame' }, mask, { kind: 'blur', px: 12 });
    expect(canvases[2]?.ctx.ops.some((o) => o.startsWith('draw:frame'))).toBe(true);
  });

  it('image: cover crop of the bitmap', () => {
    const { c, canvases } = make(true);
    c.resize(64, 36);
    c.render({ tag: 'frame' }, mask, { kind: 'image', bitmap: { tag: 'bg' }, width: 200, height: 100 });
    expect(canvases[0]?.ctx.ops.some((o) => o.startsWith('draw:bg:') && o.endsWith(':8'))).toBe(true);
  });

  it('render before resize throws; dispose releases every canvas', () => {
    const { c, canvases } = make(true);
    expect(() => c.render({}, mask, { kind: 'blur', px: 1 })).toThrow();
    c.resize(64, 36);
    c.render({ tag: 'frame' }, mask, { kind: 'blur', px: 12 });
    c.dispose();
    expect(canvases.every((cv) => cv.width === 0 && cv.height === 0)).toBe(true);
    expect(c.canvas).toBeNull();
  });
});
