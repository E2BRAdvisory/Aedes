import { FONT_SIZES } from '../constants';
import { PlaceTextTool, type TextBuilder } from './placeText';

export const BOARD_FONT = 'Inter, system-ui, sans-serif';

const build: TextBuilder = (at, style, fabric) =>
  new fabric.IText('', {
    left: at.x,
    top: at.y,
    fill: style.stroke,
    fontSize: FONT_SIZES[style.size] ?? 32,
    fontFamily: BOARD_FONT,
    editable: true,
    strokeWidth: 0,
  });

/** Free text: click, type, click away. An `i-text` object. */
export const createTextTool = (): PlaceTextTool => new PlaceTextTool('text', build);
