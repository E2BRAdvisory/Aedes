/**
 * Pure layout maths of Spatium (no React, no DOM): grid dimensions for N tiles in a measured box, and which tile
 * (if any) is spotlighted on a stage. Everything here is unit tested without a browser.
 */
import type { AspectRatio, ParticipantView } from '../../store/settingsStore';

/** Gap between tiles, px. The same value is written to `--sp-gap` so that CSS and the maths agree. */
export const GRID_GAP_PX = 8;
/** Below this width a tile stops being useful: the grid then scrolls instead of shrinking further. */
export const MIN_TILE_WIDTH_PX = 140;

export interface GridLayout {
  cols: number;
  rows: number;
  /** Tile width in px; 0 when the box is unknown (CSS falls back to the cell width). */
  tileWidth: number;
  /** More tiles than fit above `MIN_TILE_WIDTH_PX`: the grid scrolls vertically, tiles keep their aspect ratio. */
  scroll: boolean;
}

/** Width / height of a tile. */
export function ratioValue(aspect: AspectRatio): number {
  switch (aspect) {
    case '16:9':
      return 16 / 9;
    case '4:3':
      return 4 / 3;
    case '1:1':
      return 1;
    case '9:16':
      return 9 / 16;
  }
}

/** Columns x rows that give the widest tiles (ties: fewer empty cells, then fewer columns) for `count` tiles in a box. */
export function computeGrid(count: number, width: number, height: number, ratio: number, gap = GRID_GAP_PX, minTileWidth = MIN_TILE_WIDTH_PX): GridLayout {
  const n = Math.max(0, Math.floor(count));
  if (n <= 1) return { cols: 1, rows: 1, tileWidth: boxTile(width, height, ratio, 1, 1, gap), scroll: false };
  if (!(width > 0) || !(height > 0) || !(ratio > 0)) {
    const cols = Math.ceil(Math.sqrt(n));
    return { cols, rows: Math.ceil(n / cols), tileWidth: 0, scroll: false };
  }
  let best = { cols: 1, rows: n, tw: -1, empty: Number.POSITIVE_INFINITY };
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const tw = boxTileRaw(width, height, ratio, cols, rows, gap);
    const empty = cols * rows - n;
    if (tw > best.tw + 0.5 || (Math.abs(tw - best.tw) <= 0.5 && empty < best.empty)) best = { cols, rows, tw, empty };
  }
  if (best.tw < minTileWidth) {
    const cols = Math.max(1, Math.min(n, Math.floor((width + gap) / (minTileWidth + gap))));
    return { cols, rows: Math.ceil(n / cols), tileWidth: Math.floor((width - gap * (cols - 1)) / cols), scroll: true };
  }
  return { cols: best.cols, rows: best.rows, tileWidth: Math.floor(best.tw), scroll: false };
}

function boxTileRaw(width: number, height: number, ratio: number, cols: number, rows: number, gap: number): number {
  const cellW = (width - gap * (cols - 1)) / cols;
  const cellH = (height - gap * (rows - 1)) / rows;
  return Math.max(0, Math.min(cellW, cellH * ratio));
}

function boxTile(width: number, height: number, ratio: number, cols: number, rows: number, gap: number): number {
  return width > 0 && height > 0 && ratio > 0 ? Math.floor(boxTileRaw(width, height, ratio, cols, rows, gap)) : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------------------------------------------

export type TileKind = 'cam' | 'screen';

export interface TileDescriptor {
  /** `<peerId>:<kind>`; stable across layout changes (React key, pin target). */
  id: string;
  peerId: string;
  kind: TileKind;
  self: boolean;
}

export const tileIdOf = (peerId: string, kind: TileKind): string => `${peerId}:${kind}`;

/** Inverse of `tileIdOf`; `null` for a string that is not a tile id. */
export function parseTileId(id: string, selfPeerId: string | null): TileDescriptor | null {
  const cut = id.lastIndexOf(':');
  if (cut <= 0) return null;
  const kind = id.slice(cut + 1);
  if (kind !== 'cam' && kind !== 'screen') return null;
  const peerId = id.slice(0, cut);
  return { id, peerId, kind, self: peerId === selfPeerId };
}

export interface StageInput {
  view: ParticipantView;
  tiles: readonly TileDescriptor[];
  /** `uiStore.pinnedTile`; ignored when it names a tile that no longer exists. */
  pinned: string | null;
  /** Peer id of the most recent active speaker (still shown after they stop talking), or `null`. */
  speaker: string | null;
}

/**
 * Tile to spotlight, or `null` for the plain grid. An explicit pin always wins; `grid` never spotlights on its own;
 * a shared screen is spotlighted in every other mode (a remote one before our own); `speaker` and `sidebar` follow the
 * active speaker, then the first remote camera.
 */
export function pickStage({ view, tiles, pinned, speaker }: StageInput): string | null {
  if (tiles.length < 2) return null;
  if (pinned !== null && tiles.some((t) => t.id === pinned)) return pinned;
  if (view === 'grid') return null;
  const screen = tiles.find((t) => t.kind === 'screen' && !t.self) ?? tiles.find((t) => t.kind === 'screen');
  if (screen) return screen.id;
  if (view === 'auto') return null;
  const spoken = speaker === null ? undefined : tiles.find((t) => t.kind === 'cam' && t.peerId === speaker && !t.self);
  return (spoken ?? tiles.find((t) => t.kind === 'cam' && !t.self) ?? tiles[0])?.id ?? null;
}
