/** Pencil, highlighter and vanishing ink: a stroke streamed live and, for the first two, stored as one shape when the pointer is released. */
import type { Pt } from '../../../app/services';
import { HIGHLIGHTER_FACTOR } from './palette';
import { NO_PREVIEW, type Gesture, type GestureContext } from './types';

export type PenTool = 'pencil' | 'highlighter' | 'vanishing';

/** The wire limit of a width (02 section 5.11). */
const WIDTH_MAX = 0.05;

export function penWidth(tool: PenTool, base: number): number {
  return tool === 'highlighter' ? Math.min(WIDTH_MAX, base * HIGHLIGHTER_FACTOR) : base;
}

/** `null` when the user may not draw on this screen (nothing was started, nothing is shown). */
export function penGesture(ctx: GestureContext, tool: PenTool, start: Pt): Gesture | null {
  const stream = ctx.api.beginStroke(ctx.owner, { tool, color: ctx.brush.color, width: penWidth(tool, ctx.brush.width) });
  if (stream === null) return null;
  stream.add(start);
  return {
    move: (p) => {
      stream.add(p);
    },
    end: async (p) => {
      stream.add(p);
      const result = await stream.finish();
      if (result !== null && !result.ok) ctx.failed(result.code);
    },
    cancel: () => {
      stream.cancel();
    },
    preview: () => NO_PREVIEW,
  };
}
