/** Text tool: a click puts the editor where it fell; the text itself is created by the editor (TextTool.tsx). */
import type { Pt } from '../../../app/services';
import { NO_PREVIEW, type Gesture, type GestureContext } from './types';

export function textGesture(ctx: GestureContext, start: Pt): Gesture {
  return {
    move: () => undefined,
    end: () => {
      ctx.openText(start);
      return Promise.resolve();
    },
    cancel: () => undefined,
    preview: () => NO_PREVIEW,
  };
}
