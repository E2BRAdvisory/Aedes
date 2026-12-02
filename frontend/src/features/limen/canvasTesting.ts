import { vi } from 'vitest';

/**
 * Test helper: happy-dom has no 2d canvas. This makes `canvas.getContext('2d')` return `context` (any object with the calls the code under test
 * makes), or `null` to say "no 2d support". Undone by `vi.restoreAllMocks()`.
 */
export function mockCanvas2d(context: object | null): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((id: string) => (id === '2d' ? context : null)) as unknown as HTMLCanvasElement['getContext']);
}

export interface PixelSink {
  last: { width: number; data: Uint8ClampedArray } | null;
  draws: number;
}

/** A context that keeps the pixels `putImageData` was given (what `drawQr` draws with). */
export function pixelSink(): PixelSink {
  const sink: PixelSink = { last: null, draws: 0 };
  mockCanvas2d({
    createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img: { width: number; data: Uint8ClampedArray }) => {
      sink.last = { width: img.width, data: new Uint8ClampedArray(img.data) };
      sink.draws++;
    },
  });
  return sink;
}
