import { MIN_DRAG, STROKE_WIDTHS, type ToolId, type ToolStyle } from '../constants';
import type { FabricLike, FabricObjectLike, PointLike } from '../fabricTypes';
import { BaseTool, type ToolContext } from './types';

/** The rectangle spanned by a drag, plus its two end points (after the shift constraint). */
export interface DragBounds {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly from: PointLike;
  readonly to: PointLike;
}

export type ShapeBuilder = (bounds: DragBounds, style: ToolStyle, fabric: FabricLike) => FabricObjectLike;

/** The options every drawn shape shares: stroke colour and width (not distorted by scaling), fill or none. */
export function shapeOptions(style: ToolStyle, closed: boolean): Record<string, unknown> {
  return {
    stroke: style.stroke,
    strokeWidth: STROKE_WIDTHS[style.size] ?? 5,
    strokeUniform: true,
    strokeLineCap: 'round',
    strokeLineJoin: 'round',
    fill: closed ? (style.fill ?? 'transparent') : 'transparent',
  };
}

/** Bounds of a drag from `from` to `to`; with `square` the shorter side grows to the longer (circle, square). */
export function boundsOf(from: PointLike, to: PointLike, square: boolean): DragBounds {
  let dx = to.x - from.x;
  let dy = to.y - from.y;
  if (square) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = (dx < 0 ? -1 : 1) * side;
    dy = (dy < 0 ? -1 : 1) * side;
  }
  const end = { x: from.x + dx, y: from.y + dy };
  return { left: Math.min(from.x, end.x), top: Math.min(from.y, end.y), width: Math.abs(dx), height: Math.abs(dy), from, to: end };
}

/**
 * A shape drawn by dragging (line, arrow, rectangle, diamond, triangle, circle, frame). While the pointer is down a preview
 * is rebuilt on every move (not part of the board: the model does not know it); on release it becomes an ordinary object and is
 * sent. A drag shorter than `MIN_DRAG` draws nothing. Shift keeps a closed shape square. Switching tool drops a preview.
 */
export class DragShapeTool extends BaseTool {
  readonly interaction = 'draw';
  private start: PointLike | null = null;
  private preview: FabricObjectLike | null = null;

  constructor(
    readonly id: ToolId,
    private readonly build: ShapeBuilder,
    private readonly square: boolean,
  ) {
    super();
  }

  protected onActivate(ctx: ToolContext): void {
    ctx.canvas.selection = false;
    ctx.canvas.defaultCursor = 'crosshair';
    this.start = null;
    this.listen('mouse:down', ({ scenePoint }) => {
      this.start = scenePoint;
    });
    this.listen('mouse:move', ({ scenePoint, e }) => {
      if (this.start === null) return;
      this.show(ctx, boundsOf(this.start, scenePoint, this.square && e.shiftKey === true));
    });
    this.listen('mouse:up', ({ scenePoint, e }) => {
      const start = this.start;
      this.start = null;
      if (start === null) return;
      const bounds = boundsOf(start, scenePoint, this.square && e.shiftKey === true);
      this.clear(ctx);
      if (Math.hypot(scenePoint.x - start.x, scenePoint.y - start.y) < MIN_DRAG) return;
      const shape = this.build(bounds, ctx.style(), ctx.fabric);
      void ctx.bridge.addNew(shape);
    });
  }

  protected override onDeactivate(ctx: ToolContext): void {
    this.start = null;
    this.clear(ctx);
  }

  private show(ctx: ToolContext, bounds: DragBounds): void {
    this.clear(ctx);
    const preview = this.build(bounds, ctx.style(), ctx.fabric);
    preview.set({ selectable: false, evented: false });
    this.preview = preview;
    ctx.canvas.add(preview);
    ctx.canvas.requestRenderAll();
  }

  private clear(ctx: ToolContext): void {
    if (this.preview === null) return;
    ctx.canvas.remove(this.preview);
    this.preview = null;
    ctx.canvas.requestRenderAll();
  }
}
