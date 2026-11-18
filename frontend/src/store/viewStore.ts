import { createStore, useStore } from 'zustand';

export type Corner = 'tl' | 'tr' | 'bl' | 'br';
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 6;

const clampScale = (scale: number): number => (Number.isFinite(scale) ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale)) : ZOOM_MIN);

/**
 * Per-session view state of Spatium (P5-T21): nothing here is a preference, so nothing is persisted. The persisted view
 * preferences (participant view, object-fit, mirror, screen+camera layout) stay in `settingsStore`; pin stays in
 * `uiStore`; the remote volume of a peer is `peersStore.localVolume`.
 */
export interface ViewState {
  /** Tile shown alone on the stage (focus mode); the strip is hidden. */
  focusedTile: string | null;
  /** The own camera tile is not drawn (own screen share still is). */
  hideSelf: boolean;
  /** Zoom scale per tile id, only for scales above 1. */
  zoom: Readonly<Record<string, number>>;
  /** Docking corner of the floating camera (pip). */
  pipCorner: Corner;

  focus(tileId: string | null): void;
  setHideSelf(on: boolean): void;
  setZoom(tileId: string, scale: number): void;
  setPipCorner(corner: Corner): void;
  /** Drops focus and zoom of tiles that no longer exist (peer left, screen stopped). */
  pruneTiles(validIds: readonly string[]): void;
  resetRoom(): void;
}

const initial = { focusedTile: null, hideSelf: false, zoom: {}, pipCorner: 'br' } as const;

export function createViewStore() {
  return createStore<ViewState>()((set) => ({
    ...initial,
    focus: (focusedTile) => {
      set({ focusedTile });
    },
    setHideSelf: (hideSelf) => {
      set({ hideSelf });
    },
    setZoom: (tileId, scale) => {
      const next = clampScale(scale);
      set((s) => {
        if ((s.zoom[tileId] ?? 1) === next) return s;
        const zoom = Object.fromEntries(Object.entries(s.zoom).filter(([id]) => id !== tileId));
        return { zoom: next <= 1 ? zoom : { ...zoom, [tileId]: next } };
      });
    },
    setPipCorner: (pipCorner) => {
      set({ pipCorner });
    },
    pruneTiles: (validIds) => {
      set((s) => {
        const valid = new Set(validIds);
        const entries = Object.entries(s.zoom);
        const kept = entries.filter(([id]) => valid.has(id));
        const focusStale = s.focusedTile !== null && !valid.has(s.focusedTile);
        if (kept.length === entries.length && !focusStale) return s;
        return { zoom: Object.fromEntries(kept), focusedTile: focusStale ? null : s.focusedTile };
      });
    },
    resetRoom: () => {
      set({ ...initial });
    },
  }));
}

export const viewStore = createViewStore();
export function useViewStore<T>(selector: (s: ViewState) => T): T {
  return useStore(viewStore, selector);
}
