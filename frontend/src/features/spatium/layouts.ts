/**
 * Pure geometry of the advanced Spatium layouts (P5-T21): screen + camera (separate / pip / split), the pip corners,
 * drag snapping, the mobile stage strip and the zoom/pan maths. No React, no DOM: every function takes plain numbers
 * and is table-tested. `layout.ts` keeps the grid maths; this file never duplicates it.
 */
import type { ScreenCameraLayout as StoredScreenCameraLayout } from '../../store/settingsStore';
import { ZOOM_MAX, ZOOM_MIN, type Corner } from '../../store/viewStore';

export { ZOOM_MAX, ZOOM_MIN, type Corner };

// ---------------------------------------------------------------------------------------------------------------
// Screen + camera
// ---------------------------------------------------------------------------------------------------------------

/** `separate`: camera is an ordinary tile next to the screen stage; `pip`: floating over it; `split`: side by side. */
export type ScreenCameraMode = 'separate' | 'pip' | 'split';

/** The persisted preference is called overlay/side/stack; these are the layouts it selects. */
export function toScreenCameraMode(stored: StoredScreenCameraLayout): ScreenCameraMode {
  switch (stored) {
    case 'overlay':
      return 'pip';
    case 'side':
      return 'split';
    case 'stack':
      return 'separate';
  }
}

export function fromScreenCameraMode(mode: ScreenCameraMode): StoredScreenCameraLayout {
  return mode === 'pip' ? 'overlay' : mode === 'split' ? 'side' : 'stack';
}

export interface Box {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export const CORNERS: readonly Corner[] = ['tl', 'tr', 'bl', 'br'];

export const PIP_MARGIN_PX = 12;
export const PIP_WIDTH_FRACTION = 0.25;
export const PIP_MIN_WIDTH_PX = 120;
export const PIP_MAX_WIDTH_PX = 320;
export const PIP_ASPECT = 16 / 9;
/** Share of the stage given to the screen in split mode. */
export const SPLIT_SCREEN_SHARE = 0.72;

/** Size of the floating camera: a quarter of the stage width, within sane bounds and never larger than the stage. */
export function pipSize(rawBox: Box): Box {
  const box = safeBox(rawBox);
  const maxW = Math.max(0, box.width - 2 * PIP_MARGIN_PX);
  const raw = Math.min(PIP_MAX_WIDTH_PX, Math.max(PIP_MIN_WIDTH_PX, box.width * PIP_WIDTH_FRACTION));
  let width = Math.min(raw, maxW);
  let height = width / PIP_ASPECT;
  const maxH = Math.max(0, box.height - 2 * PIP_MARGIN_PX);
  if (height > maxH) {
    height = maxH;
    width = height * PIP_ASPECT;
  }
  return { width: Math.round(width), height: Math.round(height) };
}

/**
 * Corners are PHYSICAL (`tl` is always top-left, also with `dir="rtl"`): the geometry is measured from the left edge and
 * the CSS anchors the pip with `left`/`top`, never with logical insets.
 */
/** Top-left position of a pip of `size` docked in `corner`. */
export function pipPosition(corner: Corner, rawBox: Box, rawSize: Box, margin = PIP_MARGIN_PX): Point {
  const box = safeBox(rawBox);
  const size = safeBox(rawSize);
  const right = Math.max(margin, box.width - size.width - margin);
  const bottom = Math.max(margin, box.height - size.height - margin);
  return { x: corner === 'tl' || corner === 'bl' ? margin : right, y: corner === 'tl' || corner === 'tr' ? margin : bottom };
}

/** Keeps a free-dragged pip fully inside the stage (margin included). */
export function clampPip(rawPosition: Point, rawBox: Box, rawSize: Box, margin = PIP_MARGIN_PX): Point {
  const box = safeBox(rawBox);
  const size = safeBox(rawSize);
  const position = { x: Number.isFinite(rawPosition.x) ? rawPosition.x : margin, y: Number.isFinite(rawPosition.y) ? rawPosition.y : margin };
  const maxX = Math.max(margin, box.width - size.width - margin);
  const maxY = Math.max(margin, box.height - size.height - margin);
  return { x: clamp(position.x, margin, maxX), y: clamp(position.y, margin, maxY) };
}

/** Corner nearest to the centre of the dragged pip: the snap target on release. */
export function snapCorner(position: Point, box: Box, size: Box): Corner {
  const cx = position.x + size.width / 2;
  const cy = position.y + size.height / 2;
  const right = cx > box.width / 2;
  const bottom = cy > box.height / 2;
  return bottom ? (right ? 'br' : 'bl') : right ? 'tr' : 'tl';
}

export type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

/** Keyboard alternative to dragging: an arrow moves the pip to the neighbouring corner (no-op at the edge). */
export function cornerStep(corner: Corner, key: ArrowKey): Corner {
  const left = corner === 'tl' || corner === 'bl';
  const top = corner === 'tl' || corner === 'tr';
  const nextLeft = key === 'ArrowLeft' ? true : key === 'ArrowRight' ? false : left;
  const nextTop = key === 'ArrowUp' ? true : key === 'ArrowDown' ? false : top;
  return nextTop ? (nextLeft ? 'tl' : 'tr') : nextLeft ? 'bl' : 'br';
}

/** Split orientation follows the stage: wide boxes put the camera beside the screen, tall ones under it. */
export function splitDirection(box: Box): 'row' | 'column' {
  return box.width >= box.height ? 'row' : 'column';
}

// ---------------------------------------------------------------------------------------------------------------
// Mobile screen stage
// ---------------------------------------------------------------------------------------------------------------

/** Where the thumbnail strip goes under the mobile screen stage: under it in portrait, beside it in landscape. */
export function mobileStripEdge(box: Box): 'bottom' | 'right' {
  return box.width > box.height * 1.1 ? 'right' : 'bottom';
}

// ---------------------------------------------------------------------------------------------------------------
// Zoom and pan
// ---------------------------------------------------------------------------------------------------------------

/** Multiplicative step of the menu's zoom in / zoom out. */
export const ZOOM_STEP = 1.25;

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return ZOOM_MIN;
  return clamp(scale, ZOOM_MIN, ZOOM_MAX);
}

/** One menu step; the result snaps to exactly 1 near the bottom so "zoom out" really returns to the fitted view. */
export function stepZoom(scale: number, direction: 'in' | 'out'): number {
  const next = clampZoom(direction === 'in' ? scale * ZOOM_STEP : scale / ZOOM_STEP);
  return next < 1.05 ? ZOOM_MIN : Math.round(next * 100) / 100;
}

export interface ZoomView {
  scale: number;
  /** Translation in px of the content centre (transform-origin is the centre of the box). */
  x: number;
  y: number;
}

export const IDENTITY_ZOOM: ZoomView = { scale: 1, x: 0, y: 0 };

/** The content never leaves the box: at scale s the centre may move by (s - 1) / 2 of the box on each axis. */
export function clampPan(view: ZoomView, box: Box): ZoomView {
  const scale = clampZoom(view.scale);
  if (scale <= ZOOM_MIN) return IDENTITY_ZOOM;
  const maxX = (box.width * (scale - 1)) / 2;
  const maxY = (box.height * (scale - 1)) / 2;
  return { scale, x: clamp(view.x, -maxX, maxX), y: clamp(view.y, -maxY, maxY) };
}

/** `focal` is relative to the centre of the box. The content point under it stays under it while the scale changes. */
export function zoomAround(view: ZoomView, nextScale: number, focal: Point, box: Box): ZoomView {
  const scale = clampZoom(nextScale);
  const ratio = scale / view.scale;
  return clampPan({ scale, x: focal.x - (focal.x - view.x) * ratio, y: focal.y - (focal.y - view.y) * ratio }, box);
}

export interface PinchStart {
  view: ZoomView;
  distance: number;
  /** Midpoint of the two pointers relative to the centre of the box. */
  midpoint: Point;
}

/** Zoom/pan for a pinch that started as `start` and is now at `distance` / `midpoint`: scale follows the spread, pan the midpoint. */
export function pinchView(start: PinchStart, distance: number, midpoint: Point, box: Box): ZoomView {
  if (!(start.distance > 0) || !(distance > 0)) return start.view;
  const scale = clampZoom(start.view.scale * (distance / start.distance));
  const ratio = scale / start.view.scale;
  return clampPan(
    {
      scale,
      x: midpoint.x - (start.midpoint.x - start.view.x) * ratio,
      y: midpoint.y - (start.midpoint.y - start.view.y) * ratio,
    },
    box,
  );
}

/** Zoom is reset only when the width changed (rotation, resize); a height-only change (soft keyboard, browser bars) keeps it. */
export function shouldResetZoom(previousWidth: number, nextWidth: number): boolean {
  if (!(previousWidth > 0) || !(nextWidth > 0)) return false;
  return Math.abs(previousWidth - nextWidth) >= 1;
}

export function distanceBetween(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// ---------------------------------------------------------------------------------------------------------------
// Volume
// ---------------------------------------------------------------------------------------------------------------

/** Slider position (0..100, integer) to the 0..1 volume of a media element. */
export function percentToVolume(percent: number): number {
  return Number.isFinite(percent) ? clamp(Math.round(percent), 0, 100) / 100 : 1;
}

export function volumeToPercent(volume: number): number {
  return Number.isFinite(volume) ? Math.round(clamp(volume, 0, 1) * 100) : 100;
}

/** NaN, Infinity and negative extents become 0: the pip maths then yields the margin, never NaN. */
function safeBox(box: Box): Box {
  const ok = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);
  return { width: ok(box.width), height: ok(box.height) };
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}
