import { describe, expect, it, vi } from 'vitest';

import { IMAGE_FILE_MAX_BYTES, IMPORT_MAX_EDGE } from './constants';
import { createImageService, type DecodedImage, type ImageEnv } from './images';

const PNG = 'data:image/png;base64,';
const JPEG = 'data:image/jpeg;base64,';

/** An environment where the encoded size depends on pixels and quality, so that the algorithm has something to converge on. */
function env(over: Partial<ImageEnv> = {}, natural = { width: 4000, height: 3000 }): ImageEnv & { encodes: { w: number; h: number; type: string; q: number }[] } {
  const encodes: { w: number; h: number; type: string; q: number }[] = [];
  return {
    encodes,
    decode: () => Promise.resolve(natural as DecodedImage),
    encode: (_image, w, h, type, q) => {
      encodes.push({ w, h, type, q });
      const prefix = type === 'image/webp' ? 'data:image/webp;base64,' : type === 'image/jpeg' ? JPEG : PNG;
      const chars = type === 'image/png' ? w * h : Math.round(w * h * q * 0.4);
      return prefix + 'A'.repeat(chars);
    },
    readAsDataUrl: (blob) => Promise.resolve(`${blob.type === 'image/jpeg' ? JPEG : PNG}AAAA`),
    fetchBlob: () => Promise.resolve(new Blob(['x'], { type: 'image/png' })),
    ...over,
  };
}

describe('reduceImage (R3: the object must fit before it is sent)', () => {
  it('lowers the quality first, then the size, until the data URL fits', async () => {
    const e = env();
    const out = await createImageService(e).reduceImage({ src: JPEG + 'A', maxChars: 600_000, width: 4000, height: 3000 });
    expect(out).not.toBeNull();
    expect(out?.src.length).toBeLessThanOrEqual(600_000);
    expect(out?.src.startsWith(JPEG)).toBe(true);
    // quality steps down before any scaling
    const first = e.encodes[0];
    expect(first).toMatchObject({ w: 4000, h: 3000, q: 0.85 });
    const scaledAt = e.encodes.findIndex((x) => x.w < 4000);
    const lastQuality = e.encodes.slice(0, scaledAt < 0 ? undefined : scaledAt).at(-1)?.q;
    expect(lastQuality).toBeLessThan(0.85);
  });

  it('returns the new pixel size so the object can keep its size on the board', async () => {
    const out = await createImageService(env()).reduceImage({ src: PNG + 'A', maxChars: 100_000, width: 4000, height: 3000 });
    expect(out?.width).toBeLessThan(4000);
    expect(out?.height).toBeLessThan(3000);
    expect(out && out.width / out.height).toBeCloseTo(4 / 3, 1);
  });

  it('a source that may have transparency leaves as WebP (or PNG when the browser has no WebP), never as JPEG', async () => {
    const e = env();
    await createImageService(e).reduceImage({ src: PNG + 'A', maxChars: 100_000, width: 4000, height: 3000 });
    expect(e.encodes.every((x) => x.type !== 'image/jpeg')).toBe(true);
    const png = env({ encode: (_i, w, h) => PNG + 'A'.repeat(w * h) });
    const out = await createImageService(png).reduceImage({ src: PNG + 'A', maxChars: 50_000, width: 4000, height: 3000 });
    expect(out?.src.startsWith(PNG)).toBe(true);
    expect(out?.src.length).toBeLessThanOrEqual(50_000);
  });

  it('gives up (null) when it cannot get small enough, when the image cannot be decoded, or when the browser answers something that is not an allowed image', async () => {
    expect(await createImageService(env()).reduceImage({ src: PNG + 'A', maxChars: 10, width: 10, height: 10 })).toBeNull();
    expect(await createImageService(env({ decode: () => Promise.resolve(null) })).reduceImage({ src: PNG + 'A', maxChars: 1e6, width: 1, height: 1 })).toBeNull();
    expect(await createImageService(env({ encode: () => 'data:image/svg+xml;base64,AAAA' })).reduceImage({ src: PNG + 'A', maxChars: 1e6, width: 1, height: 1 })).toBeNull();
    expect(await createImageService(env({ encode: () => null })).reduceImage({ src: PNG + 'A', maxChars: 1e6, width: 1, height: 1 })).toBeNull();
  });
});

describe('importing a file', () => {
  const file = (type: string, size: number): Blob => {
    const b = new Blob(['x'], { type });
    Object.defineProperty(b, 'size', { value: size });
    return b;
  };

  it('refuses a type that is not png, jpeg, gif or webp (SVG is a script vector) and a file that is too large, before reading a byte', async () => {
    const readAsDataUrl = vi.fn(() => Promise.resolve(PNG + 'AAAA'));
    const svc = createImageService(env({ readAsDataUrl }));
    expect(await svc.importFile(file('image/svg+xml', 10))).toEqual({ ok: false, reason: 'type' });
    expect(await svc.importFile(file('application/pdf', 10))).toEqual({ ok: false, reason: 'type' });
    expect(await svc.importFile(file('image/png', IMAGE_FILE_MAX_BYTES + 1))).toEqual({ ok: false, reason: 'size' });
    expect(readAsDataUrl).not.toHaveBeenCalled();
  });

  it('an image within the edge limit and small is kept as it is; a big one is brought down to the edge limit', async () => {
    const small = createImageService(env({}, { width: 800, height: 600 }));
    expect(await small.importFile(file('image/png', 100))).toEqual({ ok: true, src: PNG + 'AAAA', width: 800, height: 600 });
    const e = env({}, { width: 4000, height: 3000 });
    const big = await createImageService(e).importFile(file('image/jpeg', 100));
    expect(big).toMatchObject({ ok: true, width: IMPORT_MAX_EDGE, height: 1200 });
    expect(e.encodes[0]?.type).toBe('image/jpeg');
  });

  it('reports an unreadable file and a data URL of a type that is not allowed', async () => {
    expect(await createImageService(env({ readAsDataUrl: () => Promise.resolve(null) })).importFile(file('image/png', 10))).toEqual({ ok: false, reason: 'unreadable' });
    expect(await createImageService(env({ decode: () => Promise.resolve(null) })).importFile(file('image/png', 10))).toEqual({ ok: false, reason: 'unreadable' });
    expect(await createImageService(env()).fitDataUrl('data:image/svg+xml;base64,AAAA')).toEqual({ ok: false, reason: 'type' });
    expect(await createImageService(env()).fitDataUrl('data:text/html;base64,AAAA')).toEqual({ ok: false, reason: 'type' });
  });
});

describe('blobToDataUrl', () => {
  it('reads a blob: URL into a data URL, only for an allowed image type, and never rejects', async () => {
    expect(await createImageService(env()).blobToDataUrl('blob:https://x/1')).toBe(PNG + 'AAAA');
    expect(await createImageService(env({ fetchBlob: () => Promise.resolve(new Blob(['x'], { type: 'image/svg+xml' })) })).blobToDataUrl('blob:https://x/1')).toBeNull();
    expect(await createImageService(env({ fetchBlob: () => Promise.resolve(null) })).blobToDataUrl('blob:https://x/1')).toBeNull();
    expect(await createImageService(env({ readAsDataUrl: () => Promise.resolve('data:image/svg+xml;base64,AA') })).blobToDataUrl('blob:https://x/1')).toBeNull();
  });
});
