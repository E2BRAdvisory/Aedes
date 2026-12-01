import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

const build: ShapeBuilder = ({ left, top, width, height }, style, fabric) =>
  new fabric.Ellipse({ ...shapeOptions(style, true), left, top, rx: width / 2, ry: height / 2 });

/** Circle (an `ellipse` of the dragged box; Shift keeps it round). */
export const createCircleTool = (): DragShapeTool => new DragShapeTool('circle', build, true);
