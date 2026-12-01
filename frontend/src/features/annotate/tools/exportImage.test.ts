import { describe, expect, it, vi } from 'vitest';

import type { PdfImage } from '../../../app/services';
import { EXPORT_SIDE_MAX, FALLBACK_SIZE, JPEG_QUALITY, exportAnnotated, exportFileName, exportSize, type ExportDeps } from './exportImage';
import { recorder, shape, text, viewOf } from './testing';

const THEME = { accent: 'ACCENT' };

const JPEG = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 0xff, 0xd9);

interface FakeCanvas {
  canvas: HTMLCanvasElement;
  log: string[];
  types: { type: string | undefined; quality: number | undefined }[];
  /** `drawImage` of the context. */
  drawImage: ReturnType<typeof vi.fn>;
}

function fakeCanvas(opts: { ctx?: boolean; blob?: Blob | null } = {}): FakeCanvas {
  const r = recorder();
  const drawImage = vi.fn();
  const ctx = new Proxy(r.ctx, { get: (t, k, rcv) => (k === 'drawImage' ? drawImage : Reflect.get(t, k, rcv) as unknown) });
  const types: FakeCanvas['types'] = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => (opts.ctx === false ? null : ctx),
    toBlob: (cb: (b: Blob | null) => void, type?: string, quality?: number) => {
      types.push({ type, quality });
      cb(opts.blob === undefined ? new Blob([JPEG], type === undefined ? {} : { type }) : opts.blob);
    },
  };
  return { canvas: canvas as unknown as HTMLCanvasElement, log: r.log, types, drawImage };
}

function deps(c: FakeCanvas, over: Partial<ExportDeps> = {}): ExportDeps & { downloads: { name: string; type: string }[] } {
  const downloads: { name: string; type: string }[] = [];
  return {
    createCanvas: () => c.canvas,
    encodePdf: vi.fn((img: PdfImage) => Uint8Array.from([0x25, 0x50, 0x44, 0x46, img.width & 0xff])),
    download: (blob, name) => {
      downloads.push({ name, type: blob.type });
    },
    now: () => Date.UTC(2026, 10, 25, 9, 8, 7),
    downloads,
    ...over,
  };
}

const video = (w: number, h: number): { el: HTMLVideoElement } => ({ el: { videoWidth: w, videoHeight: h } as HTMLVideoElement });
const withShape = viewOf({ shapes: [shape('a')], texts: [text('t')] });
const src = (v: HTMLVideoElement | null, view = withShape) => ({ video: v, view, theme: THEME, background: 'BG' });

describe('exportAnnotated', () => {
  it('PNG: the canvas has the size of the picture, the annotations are painted over the background, the download carries a dated name', async () => {
    const c = fakeCanvas();
    const d = deps(c);
    const out = await exportAnnotated('png', src(video(1920, 1080).el), d);
    expect(out).toEqual({ ok: true, fileName: 'aedes-annotations-20261125-090807.png' });
    expect(c.canvas.width).toBe(1920);
    expect(c.canvas.height).toBe(1080);
    expect(c.types).toEqual([{ type: 'image/png', quality: undefined }]);
    expect(c.log).toContain('fillStyle=BG');
    expect(c.log.some((l) => l.startsWith('fillText(hello world'))).toBe(true);
    expect(d.downloads).toEqual([{ name: 'aedes-annotations-20261125-090807.png', type: 'image/png' }]);
  });

  it('PDF: a JPEG goes to the one-page encoder with the size of the picture and the result is downloaded as application/pdf', async () => {
    const c = fakeCanvas();
    const encodePdf = vi.fn((img: PdfImage) => Uint8Array.from([0x25, 0x50, 0x44, 0x46, img.width & 0xff]));
    const d = deps(c, { encodePdf });
    const out = await exportAnnotated('pdf', src(video(1280, 720).el), d);
    expect(out).toMatchObject({ ok: true, fileName: 'aedes-annotations-20261125-090807.pdf' });
    expect(c.types).toEqual([{ type: 'image/jpeg', quality: JPEG_QUALITY }]);
    expect(encodePdf).toHaveBeenCalledWith(expect.objectContaining({ width: 1280, height: 720 }));
    expect(Array.from(encodePdf.mock.calls[0]?.[0].jpeg ?? [])).toEqual(Array.from(JPEG));
    expect(d.downloads).toEqual([{ name: 'aedes-annotations-20261125-090807.pdf', type: 'application/pdf' }]);
  });

  it('the frame of the video is the background; one that cannot be read leaves the flat background and still exports', async () => {
    const c = fakeCanvas();
    expect((await exportAnnotated('png', src(video(800, 600).el), deps(c))).ok).toBe(true);
    expect(c.drawImage).toHaveBeenCalledTimes(1);
    c.drawImage.mockImplementation(() => {
      throw new Error('tainted');
    });
    expect((await exportAnnotated('png', src(video(800, 600).el), deps(c))).ok).toBe(true);
  });

  it('without a video (or before its first frame) the picture is 16:9 and flat', async () => {
    const c = fakeCanvas();
    expect((await exportAnnotated('png', src(null), deps(c))).ok).toBe(true);
    expect([c.canvas.width, c.canvas.height]).toEqual([FALLBACK_SIZE.width, FALLBACK_SIZE.height]);
    expect(exportSize(video(0, 0).el)).toEqual(FALLBACK_SIZE);
  });

  it('a huge picture is scaled down so that its longer side is at most the cap', () => {
    const s = exportSize(video(8192, 4096).el);
    expect(s).toEqual({ width: EXPORT_SIDE_MAX, height: EXPORT_SIDE_MAX / 2 });
  });

  it('nothing to export is said, not an empty file; no canvas and a failed encoder are reported, never thrown', async () => {
    const c = fakeCanvas();
    expect(await exportAnnotated('png', src(null, viewOf()), deps(c))).toEqual({ ok: false, reason: 'nothing' });
    expect(await exportAnnotated('png', src(null), deps(fakeCanvas({ ctx: false })))).toEqual({ ok: false, reason: 'canvas' });
    expect(await exportAnnotated('png', src(null), deps(fakeCanvas({ blob: null })))).toEqual({ ok: false, reason: 'encode' });
    const bad = deps(fakeCanvas(), {
      encodePdf: () => {
        throw new TypeError('not a JPEG');
      },
    });
    expect(await exportAnnotated('pdf', src(null), bad)).toEqual({ ok: false, reason: 'encode' });
    expect(bad.downloads).toEqual([]);
  });

  it('an export has the stored annotations only: no live strokes, laser or selection', async () => {
    const c = fakeCanvas();
    const live = viewOf({
      shapes: [shape('a')],
      strokes: [{ key: 1, owner: 'o', drawer: 'd', tool: 'pen', color: '#ff00ff', width: 0.01, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }], open: true, updatedAt: 0, expiresAt: 9e9 }],
    });
    await exportAnnotated('png', src(null, live), deps(c));
    expect(c.log).not.toContain('strokeStyle=#ff00ff');
    expect(c.log).not.toContain('setLineDash(5,4)');
  });

  it('file names are UTC and zero padded', () => {
    expect(exportFileName('png', Date.UTC(2027, 0, 2, 3, 4, 5))).toBe('aedes-annotations-20270102-030405.png');
  });
});
