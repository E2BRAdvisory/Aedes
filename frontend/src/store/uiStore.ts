import { createStore, useStore } from 'zustand';

import { getSafeLocalStorage, isRecord, readJson, type StorageLike, writeJson } from './settingsStore';

export const UI_STORAGE_KEY = 'aedes:ui:v1';
export const UI_SCHEMA_VERSION = 1;
export const TABULARIUM_WIDTH_DEFAULT = 340;
export const TABULARIUM_WIDTH_MIN = 280;
export const TABULARIUM_WIDTH_MAX = 640;
export const TOASTS_MAX = 20;

export type TabulariumTab = 'chat' | 'files' | 'participants' | 'assistant';
export type ToastKind = 'info' | 'success' | 'warn' | 'error';

export interface ToastItem {
  id: number;
  kind: ToastKind;
  /** Already localised text (rendered as text, never as HTML). */
  message: string;
  ttlMs: number;
}

export interface UIState {
  tabularium: { open: boolean; tab: TabulariumTab; width: number };
  panels: string[]; // open panels / modals by name (e.g. 'settings', 'whiteboard', 'poll')
  toasts: ToastItem[];
  pinnedTile: string | null;
  fullscreen: boolean;
  layout: { mobile: boolean; landscape: boolean };

  openTabularium(tab?: TabulariumTab): void;
  closeTabularium(): void;
  setTabulariumWidth(width: number): void;
  open(panel: string): void;
  close(panel: string): void;
  toast(kind: ToastKind, message: string, ttlMs?: number): number;
  dismissToast(id: number): void;
  pin(tileId: string | null): void;
  setFullscreen(on: boolean): void;
  setLayout(patch: Partial<UIState['layout']>): void;
  /** Closes room-scoped UI (panels, pin, toasts, tabularium); the persisted tabularium width stays. */
  resetRoom(): void;
}

export function loadUIPrefs(raw: unknown): { tabulariumWidth: number } {
  const def = { tabulariumWidth: TABULARIUM_WIDTH_DEFAULT };
  if (!isRecord(raw) || raw['version'] !== UI_SCHEMA_VERSION) return def;
  const w = raw['tabulariumWidth'];
  if (typeof w === 'number' && Number.isFinite(w) && w >= TABULARIUM_WIDTH_MIN && w <= TABULARIUM_WIDTH_MAX) {
    return { tabulariumWidth: Math.round(w) };
  }
  return def;
}

export function createUIStore(storage: StorageLike | null) {
  const prefs = loadUIPrefs(readJson(storage, UI_STORAGE_KEY));
  let nextToastId = 1;
  return createStore<UIState>()((set) => ({
    tabularium: { open: false, tab: 'chat', width: prefs.tabulariumWidth },
    panels: [],
    toasts: [],
    pinnedTile: null,
    fullscreen: false,
    layout: { mobile: false, landscape: false },

    openTabularium: (tab) => {
      set((s) => ({ tabularium: { ...s.tabularium, open: true, tab: tab ?? s.tabularium.tab } }));
    },
    closeTabularium: () => {
      set((s) => ({ tabularium: { ...s.tabularium, open: false } }));
    },
    setTabulariumWidth: (width) => {
      if (!Number.isFinite(width)) return;
      const w = Math.round(Math.min(TABULARIUM_WIDTH_MAX, Math.max(TABULARIUM_WIDTH_MIN, width)));
      set((s) => ({ tabularium: { ...s.tabularium, width: w } }));
      writeJson(storage, UI_STORAGE_KEY, { version: UI_SCHEMA_VERSION, tabulariumWidth: w });
    },
    open: (panel) => {
      set((s) => (s.panels.includes(panel) ? s : { panels: [...s.panels, panel] }));
    },
    close: (panel) => {
      set((s) => (s.panels.includes(panel) ? { panels: s.panels.filter((p) => p !== panel) } : s));
    },
    toast: (kind, message, ttlMs = 5000) => {
      const id = nextToastId++;
      set((s) => ({ toasts: [...s.toasts, { id, kind, message, ttlMs }].slice(-TOASTS_MAX) }));
      return id;
    },
    dismissToast: (id) => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    },
    pin: (pinnedTile) => {
      set({ pinnedTile });
    },
    setFullscreen: (fullscreen) => {
      set({ fullscreen });
    },
    setLayout: (patch) => {
      set((s) => ({ layout: { ...s.layout, ...patch } }));
    },
    resetRoom: () => {
      set((s) => ({
        tabularium: { open: false, tab: 'chat', width: s.tabularium.width },
        panels: [],
        toasts: [],
        pinnedTile: null,
        fullscreen: false,
      }));
    },
  }));
}

export const uiStore = createUIStore(getSafeLocalStorage());
export function useUIStore<T>(selector: (s: UIState) => T): T {
  return useStore(uiStore, selector);
}
