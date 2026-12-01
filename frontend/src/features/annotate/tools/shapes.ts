/** Circle, rectangle, diamond, arrow: dragged from a corner (arrow: from the tail) to the opposite one, stored as two points. */
import type { Pt, ShapeItem } from '../../../app/services';
import { NO_PREVIEW, type Gesture, type GestureContext, type Preview, type TwoPointTool } from './types';

/** A drag shorter than this (normalised) is a click, not a shape. */
export const MIN_SHAPE_SIZE = 0.004;

export function shapeGesture(ctx: GestureContext, tool: TwoPointTool, start: Pt): Gesture {
  let cur = start;
  const ghost = (): ShapeItem => ({
    kind: 'shape',
    id: '\u0000preview',
    owner: ctx.owner,
    drawer: ctx.api.selfId() ?? '',
    tool,
    color: ctx.brush.color,
    width: ctx.brush.width,
    points: [start, cur],
    seq: Number.MAX_SAFE_INTEGER,
  });
  return {
    move: (p) => {
      cur = p;
    },
    end: async (p) => {
      cur = p;
      if (Math.hypot(cur.x - start.x, cur.y - start.y) < MIN_SHAPE_SIZE) return;
      const r = await ctx.api.createShape(ctx.owner, { tool, color: ctx.brush.color, width: ctx.brush.width, points: [start, cur] });
      if (!r.ok) ctx.failed(r.code);
    },
    cancel: () => {
      cur = start;
    },
    preview: (): Preview => (Math.hypot(cur.x - start.x, cur.y - start.y) < 1e-9 ? NO_PREVIEW : { shapes: [ghost()], texts: [], hidden: new Set() }),
  };
}
