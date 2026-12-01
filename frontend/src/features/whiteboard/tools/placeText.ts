import type { ToolId, ToolStyle } from '../constants';
import type { FabricLike, FabricObjectLike, PointLike } from '../fabricTypes';
import { BaseTool, type ToolContext } from './types';

export type TextBuilder = (at: PointLike, style: ToolStyle, fabric: FabricLike) => FabricObjectLike;

/**
 * A text object placed by a click and edited in place. The object is NOT sent while it is being typed: it goes out when the
 * editing ends with something in it (the bridge listens to `text:editing:exited`; an empty text is discarded). That keeps a
 * half-typed or abandoned text from reaching the board and the hub's rate limit from seeing a request per key.
 */
export class PlaceTextTool extends BaseTool {
  readonly interaction = 'draw';

  constructor(
    readonly id: ToolId,
    private readonly build: TextBuilder,
  ) {
    super();
  }

  protected onActivate(ctx: ToolContext): void {
    ctx.canvas.selection = false;
    ctx.canvas.defaultCursor = 'text';
    this.listen('mouse:down', ({ scenePoint, target }) => {
      // a press inside the text being edited positions its caret: not a new text
      if (target?.isEditing === true) return;
      const object = this.build(scenePoint, ctx.style(), ctx.fabric);
      ctx.canvas.add(object);
      ctx.canvas.setActiveObject(object);
      object.enterEditing?.();
      object.selectAll?.();
      ctx.canvas.requestRenderAll();
    });
  }
}
