import { STROKE_WIDTHS, VANISH_MS } from '../constants';
import { BaseTool, type ToolContext } from './types';

/**
 * Vanishing pen: a stroke that fades after `VANISH_MS`. What travels: NOTHING about the stroke. It is a local drawing aid
 * (laser-pointer style for the person presenting): it is not registered with the bridge, so no `wb.object.upsert` is
 * sent, it is not part of the model, of the snapshot or of the personal history, and it is removed from the canvas locally
 * when its time is up. The other participants see the local pointer position as for any tool (`wb.pointer`, when participant
 * pointers are on), never the trail. The timers belong to the controller, which drops them when the board is disposed.
 */
export class VanishingTool extends BaseTool {
  readonly id = 'vanishing';
  readonly interaction = 'draw';

  protected onActivate(ctx: ToolContext): void {
    const { canvas, fabric } = ctx;
    canvas.isDrawingMode = true;
    canvas.freeDrawingBrush = new fabric.PencilBrush(canvas);
    canvas.defaultCursor = 'crosshair';
    this.styleChanged();
    this.listen('path:created', ({ path }) => {
      path.set({ selectable: false, evented: false });
      ctx.after(VANISH_MS, () => {
        canvas.remove(path);
        canvas.requestRenderAll();
      });
    });
  }

  override styleChanged(): void {
    const ctx = this.ctx;
    const brush = ctx?.canvas.freeDrawingBrush;
    if (!ctx || !brush) return;
    const style = ctx.style();
    brush.color = style.stroke;
    brush.width = STROKE_WIDTHS[style.size] ?? 5;
    brush.decimate = 1.5;
  }
}
