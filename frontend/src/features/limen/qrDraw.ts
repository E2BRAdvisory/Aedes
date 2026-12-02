import type { QrMatrix } from './qrMatrix';

/** Quiet zone around the symbol, in modules (the standard asks for 4). */
export const QR_QUIET = 4;

export type Rgb = readonly [number, number, number];

export interface QrColors {
  /** Colour of the modules (the darker of the two). */
  dark: Rgb;
  light: Rgb;
}

/** Last resort when the theme tokens cannot be read (no layout engine, an unusual token form): a scanner needs dark modules on a light ground. */
export const QR_FALLBACK_COLORS: QrColors = { dark: [0, 0, 0], light: [255, 255, 255] };

/** The theme tokens are written as 6 or 3 digit hex; anything else is not understood (and the fallback applies). */
function parseHex(raw: string): Rgb | null {
  const v = raw.trim();
  const long = /^#([0-9a-f]{6})$/i.exec(v)?.[1];
  const short = /^#([0-9a-f]{3})$/i.exec(v)?.[1];
  const h = long ?? (short === undefined ? undefined : Array.from(short, (d) => d + d).join(''));
  return h === undefined ? null : [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

const luminance = ([r, g, b]: Rgb): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * The two ground colours of the code, from the theme tokens (`--bg-canvas` and `--text-primary` of the element). Whatever the theme, the
 * darker one draws the modules and the lighter one the ground, so the polarity a scanner expects never flips. Tokens too close in
 * luminance would give a code that is hard to scan: the fallback applies.
 */
export function qrColors(el: Element | null): QrColors {
  if (el === null || typeof getComputedStyle !== 'function') return QR_FALLBACK_COLORS;
  const style = getComputedStyle(el);
  const a = parseHex(style.getPropertyValue('--bg-canvas'));
  const b = parseHex(style.getPropertyValue('--text-primary'));
  if (a === null || b === null || Math.abs(luminance(a) - luminance(b)) < 96) return QR_FALLBACK_COLORS;
  return luminance(a) <= luminance(b) ? { dark: a, light: b } : { dark: b, light: a };
}

/** RGBA pixels of the symbol with its quiet zone, `scale` pixels per module. */
export function qrToRgba(matrix: QrMatrix, scale: number, colors: QrColors): { width: number; data: Uint8ClampedArray } {
  const n = matrix.length;
  const side = (n + 2 * QR_QUIET) * scale;
  const data = new Uint8ClampedArray(side * side * 4);
  for (let y = 0; y < side; y++) {
    const row = matrix[Math.floor(y / scale) - QR_QUIET];
    for (let x = 0; x < side; x++) {
      const px = row?.[Math.floor(x / scale) - QR_QUIET] === true ? colors.dark : colors.light;
      const i = (y * side + x) * 4;
      data[i] = px[0];
      data[i + 1] = px[1];
      data[i + 2] = px[2];
      data[i + 3] = 255;
    }
  }
  return { width: side, data };
}
/** Whole pixels per module so the edges stay sharp; at least 3 so a phone camera can resolve them. */
export function qrScale(modules: number, targetPx: number): number {
  return Math.max(3, Math.floor(targetPx / (modules + 2 * QR_QUIET)));
}

/** Draws the symbol on `canvas` (its size is set here). Returns false when there is no 2d context. */
export function drawQr(canvas: HTMLCanvasElement, matrix: QrMatrix, colors: QrColors, targetPx = 320): boolean {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return false;
  const { width, data } = qrToRgba(matrix, qrScale(matrix.length, targetPx), colors);
  canvas.width = width;
  canvas.height = width;
  const image = ctx.createImageData(width, width);
  image.data.set(data);
  ctx.putImageData(image, 0, 0);
  return true;
}
