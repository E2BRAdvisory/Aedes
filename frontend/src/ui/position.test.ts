import { describe, expect, it } from 'vitest';

import { computePosition } from './internal/position';

const viewport = { width: 1000, height: 800 };
const floating = { width: 100, height: 40 };
const anchor = { left: 450, top: 400, width: 100, height: 36 };

describe('computePosition', () => {
  it('centres on the requested side with the offset', () => {
    expect(computePosition({ anchor, floating, viewport, placement: 'top' })).toEqual({ x: 450, y: 352, placement: 'top' });
    expect(computePosition({ anchor, floating, viewport, placement: 'bottom' })).toEqual({ x: 450, y: 444, placement: 'bottom' });
  });

  it('flips to the opposite side when it does not fit and the other does', () => {
    const nearTop = { ...anchor, top: 10 };
    expect(computePosition({ anchor: nearTop, floating, viewport, placement: 'top' }).placement).toBe('bottom');
    const nearBottom = { ...anchor, top: 760 };
    expect(computePosition({ anchor: nearBottom, floating, viewport, placement: 'bottom' }).placement).toBe('top');
  });

  it('keeps the requested side when neither fits, and clamps into the viewport', () => {
    const tiny = { width: 100, height: 100 };
    const result = computePosition({ anchor: { left: 0, top: 10, width: 20, height: 20 }, floating: tiny, viewport: { width: 200, height: 100 }, placement: 'top' });
    expect(result.placement).toBe('top');
    expect(result.y).toBeGreaterThanOrEqual(8);
    expect(result.x).toBeGreaterThanOrEqual(8);
  });

  it('clamps horizontally so that the box stays inside the viewport margin', () => {
    const edge = { ...anchor, left: 990, width: 10 };
    const { x } = computePosition({ anchor: edge, floating, viewport, placement: 'top' });
    expect(x + floating.width).toBeLessThanOrEqual(viewport.width - 8);
  });

  it('treats start/end as logical: they swap in RTL', () => {
    expect(computePosition({ anchor, floating, viewport, placement: 'start' })).toMatchObject({ x: 342, placement: 'start' });
    expect(computePosition({ anchor, floating, viewport, placement: 'end' })).toMatchObject({ x: 558, placement: 'end' });
    expect(computePosition({ anchor, floating, viewport, placement: 'start', rtl: true })).toMatchObject({ x: 558, placement: 'start' });
    expect(computePosition({ anchor, floating, viewport, placement: 'end', rtl: true })).toMatchObject({ x: 342, placement: 'end' });
  });

  it('aligns to the start edge of the anchor (menus), mirrored in RTL', () => {
    expect(computePosition({ anchor, floating, viewport, placement: 'bottom', align: 'start' }).x).toBe(450);
    expect(computePosition({ anchor, floating, viewport, placement: 'bottom', align: 'start', rtl: true }).x).toBe(450 + 100 - floating.width);
  });

  it('flips start to the other side in RTL when it does not fit, reporting the logical placement', () => {
    const nearLeft = { ...anchor, left: 20 };
    expect(computePosition({ anchor: nearLeft, floating, viewport, placement: 'start' }).placement).toBe('end');
  });
});
