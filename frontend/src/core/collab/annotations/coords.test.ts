import { describe, expect, it } from 'vitest';

import { clamp01, contentRect, denormalize, insideContent, normalize, normalizeClamped, quantize, type Rect, type Size } from './coords';

/** Deterministic pseudo-random numbers (mulberry32): the property tests must not depend on Math.random. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sizeFrom = (r: () => number, lo: number, hi: number): Size => ({ width: lo + r() * (hi - lo), height: lo + r() * (hi - lo) });
const rect = (c: Size, i: Size): Rect => {
  const out = contentRect(c, i);
  if (out === null) throw new Error('no rect');
  return out;
};

describe('contentRect (the letterboxed picture inside the element)', () => {
  it('a 16:9 picture in a square box has bars above and below', () => {
    expect(contentRect({ width: 800, height: 800 }, { width: 1600, height: 900 })).toEqual({ x: 0, y: 175, width: 800, height: 450 });
  });

  it('a 16:9 picture in a wide box has bars at the sides', () => {
    expect(contentRect({ width: 1600, height: 450 }, { width: 1600, height: 900 })).toEqual({ x: 400, y: 0, width: 800, height: 450 });
  });

  it('cover fills the box and crops: the rectangle is larger than the box and starts off it', () => {
    const r = contentRect({ width: 800, height: 800 }, { width: 1600, height: 900 }, 'cover');
    expect(r?.height).toBe(800);
    expect(r?.width).toBeCloseTo(1422.2222, 3);
    expect(r?.x).toBeLessThan(0);
    expect(r?.y).toBe(0);
  });

  it.each([
    [{ width: 0, height: 100 }, { width: 10, height: 10 }],
    [{ width: 100, height: 100 }, { width: 0, height: 10 }],
    [{ width: Number.NaN, height: 100 }, { width: 10, height: 10 }],
    [{ width: 100, height: Number.POSITIVE_INFINITY }, { width: 10, height: 10 }],
    [{ width: -5, height: 100 }, { width: 10, height: 10 }],
  ])('an unknown or degenerate size gives no rectangle (%j, %j)', (c, i) => {
    expect(contentRect(c, i)).toBeNull();
  });

  it('property: the rectangle keeps the aspect ratio of the picture, is centred and fits (contain) or covers (cover) the box', () => {
    const r = rng(7);
    for (let n = 0; n < 500; n++) {
      const c = sizeFrom(r, 50, 4000);
      const i = sizeFrom(r, 100, 8000);
      const fit = rect(c, i);
      expect(fit.width / fit.height).toBeCloseTo(i.width / i.height, 9);
      expect(fit.x + fit.width / 2).toBeCloseTo(c.width / 2, 6);
      expect(fit.y + fit.height / 2).toBeCloseTo(c.height / 2, 6);
      expect(fit.width).toBeLessThanOrEqual(c.width + 1e-6);
      expect(fit.height).toBeLessThanOrEqual(c.height + 1e-6);
      expect(Math.abs(fit.width - c.width) < 1e-6 || Math.abs(fit.height - c.height) < 1e-6).toBe(true);
      const cover = contentRect(c, i, 'cover');
      expect(cover?.width).toBeGreaterThanOrEqual(c.width - 1e-6);
      expect(cover?.height).toBeGreaterThanOrEqual(c.height - 1e-6);
    }
  });
});

describe('normalised coordinates', () => {
  it('property: normalize(denormalize(p)) is p, on any rectangle', () => {
    const r = rng(11);
    for (let n = 0; n < 1000; n++) {
      const box = rect(sizeFrom(r, 50, 4000), sizeFrom(r, 100, 8000));
      const p = { x: r(), y: r() };
      const back = normalize(denormalize(p, box), box);
      expect(back.x).toBeCloseTo(p.x, 9);
      expect(back.y).toBeCloseTo(p.y, 9);
    }
  });

  it('property: a resize or a letterbox change keeps the position inside the picture (the point is on the same pixel of the content)', () => {
    const r = rng(13);
    for (let n = 0; n < 500; n++) {
      const picture = sizeFrom(r, 200, 4000);
      const before = rect(sizeFrom(r, 80, 3000), picture);
      const after = rect(sizeFrom(r, 80, 3000), picture); // another box: another letterbox, other bars
      const p = { x: r(), y: r() };
      for (const box of [before, after]) {
        const px = denormalize(p, box);
        // the fraction of the picture covered up to the point is the normalised coordinate, whatever the bars are
        expect((px.x - box.x) / box.width).toBeCloseTo(p.x, 9);
        expect((px.y - box.y) / box.height).toBeCloseTo(p.y, 9);
        expect(insideContent(px, box)).toBe(true);
      }
    }
  });

  it('the normalised coordinate over the picture differs from the one over the element whenever there are bars (why the element is not the reference)', () => {
    const container = { width: 800, height: 800 };
    const box = rect(container, { width: 1600, height: 900 }); // bars of 175 px above and below
    const pixel = { x: 400, y: 400 }; // the centre of the element
    expect(normalize(pixel, box)).toEqual({ x: 0.5, y: 0.5 });
    const pixelNearTop = { x: 400, y: 200 }; // inside the picture, a quarter of the element down
    expect(normalize(pixelNearTop, box).y).toBeCloseTo(25 / 450, 9);
    expect(pixelNearTop.y / container.height).not.toBeCloseTo(normalize(pixelNearTop, box).y, 2);
  });

  it('a pointer on a letterbox bar is outside the content; the clamped form lands on the nearest edge', () => {
    const box = rect({ width: 800, height: 800 }, { width: 1600, height: 900 });
    expect(insideContent({ x: 400, y: 100 }, box)).toBe(false);
    expect(normalize({ x: 400, y: 100 }, box).y).toBeLessThan(0);
    expect(normalizeClamped({ x: 400, y: 100 }, box)).toEqual({ x: 0.5, y: 0 });
    expect(normalizeClamped({ x: 5000, y: 900 }, box)).toEqual({ x: 1, y: 1 });
  });

  it('clamp01 and quantize keep what leaves the client inside the unit square with four decimals', () => {
    expect(clamp01(-0.2)).toBe(0);
    expect(clamp01(1.7)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);
    expect(quantize(0.123456789)).toBe(0.1235);
    expect(quantize(1.0004)).toBe(1);
    expect(quantize(-3)).toBe(0);
  });
});
