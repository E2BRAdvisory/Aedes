import type { ToolId } from '../constants';
import { createArrowTool } from './arrow';
import { createCircleTool } from './circle';
import { createDiamondTool } from './diamond';
import { EraserTool } from './eraser';
import { createFrameTool } from './frame';
import { createLineTool } from './line';
import { createNoteTool } from './note';
import { PencilTool } from './pencil';
import { createRectTool } from './rect';
import { SelectTool } from './select';
import { createTextTool } from './text';
import { createTriangleTool } from './triangle';
import type { Tool } from './types';
import { VanishingTool } from './vanishing';

/** A new tool of each kind (a tool holds the state of one gesture: do not share one between boards). */
export function createTools(): Record<ToolId, Tool> {
  return {
    select: new SelectTool(),
    pencil: new PencilTool(),
    vanishing: new VanishingTool(),
    eraser: new EraserTool(),
    line: createLineTool(),
    arrow: createArrowTool(),
    rect: createRectTool(),
    diamond: createDiamondTool(),
    triangle: createTriangleTool(),
    circle: createCircleTool(),
    frame: createFrameTool(),
    text: createTextTool(),
    note: createNoteTool(),
  };
}

export type { Tool, ToolContext } from './types';
