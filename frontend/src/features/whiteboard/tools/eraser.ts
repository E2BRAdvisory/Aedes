import type { FabricObjectLike } from '../fabricTypes';
import { BaseTool, type ToolContext } from './types';

/**
 * Object eraser: pressing on an object removes it, and dragging across objects removes each one it touches (one
 * `wb.object.remove` per object). Objects are hit-tested but not selectable while it is active (`interaction: 'erase'`).
 */
export class EraserTool extends BaseTool {
  readonly id = 'eraser';
  readonly interaction = 'erase';
  private erasing = false;

  protected onActivate(ctx: ToolContext): void {
    ctx.canvas.defaultCursor = 'crosshair';
    ctx.canvas.hoverCursor = 'crosshair';
    this.erasing = false;
    this.listen('mouse:down', ({ target }) => {
      this.erasing = true;
      this.erase(ctx, target);
    });
    this.listen('mouse:move', ({ target }) => {
      if (this.erasing) this.erase(ctx, target);
    });
    this.listen('mouse:up', () => {
      this.erasing = false;
    });
  }

  protected override onDeactivate(): void {
    this.erasing = false;
  }

  private erase(ctx: ToolContext, target: FabricObjectLike | undefined): void {
    if (target === undefined || !ctx.bridge.isBoardObject(target)) return;
    void ctx.bridge.removeObjects([target]);
  }
}
