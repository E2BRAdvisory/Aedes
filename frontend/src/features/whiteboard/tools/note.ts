import { FONT_SIZES, NOTE_COLORS, NOTE_INK, NOTE_PADDING, NOTE_WIDTH } from '../constants';
import { BOARD_FONT } from './text';
import { PlaceTextTool, type TextBuilder } from './placeText';

/**
 * A sticky note is ONE object: a `textbox` with a background colour and padding (so it is edited in place, moved, scaled,
 * cloned and grouped like any other object, and needs no group of a frame and a text). The fill colour of the toolbar picks the
 * note colour when it is one of the note colours; otherwise the first note colour is used (the ink is always dark).
 */
const build: TextBuilder = (at, style, fabric) =>
  new fabric.Textbox('', {
    left: at.x,
    top: at.y,
    width: NOTE_WIDTH,
    padding: NOTE_PADDING,
    backgroundColor: style.fill !== null && NOTE_COLORS.includes(style.fill) ? style.fill : (NOTE_COLORS[0] ?? '#F3DD8A'),
    fill: NOTE_INK,
    fontSize: Math.min(FONT_SIZES[style.size] ?? 32, 32),
    fontFamily: BOARD_FONT,
    editable: true,
    strokeWidth: 0,
  });

export const createNoteTool = (): PlaceTextTool => new PlaceTextTool('note', build);
