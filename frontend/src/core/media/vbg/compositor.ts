/**
 * Compositing of the segmented person over a blurred or replaced background.
 *
 *  - pure pixel helpers (`maskToAlpha`, `boxBlurRGBA`, `compositePixels`, geometry) used by the Safari fallback and by tests;
 *  - `CanvasCompositor`: the GPU-friendly path for the worker (2D canvas operations only: no per-pixel JavaScript).
 *
 * Canvases are reached through the minimal structural interfaces below, so that tests inject deterministic fakes.
 */

/** Person probability (0..1) per pixel of the segmenter output, row-major. */
export interface MaskData {
  data: Float32Array;
  width: number;
  height: number;
}

export interface Ctx2D {
  globalCompositeOperation: string;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality?: string;
  filter?: string | undefined;
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: unknown, ...args: number[]): void;
  putImageData(data: unknown, x: number, y: number): void;
  getImageData?(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
}
export interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: '2d', options?: Record<string, unknown>): Ctx2D | null;
}
export type CanvasFactory = (width: number, height: number) => CanvasLike;

export type Background = { kind: 'blur'; px: number } | { kind: 'image'; bitmap: unknown; width: number; height: number };

// ------------------------------------------------------------------------------------------------ geometry

/** Largest size not above `maxHeight` (and 1280 wide) keeping the aspect ratio; even numbers, at least 2. */
export function fitSize(width: number, height: number, maxHeight: number): { width: number; height: number } {
  if (!(width > 0) || !(height > 0)) return { width: 2, height: 2 };
  const scale = Math.min(1, maxHeight / height, 1280 / width);
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
  return { width: even(width * scale), height: even(height * scale) };
}

/** Source rectangle of an image of `sw`x`sh` that covers `dw`x`dh` (CSS `object-fit: cover`). */
export function coverRect(sw: number, sh: number, dw: number, dh: number): { sx: number; sy: number; sw: number; sh: number } {
  if (!(sw > 0) || !(sh > 0) || !(dw > 0) || !(dh > 0)) return { sx: 0, sy: 0, sw: Math.max(1, sw), sh: Math.max(1, sh) };
  const srcRatio = sw / sh;
  const dstRatio = dw / dh;
  if (srcRatio > dstRatio) {
    const w = sh * dstRatio;
    return { sx: (sw - w) / 2, sy: 0, sw: w, sh };
  }
  const h = sw / dstRatio;
  return { sx: 0, sy: (sh - h) / 2, sw, sh: h };
}

// ------------------------------------------------------------------------------------------------ mask

/** Soft threshold: the model output is noisy around 0.5, a smoothstep keeps edges clean without a hard staircase. */
export function refineConfidence(c: number): number {
  if (!(c > 0)) return 0;
  if (c >= 1) return 1;
  const lo = 0.35;
  const hi = 0.65;
  if (c <= lo) return 0;
  if (c >= hi) return 1;
  const t = (c - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
}

/** Write the mask as the alpha channel of an RGBA buffer (rgb = 0). `out` must hold `width * height * 4` bytes. */
export function maskToAlpha(mask: MaskData, out: Uint8ClampedArray): void {
  const n = Math.min(mask.width * mask.height, mask.data.length, Math.floor(out.length / 4));
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[o] = 0;
    out[o + 1] = 0;
    out[o + 2] = 0;
    out[o + 3] = Math.round(refineConfidence(mask.data[i] ?? 0) * 255);
  }
}

// ------------------------------------------------------------------------------------------------ pixel path

/** In-place separable box blur of an RGBA buffer (`passes` repeated passes approximate a Gaussian). Alpha is blurred too. */
export function boxBlurRGBA(data: Uint8ClampedArray, width: number, height: number, radius: number, passes = 2): void {
  if (radius < 1 || width < 1 || height < 1) return;
  const tmp = new Uint8ClampedArray(data.length);
  for (let p = 0; p < passes; p++) {
    blurAxis(data, tmp, width, height, radius, true);
    blurAxis(tmp, data, width, height, radius, false);
  }
}

function blurAxis(src: Uint8ClampedArray, dst: Uint8ClampedArray, w: number, h: number, r: number, horizontal: boolean): void {
  const lines = horizontal ? h : w;
  const len = horizontal ? w : h;
  const stride = horizontal ? 4 : w * 4;
  const lineStep = horizontal ? w * 4 : 4;
  const window = 2 * r + 1;
  for (let line = 0; line < lines; line++) {
    const base = line * lineStep;
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += src[base + clamp(k, 0, len - 1) * stride + c] ?? 0;
      for (let i = 0; i < len; i++) {
        dst[base + i * stride + c] = Math.round(sum / window);
        sum += (src[base + clamp(i + r + 1, 0, len - 1) * stride + c] ?? 0) - (src[base + clamp(i - r, 0, len - 1) * stride + c] ?? 0);
      }
    }
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * `out = person * a + background * (1 - a)` per pixel; `a` is the refined mask sampled (nearest) at the pixel position.
 * `frame`, `background` and `out` are RGBA buffers of `width`x`height` (`out` may alias `frame`).
 */
export function compositePixels(frame: Uint8ClampedArray, background: Uint8ClampedArray, mask: MaskData, width: number, height: number, out: Uint8ClampedArray): void {
  for (let y = 0; y < height; y++) {
    const my = Math.min(mask.height - 1, Math.floor((y * mask.height) / height));
    for (let x = 0; x < width; x++) {
      const mx = Math.min(mask.width - 1, Math.floor((x * mask.width) / width));
      const a = refineConfidence(mask.data[my * mask.width + mx] ?? 0);
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) out[i + c] = Math.round((frame[i + c] ?? 0) * a + (background[i + c] ?? 0) * (1 - a));
      out[i + 3] = 255;
    }
  }
}

// ------------------------------------------------------------------------------------------------ canvas path

/** Canvas-operation compositor (worker). All canvases are owned here and dropped by `dispose()`. */
export class CanvasCompositor {
  private out: CanvasLike | null = null;
  private person: CanvasLike | null = null;
  private maskCanvas: CanvasLike | null = null;
  private small: CanvasLike | null = null;
  private maskImage: { data: Uint8ClampedArray; width: number; height: number } | null = null;
  private width = 0;
  private height = 0;

  constructor(
    private readonly createCanvas: CanvasFactory,
    private readonly createImageData: (width: number, height: number) => { data: Uint8ClampedArray; width: number; height: number },
  ) {}

  /** The canvas that holds the last composited frame (valid until the next `render` or `dispose`). */
  get canvas(): CanvasLike | null {
    return this.out;
  }

  /** (Re)allocate for an output of `width`x`height`. Cheap when unchanged. */
  resize(width: number, height: number): void {
    if (this.out !== null && this.width === width && this.height === height) return;
    this.width = width;
    this.height = height;
    this.out = this.createCanvas(width, height);
    this.person = this.createCanvas(width, height);
    this.small = this.createCanvas(Math.max(2, Math.round(width / 8)), Math.max(2, Math.round(height / 8)));
    this.maskCanvas = null;
    this.maskImage = null;
  }

  /** Composite `source` (drawn at the output size) with the person `mask` over `background`. Throws when 2D is unavailable. */
  render(source: unknown, mask: MaskData, background: Background): CanvasLike {
    const { out, person, small } = this;
    if (out === null || person === null || small === null) throw new Error('compositor: not sized');
    const outCtx = out.getContext('2d');
    const personCtx = person.getContext('2d');
    const smallCtx = small.getContext('2d');
    if (outCtx === null || personCtx === null || smallCtx === null) throw new Error('compositor: no 2d context');
    const w = this.width;
    const h = this.height;

    // 1. the mask as an alpha-only canvas at the segmenter's resolution
    if (this.maskCanvas === null || this.maskCanvas.width !== mask.width || this.maskCanvas.height !== mask.height) {
      this.maskCanvas = this.createCanvas(mask.width, mask.height);
      this.maskImage = null;
    }
    const maskCtx = this.maskCanvas.getContext('2d');
    if (maskCtx === null) throw new Error('compositor: no 2d context');
    const imageData = (this.maskImage ??= this.createImageData(mask.width, mask.height));
    maskToAlpha(mask, imageData.data);
    maskCtx.putImageData(imageData, 0, 0);

    // 2. person cut-out: frame masked by alpha
    personCtx.globalCompositeOperation = 'source-over';
    personCtx.clearRect(0, 0, w, h);
    personCtx.drawImage(source, 0, 0, w, h);
    personCtx.globalCompositeOperation = 'destination-in';
    personCtx.imageSmoothingEnabled = true;
    personCtx.drawImage(this.maskCanvas, 0, 0, w, h);
    personCtx.globalCompositeOperation = 'source-over';

    // 3. background
    outCtx.globalCompositeOperation = 'source-over';
    outCtx.clearRect(0, 0, w, h);
    if (background.kind === 'blur') {
      if (typeof outCtx.filter === 'string') {
        outCtx.filter = `blur(${String(background.px)}px)`;
        outCtx.drawImage(source, 0, 0, w, h);
        outCtx.filter = 'none';
      } else {
        // no canvas filter: a down/up-scale is a cheap blur that works everywhere
        smallCtx.imageSmoothingEnabled = true;
        smallCtx.drawImage(source, 0, 0, small.width, small.height);
        outCtx.imageSmoothingEnabled = true;
        outCtx.drawImage(small, 0, 0, w, h);
      }
    } else {
      const r = coverRect(background.width, background.height, w, h);
      outCtx.imageSmoothingEnabled = true;
      outCtx.drawImage(background.bitmap, r.sx, r.sy, r.sw, r.sh, 0, 0, w, h);
    }

    // 4. person over background
    outCtx.drawImage(person, 0, 0, w, h);
    return out;
  }

  /** Drop every canvas (a canvas with `width = 0` releases its backing store). */
  dispose(): void {
    for (const c of [this.out, this.person, this.maskCanvas, this.small]) {
      if (c !== null) {
        c.width = 0;
        c.height = 0;
      }
    }
    this.out = this.person = this.maskCanvas = this.small = null;
    this.maskImage = null;
  }
}
