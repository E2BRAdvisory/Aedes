/**
 * Coordinates of the annotations (02 section 5.11): every point is normalised (0..1) over the CONTENT rectangle of the shared
 * screen, i.e. the part of the element that the video really covers (the letterboxed picture), never over the element.
 * A window resize, a change of the tile layout or a change of the resolution of the stream (the sharer resizes the shared
 * window) moves and rescales the content rectangle; a normalised point keeps pointing at the same pixel of the picture.
 *
 * Plain functions on plain numbers: no DOM, no clock.
 */

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Pt {
  readonly x: number;
  readonly y: number;
}

/** `object-fit` of the element that shows the screen. `contain` letterboxes; `cover` fills the element and crops the picture. */
export type Fit = 'contain' | 'cover';

const positive = (n: number): boolean => Number.isFinite(n) && n > 0;

/**
 * Where the picture of `intrinsic` size is drawn inside a `container` box (`object-position: center`, the default of a
 * `<video>`). The rectangle is in the coordinates of the container; with `cover` it is larger than the container and its
 * origin is negative. `null` while a size is unknown (no `loadedmetadata` yet, a zero-sized tile).
 */
export function contentRect(container: Size, intrinsic: Size, fit: Fit = 'contain'): Rect | null {
  if (!positive(container.width) || !positive(container.height) || !positive(intrinsic.width) || !positive(intrinsic.height)) return null;
  const scale =
    fit === 'cover'
      ? Math.max(container.width / intrinsic.width, container.height / intrinsic.height)
      : Math.min(container.width / intrinsic.width, container.height / intrinsic.height);
  const width = intrinsic.width * scale;
  const height = intrinsic.height * scale;
  return { x: (container.width - width) / 2, y: (container.height - height) / 2, width, height };
}

/** A point of the container (pixels) as a point of the content (0..1 inside the picture); not clamped. */
export function normalize(p: Pt, rect: Rect): Pt {
  return { x: (p.x - rect.x) / rect.width, y: (p.y - rect.y) / rect.height };
}

/** A point of the content (0..1) as a point of the container (pixels). */
export function denormalize(p: Pt, rect: Rect): Pt {
  return { x: rect.x + p.x * rect.width, y: rect.y + p.y * rect.height };
}

export const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** `normalize` clamped to the picture: a pointer outside the letterbox bars still draws on the nearest edge. */
export function normalizeClamped(p: Pt, rect: Rect): Pt {
  const n = normalize(p, rect);
  return { x: clamp01(n.x), y: clamp01(n.y) };
}

/** Is the point of the container on the picture (and not on a letterbox bar)? */
export function insideContent(p: Pt, rect: Rect): boolean {
  return p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height;
}

/** Coordinates leave the client with four decimals: 0.01 px on an 8K picture, and a third of the bytes of a raw double. */
export const COORD_DECIMALS = 4;

export function quantize(n: number): number {
  const f = 10 ** COORD_DECIMALS;
  return Math.round(clamp01(n) * f) / f;
}
