import { describe, expect, it } from 'vitest';

import {
  clampPan,
  clampPip,
  clampZoom,
  cornerStep,
  fromScreenCameraMode,
  mobileStripEdge,
  percentToVolume,
  pinchView,
  pipPosition,
  pipSize,
  shouldResetZoom,
  snapCorner,
  splitDirection,
  stepZoom,
  toScreenCameraMode,
  volumeToPercent,
  zoomAround,
  IDENTITY_ZOOM,
  PIP_MARGIN_PX,
  ZOOM_MAX,
  type ArrowKey,
  type Corner,
} from './layouts';

const box = { width: 1000, height: 600 };

describe('screen + camera mode mapping', () => {
  it.each([
    ['overlay', 'pip'],
    ['side', 'split'],
    ['stack', 'separate'],
  ] as const)('maps the stored layout %s to %s and back', (stored, mode) => {
    expect(toScreenCameraMode(stored)).toBe(mode);
    expect(fromScreenCameraMode(mode)).toBe(stored);
  });
});

describe('pip geometry', () => {
  it('is a quarter of the stage within the bounds, and never larger than the stage', () => {
    expect(pipSize({ width: 1000, height: 600 })).toEqual({ width: 250, height: 141 });
    expect(pipSize({ width: 2400, height: 1200 }).width).toBe(320);
    expect(pipSize({ width: 300, height: 200 }).width).toBe(120);
    const tiny = pipSize({ width: 100, height: 100 });
    expect(tiny.width).toBeLessThanOrEqual(100 - 2 * PIP_MARGIN_PX);
    expect(pipSize({ width: 0, height: 0 })).toEqual({ width: 0, height: 0 });
  });

  it.each([
    ['tl', { x: 12, y: 12 }],
    ['tr', { x: 738, y: 12 }],
    ['bl', { x: 12, y: 447 }],
    ['br', { x: 738, y: 447 }],
  ] as const)('docks in %s', (corner, expected) => {
    expect(pipPosition(corner, box, { width: 250, height: 141 })).toEqual(expected);
  });

  it('clamps a free drag inside the stage', () => {
    const size = { width: 250, height: 141 };
    expect(clampPip({ x: -50, y: -9 }, box, size)).toEqual({ x: 12, y: 12 });
    expect(clampPip({ x: 5000, y: 5000 }, box, size)).toEqual({ x: 738, y: 447 });
    expect(clampPip({ x: 300, y: 200 }, box, size)).toEqual({ x: 300, y: 200 });
  });

  it.each([
    [{ x: 20, y: 20 }, 'tl'],
    [{ x: 700, y: 30 }, 'tr'],
    [{ x: 30, y: 400 }, 'bl'],
    [{ x: 700, y: 400 }, 'br'],
    [{ x: 375, y: 229.5 }, 'tl'], // the exact centre of the stage resolves deterministically
  ] as const)('snaps %j to %s', (position, corner) => {
    expect(snapCorner(position, box, { width: 250, height: 141 })).toBe(corner);
  });

  it.each([
    ['tl', 'ArrowRight', 'tr'],
    ['tl', 'ArrowDown', 'bl'],
    ['tl', 'ArrowLeft', 'tl'],
    ['tl', 'ArrowUp', 'tl'],
    ['br', 'ArrowLeft', 'bl'],
    ['br', 'ArrowUp', 'tr'],
    ['br', 'ArrowRight', 'br'],
    ['bl', 'ArrowRight', 'br'],
    ['tr', 'ArrowDown', 'br'],
  ] as [Corner, ArrowKey, Corner][])('keyboard: %s + %s -> %s', (from, key, to) => {
    expect(cornerStep(from, key)).toBe(to);
  });
});

describe('pip geometry with unusable boxes', () => {
  const bad = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -50];
  it.each(bad)('stays finite for a stage extent of %f', (value) => {
    for (const b of [{ width: value, height: 600 }, { width: 1000, height: value }, { width: value, height: value }]) {
      const size = pipSize(b);
      expect(Number.isFinite(size.width) && Number.isFinite(size.height)).toBe(true);
      expect(size.width).toBeGreaterThanOrEqual(0);
      for (const corner of ['tl', 'tr', 'bl', 'br'] as const) {
        const at = pipPosition(corner, b, size);
        expect(Number.isFinite(at.x) && Number.isFinite(at.y)).toBe(true);
      }
      const clamped = clampPip({ x: 10, y: 10 }, b, { width: value, height: value });
      expect(Number.isFinite(clamped.x) && Number.isFinite(clamped.y)).toBe(true);
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('clamps a dragged position of %f to the margin range', (value) => {
    const out = clampPip({ x: value, y: value }, box, { width: 250, height: 141 });
    expect(Number.isFinite(out.x) && Number.isFinite(out.y)).toBe(true);
  });

  it('gives the margin position for an unknown stage', () => {
    expect(pipPosition('br', { width: 0, height: 0 }, { width: 0, height: 0 })).toEqual({ x: PIP_MARGIN_PX, y: PIP_MARGIN_PX });
  });
});

describe('split and mobile stage orientation', () => {
  it('splits side by side on a wide stage and stacked on a tall one', () => {
    expect(splitDirection({ width: 1200, height: 700 })).toBe('row');
    expect(splitDirection({ width: 700, height: 1200 })).toBe('column');
    expect(splitDirection({ width: 800, height: 800 })).toBe('row');
  });

  it('puts the mobile strip under the screen in portrait and beside it in landscape (orientation change flips it)', () => {
    expect(mobileStripEdge({ width: 390, height: 700 })).toBe('bottom');
    expect(mobileStripEdge({ width: 844, height: 390 })).toBe('right');
    expect(mobileStripEdge({ width: 400, height: 380 })).toBe('bottom');
  });
});

describe('zoom', () => {
  it('stays within 1x..6x and survives garbage', () => {
    expect(clampZoom(0.2)).toBe(1);
    expect(clampZoom(9)).toBe(ZOOM_MAX);
    expect(clampZoom(2.5)).toBe(2.5);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('steps by 1.25 and returns exactly to 1 near the bottom', () => {
    expect(stepZoom(1, 'in')).toBe(1.25);
    expect(stepZoom(1.25, 'out')).toBe(1);
    expect(stepZoom(1.1, 'out')).toBe(1);
    expect(stepZoom(5.5, 'in')).toBe(6);
    expect(stepZoom(6, 'in')).toBe(6);
    expect(stepZoom(1, 'out')).toBe(1);
  });

  it('limits the pan to the edges of the picture', () => {
    expect(clampPan({ scale: 2, x: 9999, y: -9999 }, box)).toEqual({ scale: 2, x: 500, y: -300 });
    expect(clampPan({ scale: 1, x: 40, y: 40 }, box)).toEqual(IDENTITY_ZOOM);
    expect(clampPan({ scale: 99, x: 0, y: 0 }, box).scale).toBe(ZOOM_MAX);
  });

  it('keeps the point under the focal where it is while zooming', () => {
    const next = zoomAround(IDENTITY_ZOOM, 2, { x: 100, y: 50 }, box);
    // content point under the focal before: (100, 50); after: p = c*s + t
    expect(100 * 2 + next.x).toBeCloseTo(100);
    expect(50 * 2 + next.y).toBeCloseTo(50);
    expect(zoomAround(next, 1, { x: 100, y: 50 }, box)).toEqual(IDENTITY_ZOOM);
  });

  it('turns a pinch into scale (capped at 6x) and pan (bounded)', () => {
    const start = { view: IDENTITY_ZOOM, distance: 100, midpoint: { x: 0, y: 0 } };
    expect(pinchView(start, 250, { x: 0, y: 0 }, box)).toEqual({ scale: 2.5, x: 0, y: 0 });
    expect(pinchView(start, 5000, { x: 0, y: 0 }, box).scale).toBe(ZOOM_MAX);
    expect(pinchView(start, 50, { x: 0, y: 0 }, box)).toEqual(IDENTITY_ZOOM);
    const moved = pinchView(start, 200, { x: 40, y: 0 }, box);
    expect(moved.x).toBeLessThanOrEqual(500);
    expect(moved.x).toBeCloseTo(40);
    expect(pinchView({ ...start, distance: 0 }, 200, { x: 0, y: 0 }, box)).toBe(start.view);
  });

  it.each([
    [390, 844, true],
    [844, 390, true],
    [390, 390, false],
    [390, 390.4, false],
    [0, 390, false],
    [390, 0, false],
  ])('reset on width change %f -> %f is %s (a height change never resets: it is not an input)', (a, b, expected) => {
    expect(shouldResetZoom(a, b)).toBe(expected);
  });
});

describe('volume', () => {
  it('converts between the slider and the element volume', () => {
    expect(percentToVolume(50)).toBe(0.5);
    expect(percentToVolume(-5)).toBe(0);
    expect(percentToVolume(400)).toBe(1);
    expect(percentToVolume(Number.NaN)).toBe(1);
    expect(volumeToPercent(0.755)).toBe(76);
    expect(volumeToPercent(2)).toBe(100);
    expect(volumeToPercent(Number.NaN)).toBe(100);
  });
});
