/**
 * Built-in background presets: generated at runtime (gradients and a hairline grid in the brand palette), so the bundle
 * carries no image. The colours below are the values of `public/tokens.css` (dark theme surfaces and accents); a test keeps
 * them in sync with that file. Ids are asset ids (`preset:<slug>`), never URLs.
 */
import type { CanvasFactory } from './compositor';

export interface Preset {
  /** `preset:<slug>`, stored in `settingsStore.vbgImageId`. */
  id: string;
  kind: 'gradient' | 'grid';
  /** Gradient stops, top-left to bottom-right (grid: [fill, line]). */
  stops: readonly [string, string];
}

/** Brand colours (tokens.css, dark theme) used by the presets. */
export const PRESET_COLORS = {
  bgCanvas: '#121417',
  bgSurface: '#1C2026',
  accentPrimary: '#389882',
  accentDanger: '#C86D51',
  accentWarn: '#D99B52',
  travertine: '#F2EFE9',
  travertineDeep: '#E7E3DA',
} as const;

export const PRESETS: readonly Preset[] = [
  { id: 'preset:slate', kind: 'gradient', stops: [PRESET_COLORS.bgCanvas, PRESET_COLORS.bgSurface] },
  { id: 'preset:obsidian', kind: 'gradient', stops: [PRESET_COLORS.bgCanvas, PRESET_COLORS.accentPrimary] },
  { id: 'preset:ochre', kind: 'gradient', stops: [PRESET_COLORS.bgSurface, PRESET_COLORS.accentWarn] },
  { id: 'preset:terracotta', kind: 'gradient', stops: [PRESET_COLORS.bgCanvas, PRESET_COLORS.accentDanger] },
  { id: 'preset:travertine', kind: 'gradient', stops: [PRESET_COLORS.travertine, PRESET_COLORS.travertineDeep] },
  { id: 'preset:lattice', kind: 'grid', stops: [PRESET_COLORS.bgSurface, PRESET_COLORS.travertine] },
];

const PRESET_ID = /^preset:[a-z]{1,24}$/;
const CUSTOM_ID = /^custom:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isPresetId = (id: unknown): id is string => typeof id === 'string' && PRESET_ID.test(id);
export const isCustomImageId = (id: unknown): id is string => typeof id === 'string' && CUSTOM_ID.test(id);
/** An asset id is a preset or a custom image: never a URL, never a path. */
export const isAssetId = (id: unknown): id is string => isPresetId(id) || isCustomImageId(id);

export function findPreset(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}

export const PRESET_SIZE = { width: 1280, height: 720 } as const;

interface GradientCtx {
  fillStyle: unknown;
  strokeStyle: unknown;
  globalAlpha: number;
  lineWidth: number;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void };
  fillRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
}

/** Paint `preset` on a canvas of `width`x`height`. Returns the canvas, or `null` when no 2D context is available. */
export function paintPreset<C extends { width: number; height: number; getContext(kind: '2d'): unknown }>(preset: Preset, canvas: C): C | null {
  const ctx = canvas.getContext('2d') as GradientCtx | null;
  if (ctx === null) return null;
  const { width: w, height: h } = canvas;
  const [a, b] = preset.stops;
  if (preset.kind === 'gradient') {
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, a);
    g.addColorStop(1, b);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    return canvas;
  }
  ctx.fillStyle = a;
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = b;
  ctx.globalAlpha = 0.08;
  ctx.lineWidth = 1;
  const step = 64;
  ctx.beginPath();
  for (let x = step; x < w; x += step) {
    ctx.moveTo(x + 0.5, 0);
    ctx.lineTo(x + 0.5, h);
  }
  for (let y = step; y < h; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;
  return canvas;
}

/** Render a preset into a fresh canvas from `createCanvas` (the caller turns it into a bitmap and drops it). */
export function renderPreset(id: string, createCanvas: CanvasFactory): ReturnType<CanvasFactory> | null {
  const preset = findPreset(id);
  if (preset === undefined) return null;
  const canvas = createCanvas(PRESET_SIZE.width, PRESET_SIZE.height);
  return paintPreset(preset, canvas as ReturnType<CanvasFactory> & { getContext(kind: '2d'): unknown });
}
