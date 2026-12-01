/**
 * PDF import (pdf.js, Apache-2.0), lazy. A PDF is never turned into images wholesale: the file is bounded (`PDF_FILE_MAX_BYTES`,
 * and read once into memory), the page count is read, and only the page the user picks is rasterised, one at a time, at most
 * `IMPORT_MAX_EDGE` pixels on its longer side (a 100-page document is a page picker, not 100 bitmaps). The result is a data
 * URL that goes through the same image path as a picked file (`fitDataUrl`, then the reduction of the model if needed).
 *
 * The parser runs in a worker served from the bundle (`pdf.worker.ts`, looked up in `/asset-manifest.json`): nothing comes
 * from a CDN (CSP `script-src 'self'`). Rendering runs on the main thread (`disableWorkerRendering`), PDF scripting and XFA are
 * off and `eval` is not used (`isEvalSupported: false`). Fonts that a PDF does not embed fall back to the system fonts and the
 * wasm image decoders (JPX, JBIG2) are not shipped yet (see the report): such pages render without those parts.
 */
import { IMPORT_MAX_EDGE, PDF_FILE_MAX_BYTES, PDF_MAX_PAGES } from './constants';

export type PdfRefusal = 'type' | 'size' | 'password' | 'invalid' | 'too_many_pages' | 'unavailable';

export interface PdfPageImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

export interface PdfDocument {
  readonly numPages: number;
  /** Rasterises page `n` (1-based) alone; `null` when it cannot be drawn. */
  renderPage(n: number): Promise<PdfPageImage | null>;
  destroy(): Promise<void>;
}

export type PdfOpenResult = { readonly ok: true; readonly doc: PdfDocument } | { readonly ok: false; readonly reason: PdfRefusal };

export interface PdfLoader {
  open(data: Uint8Array): Promise<PdfOpenResult>;
}

/** Cheap checks before a byte is read. */
export function checkPdfFile(file: { readonly type: string; readonly name: string; readonly size: number }): 'type' | 'size' | null {
  const looksPdf = file.type === 'application/pdf' || (file.type === '' && /\.pdf$/i.test(file.name));
  if (!looksPdf) return 'type';
  return file.size > PDF_FILE_MAX_BYTES ? 'size' : null;
}

/** Whether a file is a PDF by what the browser says about it. */
export const isPdfFile = (file: { readonly type: string; readonly name: string }): boolean => file.type === 'application/pdf' || (file.type === '' && /\.pdf$/i.test(file.name));

// ---- pdf.js ----------------------------------------------------------------------------------------------------------

interface PdfJsPage {
  getViewport(options: { scale: number }): { width: number; height: number };
  render(parameters: { canvas: HTMLCanvasElement; viewport: unknown }): { promise: Promise<void> };
  cleanup(): void;
}
interface PdfJsDocument {
  numPages: number;
  getPage(n: number): Promise<PdfJsPage>;
}
interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(source: Record<string, unknown>): { promise: Promise<PdfJsDocument>; destroy(): Promise<void> };
}

/** Logical name of the worker entry in `asset-manifest.json` (`build.mjs` names entries after their path under `src/`). */
export const PDF_WORKER_KEY = 'features/whiteboard/pdf.worker';

/** The worker URL from the manifest: a same-origin path ending in `.js`; rejects on anything else. */
export async function resolvePdfWorkerUrl(fetchFn: typeof fetch = (...a) => fetch(...a)): Promise<string> {
  const res = await fetchFn('/asset-manifest.json', { credentials: 'same-origin', cache: 'no-cache' });
  if (!res.ok) throw new Error('manifest unavailable');
  const body: unknown = await res.json();
  const entries = typeof body === 'object' && body !== null ? (body as { entries?: unknown }).entries : undefined;
  const entry = typeof entries === 'object' && entries !== null ? (entries as Record<string, unknown>)[PDF_WORKER_KEY] : undefined;
  const js = typeof entry === 'object' && entry !== null ? (entry as { js?: unknown }).js : undefined;
  if (typeof js !== 'string' || !/^\/[A-Za-z0-9._/-]+\.js$/.test(js) || js.startsWith('//') || js.includes('..')) throw new Error('worker entry missing');
  return js;
}

export interface PdfEnv {
  loadModule(): Promise<PdfJsModule>;
  workerUrl(): Promise<string>;
  createCanvas(width: number, height: number): HTMLCanvasElement;
}

const browserPdfEnv: PdfEnv = {
  loadModule: () => import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as Promise<PdfJsModule>,
  workerUrl: () => resolvePdfWorkerUrl(),
  createCanvas: (width, height) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  },
};

const isPasswordError = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'PasswordException';

export function createPdfLoader(env: PdfEnv = browserPdfEnv): PdfLoader {
  return {
    async open(data) {
      let pdfjs: PdfJsModule;
      try {
        pdfjs = await env.loadModule();
        pdfjs.GlobalWorkerOptions.workerSrc = await env.workerUrl();
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      const task = pdfjs.getDocument({ data, isEvalSupported: false, enableXfa: false, disableWorkerRendering: true, useSystemFonts: true });
      let doc: PdfJsDocument;
      try {
        doc = await task.promise;
      } catch (e: unknown) {
        await task.destroy().catch(() => undefined);
        return { ok: false, reason: isPasswordError(e) ? 'password' : 'invalid' };
      }
      // the document is released through its LOADING TASK (`PDFDocumentProxy` has no destroy): it ends the worker and the transport
      const release = (): Promise<void> => task.destroy().catch(() => undefined);
      if (!Number.isInteger(doc.numPages) || doc.numPages < 1) {
        await release();
        return { ok: false, reason: 'invalid' };
      }
      if (doc.numPages > PDF_MAX_PAGES) {
        await release();
        return { ok: false, reason: 'too_many_pages' };
      }
      return {
        ok: true,
        doc: {
          numPages: doc.numPages,
          async renderPage(n) {
            if (!Number.isInteger(n) || n < 1 || n > doc.numPages) return null;
            try {
              const page = await doc.getPage(n);
              const base = page.getViewport({ scale: 1 });
              const scale = Math.min(4, IMPORT_MAX_EDGE / Math.max(base.width, base.height, 1));
              const viewport = page.getViewport({ scale });
              const width = Math.max(1, Math.round(viewport.width));
              const height = Math.max(1, Math.round(viewport.height));
              const canvas = env.createCanvas(width, height);
              const ctx = canvas.getContext('2d');
              if (!ctx) return null;
              // pages are drawn on white: a PDF has no background of its own
              ctx.fillStyle = '#FFFFFF';
              ctx.fillRect(0, 0, width, height);
              await page.render({ canvas, viewport }).promise;
              page.cleanup();
              const src = canvas.toDataURL('image/jpeg', 0.9);
              canvas.width = 0;
              canvas.height = 0;
              return { src, width, height };
            } catch {
              return null;
            }
          },
          destroy: release,
        },
      };
    },
  };
}

export const browserPdfLoader: PdfLoader = createPdfLoader();
