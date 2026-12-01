/** Laser pointer: a dot that follows the pointer and fades after a second; never stored. */
import type { Pt } from '../../../app/services';
import { NO_PREVIEW, type Gesture, type GestureContext } from './types';

export function laserGesture(ctx: GestureContext, start: Pt): Gesture {
  ctx.api.laser(ctx.owner, start);
  return {
    move: (p) => {
      ctx.api.laser(ctx.owner, p);
    },
    end: (p) => {
      ctx.api.laserEnd(ctx.owner, p);
      return Promise.resolve();
    },
    cancel: () => {
      ctx.api.laserEnd(ctx.owner, start);
    },
    preview: () => NO_PREVIEW,
  };
}
