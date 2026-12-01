/**
 * Reduces the points of a hand-drawn stroke before it is stored (P5-T08). The hub keeps at most 256 KiB of annotations per room
 * (about 25 bytes a point with four decimals), so a pencil shape of 2048 raw pointer samples would use a tenth of the room by
 * itself. Ramer-Douglas-Peucker removes the points that lie on the line between their neighbours within a tolerance that is far below
 * what is visible (0.05 % of the picture); if the stroke is still above `target` the tolerance grows until it fits.
 */
import { quantize, type Pt } from './coords';

/** What a stored pencil or highlighter shape is reduced to, at most. */
export const SHAPE_POINTS_TARGET = 400;
/** Starting tolerance, in normalised units. */
export const SIMPLIFY_EPSILON = 0.0005;
/** Raw samples beyond this are thinned by a stride first: the worst case of the simplification is quadratic. */
export const RAW_POINTS_MAX = 2048;

function distanceToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Ramer-Douglas-Peucker without recursion (a 10 000-point stroke must not overflow the stack). The ends are always kept. */
export function simplifyPoints(points: readonly Pt[], epsilon: number): Pt[] {
  if (points.length <= 2) return points.map((p) => ({ x: p.x, y: p.y }));
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = true;
  keep[points.length - 1] = true;
  const stack: [number, number][] = [[0, points.length - 1]];
  for (let range = stack.pop(); range !== undefined; range = stack.pop()) {
    const [from, to] = range;
    const a = points[from];
    const b = points[to];
    if (a === undefined || b === undefined) continue;
    let worst = -1;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const p = points[i];
      if (p === undefined) continue;
      const d = distanceToSegment(p, a, b);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > epsilon && at > 0) {
      keep[at] = true;
      stack.push([from, at], [at, to]);
    }
  }
  return points.filter((_, i) => keep[i] === true).map((p) => ({ x: p.x, y: p.y }));
}

/**
 * The points of a stored pencil/highlighter shape: simplified (tolerance doubled until at most `target`), quantised to four
 * decimals, consecutive duplicates removed, and never fewer than two points (a dot is two equal points).
 */
export function shapePointsOf(raw: readonly Pt[], target = SHAPE_POINTS_TARGET): Pt[] {
  const stride = Math.ceil(raw.length / RAW_POINTS_MAX);
  const last = raw[raw.length - 1];
  const thinned = stride > 1 ? raw.filter((_, i) => i % stride === 0).concat(last === undefined ? [] : [last]) : raw;
  let pts = thinned.map((p) => ({ x: quantize(p.x), y: quantize(p.y) }));
  for (let eps = SIMPLIFY_EPSILON; ; eps *= 2) {
    const next = simplifyPoints(pts, eps);
    if (next.length <= target || eps > 1) {
      pts = next.length <= target ? next : next.slice(0, target);
      break;
    }
  }
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last === undefined || last.x !== p.x || last.y !== p.y) out.push(p);
  }
  const first = out[0] ?? { x: 0, y: 0 };
  return out.length >= 2 ? out : [first, { x: first.x, y: first.y }];
}
