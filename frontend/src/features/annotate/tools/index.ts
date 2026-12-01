import type { Pt } from '../../../app/services';
import { eraserGesture } from './eraser';
import { laserGesture } from './laser';
import { penGesture } from './pen';
import { selectGesture } from './select';
import { shapeGesture } from './shapes';
import { textGesture } from './textTool';
import { TWO_POINT_TOOLS, type Gesture, type GestureContext, type ToolId, type TwoPointTool } from './types';

export * from './types';
export { PALETTE, DEFAULT_COLOR } from './palette';

const isTwoPoint = (t: ToolId): t is TwoPointTool => (TWO_POINT_TOOLS as readonly string[]).includes(t);

/** The gesture of `tool` that starts at `p`, or `null` when nothing starts (not allowed to draw). */
export function startGesture(tool: ToolId, ctx: GestureContext, p: Pt): Gesture | null {
  switch (tool) {
    case 'pencil':
    case 'highlighter':
    case 'vanishing':
      return penGesture(ctx, tool, p);
    case 'laser':
      return laserGesture(ctx, p);
    case 'select':
      return selectGesture(ctx, p);
    case 'eraser':
      return eraserGesture(ctx, p);
    case 'text':
      return textGesture(ctx, p);
    default:
      return isTwoPoint(tool) ? shapeGesture(ctx, tool, p) : null;
  }
}
