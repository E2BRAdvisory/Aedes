/**
 * Custom background images: validation of an untrusted user file, downscaling, and storage in IndexedDB.
 * The image never leaves the browser (no upload, no URL, no signaling): only its asset id is saved in the settings.
 *
 * Hostile-file policy (all checks run BEFORE any decoding, on bytes the user chose):
 *  - the type comes from the magic number (PNG, JPEG, WebP), never from the file name or the declared MIME; SVG and anything
 *    else is refused;
 *  - the file size, the width/height and the pixel count read from the header are limited;
 *  - the decoded size must match the header; the stored copy is the resized re-encoding, not the original;
 *  - on read the stored bytes are validated again (an IndexedDB record is not trusted either).
 */

export type ImageType = 'png' | 'jpeg' | 'webp';
export type ImageErrorCode = 'type' | 'too_large' | 'dimensions' | 'decode' | 'quota' | 'limit' | 'storage';

export const IMAGE_LIMITS = {
  /** Upload size cap. */
  maxFileBytes: 8 * 1024 * 1024,
  /** Header bytes inspected for the size (EXIF can push the JPEG frame header far from the start). */
  headerBytes: 256 * 1024,
  maxSide: 8192,
  minSide: 16,
  maxPixels: 36_000_000,
  /** Stored image: fits in 1280x720. */
  storedWidth: 1280,
  storedHeight: 720,
  maxStoredBytes: 3 * 1024 * 1024,
  maxImages: 12,
  maxNameChars: 60,
} as const;

export const DB_NAME = 'aedes-vbg';
export const DB_VERSION = 1;
export const STORE_NAME = 'images';

// ------------------------------------------------------------------------------------------------ header inspection

const ascii = (b: Uint8Array, at: number, s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false;
  return true;
};

/** Type from the magic number, or `null`. */
export function detectImageType(b: Uint8Array): ImageType | null {
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 'PNG') && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 12 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'webp';
  return null;
}

const be32 = (b: Uint8Array, at: number): number => (((b[at] ?? 0) << 24) | ((b[at + 1] ?? 0) << 16) | ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0)) >>> 0;
const be16 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0);
const le16 = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8);
const le24 = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16);

/** Width and height declared by the file header, or `null` when they cannot be found in `b`. */
export function readImageSize(b: Uint8Array, type: ImageType): { width: number; height: number } | null {
  if (type === 'png') {
    if (b.length < 24 || !ascii(b, 12, 'IHDR')) return null;
    return { width: be32(b, 16), height: be32(b, 20) };
  }
  if (type === 'webp') {
    if (b.length < 30) return null;
    if (ascii(b, 12, 'VP8X')) return { width: le24(b, 24) + 1, height: le24(b, 27) + 1 };
    if (ascii(b, 12, 'VP8L')) {
      if (b[20] !== 0x2f) return null;
      const bits = ((b[21] ?? 0) | ((b[22] ?? 0) << 8) | ((b[23] ?? 0) << 16) | ((b[24] ?? 0) << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (ascii(b, 12, 'VP8 ')) {
      if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    }
    return null;
  }
  // JPEG: walk the marker segments up to a start-of-frame
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    let marker = b[i + 1] ?? 0;
    while (marker === 0xff && i + 2 < b.length) {
      i++;
      marker = b[i + 1] ?? 0;
    }
    i += 2;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no length
    if (marker === 0xd9 || marker === 0xda) return null; // end of image / scan before a frame header
    const len = be16(b, i);
    if (len < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 7 > b.length) return null;
      return { height: be16(b, i + 3), width: be16(b, i + 5) };
    }
    i += len;
  }
  return null;
}

/**
 * The decoded size must agree with the header. A JPEG may carry an EXIF orientation (5-8) that the decoder applies, which
 * swaps width and height: both orders are accepted for JPEG. The side and pixel limits are symmetric, so they hold for both
 * orders and are enforced on the header BEFORE decoding.
 */
export function decodedSizeMatches(type: ImageType, declared: { width: number; height: number }, decoded: { width: number; height: number }): boolean {
  if (decoded.width === declared.width && decoded.height === declared.height) return true;
  return type === 'jpeg' && decoded.width === declared.height && decoded.height === declared.width;
}

export function sizeWithinLimits(size: { width: number; height: number }): boolean {
  const { width, height } = size;
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= IMAGE_LIMITS.minSide &&
    height >= IMAGE_LIMITS.minSide &&
    width <= IMAGE_LIMITS.maxSide &&
    height <= IMAGE_LIMITS.maxSide &&
    width * height <= IMAGE_LIMITS.maxPixels
  );
}

/** Largest size inside the stored box, keeping the aspect ratio, never upscaling. */
export function storedSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, IMAGE_LIMITS.storedWidth / width, IMAGE_LIMITS.storedHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** A user-visible file name: control and bidi characters removed, bounded; shown only as text. */
export function sanitizeName(name: unknown): string {
  const raw = typeof name === 'string' ? name : '';
  // eslint-disable-next-line no-control-regex -- stripping controls is the point
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return Array.from(cleaned).slice(0, IMAGE_LIMITS.maxNameChars).join('');
}

// ------------------------------------------------------------------------------------------------ ports

export interface DecodedImage {
  bitmap: unknown;
  width: number;
  height: number;
}

export interface ImageCodecPort {
  /** Decode (never rejects with anything but an Error). */
  decode(bytes: Uint8Array, type: ImageType): Promise<DecodedImage>;
  /** Draw `image` scaled to `width`x`height` and re-encode it (WebP, else JPEG). Returns the bytes or `null`. */
  encodeScaled(image: DecodedImage, width: number, height: number): Promise<Uint8Array | null>;
  close(image: DecodedImage): void;
}

export interface StoredImage {
  v: 1;
  id: string;
  name: string;
  type: ImageType;
  width: number;
  height: number;
  createdAt: number;
  bytes: ArrayBuffer;
}

export interface ImageSummary {
  id: string;
  name: string;
}

export type AddResult = { ok: true; id: string; name: string } | { ok: false; code: ImageErrorCode };

export interface ImageStoreOptions {
  /** `indexedDB`, or `undefined` when the browser has none (the store then reports `storage`). */
  idb: IDBFactory | undefined;
  codec: ImageCodecPort;
  newId(): string;
  now(): number;
}

// ------------------------------------------------------------------------------------------------ store

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => { resolve(req.result); };
    req.onerror = () => { reject(req.error ?? new Error('idb request failed')); };
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => { resolve(); };
    tx.onerror = () => { reject(tx.error ?? new Error('idb transaction failed')); };
    tx.onabort = () => { reject(tx.error ?? new Error('idb transaction aborted')); };
  });
}

function isQuota(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'QuotaExceededError';
}

export class VbgImageStore {
  private db: Promise<IDBDatabase> | null = null;

  constructor(private readonly opts: ImageStoreOptions) {}

  private open(): Promise<IDBDatabase> {
    if (this.db !== null) return this.db;
    const idb = this.opts.idb;
    const p = new Promise<IDBDatabase>((resolve, reject) => {
      if (idb === undefined) {
        reject(new Error('indexedDB unavailable'));
        return;
      }
      let req: IDBOpenDBRequest;
      try {
        req = idb.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e instanceof Error ? e : new Error('open failed'));
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      };
      req.onblocked = () => { reject(new Error('indexedDB blocked')); };
      req.onerror = () => { reject(req.error ?? new Error('open failed')); };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.db = null;
        };
        resolve(db);
      };
    });
    this.db = p;
    p.catch(() => { if (this.db === p) this.db = null; });
    return p;
  }

  /** Validate, resize and store a user file. Never throws; every refusal is a code. */
  async add(file: { size: number; name?: string; slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> }; arrayBuffer(): Promise<ArrayBuffer> }): Promise<AddResult> {
    try {
      if (!(file.size > 0)) return { ok: false, code: 'type' };
      if (file.size > IMAGE_LIMITS.maxFileBytes) return { ok: false, code: 'too_large' };
      const head = new Uint8Array(await file.slice(0, IMAGE_LIMITS.headerBytes).arrayBuffer());
      const type = detectImageType(head);
      if (type === null) return { ok: false, code: 'type' };
      const declared = readImageSize(head, type);
      if (declared === null || !sizeWithinLimits(declared)) return { ok: false, code: 'dimensions' };

      const existing = await this.list().catch(() => null);
      if (existing === null) return { ok: false, code: 'storage' };
      if (existing.length >= IMAGE_LIMITS.maxImages) return { ok: false, code: 'limit' };

      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length > IMAGE_LIMITS.maxFileBytes || detectImageType(bytes) !== type) return { ok: false, code: 'type' };
      let decoded: DecodedImage;
      try {
        decoded = await this.opts.codec.decode(bytes, type);
      } catch {
        return { ok: false, code: 'decode' };
      }
      try {
        if (!decodedSizeMatches(type, declared, decoded)) return { ok: false, code: 'dimensions' };
        const target = storedSize(decoded.width, decoded.height);
        const out = await this.opts.codec.encodeScaled(decoded, target.width, target.height);
        if (out === null) return { ok: false, code: 'decode' };
        const outType = detectImageType(out);
        if (outType === null) return { ok: false, code: 'decode' };
        if (out.length > IMAGE_LIMITS.maxStoredBytes) return { ok: false, code: 'too_large' };
        const id = `custom:${this.opts.newId()}`;
        const name = sanitizeName(file.name) || 'image';
        const record: StoredImage = { v: 1, id, name, type: outType, width: target.width, height: target.height, createdAt: this.opts.now(), bytes: out.slice().buffer };
        try {
          const db = await this.open();
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const done = txDone(tx);
          tx.objectStore(STORE_NAME).put(record);
          await done;
        } catch (e) {
          return { ok: false, code: isQuota(e) ? 'quota' : 'storage' };
        }
        return { ok: true, id, name };
      } finally {
        this.opts.codec.close(decoded);
      }
    } catch {
      return { ok: false, code: 'storage' };
    }
  }

  /** All stored images, newest first. */
  async list(): Promise<ImageSummary[]> {
    const db = await this.open();
    const rows = (await wrap(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll())) as unknown[];
    const out: (ImageSummary & { createdAt: number })[] = [];
    for (const r of rows) {
      const rec = asRecord(r);
      if (rec !== null) out.push({ id: rec.id, name: rec.name, createdAt: rec.createdAt });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).map(({ id, name }) => ({ id, name }));
  }

  /**
   * The decoded image for `id`, or `null` (unknown id, malformed id, corrupt record: a corrupt record is deleted).
   * The caller owns the returned bitmap.
   */
  async load(id: string): Promise<DecodedImage | null> {
    if (!/^custom:[0-9a-f-]{36}$/.test(id)) return null;
    let raw: unknown;
    try {
      const db = await this.open();
      raw = await wrap(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(id));
    } catch {
      return null;
    }
    if (raw === undefined) return null;
    const rec = asRecord(raw);
    if (rec === null || rec.id !== id) {
      await this.remove(id);
      return null;
    }
    const bytes = new Uint8Array(rec.bytes);
    const type = detectImageType(bytes);
    const size = type === null ? null : readImageSize(bytes, type);
    if (type === null || type !== rec.type || size === null || !sizeWithinLimits(size) || size.width > IMAGE_LIMITS.storedWidth || size.height > IMAGE_LIMITS.storedHeight) {
      await this.remove(id);
      return null;
    }
    try {
      const decoded = await this.opts.codec.decode(bytes, type);
      if (!decodedSizeMatches(type, size, decoded)) {
        this.opts.codec.close(decoded);
        await this.remove(id);
        return null;
      }
      return decoded;
    } catch {
      await this.remove(id);
      return null;
    }
  }

  async remove(id: string): Promise<void> {
    try {
      const db = await this.open();
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const done = txDone(tx);
      tx.objectStore(STORE_NAME).delete(id);
      await done;
    } catch {
      /* nothing to remove */
    }
  }

  /** Close the connection (the next call reopens it). */
  async close(): Promise<void> {
    const p = this.db;
    this.db = null;
    if (p !== null) (await p.catch(() => null))?.close();
  }
}

/** A stored record that passes the shape checks, or `null`. */
function asRecord(v: unknown): StoredImage | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (r['v'] !== 1 || typeof r['id'] !== 'string' || typeof r['name'] !== 'string') return null;
  if (r['type'] !== 'png' && r['type'] !== 'jpeg' && r['type'] !== 'webp') return null;
  if (typeof r['createdAt'] !== 'number' || !(r['bytes'] instanceof ArrayBuffer)) return null;
  if (r['bytes'].byteLength === 0 || r['bytes'].byteLength > IMAGE_LIMITS.maxStoredBytes) return null;
  return { v: 1, id: r['id'], name: sanitizeName(r['name']), type: r['type'], width: Number(r['width']), height: Number(r['height']), createdAt: r['createdAt'], bytes: r['bytes'] };
}

// ------------------------------------------------------------------------------------------------ browser codec

/** Real codec: `createImageBitmap` + canvas re-encoding. */
export function createBrowserImageCodec(): ImageCodecPort {
  const mime: Record<ImageType, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
  return {
    async decode(bytes, type) {
      // EXIF orientation is applied explicitly: a portrait phone photo decodes with width and height swapped
      const bitmap = await createImageBitmap(new Blob([bytes.slice().buffer], { type: mime[type] }), { imageOrientation: 'from-image' });
      return { bitmap, width: bitmap.width, height: bitmap.height };
    },
    async encodeScaled(image, width, height) {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (ctx === null) return null;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image.bitmap as ImageBitmap, 0, 0, width, height);
      let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.88 });
      if (blob.type !== 'image/webp') blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.88 });
      canvas.width = 0;
      canvas.height = 0;
      return new Uint8Array(await blob.arrayBuffer());
    },
    close(image) {
      if (image.bitmap instanceof ImageBitmap) image.bitmap.close();
    },
  };
}
