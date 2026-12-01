import { afterEach, describe, expect, it, vi } from 'vitest';

import { minimumDim, parseColor, BASE_PALETTES } from '../../ui/themeTokens';
import { dimPercent, readRoomPalette, roomDimFloor, sampleLuminance } from './roomBackgroundState';

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('style');
});

const stubCanvas = (data: Uint8ClampedArray | 'throw' | 'none'): void => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((): unknown => {
    if (data === 'none') return null;
    return {
      drawImage: () => {
        if (data === 'throw') throw new Error('tainted');
      },
      getImageData: () => ({ data }),
    };
  }) as unknown as HTMLCanvasElement['getContext']);
};
const img = (): HTMLImageElement => document.createElement('img');
const fill = (r: number, g: number, b: number): Uint8ClampedArray => Uint8ClampedArray.from({ length: 16 * 9 * 4 }, (_, i) => [r, g, b, 255][i % 4] ?? 0);

describe('sampleLuminance', () => {
  it('is about 1 for a white picture and 0 for a black one', () => {
    stubCanvas(fill(255, 255, 255));
    expect(sampleLuminance(img())).toBeCloseTo(1, 3);
    stubCanvas(fill(0, 0, 0));
    expect(sampleLuminance(img())).toBe(0);
  });

  it('averages the pixels in light, not in codes', () => {
    const half = fill(0, 0, 0);
    for (let i = 0; i < half.length / 2; i += 4) half.set([255, 255, 255, 255], i);
    stubCanvas(half);
    expect(sampleLuminance(img())).toBeCloseTo(0.5, 1);
  });

  it('is null when there is no canvas, when the picture is tainted, or when there are no pixels', () => {
    stubCanvas('none');
    expect(sampleLuminance(img())).toBeNull();
    stubCanvas('throw');
    expect(sampleLuminance(img())).toBeNull();
    stubCanvas(new Uint8ClampedArray(0));
    expect(sampleLuminance(img())).toBeNull();
  });
});

describe('readRoomPalette', () => {
  it('reads the tokens the page has, themes included', () => {
    document.documentElement.style.setProperty('--text-secondary', '#102030');
    expect(readRoomPalette().text).toMatchObject({ r: 16, g: 32, b: 48 });
    expect(readRoomPalette().muted).toMatchObject({ r: 110, g: 106, b: 97 }); // the muted colour of the dark base
  });

  it('falls back to the palette of the base when the stylesheet is not there', () => {
    expect(readRoomPalette().canvas).toMatchObject({ r: 18, g: 20, b: 23 });
    document.documentElement.setAttribute('data-theme', 'light');
    expect(readRoomPalette().canvas).toMatchObject({ r: 242, g: 239, b: 233 });
  });
});

describe('roomDimFloor', () => {
  const palette = (base: 'dark' | 'light') => ({
    text: parseColor(BASE_PALETTES[base]['--text-secondary']) as NonNullable<ReturnType<typeof parseColor>>,
    muted: parseColor(BASE_PALETTES[base]['--text-muted']) as NonNullable<ReturnType<typeof parseColor>>,
    canvas: parseColor(BASE_PALETTES[base]['--bg-canvas']) as NonNullable<ReturnType<typeof parseColor>>,
  });

  it('is the larger of the two constraints: secondary text at 4.5:1 and muted text at 3:1', () => {
    for (const base of ['dark', 'light'] as const) {
      const p = palette(base);
      for (const luminance of [0, 0.05, 0.2, 0.35, 0.5, 0.8, 1]) {
        const secondary = minimumDim(luminance, p.text, p.canvas, 4.5);
        const muted = minimumDim(luminance, p.muted, p.canvas, 3);
        expect(roomDimFloor(luminance, p), `${base} ${String(luminance)}`).toBe(Math.max(secondary, muted));
      }
    }
  });

  it('asks for more than the secondary text alone where the muted text is the harder one', () => {
    // the muted colour of the dark theme is close to mid grey: a picture of that luminance hurts it first
    const p = palette('dark');
    const found = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4].some((l) => roomDimFloor(l, p) > minimumDim(l, p.text, p.canvas, 4.5));
    expect(found).toBe(true);
  });

  it('never goes past the cap', () => {
    expect(roomDimFloor(1, palette('dark'))).toBeLessThanOrEqual(0.8);
  });
});

describe('dimPercent', () => {
  it('stops at 80', () => {
    expect([dimPercent(0), dimPercent(0.45), dimPercent(1), dimPercent(-1)]).toEqual([0, 45, 80, 0]);
  });
});
