import { STROKE_WIDTHS } from '../constants';
import { DragShapeTool, shapeOptions, type ShapeBuilder } from './shapeTool';

/** Length of the two barbs of the head, in scene pixels (grows with the stroke). */
const headLength = (width: number): number => Math.max(26, width * 6);
const HEAD_ANGLE = Math.PI / 7;

/** The SVG path of an arrow: the shaft, then the two barbs at the tip. One object (a `path`), so it moves and scales as a unit. */
export function arrowPath(x1: number, y1: number, x2: number, y2: number, width: number): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const len = Math.min(headLength(width), Math.hypot(x2 - x1, y2 - y1));
  const barb = (sign: 1 | -1): string => {
    const a = angle + Math.PI + sign * HEAD_ANGLE;
    return `${(x2 + len * Math.cos(a)).toFixed(2)} ${(y2 + len * Math.sin(a)).toFixed(2)}`;
  };
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} L ${x2.toFixed(2)} ${y2.toFixed(2)} M ${barb(1)} L ${x2.toFixed(2)} ${y2.toFixed(2)} L ${barb(-1)}`;
}

const build: ShapeBuilder = ({ from, to }, style, fabric) =>
  new fabric.Path(arrowPath(from.x, from.y, to.x, to.y, STROKE_WIDTHS[style.size] ?? 5), shapeOptions(style, false));

/** Arrow from the press point (tail) to the release point (head). */
export const createArrowTool = (): DragShapeTool => new DragShapeTool('arrow', build, false);
