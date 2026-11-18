import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { describe, expect, it, vi } from 'vitest';

import {
  DB_NAME,
  DB_VERSION,
  detectImageType,
  IMAGE_LIMITS,
  readImageSize,
  sanitizeName,
  sizeWithinLimits,
  STORE_NAME,
  storedSize,
  VbgImageStore,
  type DecodedImage,
  type ImageCodecPort,
  type ImageType,
} from './imageStore';

// ------------------------------------------------------------------------------------------------ synthetic images

const u32be = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16be = (n: number): number[] => [(n >>> 8) & 255, n & 255];
const text = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

function png(w: number, h: number, pad = 0): Uint8Array {
  return Uint8Array.from([0x89, ...text('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, ...u32be(13), ...text('IHDR'), ...u32be(w), ...u32be(h), 8, 6, 0, 0, 0, ...new Array<number>(pad).fill(0)]);
}
function jpeg(w: number, h: number, exifBytes = 0): Uint8Array {
  const exif = exifBytes > 0 ? [0xff, 0xe1, ...u16be(exifBytes + 2), ...new Array<number>(exifBytes).fill(0)] : [];
  return Uint8Array.from([0xff, 0xd8, ...exif, 0xff, 0xc0, ...u16be(17), 8, ...u16be(h), ...u16be(w), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
}
function webpX(w: number, h: number): Uint8Array {
  const le24 = (n: number): number[] => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  return Uint8Array.from([...text('RIFF'), 30, 0, 0, 0, ...text('WEBP'), ...text('VP8X'), 10, 0, 0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]);
}
function webpL(w: number, h: number): Uint8Array {
  const bits = ((w - 1) | ((h - 1) << 14)) >>> 0;
  return Uint8Array.from([...text('RIFF'), 30, 0, 0, 0, ...text('WEBP'), ...text('VP8L'), 5, 0, 0, 0, 0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255, 0, 0, 0, 0, 0]);
}
function webpLossy(w: number, h: number): Uint8Array {
  return Uint8Array.from([...text('RIFF'), 40, 0, 0, 0, ...text('WEBP'), ...text('VP8 '), 20, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, w & 255, (w >> 8) & 255, h & 255, (h >> 8) & 255, 0, 0, 0, 0]);
}

class FakeFile {
  reads = { head: 0, full: 0 };
  constructor(readonly bytes: Uint8Array, readonly name = 'photo.png', private readonly claimedSize?: number) {}
  get size(): number { return this.claimedSize ?? this.bytes.length; }
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } {
    return { arrayBuffer: () => { this.reads.head++; return Promise.resolve(this.bytes.slice(start, end).buffer); } };
  }
  arrayBuffer(): Promise<ArrayBuffer> { this.reads.full++; return Promise.resolve(this.bytes.slice().buffer); }
}

/** Decoder that trusts the header (like a real one would) unless told otherwise. */
function fakeCodec(over: { rotate?: boolean; decodeSize?: { width: number; height: number }; decodeThrows?: boolean; encode?: 'png' | 'null' | 'garbage' | 'huge' } = {}) {
  const closed: DecodedImage[] = [];
  const decoded: DecodedImage[] = [];
  const codec: ImageCodecPort = {
    decode(bytes, type) {
      if (over.decodeThrows === true) return Promise.reject(new Error('corrupt'));
      const header = readImageSize(bytes, type) ?? { width: 1, height: 1 };
      // an EXIF-aware decoder (Orientation 6 or 8) returns the rotated size
      const size = over.decodeSize ?? (over.rotate === true && type === 'jpeg' ? { width: header.height, height: header.width } : header);
      const d = { bitmap: { tag: 'bmp' }, ...size };
      decoded.push(d);
      return Promise.resolve(d);
    },
    encodeScaled(_img, width, height) {
      if (over.encode === 'null') return Promise.resolve(null);
      if (over.encode === 'garbage') return Promise.resolve(Uint8Array.from(text('<svg onload=alert(1)>')));
      if (over.encode === 'huge') return Promise.resolve(png(width, height, IMAGE_LIMITS.maxStoredBytes + 1));
      return Promise.resolve(png(width, height));
    },
    close: (d) => { closed.push(d); },
  };
  return { codec, closed, decoded };
}

let n = 0;
function makeStore(over: Parameters<typeof fakeCodec>[0] = {}, idbArg?: IDBFactory | null) {
  const idb = idbArg === null ? undefined : (idbArg ?? new IDBFactory());
  const c = fakeCodec(over);
  const store = new VbgImageStore({ idb, codec: c.codec, newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, now: () => 1000 + n });
  return { store, idb, ...c };
}

// ------------------------------------------------------------------------------------------------ header parsing

describe('header inspection', () => {
  it('detects only PNG, JPEG and WebP by magic number', () => {
    expect(detectImageType(png(10, 10))).toBe('png');
    expect(detectImageType(jpeg(10, 10))).toBe('jpeg');
    expect(detectImageType(webpX(10, 10))).toBe('webp');
    for (const bad of [text('<svg xmlns="http://www.w3.org/2000/svg"/>'), text('GIF89a'), text('<?xml version="1.0"?>'), text('RIFF\0\0\0\0WAVE'), [0x42, 0x4d, 0, 0], []]) {
      expect(detectImageType(Uint8Array.from(bad))).toBeNull();
    }
  });

  it.each([
    ['png', png(1920, 1080), 'png', 1920, 1080],
    ['jpeg', jpeg(800, 600), 'jpeg', 800, 600],
    ['jpeg after a 60 KB EXIF block', jpeg(640, 480, 60_000), 'jpeg', 640, 480],
    ['webp VP8X', webpX(1280, 720), 'webp', 1280, 720],
    ['webp VP8L', webpL(1000, 500), 'webp', 1000, 500],
    ['webp VP8', webpLossy(320, 240), 'webp', 320, 240],
  ] as [string, Uint8Array, ImageType, number, number][])('reads the size of a %s', (_n, bytes, type, w, h) => {
    expect(readImageSize(bytes, type)).toEqual({ width: w, height: h });
  });

  it('returns null for truncated or inconsistent headers', () => {
    expect(readImageSize(png(1, 1).slice(0, 20), 'png')).toBeNull();
    expect(readImageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), 'jpeg')).toBeNull();
    expect(readImageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 1]), 'jpeg')).toBeNull();
    expect(readImageSize(webpX(10, 10).slice(0, 20), 'webp')).toBeNull();
  });

  it('limits: side, pixels, minimum', () => {
    expect(sizeWithinLimits({ width: 1920, height: 1080 })).toBe(true);
    expect(sizeWithinLimits({ width: 8192, height: 8192 })).toBe(false); // 67 MP
    expect(sizeWithinLimits({ width: 65535, height: 65535 })).toBe(false);
    expect(sizeWithinLimits({ width: 4, height: 4 })).toBe(false);
    expect(sizeWithinLimits({ width: 0, height: 100 })).toBe(false);
    expect(sizeWithinLimits({ width: 6000, height: 6000 })).toBe(true);
  });

  it('storedSize fits 1280x720 and never upscales', () => {
    expect(storedSize(4000, 3000)).toEqual({ width: 960, height: 720 });
    expect(storedSize(3840, 2160)).toEqual({ width: 1280, height: 720 });
    expect(storedSize(640, 360)).toEqual({ width: 640, height: 360 });
  });

  it('sanitizeName strips controls and bidi overrides and bounds the length', () => {
    expect(sanitizeName('a‮b\u0000c\n.png')).toBe('abc.png');
    expect(Array.from(sanitizeName('x'.repeat(500))).length).toBe(IMAGE_LIMITS.maxNameChars);
    expect(sanitizeName(42)).toBe('');
  });
});

// ------------------------------------------------------------------------------------------------ add

describe('VbgImageStore.add: hostile files', () => {
  it('refuses SVG and other non-images by content, whatever the name says', async () => {
    const { store, decoded } = makeStore();
    for (const body of ['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>', '<html><script>1</script></html>', 'GIF89a....']) {
      const r = await store.add(new FakeFile(Uint8Array.from(text(body)), 'evil.png'));
      expect(r).toEqual({ ok: false, code: 'type' });
    }
    expect(decoded).toHaveLength(0);
  });

  it('refuses an oversized file before reading it', async () => {
    const { store, decoded } = makeStore();
    const f = new FakeFile(png(100, 100), 'big.png', IMAGE_LIMITS.maxFileBytes + 1);
    expect(await store.add(f)).toEqual({ ok: false, code: 'too_large' });
    expect(f.reads).toEqual({ head: 0, full: 0 });
    expect(decoded).toHaveLength(0);
  });

  it('refuses a pixel bomb or absurd dimensions before decoding (header only)', async () => {
    const { store, decoded } = makeStore();
    for (const bytes of [png(65535, 65535), png(8192, 8192), png(100_000, 2), jpeg(20000, 20000), webpX(16000, 16000), png(2, 2)]) {
      const f = new FakeFile(bytes);
      expect(await store.add(f)).toEqual({ ok: false, code: 'dimensions' });
      expect(f.reads.full).toBe(0);
    }
    expect(decoded).toHaveLength(0);
  });

  it('refuses a header that cannot be parsed (truncated)', async () => {
    const { store } = makeStore();
    expect(await store.add(new FakeFile(png(100, 100).slice(0, 12)))).toEqual({ ok: false, code: 'dimensions' });
    expect(await store.add(new FakeFile(new Uint8Array(0)))).toEqual({ ok: false, code: 'type' });
  });

  it('refuses a file whose decoded size differs from its header (lying header)', async () => {
    const { store, closed } = makeStore({ decodeSize: { width: 30000, height: 30000 } });
    expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'dimensions' });
    expect(closed).toHaveLength(1); // the decoded bitmap is released
  });

  it('decode failure, encode failure, non-image output, oversized output', async () => {
    expect(await makeStore({ decodeThrows: true }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'decode' });
    expect(await makeStore({ encode: 'null' }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'decode' });
    expect(await makeStore({ encode: 'garbage' }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'decode' });
    expect(await makeStore({ encode: 'huge' }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'too_large' });
  });

  it.each([['Orientation 6'], ['Orientation 8']])('accepts a portrait phone JPEG whose decoder applies EXIF %s (swapped size)', async () => {
    const { store } = makeStore({ rotate: true });
    const r = await store.add(new FakeFile(jpeg(4000, 3000), 'selfie.jpg'));
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(await store.load(r.id)).toMatchObject({ width: 540, height: 720 });
  });

  it('a rotating decoder does not excuse a PNG or a real mismatch; limits still apply to the header', async () => {
    expect(await makeStore({ decodeSize: { width: 3000, height: 4000 } }).store.add(new FakeFile(png(4000, 3000)))).toEqual({ ok: false, code: 'dimensions' });
    expect(await makeStore({ decodeSize: { width: 1234, height: 3000 } }).store.add(new FakeFile(jpeg(4000, 3000)))).toEqual({ ok: false, code: 'dimensions' });
    expect(await makeStore({ rotate: true }).store.add(new FakeFile(jpeg(9000, 100)))).toEqual({ ok: false, code: 'dimensions' });
    expect(await makeStore({ rotate: true }).store.add(new FakeFile(jpeg(100, 9000)))).toEqual({ ok: false, code: 'dimensions' });
  });

  it('refuses a file that changes type between the header read and the full read', async () => {
    const { store } = makeStore();
    const f = new FakeFile(png(100, 100));
    f.arrayBuffer = () => Promise.resolve(Uint8Array.from(text('<svg/>')).buffer);
    expect(await store.add(f)).toEqual({ ok: false, code: 'type' });
  });
});

describe('VbgImageStore: storage', () => {
  it('stores the resized re-encoding, lists it, and reloads it validated', async () => {
    const { store, closed } = makeStore();
    const r = await store.add(new FakeFile(png(4000, 3000), 'My room‮.png'));
    expect(r).toMatchObject({ ok: true, name: 'My room.png' });
    if (!r.ok) throw new Error('unreachable');
    expect(r.id).toMatch(/^custom:[0-9a-f-]{36}$/);
    expect(closed).toHaveLength(1); // source bitmap released after encoding
    expect(await store.list()).toEqual([{ id: r.id, name: 'My room.png' }]);
    const img = await store.load(r.id);
    expect(img).toMatchObject({ width: 960, height: 720 });
    await store.close();
  });

  it('lists newest first', async () => {
    const { store } = makeStore();
    const a = await store.add(new FakeFile(png(100, 100), 'a.png'));
    const b = await store.add(new FakeFile(png(100, 100), 'b.png'));
    expect((await store.list()).map((i) => i.name)).toEqual(['b.png', 'a.png']);
    expect(a.ok && b.ok).toBe(true);
  });

  it('load rejects ids that are not custom asset ids without touching the database', async () => {
    const { store } = makeStore();
    for (const id of ['preset:slate', 'https://evil.example/x.png', '../../etc', 'custom:', 'custom:zzz']) expect(await store.load(id)).toBeNull();
  });

  it('a corrupt record (type replaced) is refused and deleted', async () => {
    const { store, idb } = makeStore();
    const r = await store.add(new FakeFile(png(100, 100)));
    if (!r.ok) throw new Error('unreachable');
    await overwrite(idb as IDBFactory, r.id, (rec) => ({ ...rec, bytes: Uint8Array.from(text('<svg onload=alert(1)/>')).buffer }));
    expect(await store.load(r.id)).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('a record with a pixel bomb header, a wrong shape, or a mismatching decode is refused and deleted', async () => {
    const { store, idb } = makeStore();
    const r = await store.add(new FakeFile(png(100, 100)));
    if (!r.ok) throw new Error('unreachable');
    await overwrite(idb as IDBFactory, r.id, (rec) => ({ ...rec, bytes: png(30000, 30000).buffer }));
    expect(await store.load(r.id)).toBeNull();

    const r2 = await store.add(new FakeFile(png(100, 100)));
    if (!r2.ok) throw new Error('unreachable');
    await overwrite(idb as IDBFactory, r2.id, () => ({ id: r2.id, evil: true }));
    expect(await store.load(r2.id)).toBeNull();
    expect(await store.list()).toEqual([]);

    const m = makeStore({ decodeSize: { width: 50, height: 50 } });
    // decode mismatch on reload: store with an honest codec, reload with a lying one
    const honest = makeStore();
    const r3 = await honest.store.add(new FakeFile(png(100, 100)));
    if (!r3.ok) throw new Error('unreachable');
    const liar = new VbgImageStore({ idb: honest.idb, codec: m.codec, newId: () => 'x', now: () => 1 });
    expect(await liar.load(r3.id)).toBeNull();
    expect(m.closed).toHaveLength(1);
  });

  it('unknown id: null', async () => {
    const { store } = makeStore();
    expect(await store.load('custom:00000000-0000-4000-8000-0000000000ff')).toBeNull();
  });

  it('remove deletes', async () => {
    const { store } = makeStore();
    const r = await store.add(new FakeFile(png(100, 100)));
    if (!r.ok) throw new Error('unreachable');
    await store.remove(r.id);
    expect(await store.list()).toEqual([]);
  });

  it(`stops at ${String(IMAGE_LIMITS.maxImages)} images`, async () => {
    const { store } = makeStore();
    for (let i = 0; i < IMAGE_LIMITS.maxImages; i++) expect((await store.add(new FakeFile(png(100, 100)))).ok).toBe(true);
    expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'limit' });
  });

  it('QuotaExceededError on write is a quota error', async () => {
    const { store } = makeStore();
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    try {
      expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'quota' });
    } finally {
      spy.mockRestore();
    }
  });

  it('no IndexedDB (private mode): storage error, no throw', async () => {
    const { store } = makeStore({}, null);
    expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'storage' });
    expect(await store.load('custom:00000000-0000-4000-8000-0000000000ff')).toBeNull();
    await expect(store.list()).rejects.toThrow();
  });

  it('a database created by a newer schema version is not opened: storage error', async () => {
    const idb = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const req = idb.open(DB_NAME, DB_VERSION + 1);
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => { reject(new Error('seed failed')); };
    });
    const { store } = makeStore({}, idb);
    expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'storage' });
  });

  it('creates the schema at the declared version', async () => {
    const { store, idb } = makeStore();
    await store.add(new FakeFile(png(100, 100)));
    await store.close();
    const db = await new Promise<IDBDatabase>((resolve) => { const q = (idb as IDBFactory).open(DB_NAME); q.onsuccess = () => { resolve(q.result); }; });
    expect(db.version).toBe(DB_VERSION);
    expect(Array.from(db.objectStoreNames)).toEqual([STORE_NAME]);
    db.close();
  });
});

async function overwrite(idb: IDBFactory, id: string, f: (rec: Record<string, unknown>) => unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve) => { const q = idb.open(DB_NAME, DB_VERSION); q.onsuccess = () => { resolve(q.result); }; });
  const tx = db.transaction(STORE_NAME, 'readwrite');
  const os = tx.objectStore(STORE_NAME);
  const rec = await new Promise<Record<string, unknown>>((resolve) => { const g = os.get(id); g.onsuccess = () => { resolve(g.result as Record<string, unknown>); }; });
  os.put(f(rec));
  await new Promise<void>((resolve) => { tx.oncomplete = () => { resolve(); }; });
  db.close();
}
