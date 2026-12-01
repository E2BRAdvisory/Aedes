/**
 * Room background: the wallpaper behind the video grid. Six presets ship with the app (`public/images/room-background/<name>.webp`);
 * the user can add pictures of their own. Uploads are validated and re-encoded here and live in IndexedDB of this browser only: the image
 * never leaves it (no upload, no URL, no signaling), only its id is saved in the settings.
 *
 * Hostile-file policy, as for the virtual background (`vbg/imageStore`): the type comes from the magic number, the size from the header,
 * everything is checked BEFORE decoding; the stored copy is the re-encoded picture (WebP, longest side 1920 px), never the original; a record
 * read back is validated again. Limits differ from the virtual background: the file may be up to 25 MB.
 *
 * Which picture a room shows: the global one (`settings.roomBackgroundImage`) or, with scope "room", the one remembered for that room here
 * (at most 50 rooms; the least recently set one goes first).
 */
import {
  decodedSizeMatches,
  detectImageType,
  readImageSize,
  sanitizeName,
  type AddResult,
  type DecodedImage,
  type ImageCodecPort,
  type ImageErrorCode,
  type ImageSummary,
  type ImageType,
} from './vbg/imageStore';

export type { AddResult, ImageErrorCode, ImageSummary };

export const ROOM_BG_LIMITS = {
  /** Upload size cap. */
  maxFileBytes: 25 * 1024 * 1024,
  /** Header bytes inspected for the size (EXIF can push the JPEG frame header far from the start). */
  headerBytes: 256 * 1024,
  /** Pixels a header may declare (a decoded picture costs 4 bytes each). */
  maxPixels: 36_000_000,
  /** The stored picture: its longest side. */
  storedSide: 1920,
  maxStoredBytes: 6 * 1024 * 1024,
  maxImages: 12,
  maxRooms: 50,
} as const;

export const DB_NAME = 'aedes-room-background';
export const DB_VERSION = 1;
const IMAGES = 'images';
const ROOMS = 'rooms';

/** Presets: file names under `/images/room-background/`. */
export const ROOM_BACKGROUND_PRESETS = ['ardesia', 'basalto', 'lava', 'calce', 'ossidiana', 'travertino'] as const;
export type RoomBackgroundPreset = (typeof ROOM_BACKGROUND_PRESETS)[number];
export const PRESET_PREFIX = 'preset-';
const UPLOAD_PREFIX = 'bg-';
const UPLOAD_ID = /^bg-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The grammar of a main room id (`RoomIDPattern` of the protocol, no `..`). Breakout rooms use their main room's id. */
const ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const validRoomId = (id: string): boolean => ROOM_ID.test(id) && !id.includes('..');

export const presetId = (name: RoomBackgroundPreset): string => `${PRESET_PREFIX}${name}`;

/** The preset an id names, or `null`. */
export function presetOf(id: string): RoomBackgroundPreset | null {
  if (!id.startsWith(PRESET_PREFIX)) return null;
  const name = id.slice(PRESET_PREFIX.length);
  return (ROOM_BACKGROUND_PRESETS as readonly string[]).includes(name) ? (name as RoomBackgroundPreset) : null;
}

/** URL of a preset file. Same origin (the CSP allows it). */
export function presetUrl(name: RoomBackgroundPreset): string {
  return `/images/room-background/${name}.webp`;
}

export function isUploadId(id: string): boolean {
  return UPLOAD_ID.test(id);
}

/** Largest size inside the stored box (longest side `storedSide`), keeping the aspect ratio, never upscaling. */
export function storedSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, ROOM_BG_LIMITS.storedSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The header of an upload (or of a stored picture) declares a size we accept: whole numbers, at least 16 px, at most 16384 px a side and 36 million pixels (a decoded picture costs 4 bytes a pixel: 144 MB at most). */
function sizeWithinLimits({ width, height }: { width: number; height: number }): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width >= 16 && height >= 16 && width <= 16384 && height <= 16384 && width * height <= ROOM_BG_LIMITS.maxPixels;
}

export interface StoredBackground {
  v: 1;
  id: string;
  name: string;
  type: ImageType;
  width: number;
  height: number;
  createdAt: number;
  bytes: ArrayBuffer;
}

interface RoomRecord {
  roomId: string;
  imageId: string;
  updatedAt: number;
}

export interface RoomBackgroundStoreOptions {
  /** `indexedDB`, or `undefined` when the browser has none: uploads and per-room choices are then refused with `storage`. */
  idb: IDBFactory | undefined;
  codec: ImageCodecPort;
  newId(): string;
  now(): number;
}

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

function asStored(v: unknown): StoredBackground | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (r['v'] !== 1 || typeof r['id'] !== 'string' || typeof r['name'] !== 'string') return null;
  if (r['type'] !== 'png' && r['type'] !== 'jpeg' && r['type'] !== 'webp') return null;
  if (typeof r['createdAt'] !== 'number' || !(r['bytes'] instanceof ArrayBuffer)) return null;
  if (r['bytes'].byteLength === 0 || r['bytes'].byteLength > ROOM_BG_LIMITS.maxStoredBytes) return null;
  return { v: 1, id: r['id'], name: sanitizeName(r['name']), type: r['type'], width: Number(r['width']), height: Number(r['height']), createdAt: r['createdAt'], bytes: r['bytes'] };
}

function asRoom(v: unknown): RoomRecord | null {
  if (typeof v !== 'object' || v === null) return null;
  const r = v as Record<string, unknown>;
  if (typeof r['roomId'] !== 'string' || typeof r['imageId'] !== 'string' || typeof r['updatedAt'] !== 'number') return null;
  return { roomId: r['roomId'], imageId: r['imageId'], updatedAt: r['updatedAt'] };
}

const MIME: Record<ImageType, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

export class RoomBackgroundStore {
  private db: Promise<IDBDatabase> | null = null;

  constructor(private readonly opts: RoomBackgroundStoreOptions) {}

  /** False when the browser has no IndexedDB (`add` and the per-room choices cannot work; presets and the global choice still do). */
  get available(): boolean {
    return this.opts.idb !== undefined;
  }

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
        if (!db.objectStoreNames.contains(IMAGES)) db.createObjectStore(IMAGES, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(ROOMS)) db.createObjectStore(ROOMS, { keyPath: 'roomId' });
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
      if (file.size > ROOM_BG_LIMITS.maxFileBytes) return { ok: false, code: 'too_large' };
      const head = new Uint8Array(await file.slice(0, ROOM_BG_LIMITS.headerBytes).arrayBuffer());
      const type = detectImageType(head);
      if (type === null) return { ok: false, code: 'type' };
      const declared = readImageSize(head, type);
      if (declared === null || !sizeWithinLimits(declared)) return { ok: false, code: 'dimensions' };

      const existing = await this.list().catch(() => null);
      if (existing === null) return { ok: false, code: 'storage' };
      if (existing.length >= ROOM_BG_LIMITS.maxImages) return { ok: false, code: 'limit' };

      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length > ROOM_BG_LIMITS.maxFileBytes || detectImageType(bytes) !== type) return { ok: false, code: 'type' };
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
        if (out.length > ROOM_BG_LIMITS.maxStoredBytes) return { ok: false, code: 'too_large' };
        const id = `${UPLOAD_PREFIX}${this.opts.newId()}`;
        const name = sanitizeName(file.name) || 'image';
        const record: StoredBackground = { v: 1, id, name, type: outType, width: target.width, height: target.height, createdAt: this.opts.now(), bytes: out.slice().buffer };
        try {
          const db = await this.open();
          const tx = db.transaction(IMAGES, 'readwrite');
          const done = txDone(tx);
          tx.objectStore(IMAGES).put(record);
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

  /** The uploads, newest first. Rejects when the browser has no usable IndexedDB. */
  async list(): Promise<ImageSummary[]> {
    const db = await this.open();
    const rows = (await wrap(db.transaction(IMAGES, 'readonly').objectStore(IMAGES).getAll())) as unknown[];
    const out: (ImageSummary & { createdAt: number })[] = [];
    for (const r of rows) {
      const rec = asStored(r);
      if (rec !== null) out.push({ id: rec.id, name: rec.name, createdAt: rec.createdAt });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).map(({ id, name }) => ({ id, name }));
  }

  /** The stored picture as a Blob, or `null` (unknown or malformed id, corrupt record: a corrupt record is deleted). */
  async load(id: string): Promise<Blob | null> {
    if (!isUploadId(id)) return null;
    let raw: unknown;
    try {
      const db = await this.open();
      raw = await wrap(db.transaction(IMAGES, 'readonly').objectStore(IMAGES).get(id));
    } catch {
      return null;
    }
    if (raw === undefined) return null;
    const rec = asStored(raw);
    if (rec === null || rec.id !== id) {
      await this.remove(id);
      return null;
    }
    const bytes = new Uint8Array(rec.bytes);
    const type = detectImageType(bytes);
    const size = type === null ? null : readImageSize(bytes, type);
    if (type === null || type !== rec.type || size === null || !sizeWithinLimits(size) || Math.max(size.width, size.height) > ROOM_BG_LIMITS.storedSide) {
      await this.remove(id);
      return null;
    }
    return new Blob([bytes.slice().buffer], { type: MIME[type] });
  }

  /** Deletes an upload and the per-room choices that pointed at it. */
  async remove(id: string): Promise<void> {
    try {
      const db = await this.open();
      const tx = db.transaction([IMAGES, ROOMS], 'readwrite');
      const done = txDone(tx);
      tx.objectStore(IMAGES).delete(id);
      const rooms = tx.objectStore(ROOMS);
      const cursor = rooms.openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (c === null) return;
        const rec = asRoom(c.value);
        if (rec === null || rec.imageId === id) c.delete();
        c.continue();
      };
      await done;
    } catch {
      /* nothing to remove */
    }
  }

  /** The picture remembered for a room, or `null`. */
  async getRoomImage(roomId: string): Promise<string | null> {
    if (!validRoomId(roomId)) return null;
    try {
      const db = await this.open();
      const rec = asRoom(await wrap(db.transaction(ROOMS, 'readonly').objectStore(ROOMS).get(roomId)));
      return rec === null ? null : rec.imageId;
    } catch {
      return null;
    }
  }

  /** Remembers the picture of a room (`null` forgets it). Keeps the 50 most recently set rooms. Returns false when it could not be saved. */
  async setRoomImage(roomId: string, imageId: string | null): Promise<boolean> {
    if (!validRoomId(roomId)) return false;
    if (imageId !== null && !isUploadId(imageId) && presetOf(imageId) === null) return false;
    try {
      const db = await this.open();
      const tx = db.transaction(ROOMS, 'readwrite');
      const done = txDone(tx);
      const store = tx.objectStore(ROOMS);
      if (imageId === null) {
        store.delete(roomId);
      } else {
        store.put({ roomId, imageId, updatedAt: this.opts.now() } satisfies RoomRecord);
        const all = store.getAll();
        all.onsuccess = () => {
          const rows = (all.result as unknown[]).map(asRoom).filter((r): r is RoomRecord => r !== null);
          const extra = rows.length - ROOM_BG_LIMITS.maxRooms;
          if (extra <= 0) return;
          for (const old of rows.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, extra)) store.delete(old.roomId);
        };
      }
      await done;
      return true;
    } catch {
      return false;
    }
  }

  /** Close the connection (the next call reopens it). */
  async close(): Promise<void> {
    const p = this.db;
    this.db = null;
    if (p !== null) (await p.catch(() => null))?.close();
  }
}
