import { useEffect, useState } from 'react';
import { createStore, useStore } from 'zustand';

import type { RoomBackgroundApi } from '../../app/services';
import { useRoomStore } from '../../store/roomStore';
import { useSettingsStore } from '../../store/settingsStore';
import { BASE_PALETTES, minimumDim, parseColor, relativeLuminance, type Rgba } from '../../ui/themeTokens';

/** The dimming goes from 0 to 80 %: at 100 % the picture would not be there. */
export const DIM_MAX_PERCENT = 80;
export const DIM_MAX = DIM_MAX_PERCENT / 100;

/** Percent shown for a stored dim (the store accepts 0..1; the UI stops at 80). */
export function dimPercent(dim: number): number {
  return Math.round(Math.min(DIM_MAX, Math.max(0, dim)) * 100);
}

/** The id the background is remembered under: the main room (a breakout room shares the picture of its room). `fallback` is the id in the address before the join answers. */
export function useBackgroundRoomId(fallback?: string): string | null {
  return useRoomStore((s) => s.mainRoomId ?? s.roomId ?? fallback ?? null);
}

/** The picture remembered for this room in this browser (`null` = none), kept up to date. `loaded` is false until the first answer. */
export function useRoomImage(api: RoomBackgroundApi, roomId: string | null, enabled: boolean): { id: string | null; loaded: boolean } {
  const [state, setState] = useState<{ key: string; id: string | null } | null>(null);
  const key = enabled && roomId !== null ? roomId : null;
  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    const read = (): void => {
      void api.roomImage(key).then((id) => {
        if (!cancelled) setState({ key, id });
      });
    };
    read();
    const off = api.subscribe(read);
    return () => {
      cancelled = true;
      off();
    };
  }, [api, key]);
  if (key === null) return { id: null, loaded: true };
  return state?.key === key ? { id: state.id, loaded: true } : { id: null, loaded: false };
}

/** The id the room shows: the picture of this room when the scope is "room" and one was set, else the global one. */
export function useEffectiveBackground(api: RoomBackgroundApi, roomId: string | null): string | null {
  const scope = useSettingsStore((s) => s.roomBackgroundScope);
  const global = useSettingsStore((s) => s.roomBackgroundImage);
  const room = useRoomImage(api, roomId, scope === 'room');
  return scope === 'room' && room.id !== null ? room.id : global;
}

/**
 * Average relative luminance (0 to 1) of a loaded picture, from a 16 by 9 copy of it; `null` when it cannot be measured (no canvas, a tainted
 * picture). Used to keep the dimming high enough for the text that sits straight on the picture.
 */
export function sampleLuminance(img: HTMLImageElement): number | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 9;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx === null) return null;
    ctx.drawImage(img, 0, 0, 16, 9);
    const { data } = ctx.getImageData(0, 0, 16, 9);
    let sum = 0;
    const pixels = data.length / 4;
    if (pixels === 0) return null;
    for (let i = 0; i < data.length; i += 4) sum += relativeLuminance({ r: data[i] ?? 0, g: data[i + 1] ?? 0, b: data[i + 2] ?? 0, a: 1 });
    return sum / pixels;
  } catch {
    return null;
  }
}

/** The colours of the text that sits on the picture (secondary and muted) and of the canvas it is dimmed with, as the page has them now (themes included). */
export function readRoomPalette(root: HTMLElement = document.documentElement): { text: Rgba; muted: Rgba; canvas: Rgba } {
  const base = BASE_PALETTES[root.getAttribute('data-theme') === 'light' ? 'light' : 'dark'];
  const style = getComputedStyle(root);
  const read = (token: '--text-secondary' | '--text-muted' | '--bg-canvas'): Rgba => parseColor(style.getPropertyValue(token)) ?? (parseColor(base[token]) as Rgba);
  return { text: read('--text-secondary'), muted: read('--text-muted'), canvas: read('--bg-canvas') };
}

/**
 * The least dimming that keeps the text on the picture readable: secondary text at 4.5:1 and muted text at 3:1, whichever asks for more. 0 to 0.8.
 */
export function roomDimFloor(luminance: number, palette: { text: Rgba; muted: Rgba; canvas: Rgba }): number {
  return Math.max(minimumDim(luminance, palette.text, palette.canvas, 4.5), minimumDim(luminance, palette.muted, palette.canvas, 3));
}

/** The floor the wallpaper applies right now (0 when there is no picture or it is not measured); the picker shows a hint when it is above the setting. */
export const dimFloorStore = createStore<{ floor: number }>()(() => ({ floor: 0 }));

export function useAppliedDimFloor(): number {
  return useStore(dimFloorStore, (s) => s.floor);
}
