/** Which annotation is under a point: the topmost one in paint order, shapes and texts together. */
import type { Pt, StoredItem } from '../../../app/services';
import { hitShape, topmost } from './geometry';
import { hitText, layoutText } from './textLayout';
import type { GestureContext } from './types';

/** Pixels around a text box that still count as a hit. */
export const TEXT_SLOP_PX = 4;

export function annotationAt(ctx: GestureContext, p: Pt, accept: (item: StoredItem) => boolean = () => true): StoredItem | undefined {
  const view = ctx.view();
  const rect = ctx.rect();
  const all: StoredItem[] = [...view.shapes, ...view.texts].sort((a, b) => a.seq - b.seq);
  return topmost(all, (item) => {
    if (!accept(item)) return false;
    if (item.kind === 'shape') return hitShape(item, p, rect);
    const px = { x: rect.x + p.x * rect.width, y: rect.y + p.y * rect.height };
    return hitText(layoutText(item.body, rect, ctx.measure), px, TEXT_SLOP_PX);
  });
}
