/**
 * Numbers and colours of the whiteboard canvas (P5-T06). Board colours are DATA that travels to every participant (a
 * stroke is stored with its colour), so they cannot follow the theme of the local UI: a drawing made with a light ink on a
 * dark board of a dark-theme user must stay readable for a light-theme user. They are brand colours of Context/Brand.md,
 * fixed. The UI around the board (toolbar, dialogs) uses the tokens of `tokens.css` as everywhere else.
 */

/** The board has a fixed LOGICAL size; the canvas is scaled (zoom) to fit its container and centred. */
export const BOARD_WIDTH = 1920;
export const BOARD_HEIGHT = 1080;
export const MIN_SCALE = 0.1;
export const MAX_SCALE = 2;

/** What a board without a background colour looks like (and what the PNG export paints behind transparent areas). */
export const DEFAULT_BOARD_BG = '#F2EFE9';

/** Ink and fill swatches (`#rrggbb`: the only colour syntax the hub accepts for the background; objects take the same). */
export const INK_COLORS: readonly string[] = ['#121417', '#F2EFE9', '#389882', '#C86D51', '#D99B52', '#A39E93', '#2E5E8C', '#7A4E8A'];
export const FILL_COLORS: readonly string[] = ['#F2EFE9', '#389882', '#C86D51', '#D99B52', '#A39E93', '#1C2026', '#2E5E8C', '#7A4E8A'];
export const NOTE_COLORS: readonly string[] = ['#F3DD8A', '#E9C98F', '#BFDCCF', '#E3B7A6'];
/** The board background choices of the presenter. */
export const BOARD_COLORS: readonly string[] = ['#F2EFE9', '#FFFFFF', '#E7E3DA', '#1C2026', '#121417', '#DDEBE5'];

export const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
export const isHexColor = (v: unknown): v is string => typeof v === 'string' && HEX_COLOR.test(v);

/** Stroke widths (S, M, L) and the font size that goes with each. */
export const STROKE_WIDTHS: readonly number[] = [2, 5, 10];
export const FONT_SIZES: readonly number[] = [22, 32, 48];

export const INK_DEFAULT = '#121417';
/** A new closed shape is transparent inside until a fill is chosen. */
export const NOTE_INK = '#121417';
export const NOTE_WIDTH = 220;
export const NOTE_PADDING = 14;

/** A vanishing stroke fades after this long; it is local and never leaves the browser. */
export const VANISH_MS = 3000;
/** A drag shorter than this (scene pixels) does not make a line, arrow or shape. */
export const MIN_DRAG = 4;
/** Offset of a clone from its original (scene pixels). */
export const CLONE_OFFSET = 24;
/** Personal undo: entries kept, and the bytes of object JSON they may hold. */
export const HISTORY_MAX_ENTRIES = 100;
export const HISTORY_MAX_BYTES = 8 << 20;

/** Input caps of the importers. */
export const IMAGE_FILE_MAX_BYTES = 15 << 20;
export const PDF_FILE_MAX_BYTES = 25 << 20;
export const PDF_MAX_PAGES = 5000;
/** Longest edge, in pixels, of an imported image and of a rasterised PDF page (memory: the bitmap is width x height x 4). */
export const IMPORT_MAX_EDGE = 1600;
/** An image smaller than this is never shrunk further while fitting the object budget. */
export const IMAGE_MIN_EDGE = 48;

export const IMAGE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export type ToolId =
  | 'select'
  | 'pencil'
  | 'vanishing'
  | 'eraser'
  | 'line'
  | 'arrow'
  | 'rect'
  | 'diamond'
  | 'triangle'
  | 'circle'
  | 'frame'
  | 'text'
  | 'note';

export const TOOL_IDS: readonly ToolId[] = ['select', 'pencil', 'vanishing', 'eraser', 'line', 'arrow', 'rect', 'diamond', 'triangle', 'circle', 'frame', 'text', 'note'];

/** What the colour and width controls set. `fill: null` = no fill. */
export interface ToolStyle {
  readonly stroke: string;
  readonly fill: string | null;
  /** Index into `STROKE_WIDTHS` / `FONT_SIZES`. */
  readonly size: 0 | 1 | 2;
}

export const DEFAULT_STYLE: ToolStyle = { stroke: INK_DEFAULT, fill: null, size: 1 };
