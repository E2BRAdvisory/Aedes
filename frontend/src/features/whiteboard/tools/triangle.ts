import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

const build: ShapeBuilder = ({ left, top, width, height }, style, fabric) => new fabric.Triangle({ ...shapeOptions(style, true), left, top, width, height });

/** Isosceles triangle pointing up, inscribed in the dragged box. */
export const createTriangleTool = (): DragShapeTool => new DragShapeTool('triangle', build, true);
