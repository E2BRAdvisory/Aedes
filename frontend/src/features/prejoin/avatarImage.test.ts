import { afterEach, describe, expect, it, vi } from 'vitest';

import { AvatarDataURLMaxLen } from '../../core/signaling/protocol.gen';
import { isSafeImageSrc } from '../spatium/safeImage';
import {
  AVATAR_MAX_FILE_BYTES,
  AVATAR_SIZE,
  AvatarError,
  browserAvatarDeps,
  detectImageKind,
  imageDimensions,
  processAvatarFile,
  type AvatarCanvasDeps,
} from './avatarImage';

const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16be = (n: number) => [(n >>> 8) & 255, n & 255];
const ascii = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i));

function png(width: number, height: number): Uint8Array {
  return Uint8Array.from([0x89, ...ascii('PNG'), 0x0d, 0x0a, 0x1a, 0x0a, ...u32be(13), ...ascii('IHDR'), ...u32be(width), ...u32be(height), 8, 6, 0, 0, 0]);
}
function jpeg(width: number, height: number, withExif = true): Uint8Array {
  const exif = withExif ? [0xff, 0xe1, ...u16be(2 + 10), ...new Array<number>(10).fill(0x45)] : [];
  return Uint8Array.from([0xff, 0xd8, ...exif, 0xff, 0xc0, ...u16be(17), 8, ...u16be(height), ...u16be(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
}
function webpLossy(width: number, height: number): Uint8Array {
  return Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8 '), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, width & 255, width >> 8, height & 255, height >> 8]);
}
function webpExtended(width: number, height: number): Uint8Array {
  const w = width - 1;
  const h = height - 1;
  return Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8X'), 10, 0, 0, 0, 0, 0, 0, 0, w & 255, (w >> 8) & 255, w >> 16, h & 255, (h >> 8) & 255, h >> 16]);
}
function webpLossless(width: number, height: number): Uint8Array {
  const bits = ((width - 1) | ((height - 1) << 14)) >>> 0;
  return Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('VP8L'), 0, 0, 0, 0, 0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255]);
}

const file = (bytes: Uint8Array, type = ''): Blob => new Blob([bytes as BlobPart], { type });

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Blob of `size` bytes that starts with the WebP magic (what a real encoder would produce). */
function fakeWebp(size: number, type = 'image/webp'): Blob {
  const bytes = new Uint8Array(size);
  bytes.set([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP')]);
  return new Blob([bytes], { type });
}
function fakeJpeg(size: number): Blob {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  return new Blob([bytes], { type: 'image/jpeg' });
}

/** Canvas stand-in: the encoded size shrinks with the quality (80 KB at 1.0). */
function deps(overrides: Partial<AvatarCanvasDeps> = {}): AvatarCanvasDeps & { render: ReturnType<typeof vi.fn>; encode: ReturnType<typeof vi.fn> } {
  const base: AvatarCanvasDeps = {
    render: vi.fn(() => Promise.resolve({})),
    encode: vi.fn((_canvas: unknown, type: string, quality: number) =>
      Promise.resolve(type === 'image/webp' ? fakeWebp(Math.round(quality * 80_000)) : fakeJpeg(Math.round(quality * 80_000))),
    ),
    toDataUrl: async (blob) => `data:${blob.type};base64,${base64(new Uint8Array(await blob.arrayBuffer()))}`,
    ...overrides,
  };
  return base as ReturnType<typeof deps>;
}

async function expectError(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AvatarError);
  expect((error as AvatarError).code).toBe(code);
}

describe('type and dimensions from the header', () => {
  it('detects PNG, JPEG and WebP by magic number only', () => {
    expect(detectImageKind(png(1, 1))).toBe('png');
    expect(detectImageKind(jpeg(1, 1))).toBe('jpeg');
    expect(detectImageKind(webpLossy(1, 1))).toBe('webp');
    expect(detectImageKind(Uint8Array.from(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBeNull();
    expect(detectImageKind(Uint8Array.from(ascii('GIF89a')))).toBeNull();
    expect(detectImageKind(new Uint8Array(0))).toBeNull();
  });

  it('reads the declared size of every format, also behind an EXIF segment', () => {
    expect(imageDimensions('png', png(640, 480))).toEqual({ width: 640, height: 480 });
    expect(imageDimensions('jpeg', jpeg(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(imageDimensions('jpeg', jpeg(33, 21, false))).toEqual({ width: 33, height: 21 });
    expect(imageDimensions('webp', webpLossy(300, 200))).toEqual({ width: 300, height: 200 });
    expect(imageDimensions('webp', webpExtended(4000, 3000))).toEqual({ width: 4000, height: 3000 });
    expect(imageDimensions('webp', webpLossless(512, 256))).toEqual({ width: 512, height: 256 });
  });

  it('returns null for a truncated or odd header', () => {
    expect(imageDimensions('png', png(1, 1).slice(0, 20))).toBeNull();
    expect(imageDimensions('jpeg', Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 2]))).toBeNull();
    expect(imageDimensions('webp', Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii('XXXX'), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
    expect(imageDimensions('png', png(0, 5))).toBeNull();
  });
});

describe('processAvatarFile', () => {
  it('produces a WebP data URL within the 48 KiB limit that the server rule accepts', async () => {
    const d = deps();
    const url = await processAvatarFile(file(png(800, 600)), d);
    expect(url.startsWith('data:image/webp;base64,')).toBe(true);
    expect(url.length).toBeLessThanOrEqual(AvatarDataURLMaxLen);
    expect(isSafeImageSrc(url)).toBe(true);
    expect(d.render).toHaveBeenCalledWith(expect.anything(), AVATAR_SIZE);
    // the quality went down until it fitted: more than one attempt, strictly decreasing
    const qualities = d.encode.mock.calls.map((c) => c[2] as number);
    expect(qualities.length).toBeGreaterThan(1);
    expect([...qualities].sort((a, b) => b - a)).toEqual(qualities);
  });

  it('falls back to JPEG when the browser cannot encode WebP', async () => {
    const d = deps({
      encode: vi.fn((_c: unknown, type: string, quality: number) => Promise.resolve(type === 'image/webp' ? fakeWebp(16, 'image/png') : fakeJpeg(Math.round(quality * 20_000)))),
    });
    const url = await processAvatarFile(file(jpeg(300, 300)), d);
    expect(url.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(isSafeImageSrc(url)).toBe(true);
  });

  it('fails clearly when even the lowest quality does not fit', async () => {
    const d = deps({ encode: vi.fn(() => Promise.resolve(fakeWebp(200_000))) });
    await expectError(processAvatarFile(file(png(100, 100)), d), 'encode_failed');
  });

  it('refuses types other than PNG, JPEG and WebP, whatever the file claims (SVG, GIF, text)', async () => {
    const d = deps();
    await expectError(processAvatarFile(file(Uint8Array.from(ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')), 'image/png'), d), 'type');
    await expectError(processAvatarFile(file(Uint8Array.from(ascii('GIF89a......')), 'image/png'), d), 'type');
    expect(d.render).not.toHaveBeenCalled();
  });

  it('refuses a huge file without reading it and a huge picture before decoding it', async () => {
    const d = deps();
    const big = { size: AVATAR_MAX_FILE_BYTES + 1, slice: vi.fn() } as unknown as Blob;
    await expectError(processAvatarFile(big, d), 'too_large');
    expect((big.slice as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    await expectError(processAvatarFile(file(png(20_000, 20_000)), d), 'too_many_pixels');
    await expectError(processAvatarFile(file(webpExtended(16_000, 16_000)), d), 'too_many_pixels');
    expect(d.render).not.toHaveBeenCalled();
  });

  it('refuses empty files, unreadable headers and decoder failures', async () => {
    await expectError(processAvatarFile(new Blob([]), deps()), 'unreadable');
    await expectError(processAvatarFile(file(png(1, 1).slice(0, 12)), deps()), 'unreadable');
    await expectError(processAvatarFile(file(png(10, 10)), deps({ render: vi.fn(() => Promise.reject(new Error('corrupt'))) })), 'unreadable');
  });

  it('passes the pixel-limit error of the real decoder through', async () => {
    await expectError(processAvatarFile(file(png(10, 10)), deps({ render: vi.fn(() => Promise.reject(new AvatarError('too_many_pixels'))) })), 'too_many_pixels');
  });
});

describe('browser canvas implementation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubCanvas() {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as RenderingContext);
    return drawImage;
  }

  it('centre-crops the decoded bitmap onto a 128x128 canvas and releases the bitmap', async () => {
    const drawImage = stubCanvas();
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(() => Promise.resolve({ width: 400, height: 200, close })));
    const canvas = (await browserAvatarDeps().render(new Blob(['x']), 128)) as HTMLCanvasElement;
    expect([canvas.width, canvas.height]).toEqual([128, 128]);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 100, 0, 200, 200, 0, 0, 128, 128);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('refuses a bitmap whose real size is over the pixel limit, still releasing it', async () => {
    stubCanvas();
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(() => Promise.resolve({ width: 20_000, height: 20_000, close })));
    await expectError(browserAvatarDeps().render(new Blob(['x']), 128), 'too_many_pixels');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('without createImageBitmap it decodes through an <img> and revokes the object URL', async () => {
    stubCanvas();
    vi.stubGlobal('createImageBitmap', undefined);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fake');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    class FakeImage {
      naturalWidth = 64;
      naturalHeight = 64;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal('Image', FakeImage);
    await browserAvatarDeps().render(new Blob(['x']), 128);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith('blob:fake');
  });

  it('revokes the object URL when the image cannot be decoded', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:bad');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    class BrokenImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onerror?.());
      }
    }
    vi.stubGlobal('Image', BrokenImage);
    await expect(browserAvatarDeps().render(new Blob(['x']), 128)).rejects.toThrow();
    expect(revoke).toHaveBeenCalledWith('blob:bad');
  });
});
