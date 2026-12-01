import { STROKE_WIDTHS } from '../constants';
import { BaseTool, type ToolContext } from './types';

/**
 * Freehand pencil. Fabric draws the stroke and fires `path:created` when the pointer is released; the stroke is then an
 * ordinary object of the board (a `path`), sent like any other. The brush reads the colour and width of the toolbar.
 */
export class PencilTool extends BaseTool {
  readonly id = 'pencil';
  readonly interaction = 'draw';

  protected onActivate(ctx: ToolContext): void {
    const { canvas, fabric } = ctx;
    canvas.isDrawingMode = true;
    canvas.freeDrawingBrush = new fabric.PencilBrush(canvas);
    canvas.defaultCursor = 'crosshair';
    this.styleChanged();
    this.listen('path:created', ({ path }) => {
      void ctx.bridge.addNew(path);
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
