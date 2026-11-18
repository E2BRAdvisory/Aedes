/**
 * Upload pipeline of the profile picture (prejoin). The file is read locally and never uploaded anywhere: it becomes a
 * 128x128 `data:` URL that travels in `room.join.avatar` (limit `AvatarDataURLMaxLen` = 48 KiB for the whole URL).
 *
 *  1. size cap before anything is read; the type comes from the magic numbers (PNG, JPEG, WebP), never from the file name
 *     or `file.type`; SVG and everything else is refused;
 *  2. the pixel dimensions are read from the header BEFORE decoding, so a decompression bomb is refused without ever
 *     reaching the image decoder;
 *  3. the picture is decoded, centre-cropped and resampled on a canvas (this drops EXIF and every other metadata);
 *  4. it is encoded as WebP with decreasing quality until the data URL fits; browsers that cannot encode WebP (Safari)
 *     fall back to JPEG, which the protocol also accepts;
 *  5. the result is checked with the same rule the server applies (`isSafeImageSrc`).
 *
 * The browser pieces (decode and encode) sit behind `AvatarCanvasDeps` so that tests drive the pipeline with a fake canvas.
 */
import { AvatarDataURLMaxLen } from '../../core/signaling/protocol.gen';
import { isSafeImageSrc } from '../spatium/safeImage';

export const AVATAR_SIZE = 128;
/** Larger files are refused without being read. */
export const AVATAR_MAX_FILE_BYTES = 8 << 20;
/** Declared width x height above which the image is refused before decoding (36 megapixels). */
export const AVATAR_MAX_PIXELS = 36_000_000;
/** Header bytes read to find the type and the dimensions (JPEG may carry large APPn segments before the frame header). */
const HEADER_BYTES = 256 << 10;
const QUALITIES = [0.92, 0.82, 0.72, 0.62, 0.52, 0.42, 0.32, 0.22] as const;
const ENCODINGS = ['image/webp', 'image/jpeg'] as const;

export type AvatarErrorCode = 'type' | 'too_large' | 'too_many_pixels' | 'unreadable' | 'encode_failed';

export class AvatarError extends Error {
  readonly code: AvatarErrorCode;
  constructor(code: AvatarErrorCode) {
    super(`avatar: ${code}`);
    this.name = 'AvatarError';
    this.code = code;
  }
}

export type ImageKind = 'png' | 'jpeg' | 'webp';

export function detectImageKind(bytes: Uint8Array): ImageKind | null {
  const at = (i: number): number => bytes[i] ?? -1;
  const ascii = (from: number, text: string): boolean => Array.from({ length: text.length }, (_, i) => i).every((i) => at(from + i) === text.charCodeAt(i));
  if (at(0) === 0x89 && ascii(1, 'PNG') && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return 'png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpeg';
  if (bytes.length >= 12 && ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'webp';
  return null;
}

/** Declared dimensions from the file header; `null` when the header is not understood (the file is then refused). */
export function imageDimensions(kind: ImageKind, bytes: Uint8Array): { width: number; height: number } | null {
  const at = (i: number): number => bytes[i] ?? 0;
  const u16be = (i: number): number => (at(i) << 8) | at(i + 1);
  const u32be = (i: number): number => ((at(i) << 24) | (at(i + 1) << 16) | (at(i + 2) << 8) | at(i + 3)) >>> 0;
  const u24le = (i: number): number => at(i) | (at(i + 1) << 8) | (at(i + 2) << 16);
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);

  if (kind === 'png') {
    // signature, then the IHDR chunk: length(4) 'IHDR' width(4) height(4)
    if (bytes.length < 24 || at(12) !== 0x49 || at(13) !== 0x48 || at(14) !== 0x44 || at(15) !== 0x52) return null;
    return ok(u32be(16), u32be(20));
  }
  if (kind === 'webp') {
    const fourcc = String.fromCharCode(at(12), at(13), at(14), at(15));
    if (fourcc === 'VP8X' && bytes.length >= 30) return ok(u24le(24) + 1, u24le(27) + 1);
    if (fourcc === 'VP8 ' && bytes.length >= 30 && at(23) === 0x9d && at(24) === 0x01 && at(25) === 0x2a) {
      return ok((at(26) | (at(27) << 8)) & 0x3fff, (at(28) | (at(29) << 8)) & 0x3fff);
    }
    if (fourcc === 'VP8L' && bytes.length >= 25 && at(20) === 0x2f) {
      const bits = (at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24)) >>> 0;
      return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    return null;
  }
  // JPEG: walk the segments up to a start-of-frame marker
  let i = 2;
  while (i + 9 < bytes.length) {
    if (at(i) !== 0xff) return null;
    let marker = at(i + 1);
    while (marker === 0xff && i + 2 < bytes.length) {
      i += 1;
      marker = at(i + 1);
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return ok(u16be(i + 7), u16be(i + 5));
    const length = u16be(i + 2);
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

/** What the canvas side provides (real browser in production, a fake in tests). */
export interface AvatarCanvasDeps {
  /** Decodes `file`, draws its centre square at `size` x `size` and returns the canvas. Throws when the file cannot be decoded. */
  render: (file: Blob, size: number) => Promise<unknown>;
  /** Encodes the canvas; `null` when the browser could not produce an image. */
  encode: (canvas: unknown, type: string, quality: number) => Promise<Blob | null>;
  /** Base64 data URL of the blob. */
  toDataUrl: (blob: Blob) => Promise<string>;
}

export async function processAvatarFile(file: Blob, deps: AvatarCanvasDeps = browserAvatarDeps()): Promise<string> {
  if (file.size > AVATAR_MAX_FILE_BYTES) throw new AvatarError('too_large');
  if (file.size === 0) throw new AvatarError('unreadable');
  let head: Uint8Array;
  try {
    head = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
  } catch {
    throw new AvatarError('unreadable');
  }
  const kind = detectImageKind(head);
  if (kind === null) throw new AvatarError('type');
  const size = imageDimensions(kind, head);
  if (size === null) throw new AvatarError('unreadable');
  if (size.width * size.height > AVATAR_MAX_PIXELS) throw new AvatarError('too_many_pixels');

  let canvas: unknown;
  try {
    canvas = await deps.render(file, AVATAR_SIZE);
  } catch (error) {
    if (error instanceof AvatarError) throw error;
    throw new AvatarError('unreadable');
  }
  for (const type of ENCODINGS) {
    for (const quality of QUALITIES) {
      const blob = await deps.encode(canvas, type, quality);
      if (blob === null || blob.type !== type) break; // this encoder is not available: next format
      const url = await deps.toDataUrl(blob);
      if (url.length <= AvatarDataURLMaxLen && isSafeImageSrc(url)) return url;
    }
  }
  throw new AvatarError('encode_failed');
}

type Drawable = { source: CanvasImageSource; width: number; height: number; release: () => void };

async function decodeWithBitmap(file: Blob): Promise<Drawable> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => { bitmap.close(); } };
}

function decodeWithImage(file: Blob): Promise<Drawable> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const done = () => {
      URL.revokeObjectURL(url);
    };
    image.onload = () => {
      done();
      resolve({ source: image, width: image.naturalWidth, height: image.naturalHeight, release: () => undefined });
    };
    image.onerror = () => {
      done();
      reject(new Error('decode'));
    };
    image.src = url;
  });
}

/** Real canvas implementation. */
export function browserAvatarDeps(): AvatarCanvasDeps {
  return {
    render: async (file, size) => {
      const drawable = typeof createImageBitmap === 'function' ? await decodeWithBitmap(file) : await decodeWithImage(file);
      try {
        if (drawable.width * drawable.height > AVATAR_MAX_PIXELS) throw new AvatarError('too_many_pixels');
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const context = canvas.getContext('2d');
        if (context === null) throw new Error('canvas');
        const side = Math.min(drawable.width, drawable.height);
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = 'high';
        context.drawImage(drawable.source, (drawable.width - side) / 2, (drawable.height - side) / 2, side, side, 0, 0, size, size);
        return canvas;
      } finally {
        drawable.release();
      }
    },
    encode: (canvas, type, quality) =>
      new Promise((resolve) => {
        (canvas as HTMLCanvasElement).toBlob(resolve, type, quality);
      }),
    toDataUrl: (blob) =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          resolve(typeof reader.result === 'string' ? reader.result : '');
        };
        reader.onerror = () => {
          reject(new Error('read'));
        };
        reader.readAsDataURL(blob);
      }),
  };
}
