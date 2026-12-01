import { describe, expect, it } from 'vitest';

import { SHAPE_POINTS_TARGET, shapePointsOf, simplifyPoints } from './simplify';

const line = (n: number) => Array.from({ length: n }, (_, i) => ({ x: i / (n - 1), y: 0.5 }));

describe('simplifyPoints', () => {
  it('a straight line collapses to its two ends; the ends are always kept', () => {
    expect(simplifyPoints(line(500), 0.0005)).toEqual([{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }]);
  });

  it('a corner is kept, a tiny wobble is not', () => {
    const corner = [{ x: 0, y: 0 }, { x: 0.5, y: 0.0001 }, { x: 1, y: 0 }, { x: 1, y: 0.5 }, { x: 1, y: 1 }];
    expect(simplifyPoints(corner, 0.0005)).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
  });

  it('one or two points come back as they are; a very long stroke does not overflow the stack', () => {
    expect(simplifyPoints([{ x: 0.2, y: 0.2 }], 0.1)).toEqual([{ x: 0.2, y: 0.2 }]);
    const zigzag = Array.from({ length: 3000 }, (_, i) => ({ x: i / 3000, y: i % 2 === 0 ? 0.2 : 0.8 }));
    expect(simplifyPoints(zigzag, 0.0005).length).toBeGreaterThan(2900);
  });
});

describe('shapePointsOf', () => {
  it('quantises to four decimals and drops consecutive duplicates', () => {
    expect(shapePointsOf([{ x: 0.123456, y: 0.2 }, { x: 0.12341, y: 0.2 }, { x: 0.9, y: 0.9 }])).toEqual([{ x: 0.1235, y: 0.2 }, { x: 0.9, y: 0.9 }]);
  });

  it('a dot (one sample) is two equal points, so it is a valid shape', () => {
    expect(shapePointsOf([{ x: 0.4, y: 0.4 }])).toEqual([{ x: 0.4, y: 0.4 }, { x: 0.4, y: 0.4 }]);
    expect(shapePointsOf([])).toHaveLength(2);
  });

  it('a noisy stroke of thousands of samples is reduced under the target, keeping its shape', () => {
    const noisy = Array.from({ length: 5000 }, (_, i) => ({ x: i / 5000, y: 0.5 + 0.3 * Math.sin(i / 200) + (i % 3) * 0.0002 }));
    const out = shapePointsOf(noisy);
    expect(out.length).toBeLessThanOrEqual(SHAPE_POINTS_TARGET);
    expect(out.length).toBeGreaterThan(10);
    expect(out[0]?.x).toBe(0);
    for (const p of out) expect(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1).toBe(true);
  });

  it('a stroke of tens of thousands of samples is thinned first, and keeps its last point', () => {
    const huge = Array.from({ length: 60_000 }, (_, i) => ({ x: i / 59_999, y: i % 2 === 0 ? 0.2 : 0.8 }));
    const out = shapePointsOf(huge);
    expect(out.length).toBeLessThanOrEqual(SHAPE_POINTS_TARGET);
    expect(out[out.length - 1]?.x).toBe(1);
  });

  it('a hard-to-reduce stroke is still cut to the target (tolerance grows, then truncation as the last resort)', () => {
    const zigzag = Array.from({ length: 1200 }, (_, i) => ({ x: i / 1200, y: i % 2 === 0 ? 0 : 1 }));
    expect(shapePointsOf(zigzag, 100).length).toBeLessThanOrEqual(100);
  });
});
