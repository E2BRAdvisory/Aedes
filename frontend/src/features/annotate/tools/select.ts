/** Select and move: a press on an annotation of yours (or any, for the owner of the screen) selects it, a drag moves it, one request on release. */
import type { Pt, ShapeItem, TextItem } from '../../../app/services';
import { clampDelta, translate } from './geometry';
import { annotationAt } from './hit';
import { NO_PREVIEW, type Gesture, type GestureContext, type Preview } from './types';

/** A move shorter than this (normalised) is a click: it only selects. */
export const MIN_MOVE = 0.002;

export function selectGesture(ctx: GestureContext, start: Pt): Gesture {
  const item = annotationAt(ctx, start, (i) => ctx.api.canEdit(ctx.owner, i.id));
  ctx.select(item?.id ?? null);
  if (item === undefined) {
    return { move: () => undefined, end: () => Promise.resolve(), cancel: () => undefined, preview: () => NO_PREVIEW };
  }
  const points: readonly Pt[] = item.kind === 'shape' ? item.points : [{ x: item.body.x, y: item.body.y }];
  let delta: Pt = { x: 0, y: 0 };
  const aim = (p: Pt): Pt => clampDelta(points, p.x - start.x, p.y - start.y);
  return {
    move: (p) => {
      delta = aim(p);
    },
    end: async (p) => {
      delta = aim(p);
      if (Math.hypot(delta.x, delta.y) < MIN_MOVE) return;
      const r = item.kind === 'shape' ? await ctx.api.moveShape(ctx.owner, item.id, translate(points, delta.x, delta.y)) : await ctx.api.moveText(ctx.owner, item.id, { x: (points[0]?.x ?? 0) + delta.x, y: (points[0]?.y ?? 0) + delta.y });
      if (!r.ok) ctx.failed(r.code);
    },
    cancel: () => {
      delta = { x: 0, y: 0 };
    },
    preview: (): Preview => {
      if (delta.x === 0 && delta.y === 0) return NO_PREVIEW;
      const hidden = new Set([item.id]);
      if (item.kind === 'shape') {
        const ghost: ShapeItem = { ...item, points: translate(item.points, delta.x, delta.y) };
        return { shapes: [ghost], texts: [], hidden };
      }
      const ghost: TextItem = { ...item, body: { ...item.body, x: item.body.x + delta.x, y: item.body.y + delta.y } };
      return { shapes: [], texts: [ghost], hidden };
    },
  };
}
