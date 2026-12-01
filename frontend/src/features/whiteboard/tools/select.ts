import { BaseTool, type ToolContext } from './types';

/** Selection: click or drag a box to select, then move, scale, rotate; double-click a text to edit it. Fabric does the work. */
export class SelectTool extends BaseTool {
  readonly id = 'select';
  readonly interaction = 'edit';

  protected onActivate(ctx: ToolContext): void {
    ctx.canvas.selection = true;
  }
}
