import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

const build: ShapeBuilder = ({ left, top, width, height }, style, fabric) => new fabric.Rect({ ...shapeOptions(style, true), left, top, width, height, rx: 3, ry: 3 });

/** Rectangle (Shift: square), filled with the fill colour when one is chosen. */
export const createRectTool = (): DragShapeTool => new DragShapeTool('rect', build, true);
