/** Eraser: removes the annotations of the user that the pointer passes over (somebody else's are not erasable with it). */
import type { Pt } from '../../../app/services';
import { annotationAt } from './hit';
import { NO_PREVIEW, type Gesture, type GestureContext } from './types';

export function eraserGesture(ctx: GestureContext, start: Pt): Gesture {
  const done = new Set<string>();
  const pending: Promise<void>[] = [];
  const self = ctx.api.selfId();
  const erase = (p: Pt): void => {
    const item = annotationAt(ctx, p, (i) => i.drawer === self && !done.has(i.id) && ctx.api.canEdit(ctx.owner, i.id));
    if (item === undefined) return;
    done.add(item.id);
    const run = item.kind === 'shape' ? ctx.api.deleteShape(ctx.owner, item.id) : ctx.api.deleteText(ctx.owner, item.id);
    pending.push(
      run.then((r) => {
        if (!r.ok) ctx.failed(r.code);
      }),
    );
  };
  erase(start);
  return {
    move: erase,
    end: async (p) => {
      erase(p);
      await Promise.all(pending);
    },
    cancel: () => undefined,
    preview: () => NO_PREVIEW,
  };
}
