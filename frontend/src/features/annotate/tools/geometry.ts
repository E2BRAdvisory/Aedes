/**
 * Geometry of the stored shapes: the outline of each tool, hit tests (eraser, select) and moves. Everything is in normalised points
 * except where a pixel tolerance is asked for (then a content `Rect` in pixels is given).
 *
 *  - pencil / highlighter: the polyline through the points;
 *  - circle: the ellipse inscribed in the box of the two points; rectangle: the box; diamond: the quadrilateral through the middles of
 *    the sides of the box; arrow: the segment from the first point (tail) to the second (head), the head is drawn by the renderer.
 */
import type { Pt, Rect, ShapeItem } from '../../../app/services';

export interface Outline {
  readonly points: readonly Pt[];
  readonly closed: boolean;
}

const ELLIPSE_STEPS = 48;

export const boxOf = (a: Pt, b: Pt): { x0: number; y0: number; x1: number; y1: number } => ({
  x0: Math.min(a.x, b.x),
  y0: Math.min(a.y, b.y),
  x1: Math.max(a.x, b.x),
  y1: Math.max(a.y, b.y),
});

/** The outline of a shape, in normalised points. */
export function outlineOf(shape: Pick<ShapeItem, 'tool' | 'points'>): Outline {
  const [a, b] = [shape.points[0], shape.points[shape.points.length - 1]];
  if (a === undefined || b === undefined) return { points: [], closed: false };
  switch (shape.tool) {
    case 'circle': {
      const { x0, y0, x1, y1 } = boxOf(a, b);
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      const rx = (x1 - x0) / 2;
      const ry = (y1 - y0) / 2;
      return { points: Array.from({ length: ELLIPSE_STEPS }, (_, i) => ({ x: cx + rx * Math.cos((i / ELLIPSE_STEPS) * 2 * Math.PI), y: cy + ry * Math.sin((i / ELLIPSE_STEPS) * 2 * Math.PI) })), closed: true };
    }
    case 'rectangle': {
      const { x0, y0, x1, y1 } = boxOf(a, b);
      return { points: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }], closed: true };
    }
    case 'diamond': {
      const { x0, y0, x1, y1 } = boxOf(a, b);
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      return { points: [{ x: cx, y: y0 }, { x: x1, y: cy }, { x: cx, y: y1 }, { x: x0, y: cy }], closed: true };
    }
    case 'arrow':
      return { points: [a, b], closed: false };
    case 'pencil':
    case 'highlighter':
      return { points: shape.points, closed: false };
  }
}

/** Distance from `p` to the segment `a`-`b`, in the units of the points. */
export function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const toPx = (p: Pt, r: Rect): Pt => ({ x: p.x * r.width, y: p.y * r.height });

/** Smallest distance, in pixels, from the normalised point `p` to the outline of `shape` drawn in `rect` (the size of the content). */
export function distanceToShapePx(shape: Pick<ShapeItem, 'tool' | 'points'>, p: Pt, rect: Rect): number {
  const o = outlineOf(shape);
  const pp = toPx(p, rect);
  const pts = o.points.map((q) => toPx(q, rect));
  if (pts.length === 0) return Number.POSITIVE_INFINITY;
  if (pts.length === 1) return Math.hypot(pp.x - (pts[0]?.x ?? 0), pp.y - (pts[0]?.y ?? 0));
  let best = Number.POSITIVE_INFINITY;
  const n = o.closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a !== undefined && b !== undefined) best = Math.min(best, distanceToSegment(pp, a, b));
  }
  return best;
}

/** Pixels around a stroke that still count as a hit, before the half width of the stroke itself. */
export const HIT_SLOP_PX = 8;

/** Is the shape under the point (a pixel slop plus half of the drawn width)? */
export function hitShape(shape: ShapeItem, p: Pt, rect: Rect): boolean {
  const half = (shape.width * rect.width) / 2;
  return distanceToShapePx(shape, p, rect) <= HIT_SLOP_PX + half;
}

/** The topmost item of `items` (paint order, last = top) under the point. */
export function topmost<T>(items: readonly T[], hit: (item: T) => boolean): T | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it !== undefined && hit(it)) return it;
  }
  return undefined;
}

/** `dx`/`dy` limited so that every point stays inside the unit square (an annotation never leaves the picture). */
export function clampDelta(points: readonly Pt[], dx: number, dy: number): Pt {
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  return { x: Math.min(1 - maxX, Math.max(-minX, dx)), y: Math.min(1 - maxY, Math.max(-minY, dy)) };
}

export const translate = (points: readonly Pt[], dx: number, dy: number): Pt[] => points.map((p) => ({ x: p.x + dx, y: p.y + dy }));
