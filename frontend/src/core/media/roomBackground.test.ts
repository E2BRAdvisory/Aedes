import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';

import {
  DB_NAME,
  DB_VERSION,
  isUploadId,
  presetId,
  presetOf,
  presetUrl,
  ROOM_BACKGROUND_PRESETS,
  ROOM_BG_LIMITS,
  RoomBackgroundStore,
  storedSize,
} from './roomBackground';
import { readImageSize, type DecodedImage, type ImageCodecPort } from './vbg/imageStore';

const u32be = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const text = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
function png(w: number, h: number, pad = 0): Uint8Array {
  return Uint8Array.from([0x89, ...text('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, ...u32be(13), ...text('IHDR'), ...u32be(w), ...u32be(h), 8, 6, 0, 0, 0, ...new Array<number>(pad).fill(0)]);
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

function fakeCodec(over: { decodeThrows?: boolean; encode?: 'null' | 'garbage' | 'huge' } = {}) {
  const closed: DecodedImage[] = [];
  const encoded: { width: number; height: number }[] = [];
  const codec: ImageCodecPort = {
    decode(bytes, type) {
      if (over.decodeThrows === true) return Promise.reject(new Error('corrupt'));
      const size = readImageSize(bytes, type) ?? { width: 1, height: 1 };
      return Promise.resolve({ bitmap: {}, ...size });
    },
    encodeScaled(_img, width, height) {
      encoded.push({ width, height });
      if (over.encode === 'null') return Promise.resolve(null);
      if (over.encode === 'garbage') return Promise.resolve(Uint8Array.from(text('<svg onload=alert(1)>')));
      if (over.encode === 'huge') return Promise.resolve(png(width, height, ROOM_BG_LIMITS.maxStoredBytes + 1));
      return Promise.resolve(png(width, height));
    },
    close: (d) => { closed.push(d); },
  };
  return { codec, closed, encoded };
}

let n = 0;
let clock = 1000;
function makeStore(over: Parameters<typeof fakeCodec>[0] = {}, idbArg?: IDBFactory | null) {
  const idb = idbArg === null ? undefined : (idbArg ?? new IDBFactory());
  const c = fakeCodec(over);
  const store = new RoomBackgroundStore({
    idb,
    codec: c.codec,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    now: () => ++clock,
  });
  return { store, idb, ...c };
}

describe('presets', () => {
  it('are six, each with an id and a file under /images/room-background', () => {
    expect(ROOM_BACKGROUND_PRESETS).toHaveLength(6);
    for (const name of ROOM_BACKGROUND_PRESETS) {
      expect(presetOf(presetId(name))).toBe(name);
      expect(presetUrl(name)).toBe(`/images/room-background/${name}.webp`);
    }
  });

  it('are recognised only by their exact id', () => {
    expect(presetOf('preset-nope')).toBeNull();
    expect(presetOf('ardesia')).toBeNull();
    expect(presetOf('preset-../ardesia')).toBeNull();
    expect(isUploadId('bg-00000000-0000-4000-8000-000000000001')).toBe(true);
    expect(isUploadId('bg-x')).toBe(false);
    expect(isUploadId('custom:00000000-0000-4000-8000-000000000001')).toBe(false);
  });
});

describe('storedSize', () => {
  it('fits the longest side in 1920 px, keeps the ratio, never upscales', () => {
    expect(storedSize(4000, 3000)).toEqual({ width: 1920, height: 1440 });
    expect(storedSize(3000, 4000)).toEqual({ width: 1440, height: 1920 });
    expect(storedSize(1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(storedSize(1, 1)).toEqual({ width: 1, height: 1 });
  });
});

describe('add', () => {
  it('re-encodes a big picture to 1920 px and stores only the result', async () => {
    const { store, encoded, closed } = makeStore();
    const file = new FakeFile(png(6000, 4000), 'holiday.png');
    const r = await store.add(file);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.id).toMatch(/^bg-[0-9a-f-]{36}$/);
    expect(r.name).toBe('holiday.png');
    expect(encoded).toEqual([{ width: 1920, height: 1280 }]);
    expect(closed).toHaveLength(1); // the decoded bitmap is released
    expect(await store.list()).toEqual([{ id: r.id, name: 'holiday.png' }]);
    const blob = await store.load(r.id);
    expect(blob?.type).toBe('image/png'); // the fake codec writes PNG; the real one writes WebP
    expect(blob).not.toBeNull();
    if (blob === null) return;
    expect(readImageSize(new Uint8Array(await blob.arrayBuffer()), 'png')).toEqual({ width: 1920, height: 1280 });
  });

  it('takes a picture of exactly 36 million pixels', async () => {
    expect((await makeStore().store.add(new FakeFile(png(6000, 6000)))).ok).toBe(true);
  });

  it('takes a file of up to 25 MB (the virtual background stops at 8 MB) and refuses more before reading it', async () => {
    const { store } = makeStore();
    const big = new FakeFile(png(4000, 3000), 'big.png', 24 * 1024 * 1024);
    expect((await store.add(big)).ok).toBe(true);
    const tooBig = new FakeFile(png(4000, 3000), 'huge.png', ROOM_BG_LIMITS.maxFileBytes + 1);
    expect(await store.add(tooBig)).toEqual({ ok: false, code: 'too_large' });
    expect(tooBig.reads).toEqual({ head: 0, full: 0 });
  });

  it.each([
    ['an SVG', new FakeFile(Uint8Array.from(text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), 'a.png'), 'type'],
    ['an empty file', new FakeFile(new Uint8Array(0)), 'type'],
    ['a picture too wide for its header', new FakeFile(png(20000, 100)), 'dimensions'],
    ['a picture with too many pixels', new FakeFile(png(10000, 10000)), 'dimensions'],
    ['a picture just over 36 million pixels', new FakeFile(png(6001, 6000)), 'dimensions'],
    ['a picture of 1 pixel', new FakeFile(png(1, 1)), 'dimensions'],
  ] as const)('refuses %s from the header, without decoding', async (_name, file, code) => {
    const { store, encoded } = makeStore();
    expect(await store.add(file)).toEqual({ ok: false, code });
    expect(file.reads.full).toBe(0);
    expect(encoded).toHaveLength(0);
  });

  it('reports decode problems as codes and never throws', async () => {
    expect(await makeStore({ decodeThrows: true }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'decode' });
    expect(await makeStore({ encode: 'null' }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'decode' });
    expect(await makeStore({ encode: 'garbage' }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'decode' });
    expect(await makeStore({ encode: 'huge' }).store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'too_large' });
  });

  it('says "storage" when the browser has no IndexedDB, and keeps working for everything that needs none', async () => {
    const { store } = makeStore({}, null);
    expect(store.available).toBe(false);
    expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'storage' });
    expect(await store.load('bg-00000000-0000-4000-8000-000000000001')).toBeNull();
    expect(await store.getRoomImage('room-a')).toBeNull();
    expect(await store.setRoomImage('room-a', presetId('ardesia'))).toBe(false);
    await expect(store.list()).rejects.toThrow();
  });

  it('refuses the thirteenth picture', async () => {
    const { store } = makeStore();
    for (let i = 0; i < ROOM_BG_LIMITS.maxImages; i++) expect((await store.add(new FakeFile(png(100, 100)))).ok).toBe(true);
    expect(await store.add(new FakeFile(png(100, 100)))).toEqual({ ok: false, code: 'limit' });
  });

  it('cleans a hostile file name', async () => {
    const { store } = makeStore();
    const rlo = String.fromCodePoint(0x202e);
    const nul = String.fromCodePoint(0);
    const r = await store.add(new FakeFile(png(100, 100), `${rlo}gpj.exe${nul}x.png`));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.name.includes(rlo)).toBe(false);
      expect(r.name.includes(nul)).toBe(false);
    }
  });
});

describe('load and remove', () => {
  it('answers null for an id that is not an upload id, without touching the database', async () => {
    const { store, idb } = makeStore();
    expect(await store.load('preset-ardesia')).toBeNull();
    expect(await store.load('../etc/passwd')).toBeNull();
    const dbs = await idb?.databases();
    expect(dbs?.some((d) => d.name === DB_NAME)).toBe(false);
  });

  it('deletes a corrupt record when it reads it back', async () => {
    const idb = new IDBFactory();
    const { store } = makeStore({}, idb);
    const r = await store.add(new FakeFile(png(100, 100)));
    if (!r.ok) throw new Error('add failed');
    // overwrite the stored bytes with something that is not a picture
    await new Promise<void>((resolve, reject) => {
      const open = idb.open(DB_NAME, DB_VERSION);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('images', 'readwrite');
        tx.objectStore('images').put({ v: 1, id: r.id, name: 'x', type: 'png', width: 100, height: 100, createdAt: 1, bytes: Uint8Array.from(text('<svg/>')).buffer });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { reject(new Error('put failed')); };
      };
    });
    expect(await store.load(r.id)).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('removes an upload together with the rooms that remember it', async () => {
    const { store } = makeStore();
    const a = await store.add(new FakeFile(png(100, 100)));
    const b = await store.add(new FakeFile(png(100, 100)));
    if (!a.ok || !b.ok) throw new Error('add failed');
    await store.setRoomImage('room-a', a.id);
    await store.setRoomImage('room-b', b.id);
    await store.setRoomImage('room-c', presetId('lava'));
    await store.remove(a.id);
    expect(await store.load(a.id)).toBeNull();
    expect(await store.getRoomImage('room-a')).toBeNull();
    expect(await store.getRoomImage('room-b')).toBe(b.id);
    expect(await store.getRoomImage('room-c')).toBe(presetId('lava'));
  });
});

describe('per-room choice', () => {
  it('remembers a preset or an upload for a room, and forgets it on null', async () => {
    const { store } = makeStore();
    expect(await store.getRoomImage('standup')).toBeNull();
    expect(await store.setRoomImage('standup', presetId('basalto'))).toBe(true);
    expect(await store.getRoomImage('standup')).toBe(presetId('basalto'));
    expect(await store.setRoomImage('standup', null)).toBe(true);
    expect(await store.getRoomImage('standup')).toBeNull();
  });

  it('refuses a room id or an image id that is not one of ours', async () => {
    const { store } = makeStore();
    expect(await store.setRoomImage('bad room', presetId('lava'))).toBe(false);
    expect(await store.setRoomImage('room', 'https://x.example/a.png')).toBe(false);
    expect(await store.setRoomImage('room', 'preset-nope')).toBe(false);
    expect(await store.getRoomImage('bad room')).toBeNull();
    expect(await store.setRoomImage('a..b', presetId('lava'))).toBe(false);
    expect(await store.setRoomImage('.hidden', presetId('lava'))).toBe(false);
  });

  it('accepts the dots a room id may contain', async () => {
    const { store } = makeStore();
    expect(await store.setRoomImage('team.sync-1', presetId('lava'))).toBe(true);
    expect(await store.getRoomImage('team.sync-1')).toBe(presetId('lava'));
  });

  it('keeps the 50 rooms set most recently', async () => {
    const { store } = makeStore();
    for (let i = 0; i < ROOM_BG_LIMITS.maxRooms + 5; i++) await store.setRoomImage(`room-${String(i)}`, presetId('calce'));
    for (let i = 0; i < 5; i++) expect(await store.getRoomImage(`room-${String(i)}`), `room-${String(i)}`).toBeNull();
    for (let i = 5; i < ROOM_BG_LIMITS.maxRooms + 5; i++) expect(await store.getRoomImage(`room-${String(i)}`), `room-${String(i)}`).toBe(presetId('calce'));
  });

  it('setting a room again makes it the most recent', async () => {
    const { store } = makeStore();
    for (let i = 0; i < ROOM_BG_LIMITS.maxRooms; i++) await store.setRoomImage(`room-${String(i)}`, presetId('calce'));
    await store.setRoomImage('room-0', presetId('lava')); // room-0 is now the newest
    await store.setRoomImage('room-new', presetId('lava'));
    expect(await store.getRoomImage('room-0')).toBe(presetId('lava'));
    expect(await store.getRoomImage('room-1')).toBeNull();
  });
});
