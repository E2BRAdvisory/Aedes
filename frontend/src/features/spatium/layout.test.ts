import { describe, expect, it } from 'vitest';

import { computeGrid, GRID_GAP_PX, MIN_TILE_WIDTH_PX, parseTileId, pickStage, ratioValue, tileIdOf, type TileDescriptor } from './layout';

const R169 = ratioValue('16:9');

describe('computeGrid', () => {
  const boxes: ReadonlyArray<[number, number]> = [
    [1600, 900],
    [1280, 720],
    [800, 600],
    [390, 700],
    [900, 400],
  ];

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('%i tiles never overflow the box, in several boxes', (n) => {
    for (const [w, h] of boxes) {
      const g = computeGrid(n, w, h, R169);
      expect(g.cols * g.rows).toBeGreaterThanOrEqual(n);
      const tileH = g.tileWidth / R169;
      expect(g.cols * g.tileWidth + (g.cols - 1) * GRID_GAP_PX).toBeLessThanOrEqual(w);
      if (!g.scroll) expect(g.rows * tileH + (g.rows - 1) * GRID_GAP_PX).toBeLessThanOrEqual(h + 1);
    }
  });

  it('chooses the widest tiles, not the squarest grid (8 tiles on 16:9 use 3 columns)', () => {
    expect(computeGrid(8, 1600, 900, R169)).toMatchObject({ cols: 3, rows: 3, scroll: false });
    expect(computeGrid(4, 1600, 900, R169)).toMatchObject({ cols: 2, rows: 2 });
    expect(computeGrid(2, 1600, 900, R169)).toMatchObject({ cols: 2, rows: 1 });
    expect(computeGrid(1, 1600, 900, R169)).toMatchObject({ cols: 1, rows: 1 });
  });

  it('stacks tiles in a tall (portrait) box and follows the aspect ratio', () => {
    expect(computeGrid(2, 390, 800, R169).cols).toBe(1);
    expect(computeGrid(2, 1600, 900, ratioValue('9:16')).cols).toBe(2);
  });

  it('scrolls instead of shrinking tiles below the minimum width', () => {
    const g = computeGrid(100, 1000, 600, R169);
    expect(g.scroll).toBe(true);
    expect(g.tileWidth).toBeGreaterThanOrEqual(MIN_TILE_WIDTH_PX);
    expect(g.cols * g.rows).toBeGreaterThanOrEqual(100);
  });

  it('falls back to a square-ish grid while the box is unknown (width 0)', () => {
    expect(computeGrid(5, 0, 0, R169)).toEqual({ cols: 3, rows: 2, tileWidth: 0, scroll: false });
  });

  it('copes with zero tiles', () => {
    expect(computeGrid(0, 800, 600, R169).cols).toBe(1);
  });
});

describe('tile ids', () => {
  it('round-trips and rejects junk', () => {
    expect(parseTileId(tileIdOf('p:1', 'screen'), 'p:1')).toEqual({ id: 'p:1:screen', peerId: 'p:1', kind: 'screen', self: true });
    expect(parseTileId('x:cam', 'y')?.self).toBe(false);
    expect(parseTileId('nokind', null)).toBeNull();
    expect(parseTileId('a:other', null)).toBeNull();
    expect(parseTileId(':cam', null)).toBeNull();
  });
});

describe('pickStage', () => {
  const cam = (peerId: string, self = false): TileDescriptor => ({ id: tileIdOf(peerId, 'cam'), peerId, kind: 'cam', self });
  const screen = (peerId: string, self = false): TileDescriptor => ({ id: tileIdOf(peerId, 'screen'), peerId, kind: 'screen', self });
  const base = { pinned: null, speaker: null } as const;

  it('never spotlights with fewer than two tiles', () => {
    expect(pickStage({ ...base, view: 'speaker', tiles: [cam('me', true)] })).toBeNull();
    expect(pickStage({ ...base, view: 'auto', tiles: [] })).toBeNull();
  });

  it('auto: plain grid until a screen is shared or a tile is pinned', () => {
    const tiles = [cam('me', true), cam('a'), cam('b')];
    expect(pickStage({ ...base, view: 'auto', tiles })).toBeNull();
    expect(pickStage({ ...base, view: 'auto', tiles: [...tiles, screen('b')] })).toBe('b:screen');
    expect(pickStage({ ...base, view: 'auto', tiles, pinned: 'a:cam' })).toBe('a:cam');
  });

  it('a remote screen is spotlighted before our own', () => {
    expect(pickStage({ ...base, view: 'auto', tiles: [cam('me', true), screen('me', true), cam('a'), screen('a')] })).toBe('a:screen');
    expect(pickStage({ ...base, view: 'auto', tiles: [cam('me', true), screen('me', true), cam('a')] })).toBe('me:screen');
  });

  it('grid never spotlights on its own, but an explicit pin wins in every mode', () => {
    const tiles = [cam('me', true), cam('a'), screen('a')];
    expect(pickStage({ ...base, view: 'grid', tiles })).toBeNull();
    expect(pickStage({ ...base, view: 'grid', tiles, pinned: 'me:cam' })).toBe('me:cam');
    expect(pickStage({ ...base, view: 'speaker', tiles, pinned: 'me:cam' })).toBe('me:cam');
  });

  it('a pin on a tile that no longer exists is ignored', () => {
    expect(pickStage({ ...base, view: 'speaker', tiles: [cam('me', true), cam('a')], pinned: 'gone:cam' })).toBe('a:cam');
  });

  it('speaker/sidebar follow the speaker, then the first remote camera', () => {
    const tiles = [cam('me', true), cam('a'), cam('b')];
    expect(pickStage({ view: 'speaker', tiles, pinned: null, speaker: 'b' })).toBe('b:cam');
    expect(pickStage({ view: 'sidebar', tiles, pinned: null, speaker: null })).toBe('a:cam');
    expect(pickStage({ view: 'speaker', tiles, pinned: null, speaker: 'me' })).toBe('a:cam');
  });
});
