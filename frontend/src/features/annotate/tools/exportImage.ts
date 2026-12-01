/**
 * Export of the annotated picture (PNG, PDF): the frame of the shared screen (when the browser lets the canvas read it) with the stored
 * annotations drawn over it by the same renderer as the overlay. Canvas, encoder and download are injected: tests run without a browser.
 */
import type { PdfImage, ScreenView, Size } from '../../../app/services';
import { drawAnnotations, type Theme } from './render';

export type ExportKind = 'png' | 'pdf';

/** The longer side of an exported picture never exceeds this (a 5K share is enough; a 16K canvas can fail to allocate). */
export const EXPORT_SIDE_MAX = 4096;
export const JPEG_QUALITY = 0.92;
/** Used when the stream has no size yet (no frame decoded): a 16:9 picture. */
export const FALLBACK_SIZE: Size = { width: 1280, height: 720 };

export interface ExportDeps {
  createCanvas(width: number, height: number): HTMLCanvasElement;
  encodePdf(image: PdfImage): Uint8Array<ArrayBuffer>;
  download(blob: Blob, fileName: string): void;
  /** Wall clock for the file name. */
  now(): number;
}

export interface ExportSource {
  /** The element showing the screen; its frame is the background (none: a flat `background`). */
  readonly video: HTMLVideoElement | null;
  readonly view: ScreenView;
  readonly theme: Theme;
  /** Resolved colour behind the annotations when no frame can be drawn (the `--bg-surface` token). */
  readonly background: string;
}

export type ExportOutcome = { readonly ok: true; readonly fileName: string } | { readonly ok: false; readonly reason: 'nothing' | 'canvas' | 'encode' };

const pad = (n: number): string => String(n).padStart(2, '0');

export function exportFileName(kind: ExportKind, at: number): string {
  const d = new Date(at);
  return `aedes-annotations-${String(d.getUTCFullYear())}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}.${kind}`;
}

export function exportSize(video: HTMLVideoElement | null): Size {
  const w = video?.videoWidth ?? 0;
  const h = video?.videoHeight ?? 0;
  if (!(w > 0) || !(h > 0)) return FALLBACK_SIZE;
  const scale = Math.min(1, EXPORT_SIDE_MAX / Math.max(w, h));
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> =>
  new Promise((resolve) => {
    canvas.toBlob(resolve, type, quality);
  });

export async function exportAnnotated(kind: ExportKind, src: ExportSource, deps: ExportDeps): Promise<ExportOutcome> {
  if (src.view.shapes.length === 0 && src.view.texts.length === 0) return { ok: false, reason: 'nothing' };
  const size = exportSize(src.video);
  const canvas = deps.createCanvas(size.width, size.height);
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return { ok: false, reason: 'canvas' };
  ctx.fillStyle = src.background;
  ctx.fillRect(0, 0, size.width, size.height);
  if (src.video !== null && src.video.videoWidth > 0) {
    try {
      ctx.drawImage(src.video, 0, 0, size.width, size.height);
    } catch {
      // a frame that cannot be read leaves the flat background: the annotations are still exported
    }
  }
  drawAnnotations(ctx, src.view, { x: 0, y: 0, width: size.width, height: size.height }, { theme: src.theme, now: deps.now(), live: false });
  const fileName = exportFileName(kind, deps.now());
  try {
    if (kind === 'png') {
      const blob = await toBlob(canvas, 'image/png');
      if (blob === null) return { ok: false, reason: 'encode' };
      deps.download(blob, fileName);
      return { ok: true, fileName };
    }
    const jpeg = await toBlob(canvas, 'image/jpeg', JPEG_QUALITY);
    if (jpeg === null) return { ok: false, reason: 'encode' };
    const bytes = deps.encodePdf({ jpeg: new Uint8Array(await jpeg.arrayBuffer()), width: size.width, height: size.height });
    deps.download(new Blob([bytes], { type: 'application/pdf' }), fileName);
    return { ok: true, fileName };
  } catch {
    return { ok: false, reason: 'encode' };
  }
}
