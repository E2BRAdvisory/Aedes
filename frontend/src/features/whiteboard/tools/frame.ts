import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

/** A frame groups an area of the board visually: a dashed, unfilled rectangle with a slightly heavier stroke. */
const build: ShapeBuilder = ({ left, top, width, height }, style, fabric) =>
  new fabric.Rect({
    ...shapeOptions({ ...style, fill: null }, true),
    left,
    top,
    width,
    height,
    rx: 8,
    ry: 8,
    strokeDashArray: [14, 8],
  });

export const createFrameTool = (): DragShapeTool => new DragShapeTool('frame', build, false);
