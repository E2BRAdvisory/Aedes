import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

const build: ShapeBuilder = ({ left, top, width, height }, style, fabric) =>
  new fabric.Polygon(
    [
      { x: left + width / 2, y: top },
      { x: left + width, y: top + height / 2 },
      { x: left + width / 2, y: top + height },
      { x: left, y: top + height / 2 },
    ],
    shapeOptions(style, true),
  );

/** Diamond (rhombus) inscribed in the dragged box: a `polygon` of four points. */
export const createDiamondTool = (): DragShapeTool => new DragShapeTool('diamond', build, true);
