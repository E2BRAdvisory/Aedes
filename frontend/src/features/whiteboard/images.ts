/**
 * Bitmap work of the whiteboard (R3: an object is at most 512 KiB as sent, so images are shrunk BEFORE they are sent). The
 * model of P5-T05 asks for two functions when it prepares an object: `blobToDataUrl` and `reduceImage`; `whiteboardImages` is
 * that pair, and the room wiring passes it to `buildWhiteboard({ images })`. `importImageFile` is what the picker and the drop
 * use: it bounds the file, checks its type and brings the bitmap down to `IMPORT_MAX_EDGE` before a Fabric image is made.
 *
 * Only data URLs of png, jpeg, gif and webp ever come out (the hub's rule; never SVG, a script vector). The browser work sits
 * behind `ImageEnv` so that the algorithms are tested without a canvas: the real environment (`browserImageEnv`) is a thin
 * layer over `Image`, `<canvas>`, `FileReader` and `fetch`.
 */
import type { ReduceRequest, ReducedImage } from '../../app/services';
import { IMAGE_FILE_MAX_BYTES, IMAGE_MIME_TYPES, IMAGE_MIN_EDGE, IMPORT_MAX_EDGE } from './constants';

/** A decoded bitmap: opaque to this module, painted by the environment. */
export interface DecodedImage {
  readonly width: number;
  readonly height: number;
}

export interface ImageEnv {
  /** Decodes a data URL; `null` when the browser cannot. */
  decode(src: string): Promise<DecodedImage | null>;
  /** Paints `image` at `width` x `height` and encodes it (`type` is a request: a browser may answer with PNG). `null` on failure. */
  encode(image: DecodedImage, width: number, height: number, type: string, quality: number): string | null;
  /** The bytes of a Blob or File as a data URL, `null` on failure. */
  readAsDataUrl(blob: Blob): Promise<string | null>;
  /** Fetches a `blob:` URL; `null` when it cannot be read (the CSP `connect-src` does not list `blob:`). */
  fetchBlob(url: string): Promise<Blob | null>;
}

export type ImageRefusal = 'type' | 'size' | 'unreadable';
export type ImportedImage = { readonly ok: true; readonly src: string; readonly width: number; readonly height: number } | { readonly ok: false; readonly reason: ImageRefusal };

const MIME_OF = /^data:(image\/[a-z]+);base64,/i;
/** Encoded sizes of 1 MiB of base64 are fine, but an unbounded loop is not. */
const REDUCE_STEPS_MAX = 24;
const FIRST_QUALITY = 0.85;
const QUALITY_STEP = 0.15;
const QUALITY_FLOOR = 0.5;
const SCALE_STEP = 0.75;
/** A data URL under this many characters is left as it is when the bitmap is already within the import edge. */
const KEEP_AS_IS_CHARS = 300_000;

export const isAllowedImageMime = (mime: string): boolean => IMAGE_MIME_TYPES.includes(mime.toLowerCase());

function mimeOfDataUrl(src: string): string | null {
  const m = MIME_OF.exec(src);
  return m?.[1] ? m[1].toLowerCase() : null;
}

const asRatio = (v: number, base: number): number => (base > 0 ? v / base : 1);

export interface ImageService {
  /** `blob:` URL to data URL (png/jpeg/gif/webp only), `null` otherwise. */
  blobToDataUrl(src: string): Promise<string | null>;
  /** Shrinks a data URL image until it is at most `request.maxChars` characters; `null` when it cannot be done. */
  reduceImage(request: ReduceRequest): Promise<ReducedImage | null>;
  /** A picked or dropped file as a data URL no wider than `IMPORT_MAX_EDGE`. */
  importFile(file: Blob): Promise<ImportedImage>;
  /** A canvas of ours (a rasterised PDF page) as an import result: fitted to the edge limit. */
  fitDataUrl(src: string): Promise<ImportedImage>;
}

export function createImageService(env: ImageEnv): ImageService {
  async function reduceImage(request: ReduceRequest): Promise<ReducedImage | null> {
    const image = await env.decode(request.src);
    if (!image || image.width < 1 || image.height < 1) return null;
    const sourceMime = mimeOfDataUrl(request.src);
    // JPEG stays JPEG; anything that may carry transparency goes to WebP (a browser without it answers PNG: only scaling helps then)
    let type = sourceMime === 'image/jpeg' ? 'image/jpeg' : 'image/webp';
    let quality = FIRST_QUALITY;
    let scale = 1;
    for (let step = 0; step < REDUCE_STEPS_MAX; step++) {
      const width = Math.max(1, Math.round(image.width * scale));
      const height = Math.max(1, Math.round(image.height * scale));
      if (Math.min(width, height) < IMAGE_MIN_EDGE && scale < 1) return null;
      const out = env.encode(image, width, height, type, quality);
      if (out === null) return null;
      const outMime = mimeOfDataUrl(out);
      if (outMime === null || !isAllowedImageMime(outMime)) return null;
      if (out.length <= request.maxChars) return { src: out, width, height };
      const lossy = outMime === 'image/jpeg' || outMime === 'image/webp';
      if (lossy && quality - QUALITY_STEP >= QUALITY_FLOOR) quality -= QUALITY_STEP;
      else {
        scale *= SCALE_STEP;
        quality = FIRST_QUALITY - QUALITY_STEP;
        if (outMime === 'image/png') type = 'image/png';
      }
    }
    return null;
  }

  async function fitDataUrl(src: string): Promise<ImportedImage> {
    const mime = mimeOfDataUrl(src);
    if (mime === null || !isAllowedImageMime(mime)) return { ok: false, reason: 'type' };
    const image = await env.decode(src);
    if (!image || image.width < 1 || image.height < 1) return { ok: false, reason: 'unreadable' };
    const longest = Math.max(image.width, image.height);
    if (longest <= IMPORT_MAX_EDGE && src.length <= KEEP_AS_IS_CHARS) return { ok: true, src, width: image.width, height: image.height };
    const scale = Math.min(1, IMPORT_MAX_EDGE / longest);
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const out = env.encode(image, width, height, mime === 'image/jpeg' ? 'image/jpeg' : 'image/webp', 0.9);
    const outMime = out === null ? null : mimeOfDataUrl(out);
    if (out === null || outMime === null || !isAllowedImageMime(outMime)) return { ok: false, reason: 'unreadable' };
    return { ok: true, src: out, width, height };
  }

  return {
    async blobToDataUrl(src) {
      const blob = await env.fetchBlob(src);
      if (!blob || !isAllowedImageMime(blob.type)) return null;
      const url = await env.readAsDataUrl(blob);
      const mime = url === null ? null : mimeOfDataUrl(url);
      return url !== null && mime !== null && isAllowedImageMime(mime) ? url : null;
    },
    reduceImage,
    async importFile(file) {
      if (!isAllowedImageMime(file.type)) return { ok: false, reason: 'type' };
      if (file.size > IMAGE_FILE_MAX_BYTES) return { ok: false, reason: 'size' };
      const url = await env.readAsDataUrl(file);
      if (url === null) return { ok: false, reason: 'unreadable' };
      return fitDataUrl(url);
    },
    fitDataUrl,
  };
}

// ---- the browser environment ---------------------------------------------------------------------------------------

interface BrowserImage extends DecodedImage {
  readonly element: HTMLImageElement;
}

export const browserImageEnv: ImageEnv = {
  decode(src) {
    return new Promise<DecodedImage | null>((resolve) => {
      const element = new Image();
      element.onload = () => {
        resolve({ width: element.naturalWidth, height: element.naturalHeight, element } as BrowserImage);
      };
      element.onerror = () => {
        resolve(null);
      };
      element.src = src;
    });
  },
  encode(image, width, height, type, quality) {
    const element = (image as Partial<BrowserImage>).element;
    if (!element) return null;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(element, 0, 0, width, height);
    try {
      return canvas.toDataURL(type, quality);
    } catch {
      return null;
    }
  },
  readAsDataUrl(blob) {
    return new Promise<string | null>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        resolve(typeof reader.result === 'string' ? reader.result : null);
      };
      reader.onerror = () => {
        resolve(null);
      };
      reader.readAsDataURL(blob);
    });
  },
  async fetchBlob(url) {
    try {
      const response = await fetch(url);
      return response.ok ? await response.blob() : null;
    } catch {
      return null;
    }
  },
};

/** The pair the model asks for, on the real browser. `blobToDataUrl` and `reduceImage` never reject (an error is `null`). */
export const browserImages: ImageService = createImageService(browserImageEnv);

/** What `buildWhiteboard({ images })` takes. */
export const whiteboardImages = {
  blobToDataUrl: (src: string): Promise<string | null> => browserImages.blobToDataUrl(src),
  reduceImage: (request: ReduceRequest): Promise<ReducedImage | null> => browserImages.reduceImage(request),
} as const;

export { asRatio };
