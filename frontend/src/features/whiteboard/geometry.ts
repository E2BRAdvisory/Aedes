import { BOARD_HEIGHT, BOARD_WIDTH, DEFAULT_BOARD_BG, MAX_SCALE, MIN_SCALE, isHexColor } from './constants';

/** Grid spacing in board (logical) pixels. */
export const GRID_STEP = 40;

/** Relative luminance (0 dark, 1 light) of a `#rrggbb` colour; mid-grey for anything else. */
export function luminance(hex: string): number {
  if (!isHexColor(hex)) return 0.5;
  const channel = (i: number): number => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

/** The grid line colour that shows on a board of colour `bg`: dark lines on a light board and the other way round. DATA, like the board colours. */
export function gridLineColor(bg: string | null): string {
  return luminance(bg ?? DEFAULT_BOARD_BG) > 0.35 ? 'rgba(18, 20, 23, 0.16)' : 'rgba(242, 239, 233, 0.18)';
}

/** The scale at which the logical board fits a box, clamped. */
export function fitScale(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return 1;
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(width / BOARD_WIDTH, height / BOARD_HEIGHT)));
}

/** A drag-and-drop payload: the first image or PDF file, else a URL line of `text/uri-list` or `text/plain`. */
export type DropPayload = { readonly kind: 'file'; readonly file: File } | { readonly kind: 'url'; readonly url: string } | null;

export function dropPayload(data: Pick<DataTransfer, 'files' | 'getData'>): DropPayload {
  const file = data.files[0];
  if (file) return { kind: 'file', file };
  const text = (data.getData('text/uri-list') || data.getData('text/plain')).split(/\r?\n/).find((line) => line.trim() !== '' && !line.startsWith('#'));
  return text === undefined ? null : { kind: 'url', url: text.trim() };
}
