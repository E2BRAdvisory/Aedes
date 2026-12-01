import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

const build: ShapeBuilder = ({ from, to }, style, fabric) => new fabric.Line([from.x, from.y, to.x, to.y], shapeOptions(style, false));

/** Straight line from the press point to the release point. */
export const createLineTool = (): DragShapeTool => new DragShapeTool('line', build, false);
